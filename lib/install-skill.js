/**
 * lib/install-skill.js — 技能安装（local / npm / github 三渠道）。
 *
 * 契约：CONTRACT.md §4。
 *
 * 目标根：
 *   scope === ''（默认） → `$DSH_HOME/skills`（全局持久，跨会话跨工作区可见；rank 400）
 *   scope === '<workspace>' → `<workspace>/.dsh/skills`（只对该工作区可见；rank 100）
 * 绝不写 `~/.agents/skills`（那是别的 agent 的目录）。
 *
 * 铁律（§1.1）：技能永不删除。本文件对「技能目标路径」没有任何删除调用；
 * 唯一的 `rm` 只清理 `.tmp-<name>-<pid>-<ts>` / `.prev` 这类临时路径。
 *
 * 所有导出函数都不抛异常，返回 Result：
 *   Ok  = { ok: true, ... }
 *   Err = { ok: false, code, reason, detail? }
 *
 * 依赖注入（deps，全部可选）：
 *   fs        替代 `node:fs/promises`（需提供 mkdir/mkdtemp/cp/rename/rm/stat/readdir/readFile/writeFile）
 *   runPnpm   (args, opts) => Promise<{ok:true,stdout,stderr} | {ok:false,code?,stdout?,stderr?,reason?}>
 *             默认实现见本文件 `defaultRunPnpm`（execFile + 180s 超时）
 *   timeoutMs 子进程超时（默认 180_000）
 *   dshHome   `$DSH_HOME`；否则 process.env.DSH_HOME；否则 ~/.dsh
 *   homeDir   `~` 展开用的 home（默认 os.homedir()）
 *   tmpRoot   npm/github 抽取用的临时目录根（默认 os.tmpdir()）
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'

export const SKILL_FILENAME = 'SKILL.md'
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
export const MIN_DESCRIPTION_LENGTH = 10
export const DEFAULT_TIMEOUT_MS = 180_000
const MAX_TIMEOUT_MS = 600_000

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const err = (code, reason, detail) =>
  detail === undefined ? { ok: false, code, reason } : { ok: false, code, reason, detail }

const msg = (e) => (e && (e.message || e.code)) ? String(e.message || e.code) : String(e)

const getFs = (deps) => (deps && deps.fs) || fsp
const getRunPnpm = (deps) => (deps && typeof deps.runPnpm === 'function' ? deps.runPnpm : defaultRunPnpm)

function getHomeDir(deps) {
  const h = deps && deps.homeDir
  return h ? String(h) : os.homedir()
}

export function resolveDshHome(deps) {
  if (deps && deps.dshHome) return String(deps.dshHome)
  const env = (deps && deps.env) || process.env
  const fromEnv = env && env.DSH_HOME
  if (fromEnv) return String(fromEnv)
  return path.join(getHomeDir(deps), '.dsh')
}

/** `~` / `~/x` 展开。其它路径原样 resolve。 */
export function expandHome(p, deps) {
  const raw = String(p == null ? '' : p).trim()
  if (!raw) return ''
  if (raw === '~') return getHomeDir(deps)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(getHomeDir(deps), raw.slice(2))
  return path.resolve(raw)
}

/** '' = 全局（$DSH_HOME/skills）；其它 = 该工作区的 .dsh/skills。 */
export function normalizeScope(scope, deps) {
  const raw = scope == null ? '' : String(scope).trim()
  if (!raw) return ''
  return expandHome(raw, deps)
}

/** 技能安装根（rank 400 / rank 100）。 */
export function skillRootFor(scope, deps) {
  const normalized = normalizeScope(scope, deps)
  return normalized ? path.join(normalized, '.dsh', 'skills') : path.join(resolveDshHome(deps), 'skills')
}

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

async function readTextOrNull(fs, p) {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
  }
}

async function readdirOrEmpty(fs, p, opts) {
  try {
    const entries = await fs.readdir(p, opts)
    return entries || []
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// frontmatter（简单 YAML 子集：`key: value` 单行 + 引号字符串）
// ---------------------------------------------------------------------------

const unquote = (raw) => {
  const v = String(raw == null ? '' : raw).trim()
  if (v.length >= 2) {
    const q = v[0]
    if ((q === '"' || q === "'") && v[v.length - 1] === q) {
      const inner = v.slice(1, -1)
      return q === "'" ? inner.replace(/''/g, "'") : inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n').replace(/\\t/g, '\t')
    }
  }
  return v
}

/**
 * 解析 SKILL.md 的 frontmatter。
 * 只支持单行 `key: value`（可带引号）；块标量 / 嵌套 / 注释都不解析。
 * @returns {{ok:true, data:Record<string,string>, body:string} | {ok:false, code:'EUNSUPPORTED', reason:string}}
 */
export function parseSkillFrontmatter(text) {
  const src = String(text == null ? '' : text).replace(/^\uFEFF/, '')
  const lines = src.split(/\r?\n/)
  if (!/^---\s*$/.test(lines[0] || '')) {
    return err('EUNSUPPORTED', 'frontmatter 缺失：首行必须是 `---`')
  }
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---\s*$/.test(lines[i])) {
      end = i
      break
    }
  }
  if (end < 0) return err('EUNSUPPORTED', 'frontmatter 未闭合：找不到结束的 `---`')

  const data = Object.create(null)
  for (let i = 1; i < end; i += 1) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    data[m[1]] = unquote(m[2])
  }
  return { ok: true, data, body: lines.slice(end + 1).join('\n') }
}

/**
 * 校验技能元数据。name 必须 kebab-case，description 至少 10 字符——否则这个技能会被
 * 宿主静默跳过，所以必须在写盘前拒绝。
 */
export function validateSkillMeta(data) {
  const name = String((data && data.name) || '').trim()
  const description = String((data && data.description) || '').trim()
  if (!name) return err('EUNSUPPORTED', 'frontmatter 缺少 name')
  if (!SKILL_NAME_RE.test(name)) {
    return err('EUNSUPPORTED', `技能名必须匹配 ${SKILL_NAME_RE.source}：${JSON.stringify(name)}`)
  }
  if (name.length > 128) return err('EUNSUPPORTED', `技能名过长（>128）：${name.slice(0, 32)}…`)
  if (!description) return err('EUNSUPPORTED', 'frontmatter 缺少 description')
  if (description.length < MIN_DESCRIPTION_LENGTH) {
    return err('EUNSUPPORTED', `description 太短（需 ≥ ${MIN_DESCRIPTION_LENGTH} 字符）：${JSON.stringify(description)}`)
  }
  return { ok: true, name, description }
}

/** 读 SKILL.md 文本 → 校验后的元数据。 */
async function readSkillMeta(fs, srcPath, kind) {
  const mdPath = kind === 'dir' ? path.join(srcPath, SKILL_FILENAME) : srcPath
  const text = await readTextOrNull(fs, mdPath)
  if (text == null) return err('ESOURCE_UNRESOLVED', `技能源缺少 ${SKILL_FILENAME}：${mdPath}`)
  const parsed = parseSkillFrontmatter(text)
  if (!parsed.ok) return parsed
  return validateSkillMeta(parsed.data)
}

// ---------------------------------------------------------------------------
// 渠道解析
// ---------------------------------------------------------------------------

/**
 * 解析 npm / github / tarball 形态的 spec（只做分类与展示，原样透传给 pnpm）。
 * 支持：`github:owner/repo`、`github:owner/repo#ref`、`github:owner/repo#ref#path:sub/dir`、
 *       `https://…tgz`、`name`、`name@version`、`@scope/name@version`。
 */
export function parseSourceSpec(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return { kind: 'unknown', raw: '' }
  if (/^https?:\/\//i.test(s)) return { kind: 'url', raw: s }
  const gh = /^github:([^#\s]+)(?:#([^\s]+))?$/i.exec(s)
  if (gh) {
    let ref = gh[2] || ''
    let subdir = ''
    const at = ref.indexOf('path:')
    if (at >= 0) {
      subdir = ref.slice(at + 'path:'.length)
      ref = ref.slice(0, at).replace(/#$/, '')
    }
    return { kind: 'github', raw: s, repo: gh[1], ref, subdir }
  }
  return { kind: 'npm', raw: s, name: npmNameFromSpec(s), version: npmVersionFromSpec(s) }
}

/** `foo@1.2.3` → `foo`；`@scope/foo@1` → `@scope/foo`；github:/url/非法 → ''。 */
export function npmNameFromSpec(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s || /^github:/i.test(s) || /^https?:\/\//i.test(s) || /^file:/i.test(s) || /^link:/i.test(s)) return ''
  if (s.startsWith('@')) {
    const slash = s.indexOf('/')
    if (slash < 0) return ''
    const at = s.indexOf('@', slash)
    return at < 0 ? s : s.slice(0, at)
  }
  const at = s.indexOf('@')
  return at < 0 ? s : s.slice(0, at)
}

function npmVersionFromSpec(raw) {
  const s = String(raw == null ? '' : raw).trim()
  const name = npmNameFromSpec(s)
  if (!name || name === s) return ''
  return s.slice(name.length + 1)
}

// ---------------------------------------------------------------------------
// local 渠道
// ---------------------------------------------------------------------------

async function resolveLocalSkill(spec, deps) {
  const fs = getFs(deps)
  const raw = String(spec.path == null ? '' : spec.path).trim()
  if (!raw) return err('ESOURCE_UNRESOLVED', 'local 渠道需要 spec.path')
  const srcPath = expandHome(raw, deps)
  if (!(await pathExists(fs, srcPath))) return err('ESOURCE_UNRESOLVED', `技能源不存在：${srcPath}`)

  let isDir = false
  try {
    const st = await fs.stat(srcPath)
    isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : false
  } catch (e) {
    return err('EIO', `无法读取技能源：${msg(e)}`)
  }

  if (isDir) {
    if (!(await pathExists(fs, path.join(srcPath, SKILL_FILENAME)))) {
      return err('ESOURCE_UNRESOLVED', `目录里没有 ${SKILL_FILENAME}：${srcPath}`)
    }
    return { ok: true, kind: 'dir', srcPath, cleanup: null }
  }
  if (!/\.md$/i.test(srcPath)) {
    return err('EUNSUPPORTED', `local 技能源必须是含 ${SKILL_FILENAME} 的目录或 .md 文件：${srcPath}`)
  }
  return { ok: true, kind: 'flat', srcPath, cleanup: null }
}

// ---------------------------------------------------------------------------
// npm / github 渠道：临时目录里 pnpm add，再从 node_modules 抽出技能
// ---------------------------------------------------------------------------

async function collectPackageDirs(fs, nodeModules) {
  const out = []
  for (const name of await readdirOrEmpty(fs, nodeModules)) {
    if (!name || name.startsWith('.')) continue
    const full = path.join(nodeModules, name)
    if (name.startsWith('@')) {
      for (const sub of await readdirOrEmpty(fs, full)) {
        if (!sub || sub.startsWith('.')) continue
        out.push({ packageName: `${name}/${sub}`, dir: path.join(full, sub) })
      }
    } else {
      out.push({ packageName: name, dir: full })
    }
  }
  return out
}

/** 包内候选技能：`skills/<x>/SKILL.md` 逐个，或包根 `SKILL.md`（整包作为一个技能）。 */
async function collectPackageSkillCandidates(fs, nodeModules) {
  const candidates = []
  for (const pkg of await collectPackageDirs(fs, nodeModules)) {
    const skillsDir = path.join(pkg.dir, 'skills')
    let skillDirs = []
    try {
      const st = await fs.stat(skillsDir)
      if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
        for (const entry of await readdirOrEmpty(fs, skillsDir, { withFileTypes: true })) {
          const entryName = typeof entry === 'string' ? entry : entry && entry.name
          if (!entryName || entryName.startsWith('.')) continue
          const dir = path.join(skillsDir, entryName)
          if (await pathExists(fs, path.join(dir, SKILL_FILENAME))) {
            skillDirs.push({ kind: 'dir', srcPath: dir, label: `${pkg.packageName}/skills/${entryName}` })
          }
        }
      }
    } catch {
      skillDirs = []
    }
    if (skillDirs.length > 0) {
      candidates.push(...skillDirs)
      continue
    }
    if (await pathExists(fs, path.join(pkg.dir, SKILL_FILENAME))) {
      candidates.push({ kind: 'dir', srcPath: pkg.dir, label: pkg.packageName })
    }
  }
  return candidates
}

async function resolvePackageSkill(spec, deps) {
  const fs = getFs(deps)
  const pkgSpec = String(spec.package == null ? '' : spec.package).trim()
  if (!pkgSpec) return err('ESOURCE_UNRESOLVED', `${spec.channel} 渠道需要 spec.package`)

  const allowed = spec.channel === 'github'
    ? /^github:[a-zA-Z0-9-]+\/[\w.-]+(?:#[a-zA-Z0-9._/-]+)?$/
    : /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/
  if (!allowed.test(pkgSpec)) return err('EUNSUPPORTED', '无效的技能包来源')

  const tmpRoot = deps && deps.tmpRoot ? expandHome(deps.tmpRoot, deps) : os.tmpdir()
  let tmpDir
  try {
    await fs.mkdir(tmpRoot, { recursive: true })
    tmpDir = await fs.mkdtemp(path.join(tmpRoot, 'dsh-auto-provision-skill-'))
  } catch (e) {
    return err('EIO', `无法创建临时目录：${msg(e)}`)
  }
  const cleanup = async () => {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true })
    } catch {
      /* 临时目录清理失败不影响结果 */
    }
  }

  const runPnpm = getRunPnpm(deps)
  const timeoutMs = normalizeTimeout(deps && deps.timeoutMs)
  const args = ['add', pkgSpec, '--dir', tmpDir, '--ignore-scripts']
  let res
  try {
    res = await runPnpm(args, { cwd: tmpDir, timeoutMs, channel: spec.channel, spec: pkgSpec })
  } catch (e) {
    await cleanup()
    return err('EINSTALL_FAILED', `pnpm 调用抛错：${msg(e)}`)
  }
  if (!res || res.ok !== true) {
    const output = [res && res.stderr, res && res.stdout, res && res.reason].filter(Boolean).join('\n').trim()
    await cleanup()
    return err('EINSTALL_FAILED', `pnpm 安装 ${pkgSpec} 失败${output ? `：${tail(output)}` : ''}`, {
      args,
      code: res && res.code !== undefined ? res.code : null,
    })
  }

  const candidates = await collectPackageSkillCandidates(fs, path.join(tmpDir, 'node_modules'))
  const available = []
  for (const candidate of candidates) {
    const meta = await readSkillMeta(fs, candidate.srcPath, candidate.kind)
    if (meta.ok) available.push({ name: meta.name, label: candidate.label, ...candidate })
    else available.push({ name: path.basename(candidate.srcPath), label: candidate.label, ...candidate, invalid: meta.reason })
  }

  const wanted = spec.name == null ? '' : String(spec.name).trim()
  let selected = null
  if (wanted) {
    selected = available.find((c) => c.name === wanted || path.basename(c.dir || c.srcPath) === wanted) || null
    if (!selected) {
      await cleanup()
      return err('ESOURCE_UNRESOLVED', `包 ${pkgSpec} 里没有名为 ${wanted} 的技能`, {
        available: available.map((c) => c.name),
      })
    }
  } else if (available.length === 1) {
    selected = available[0]
  } else if (available.length === 0) {
    await cleanup()
    return err('ESOURCE_UNRESOLVED', `包 ${pkgSpec} 里没有 skills/ 或 SKILL.md，不是技能包`)
  } else {
    await cleanup()
    return err('ESOURCE_UNRESOLVED', `包 ${pkgSpec} 里有多个技能，需要 spec.name 指定`, {
      available: available.map((c) => c.name),
    })
  }

  return { ok: true, kind: selected.kind, srcPath: selected.srcPath, cleanup, label: selected.label, sourceSpec: parseSourceSpec(pkgSpec) }
}

const tail = (text, limit = 1200) => {
  const s = String(text || '').trim()
  return s.length <= limit ? s : `…${s.slice(-limit)}`
}

// ---------------------------------------------------------------------------
// 原子写盘
// ---------------------------------------------------------------------------

/**
 * 临时目录 → rename。目录式技能整体 rename；扁平 .md 先落到临时目录里的
 * `<name>.md`，再 rename 成 `<root>/<name>.md`。
 *
 * overwrite 时不删除旧技能：先 rename 成 `<tmp>.prev`（临时路径），新版本就位后
 * 再清理这个临时路径；中途失败则把它 rename 回原位置。
 */
async function writeSkillAtomically(fs, { root, name, kind, srcPath, targetPath, overwrite }) {
  const stamp = randomUUID()
  const tmpDir = path.join(root, `.tmp-${name}-${stamp}`)
  const staged = kind === 'dir' ? tmpDir : path.join(tmpDir, `${name}.md`)
  let backup = null
  let movedIn = false

  try {
    await fs.mkdir(tmpDir, { recursive: true })
    await fs.cp(srcPath, staged, {
      recursive: kind === 'dir',
      dereference: true,
      force: true,
      errorOnExist: false,
    })
    // 写盘后复验：临时路径里必须真的有 SKILL.md，否则不进 skill root。
    const stagedMd = kind === 'dir' ? path.join(tmpDir, SKILL_FILENAME) : staged
    if (!(await pathExists(fs, stagedMd))) {
      return err('EIO', `写盘复验失败：临时路径缺少 ${SKILL_FILENAME}（${stagedMd}）`)
    }
    if (overwrite) {
      backup = `${tmpDir}.prev`
      await fs.rename(targetPath, backup) // 旧版本挪到临时路径——不是删除技能
    }
    await fs.rename(staged, targetPath)
    movedIn = true
    return { ok: true }
  } catch (e) {
    if (backup && !movedIn) {
      try {
        await fs.rename(backup, targetPath) // 回滚：旧版本放回去
        backup = null
      } catch {
        /* 回滚失败则保留 .prev 临时目录，绝不主动 rm 旧技能 */
      }
    }
    return err('EIO', `技能写盘失败：${msg(e)}`, backup && !movedIn ? { keptBackup: backup } : undefined)
  } finally {
    // 只清理临时路径：新版本已就位时 .prev 才是安全的；否则保留（可能装着用户唯一的旧版本）。
    if (backup && movedIn) {
      try {
        await fs.rm(backup, { recursive: true, force: true })
      } catch {
        /* 临时目录清理失败不影响结果 */
      }
    }
    try {
      await fs.rm(tmpDir, { recursive: true, force: true })
    } catch {
      /* 同上 */
    }
  }
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

/**
 * 安装一个技能。
 * @param {object} spec
 * @param {'local'|'npm'|'github'} spec.channel
 * @param {string} [spec.path]       local 渠道：源目录或 .md 文件
 * @param {string} [spec.package]    npm/github 渠道：包名 / github:owner/repo#ref / tarball URL
 * @param {string} [spec.name]       期望的技能名（包内有多个技能时用于选择）
 * @param {string} [spec.scope]      '' = $DSH_HOME/skills（默认）；'<ws>' = <ws>/.dsh/skills
 * @param {boolean} [spec.overwrite] 目标已存在时是否覆盖
 * @returns {Promise<{ok:true, name:string, targetPath:string, mode:'copy', scope:string,
 *   skillDir:string, kind:'dir'|'flat', skipped:boolean} | {ok:false, code:string, reason:string, detail?:any}>}
 */
export async function installSkill(spec, deps = {}) {
  try {
    if (!spec || typeof spec !== 'object') throw new TypeError('installSkill(spec) 需要一个对象')
    return await installSkillInner(spec, deps)
  } catch (e) {
    return err('EIO', `技能安装意外失败：${msg(e)}`)
  }
}

async function installSkillInner(spec, deps) {
  const fs = getFs(deps)
  const channel = String(spec.channel == null ? '' : spec.channel).trim()
  if (!['local', 'npm', 'github'].includes(channel)) {
    return err('EUNSUPPORTED', `不支持的技能渠道：${channel || '(空)'}（可选 local / npm / github）`)
  }

  const scope = normalizeScope(spec.scope, deps)
  const root = skillRootFor(scope, deps)
  const source = channel === 'local' ? await resolveLocalSkill(spec, deps) : await resolvePackageSkill(spec, deps)
  if (!source.ok) return source

  try {
    const meta = await readSkillMeta(fs, source.srcPath, source.kind)
    if (!meta.ok) return meta

    const wanted = spec.name == null ? '' : String(spec.name).trim()
    if (wanted && wanted !== meta.name) {
      return err('EUNSUPPORTED', `期望的技能名 ${JSON.stringify(wanted)} 与实际 name ${JSON.stringify(meta.name)} 不一致`)
    }

    const targetPath = source.kind === 'dir' ? path.join(root, meta.name) : path.join(root, `${meta.name}.md`)
    const base = {
      name: meta.name,
      targetPath,
      mode: 'copy',
      scope,
      skillDir: source.kind === 'dir' ? targetPath : root,
      kind: source.kind,
    }

    const exists = await pathExists(fs, targetPath)
    if (exists && spec.overwrite !== true) {
      return { ok: true, ...base, skipped: true }
    }

    const written = await writeSkillAtomically(fs, {
      root,
      name: meta.name,
      kind: source.kind,
      srcPath: source.srcPath,
      targetPath,
      overwrite: exists,
    })
    if (!written.ok) return written

    return { ok: true, ...base, skipped: false }
  } finally {
    if (typeof source.cleanup === 'function') await source.cleanup()
  }
}

/**
 * 只读：列出目标根下已装技能名（目录式读 frontmatter，扁平 .md 读 frontmatter）。
 * 跳过 `.tmp-*` / `.system` 等以点开头的条目，以及没有 frontmatter 的普通 md。
 * @returns {Promise<{ok:true, names:string[], skills:string[], count:number} | {ok:false, code:string, reason:string}>}
 */
export async function listInstalledSkills(scope, deps = {}) {
  try {
    const fs = getFs(deps)
    const root = skillRootFor(scope, deps)
    const entries = await readdirOrEmpty(fs, root, { withFileTypes: true })
    const names = new Set()

    for (const entry of entries) {
      const entryName = typeof entry === 'string' ? entry : entry && entry.name
      if (!entryName || entryName.startsWith('.')) continue

      // 目录式技能：只认「目录里有 SKILL.md」。`isDirectory()` 对符号链接是 false，
      // 而别的工具用 link 模式装的技能是链接，所以这里用 stat 兜底（stat 会跟随链接）。
      const skillMd = path.join(root, entryName, SKILL_FILENAME)
      if (await pathExists(fs, skillMd)) {
        const text = await readTextOrNull(fs, skillMd)
        names.add(skillNameFrom(text, entryName))
        continue
      }
      if (!/\.md$/i.test(entryName)) continue
      const text = await readTextOrNull(fs, path.join(root, entryName))
      if (text == null) continue
      const parsed = parseSkillFrontmatter(text)
      if (!parsed.ok) continue
      const validated = validateSkillMeta(parsed.data)
      if (!validated.ok) continue
      names.add(validated.name)
    }

    const sorted = [...names].sort()
    // 契约 §4 写作 `Ok<string[]>`；这里给对象形状，同时用 skills 别名兜住数组语义。
    return { ok: true, names: sorted, skills: sorted, count: sorted.length }
  } catch (e) {
    return err('EIO', `列出已装技能失败：${msg(e)}`)
  }
}

function skillNameFrom(text, fallback) {
  if (text == null) return fallback
  const parsed = parseSkillFrontmatter(text)
  if (!parsed.ok) return fallback
  const validated = validateSkillMeta(parsed.data)
  return validated.ok ? validated.name : fallback
}

// ---------------------------------------------------------------------------
// 默认 runPnpm（deps.runPnpm 未注入时使用）
// ---------------------------------------------------------------------------

const winQuote = (value) => {
  const s = String(value)
  if (s === '') return '""'
  if (!/[\s"^&|<>()%!]/.test(s)) return s
  return `"${s.replace(/"/g, '\\"')}"`
}

/**
 * Windows 上 pnpm 是 .cmd，Node ≥ 20.12 不允许 shell:false 直接执行（EINVAL）；
 * 这里统一走 `cmd.exe /d /s /c "<line>"`，与 npm/pnpm 自己的启动方式一致。
 */
function spawnPlan(command, args) {
  if (process.platform !== 'win32') return { file: command, args }
  const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe'
  const line = [command, ...args].map(winQuote).join(' ')
  return { file: comspec, args: ['/d', '/s', '/c', line] }
}

/**
 * 默认 pnpm 执行器：永不 reject，超时/失败都折成 {ok:false}。
 * @param {string[]} args
 * @param {{cwd?:string, timeoutMs?:number, env?:object}} [opts]
 * @returns {Promise<{ok:true, code:0, stdout:string, stderr:string} |
 *   {ok:false, code:any, signal?:any, timedOut:boolean, stdout:string, stderr:string, reason:string}>}
 */
export async function defaultRunPnpm(args, opts = {}) {
  const timeoutMs = normalizeTimeout(opts && opts.timeoutMs)
  if (!Array.isArray(args) || args.some(s => typeof s !== 'string' || /[\r\n\0"^&|<>%!]/.test(s))) {
    return { ok: false, reason: '不支持的 pnpm 参数', code: 'EINVALID' }
  }
  const plan = spawnPlan('pnpm', args)
  const env = { ...process.env, ...((opts && opts.env) || {}), CI: 'true', NO_COLOR: '1' }
  return await new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      execFile(
        plan.file,
        plan.args,
        {
          cwd: opts && opts.cwd ? String(opts.cwd) : process.cwd(),
          env,
          timeout: timeoutMs,
          killSignal: 'SIGTERM',
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const out = String(stdout || '')
          const errOut = String(stderr || '')
          if (error) {
            const timedOut = error.killed === true || error.code === 'ETIMEDOUT' || error.signal === 'SIGTERM'
            done({
              ok: false,
              code: error.code === undefined ? null : error.code,
              signal: error.signal || null,
              timedOut,
              stdout: out,
              stderr: errOut,
              reason: timedOut ? `pnpm 超时（${timeoutMs}ms）` : String(error.message || error.code || 'pnpm 执行失败'),
            })
            return
          }
          done({ ok: true, code: 0, stdout: out, stderr: errOut })
        },
      )
    } catch (e) {
      done({ ok: false, code: null, timedOut: false, stdout: '', stderr: '', reason: `无法启动 pnpm：${msg(e)}` })
    }
  })
}
