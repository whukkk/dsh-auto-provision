/**
 * Configuration loading for dsh-auto-provision.
 *
 * Effective config = shipped defaults (default-config.json) deep-merged with
 * `<DSH_HOME>/auto-provision/config.json`, which is itself deep-merged with
 * whatever the profile patch layer passes as the plugin's `config` block.
 *
 * Precedence, lowest to highest:
 *   default-config.json  <  <DSH_HOME>/auto-provision/config.json  <  cordis config
 *
 * Placeholders in catalog paths are expanded here, once, so every consumer
 * downstream sees concrete absolute paths:
 *   {{DSH_HOME}}             -> $DSH_HOME (default ~/.dsh)
 *   {{AGENTS_HOME}}          -> ~/.agents
 *   {{DSH_BUNDLED_SKILL_DIR}}-> the host's bundled skill directory, when known
 *   ~                        -> the user's home directory
 *
 * @module dsh-auto-provision/config
 */

import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = resolve(HERE, '..')
export const DEFAULT_CONFIG_FILE = join(PACKAGE_ROOT, 'default-config.json')

/** Resolve the DSH home directory the same way the host does. */
export function resolveDshHome(explicit) {
  const raw = explicit ?? process.env.DSH_HOME ?? ''
  const trimmed = String(raw).trim()
  if (trimmed === '') return join(homedir(), '.dsh')
  return expandHome(trimmed)
}

/** Resolve the agents home (`~/.agents`), which other agents on the machine share. */
export function resolveAgentsHome(explicit) {
  const raw = explicit ?? process.env.AGENTS_HOME ?? ''
  const trimmed = String(raw).trim()
  if (trimmed === '') return join(homedir(), '.agents')
  return expandHome(trimmed)
}

/** `~` and `~/x` -> absolute under the user's home; everything else unchanged. */
export function expandHome(p) {
  const s = String(p ?? '')
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
  return s
}

/** Where the plugin keeps its own durable state. */
export function configDir(dshHome) {
  return join(resolveDshHome(dshHome), 'auto-provision')
}

/** The user-editable config file. */
export function configPath(dshHome) {
  return join(configDir(dshHome), 'config.json')
}

/**
 * Expand `{{...}}` placeholders and `~` in a path-like string.
 *
 * A placeholder whose value is unknown is left VERBATIM rather than replaced
 * with an empty string: `{{X}}/office` must not silently become `/office`,
 * which looks like a valid path and would fail much later with a confusing
 * "directory not found". Callers can then spot the unresolved marker.
 */
export function expandPlaceholders(value, ctx = {}) {
  if (typeof value !== 'string' || value === '') return value
  const dshHome = ctx.dshHome ?? resolveDshHome()
  const agentsHome = ctx.agentsHome ?? resolveAgentsHome()
  const bundled = ctx.bundledSkillDir ?? process.env.DSH_BUNDLED_SKILL_DIR ?? ''
  const out = value
    .replaceAll('{{DSH_HOME}}', dshHome)
    .replaceAll('{{AGENTS_HOME}}', agentsHome)
    .replaceAll('{{DSH_BUNDLED_SKILL_DIR}}', bundled || '{{DSH_BUNDLED_SKILL_DIR}}')
  return expandHome(out)
}

/** Plain-object check that excludes arrays and null. */
function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Deep-merge `override` onto `base` without mutating either.
 *
 * Arrays REPLACE rather than concatenate: a user who redefines `rules` means
 * their list, not their list appended to ours. Objects merge key by key.
 */
export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override
  }
  const out = { ...base }
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined || ['__proto__', 'constructor', 'prototype'].includes(k)) continue
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v
  }
  return out
}

/** Read and parse a JSON file; `undefined` when it is missing or unparseable. */
export async function readJsonFile(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Write JSON atomically (temp file + rename). */
export async function writeJsonFile(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${randomUUID()}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  const { rename } = await import('node:fs/promises')
  await rename(tmp, path)
}

/**
 * Normalize a raw config into the shape the rest of the plugin relies on.
 * Every field is defensively defaulted: this file is hand-edited by users, so
 * a missing or mistyped key must degrade to a sane default, never throw.
 */
export function normalizeConfig(raw, ctx = {}) {
  const c = isPlainObject(raw) ? raw : {}
  const num = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d)
  const bool = (v, d) => (typeof v === 'boolean' ? v : d)

  const rules = (Array.isArray(c.rules) ? c.rules : [])
    .filter((r) => isPlainObject(r) && typeof r.id === 'string' && r.id !== '')
    .map((r) => {
      const when = isPlainObject(r.when) ? r.when : {}
      const caps = (Array.isArray(r.capabilities) ? r.capabilities : [])
        .filter((x) => isPlainObject(x) && typeof x.id === 'string' && x.id !== '')
        .map((x) => ({
          id: x.id,
          kind: x.kind === 'plugin' ? 'plugin' : 'skill',
          lifetime: x.lifetime === 'persistent' || x.lifetime === 'ephemeral'
            ? x.lifetime
            : (x.kind === 'plugin' ? 'ephemeral' : 'persistent'),
        }))
      return {
        id: r.id,
        description: typeof r.description === 'string' ? r.description : '',
        when: {
          anyKeywords: strArray(when.anyKeywords),
          anyPatterns: strArray(when.anyPatterns),
          workspaceGlobs: strArray(when.workspaceGlobs),
          neverKeywords: strArray(when.neverKeywords),
        },
        minScore: num(r.minScore, 1),
        capabilities: caps,
      }
    })

  const catalogRaw = isPlainObject(c.catalog) ? c.catalog : {}
  const catalog = {}
  for (const [id, entry] of Object.entries(catalogRaw)) {
    if (!isPlainObject(entry)) continue
    const kind = entry.kind === 'plugin' ? 'plugin' : 'skill'
    const channel = ['local', 'npm', 'github'].includes(entry.channel) ? entry.channel : 'local'
    catalog[id] = {
      id,
      kind,
      channel,
      ...(typeof entry.path === 'string' ? { path: expandPlaceholders(entry.path, ctx) } : {}),
      ...(typeof entry.package === 'string' ? { package: entry.package } : {}),
      ...(typeof entry.packageName === 'string' ? { packageName: entry.packageName } : {}),
      ...(typeof entry.rowId === 'string' ? { rowId: entry.rowId } : {}),
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      ...(isPlainObject(entry.config) ? { config: entry.config } : {}),
    }
  }

  return {
    version: num(c.version, 1),
    discovery: {
      enabled: bool(c.discovery?.enabled, true),
      timeoutMs: Math.min(30000, Math.max(500, num(c.discovery?.timeoutMs, 6000))),
      trustedSkills: isPlainObject(c.discovery?.trustedSkills) ? c.discovery.trustedSkills : {},
      trustedPlugins: isPlainObject(c.discovery?.trustedPlugins) ? c.discovery.trustedPlugins : {},
    },
    enabled: bool(c.enabled, true),
    skillAfterTask: c.skillAfterTask === 'delete' ? 'delete' : 'keep',
    pluginAfterTask: ['keep', 'disable', 'uninstall'].includes(c.pluginAfterTask) ? c.pluginAfterTask : 'disable',
    graceMs: Math.min(86400000, num(c.graceMs, 5000)),
    autoAcquire: bool(c.autoAcquire, true),
    announce: bool(c.announce, true),
    skillScope: typeof c.skillScope === 'string' ? expandPlaceholders(c.skillScope, ctx) : '',
    maxAcquirePerTurn: Math.min(32, Math.floor(num(c.maxAcquirePerTurn, 4))),
    // Where the profile's patch layer lives. Kept as a plain passthrough: the
    // plugin resolves it lazily and an explicit value must survive normalization.
    ...(typeof c.profileDir === 'string' && c.profileDir !== ''
      ? { profileDir: expandPlaceholders(c.profileDir, ctx) }
      : {}),
    rules,
    catalog,
  }
}

function strArray(v) {
  return (Array.isArray(v) ? v : [])
    .filter((x) => typeof x === 'string' && x.trim() !== '')
    .map((x) => x.trim())
}

/**
 * Load the effective configuration.
 *
 * Never throws on a corrupt user file — a broken config must not take the
 * host down, so we log-worthy `warnings` come back alongside the config.
 */
export async function loadConfig({ profileConfig, dshHome, agentsHome, bundledSkillDir, fs } = {}) {
  const warnings = []
  const ctx = { dshHome: resolveDshHome(dshHome), agentsHome: resolveAgentsHome(agentsHome), bundledSkillDir }

  let defaults = {}
  try {
    defaults = (await readJsonFile(DEFAULT_CONFIG_FILE)) ?? {}
  } catch (e) {
    warnings.push(`无法读取内置默认配置：${e?.message ?? e}`)
  }
  if (!defaults || Object.keys(defaults).length === 0) {
    warnings.push('内置默认配置为空，仅使用用户配置')
  }

  const userPath = configPath(ctx.dshHome)
  const user = await readSettings(userPath)
  if (!user) warnings.push('配置无法读取或不是 JSON 对象，已暂停自动安装')
  const merged = deepMerge(deepMerge(defaults, user), profileConfig ?? {})
  const config = normalizeConfig(merged, ctx)
  if (!user) config.enabled = false
  return { ok: true, config, warnings, paths: { userConfigPath: userPath, dshHome: ctx.dshHome } }
}

async function readSettings(path) {
  try {
    const data = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
    return isPlainObject(data) ? data : null
  } catch (error) {
    return error.code === 'ENOENT' ? {} : null
  }
}

let settingsQueue = Promise.resolve()
export function saveUserConfig(patch, { dshHome } = {}) {
  const path = configPath(dshHome)
  settingsQueue = settingsQueue.then(async () => {
    const existing = await readSettings(path)
    if (!existing) return { ok: false, code: 'ECONFIG', reason: '请先修复已有配置，未覆盖原文件' }
    const next = deepMerge(existing, patch ?? {})
    await writeJsonFile(path, next)
    return { ok: true, path }
  }).catch(() => ({ ok: false, code: 'EIO', reason: '保存设置失败' }))
  return settingsQueue
}

/** True when `p` looks like an absolute path (after placeholder expansion). */
export function isAbsolutePath(p) {
  return typeof p === 'string' && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p))
}
