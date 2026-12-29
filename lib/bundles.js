import { join } from 'node:path'
import { readPatchState, enableRow, disableRow, isProtectedRow } from './patch-layer.js'
import { isPluginInstalled } from './install-plugin.js'
import { npmNameFromSpec } from './install-skill.js'

const fail = (code, reason) => ({ ok: false, code, reason })
export const npmName = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
export const repoName = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_][a-zA-Z0-9._-]*$/

export function packageIdentity(cap) {
  const spec = cap.package
  if (typeof spec !== 'string' || spec.length > 300) return
  const git = /^github:([^#]+)(?:#[a-zA-Z0-9._/-]+)?$/.exec(spec)
  if (git) {
    if (!repoName.test(git[1])) return
    return cap.packageName ?? git[1].split('/')[1].toLowerCase()
  }
  const name = npmNameFromSpec(spec)
  if (!npmName.test(name) || !/^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/.test(spec.slice(name.length))) return
  return name
}

function result(change) {
  if (!['applied', 'restart-required'].includes(change?.application)) {
    return fail('EMANAGER', change?.error?.code ?? change?.application ?? 'invalid host response')
  }
  return { ok: true, needsRestart: change.application === 'restart-required' }
}

export async function prepareBundle(manager, cap, policy, profile) {
  const name = packageIdentity(cap)
  if (!name || !npmName.test(name)) return fail('EINVALID', '无效插件来源或包名')
  if (isProtectedRow(cap.rowId, name) || ['dsh-auto-provision', 'dshmarket'].includes(name) ||
      name.startsWith('@deepseek-ai/')) return fail('EPATCH_PROTECTED', '拒绝操作宿主或管理插件')
  if (!manager) return legacyToggle(profile, cap, name, policy)
  const lookup = async () => (await manager.listBundles()).find(x => x.name === name)
  const previous = await lookup()
  if (previous?.error || previous?.readOnlyReason || previous?.availability === 'installation') {
    return fail('EPROTECTED', '该插件由宿主管理、不可用或只读')
  }
  const base = { ok: true, kind: 'plugin', packageName: name, lifetime: 'persistent', needsRestart: false }
  if (previous?.enabled) return { ...base, skipped: true }
  const fresh = !previous?.installed
  const change = fresh
    ? await manager.installBundle(cap.package, { enabled: true, saveExact: true })
    : await manager.setBundleEnabled(name, true)
  const status = result(change)
  if (!status.ok) return status
  if (fresh && change.bundle !== name) return fail('EIDENTITY', '安装后的包名不符，拒绝自动卸载，请检查插件列表')
  const installed = await lookup()
  if (!installed?.installed || !installed.enabled) return fail('EMANAGER', '无法确认安装状态')
  const { version, source } = installed
  const owned = fresh && change.changed === true && change.bundle === name && !!version
  const action = policy === 'uninstall' && !owned ? 'disable' : policy
  async function cleanup() {
    const current = await lookup()
    if (!current?.installed || current.version !== version || current.source !== source ||
        current.readOnlyReason || current.error || current.availability === 'installation') {
      return { ok: true, skipped: 'changed' }
    }
    if (action === 'uninstall' && !current.removable) return fail('EPROTECTED', '宿主不允许卸载')
    const response = action === 'uninstall'
      ? await manager.removeBundle(name)
      : await manager.setBundleEnabled(name, false)
    return { ...result(response), action }
  }
  return { ...base, ...status, installedNow: fresh, version, action,
    lifetime: action === 'keep' ? 'persistent' : 'ephemeral',
    cleanup: action === 'keep' ? undefined : cleanup }
}

// Fallback for older hosts: never install a bundle by guessing its row id.
async function legacyToggle(profile, cap, name, policy) {
  if (!profile?.ok) return profile ?? fail('ENOPROFILE', '缺少 profile')
  const patchPath = join(profile.dir, 'cordis.patch.yml')
  const state = await readPatchState(patchPath)
  if (!state.ok) return state
  const row = state.rows.find(r => r.id === cap.rowId)
  if (row?.packageName !== name || !(await isPluginInstalled(profile.dir, name))) {
    return fail('EUNSUPPORTED', '新装插件需要 DSH pluginManager，当前宿主仅支持切换已知插件行')
  }
  const base = { ok: true, kind: 'plugin', packageName: name, rowId: row.id, patchPath }
  if (!row.disabled) return { ...base, skipped: true }
  const enabled = await enableRow(patchPath, row.id, { force: true, packageName: name })
  if (!enabled.ok) return enabled
  return { ...base, cleanup: policy === 'keep' ? undefined : () => disableRow(patchPath, row.id, { packageName: name }) }
}
