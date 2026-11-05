/**
 * lib/install-plugin.js — 插件安装（npm / github 渠道）。
 *
 * 契约：CONTRACT.md §5。
 *
 * 安装链路：在 profile 目录跑 `pnpm add <spec> [--dir <profileDir>]`，然后
 *   1) `lib/patch-layer.js` 的 `ensureInsertRow(profileDir/cordis.patch.yml, rowId, packageName, config)`
 *      —— 幂等，已有同 id 不再重复插；
 *   2) 把包名补进 profile `package.json` 的 `dsh.profile.bundles` —— **只在首次加**（§1.2）。
 *
 * 铁律（§1.2）：插件不卸载，只停用。`release` 属于 lifecycle 模块；本文件不做任何卸载、
 * 不动 node_modules、不从 `dsh.profile.bundles` 摘名字（只追加）。
 *
 * 子进程一律走注入的 `deps.runPnpm(args, opts)`（默认实现复用 install-skill.js 的
 * `defaultRunPnpm`，execFile + 180s 超时），测试里全 mock，不联网、不真装包。
 *
 * 依赖注入（deps，全部可选）：
 *   runPnpm        (args, opts) => Promise<{ok:true,...}|{ok:false,...}>
 *   patchLayer     替代 `./patch-layer.js`（默认 `ensureInsertRow` 抛错 → EINSTALL_FAILED 并带出已完成的步骤）
 *   fs             替代 `node:fs/promises`
 *   profileDir     profile 目录；否则 `$DSH_HOME/profiles/<deps.profile || env.DSH_PROFILE || 'desktop'>`
 *   dshHome / homeDir / env / timeoutMs
 */

import fsp from 'node:fs/promises'
import path from 'node:path'

import { defaultRunPnpm, expandHome, npmNameFromSpec, resolveDshHome } from './install-skill.js'

/**
 * 与 patch-layer.js 的 `PATCH_FILENAME` 同值。这里留一份本地常量是为了「没有 patch-layer
 * 模块也能加载本文件」（teammate 并行开发时零耦合）；真正的写入语义仍由 patch-layer 负责。
 */
export const PATCH_FILENAME = 'cordis.patch.yml'
export const DEFAULT_PROFILE = 'desktop'
export const DEFAULT_TIMEOUT_MS = 180_000
const MAX_TIMEOUT_MS = 600_000
const ROW_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const BUNDLE_IN_BOX_PREFIX = '@deepseek-ai/'

const err = (code, reason, detail) =>
  detail === undefined ? { ok: false, code, reason } : { ok: false, code, reason, detail }

const msg = (e) => (e && (e.message || e.code)) ? String(e.message || e.code) : String(e)

const getFs = (deps) => (deps && deps.fs) || fsp

function normalizeTimeout(value, fallback = DEFAULT_TIMEOUT_MS) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), MAX_TIMEOUT_MS)
}

async function pathExists(fs, p) {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

/** profile 目录：显式 profileDir > $DSH_PROFILE_DIR > $DSH_HOME/profiles/<profile>。 */
export function resolveProfileDir(deps = {}, spec = {}) {
  const explicit = (spec && spec.profileDir) || (deps && deps.profileDir) || (deps && deps.env && deps.env.DSH_PROFILE_DIR)
  if (explicit) return expandHome(String(explicit), deps)
  const env = (deps && deps.env) || process.env
  const profile = (deps && deps.profile) || (env && env.DSH_PROFILE) || DEFAULT_PROFILE
  return path.join(resolveDshHome(deps), 'profiles', String(profile))
}

// ---------------------------------------------------------------------------
// 已装判定（契约 §5：isPluginInstalled(profileDir, packageName) -> boolean）
// ---------------------------------------------------------------------------

/**
 * 是否已装：profile `package.json` 的 `dependencies` 里有它，**或** 它的包目录已经在
 * profile 的 node_modules 里可解析。永不抛异常（读不到 = 未装）。
 * @returns {Promise<boolean>}
 */
export async function isPluginInstalled(profileDir, packageName, deps = {}) {
  try {
    const fs = getFs(deps)
    const name = String(packageName == null ? '' : packageName).trim()
    if (!name) return false
    const manifest = await readJson(fs, path.join(String(profileDir), 'package.json'))
    const depsMap = manifest && manifest.dependencies
    if (depsMap && typeof depsMap === 'object' && Object.hasOwn(depsMap, name)) return true
    return await pathExists(fs, path.join(String(profileDir), 'node_modules', ...name.split('/')))
  } catch {
    return false
  }
}

async function readJson(fs, p) {
  try {
    const text = await fs.readFile(p, 'utf8')
    const parsed = JSON.parse(String(text))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// profile package.json：只追加 dsh.profile.bundles（首次一次）
// ---------------------------------------------------------------------------

async function appendBundle(fs, profileDir, packageName) {
  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = await readJson(fs, manifestPath)
  if (!manifest) return { ok: false, added: false, reason: `读不到 profile package.json：${manifestPath}` }

  const dsh = (manifest.dsh && typeof manifest.dsh === 'object' && manifest.dsh) || {}
  const profile = (dsh.profile && typeof dsh.profile === 'object' && dsh.profile) || {}
  const bundles = Array.isArray(profile.bundles) ? profile.bundles : []

  if (bundles.includes(packageName)) return { ok: true, added: false, path: manifestPath }

  const next = {
    ...manifest,
    dsh: { ...dsh, profile: { ...profile, bundles: [...bundles, packageName] } },
  }
  const stamp = `${process.pid}-${Date.now()}`
  const tmpPath = `${manifestPath}.tmp-${stamp}`
  try {
    await fs.mkdir(profileDir, { recursive: true })
    await fs.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`)
    await fs.rename(tmpPath, manifestPath)
    return { ok: true, added: true, path: manifestPath }
  } catch (e) {
    try {
      await fs.rm(tmpPath, { force: true })
    } catch {
      /* 只清临时文件 */
    }
    return { ok: false, added: false, reason: `写 profile package.json 失败：${msg(e)}` }
  }
}

// ---------------------------------------------------------------------------
// pnpm 参数
// ---------------------------------------------------------------------------

/**
 * profile 目录里有 pnpm-workspace.yaml 时，`add` / `remove` 必须带 `-w`
 * （否则 pnpm 报 ERR_PNPM_ADDING_TO_ROOT）。与 dsh 官方封装的 pluginArgsFor 同规则。
 */
export function pluginArgsFor(hasWorkspaceFile, args) {
  const list = Array.isArray(args) ? args : []
  if (!hasWorkspaceFile) return list
  if (list[0] !== 'add' && list[0] !== 'remove') return list
  return [list[0], '-w', ...list.slice(1)]
}

// ---------------------------------------------------------------------------
// patch-layer 默认适配
// ---------------------------------------------------------------------------

async function loadDefaultPatchLayer() {
  const mod = await import('./patch-layer.js')
  return {
    ensureInsertRow: async (patchPath, rowId, packageName, config) => {
      if (config === undefined) return await mod.ensureInsertRow(patchPath, rowId, packageName)
      return await mod.ensureInsertRow(patchPath, rowId, packageName, config)
    },
  }
}

function resolvePatchLayer(deps) {
  if (deps && deps.patchLayer && typeof deps.patchLayer.ensureInsertRow === 'function') return deps.patchLayer
  return null // 懒加载：只有真走到这一步才 import './patch-layer.js'
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

/**
 * 安装一个插件并在 profile 组合里挂上它。
 * @param {object} spec
 * @param {'npm'|'github'} spec.channel
 * @param {string} spec.package    包名 / github:owner/repo#ref / tarball URL
 * @param {string} spec.rowId      补丁层行 id（kebab-case）
 * @param {object} [spec.config]   插到 patch insert 行里的 config
 * @param {string} [spec.profileDir] 覆盖 profile 目录
 * @param {boolean} [spec.force]   已装过也重跑一次 pnpm add
 * @param {object} deps
 * @returns {Promise<{ok:true, rowId:string, packageName:string, installed:boolean,
 *   needsRestart:boolean, alreadyInstalled:boolean, skipped:boolean,
 *   profileDir:string, patchPath:string, manifestPath:string,
 *   bundlesAdded:boolean, insertAdded:boolean} | {ok:false, code:string, reason:string, detail?:any}>}
 */
export async function installPlugin(spec, deps = {}) {
  try {
    if (!spec || typeof spec !== 'object') throw new TypeError('installPlugin(spec) 需要一个对象')
    return await installPluginInner(spec, deps)
  } catch (e) {
    return err('EINSTALL_FAILED', `插件安装意外失败：${msg(e)}`)
  }
}

async function installPluginInner(spec, deps) {
  const fs = getFs(deps)
  const channel = String(spec.channel == null ? '' : spec.channel).trim() || 'npm'
  if (!['npm', 'github'].includes(channel)) {
    return err('EUNSUPPORTED', `不支持的插件渠道：${channel || '(空)'}（可选 npm / github）`)
  }

  const pkgSpec = String(spec.package == null ? '' : spec.package).trim()
  if (!pkgSpec) return err('ESOURCE_UNRESOLVED', '插件安装需要 spec.package')

  const rowId = String(spec.rowId == null ? '' : spec.rowId).trim()
  if (!rowId) return err('EUNSUPPORTED', '插件安装需要 spec.rowId')
  if (!ROW_ID_RE.test(rowId)) return err('EUNSUPPORTED', `rowId 必须是 kebab-case（${ROW_ID_RE.source}）：${JSON.stringify(rowId)}`)

  // insert 行与 dsh.profile.bundles 里放的必须是**包名**，而不是 pnpm spec。
  // `dsh-auto-provision` 调用方可能传 `github:owner/repo#ref`，这种 spec 不是合法的 bundle 名，
  // 所以：显式 packageName > npm spec 解析出的包名 > pnpm add 之后从 dependencies 里 diff 出来。
  const explicitName =
    typeof spec.packageName === 'string' && spec.packageName.trim() ? spec.packageName.trim() : npmNameFromSpec(pkgSpec)

  const profileDir = resolveProfileDir(deps, spec)
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const manifestPath = path.join(profileDir, 'package.json')

  let packageName = explicitName
  const base = () => ({ rowId, packageName, profileDir, patchPath, manifestPath })
  const describeTarget = () => `插件已装到 ${profileDir}，但`

  const alreadyInstalled = explicitName ? await isPluginInstalled(profileDir, explicitName, deps) : false
  let installedNow = false
  let dependencyDiff = []

  if (alreadyInstalled && spec.force !== true) {
    installedNow = false
  } else {
    if (!(await pathExists(fs, path.join(profileDir, 'package.json')))) {
      return err('ENOTFOUND', `profile 目录不完整（没有 package.json）：${profileDir}`, base())
    }

    const beforeDeps = Object.keys((await readJson(fs, manifestPath))?.dependencies || {})
    const runPnpm = deps && typeof deps.runPnpm === 'function' ? deps.runPnpm : defaultRunPnpm
    const timeoutMs = normalizeTimeout(deps && deps.timeoutMs)
    const hasWorkspaceFile = await pathExists(fs, path.join(profileDir, 'pnpm-workspace.yaml'))
    const args = pluginArgsFor(hasWorkspaceFile, ['add', pkgSpec, '--dir', profileDir])

    let res
    try {
      res = await runPnpm(args, { cwd: profileDir, timeoutMs, channel, spec: pkgSpec })
    } catch (e) {
      return err('EINSTALL_FAILED', `pnpm 调用抛错：${msg(e)}`, { ...base(), args })
    }
    if (!res || res.ok !== true) {
      const output = [res && res.stderr, res && res.stdout, res && res.reason].filter(Boolean).join('\n').trim()
      return err('EINSTALL_FAILED', `pnpm 安装 ${pkgSpec} 失败${output ? `：${tail(output)}` : ''}`, {
        ...base(),
        args,
        code: res && res.code !== undefined ? res.code : null,
        timedOut: Boolean(res && res.timedOut),
      })
    }
    installedNow = true

    // github: / tarball 这类 spec 的包名只有 pnpm 装完才知道；从 dependencies 的增量里取。
    if (!packageName) {
      const afterDeps = Object.keys((await readJson(fs, manifestPath))?.dependencies || {})
      dependencyDiff = afterDeps.filter((name) => !beforeDeps.includes(name))
      if (dependencyDiff.length === 1) {
        packageName = dependencyDiff[0]
      } else if (dependencyDiff.length === 0) {
        return err(
          'ESOURCE_UNRESOLVED',
          `pnpm 报告 ${pkgSpec} 安装成功，但 profile package.json 的 dependencies 没有变化；请显式传 spec.packageName`,
          { ...base(), args },
        )
      } else {
        return err(
          'ESOURCE_UNRESOLVED',
          `pnpm 为 ${pkgSpec} 改动了好几个依赖，无法确定包名；请显式传 spec.packageName`,
          { ...base(), args, candidates: dependencyDiff },
        )
      }
    }
  }

  // 1) 补丁层 insert 行（幂等）
  const patchLayer = resolvePatchLayer(deps)
  let insertAdded = false
  try {
    const layer = patchLayer || (await loadDefaultPatchLayer())
    const inserted = await layer.ensureInsertRow(patchPath, rowId, packageName, spec.config)
    if (!inserted || inserted.ok !== true) {
      return err(
        inserted && inserted.code ? inserted.code : 'EPATCH_INVALID',
        `${describeTarget()}写补丁层 insert 行失败：${(inserted && inserted.reason) || '未知原因'}`,
        {
          ...base(),
          installed: installedNow || alreadyInstalled,
          needsRestart: true,
          partiallyApplied: { pnpmInstalled: true, insertRow: false, bundleAdded: false },
          patchError: inserted || null,
        },
      )
    }
    insertAdded = inserted.added === true
  } catch (e) {
    return err('EINSTALL_FAILED', `${describeTarget()}补丁层模块不可用：${msg(e)}`, {
      ...base(),
      installed: installedNow || alreadyInstalled,
      needsRestart: true,
      partiallyApplied: { pnpmInstalled: true, insertRow: false, bundleAdded: false },
    })
  }

  // 2) dsh.profile.bundles（只在首次加）
  const bundleResult = await appendBundle(fs, profileDir, packageName)
  if (!bundleResult.ok) {
    return err('EIO', `${describeTarget()}insert 行已写，但更新 dsh.profile.bundles 失败：${bundleResult.reason}`, {
      ...base(),
      installed: installedNow || alreadyInstalled,
      needsRestart: true,
      partiallyApplied: { pnpmInstalled: true, insertRow: true, bundleAdded: false },
    })
  }

  // 如实上报：只有「安装 + insert + bundles」原本就全都就位，才不需要重启。
  // 桌面端新装插件必须重启才进组合（HMR 只作用于已存在的行）。
  const needsRestart = installedNow || insertAdded || bundleResult.added
  const skipped = !installedNow && !insertAdded && !bundleResult.added

  const result = {
    ok: true,
    ...base(),
    installed: true,
    installedNow,
    alreadyInstalled,
    skipped,
    needsRestart,
    bundlesAdded: bundleResult.added,
    insertAdded,
    dependencyDiff,
  }
  return result
}

const tail = (text, limit = 1200) => {
  const s = String(text || '').trim()
  return s.length <= limit ? s : `…${s.slice(-limit)}`
}
