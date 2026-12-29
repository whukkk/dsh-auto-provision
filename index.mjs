/** Task-scoped skill and plugin provisioning for DeepSeek Harness. */

import { join, resolve } from 'node:path'
import { mkdir, readFile, readdir, appendFile, stat } from 'node:fs/promises'

import {
  loadConfig,
  saveUserConfig,
  resolveDshHome,
  resolveAgentsHome,
  configDir,
} from './lib/config.js'
import { compileRules, matchTask } from './lib/rules.js'
import { createLifecycle } from './lib/lifecycle.js'
import { prepareBundle, packageIdentity } from './lib/bundles.js'
import { createResources, temporarySkill } from './lib/resources.js'
import { discover, installGitHubSkill, validQuery } from './lib/discovery.js'
import { installSkill, skillRootFor, SKILL_NAME_RE } from './lib/install-skill.js'
import { buildTools } from './lib/tools.js'

export const name = 'auto-provision'
export const inject = ['tools']

const LOG_PREFIX = '[auto-provision]'

/** Append one line to the plugin's own log; never throws. */
async function appendLog(dshHome, line) {
  try {
    await mkdir(configDir(dshHome), { recursive: true })
    await appendFile(join(configDir(dshHome), 'log.ndjson'), `${JSON.stringify({ t: new Date().toISOString(), line })}\n`, 'utf8')
  } catch {
    /* logging must never break provisioning */
  }
}

/**
 * Find the profile directory that owns the running host.
 *
 * The host does not hand this to plugins, so it is derived: explicit
 * `profileDir` config wins; then `DSH_PROFILE_DIR` / `DSH_PROFILE`; and
 * finally the single profile under `<DSH_HOME>/profiles` that has a
 * `cordis.patch.yml`. Several candidates are reported, never guessed.
 */
async function resolveProfileDir(config, dshHome) {
  if (typeof config.profileDir === 'string' && config.profileDir !== '') {
    return { ok: true, dir: resolve(config.profileDir), via: 'config' }
  }
  const envDir = process.env.DSH_PROFILE_DIR
  if (typeof envDir === 'string' && envDir !== '') {
    return { ok: true, dir: resolve(envDir), via: 'env:DSH_PROFILE_DIR' }
  }
  const envName = process.env.DSH_PROFILE
  if (typeof envName === 'string' && envName !== '') {
    return { ok: true, dir: join(dshHome, 'profiles', envName), via: 'env:DSH_PROFILE' }
  }
  const profilesRoot = join(dshHome, 'profiles')
  let entries
  try {
    entries = await readdir(profilesRoot, { withFileTypes: true })
  } catch {
    return { ok: false, code: 'ENOPROFILE', reason: `没有找到 profile 目录：${profilesRoot}` }
  }
  const candidates = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const dir = join(profilesRoot, e.name)
    try {
      await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      candidates.push({ name: e.name, dir })
    } catch {
      /* no patch file -> not a composed profile */
    }
  }
  if (candidates.length === 1) return { ok: true, dir: candidates[0].dir, via: 'discovered' }
  if (candidates.length === 0) {
    return { ok: false, code: 'ENOPROFILE', reason: `在 ${profilesRoot} 下没有找到带 cordis.patch.yml 的 profile` }
  }
  return {
    ok: false,
    code: 'EAMBIGUOUS',
    reason: `找到多个 profile，无法确定写哪一个：${candidates.map((c) => c.name).join(', ')}。请在插件配置里设置 profileDir。`,
    candidates: candidates.map((c) => c.dir),
  }
}

/** Plugin entry. */
export function apply(ctx, rawConfig = {}) {
  const service = key => ctx.get?.(key)
  const resources = createResources()
  const automaticReports = new Map()
  const disposers = []
  let disposed = false

  const dshHome = resolveDshHome(rawConfig.dshHome ?? process.env.DSH_HOME)
  const agentsHome = resolveAgentsHome(rawConfig.agentsHome)
  const log = (line) => {
    try {
      ctx.logger?.info?.(`${LOG_PREFIX} ${line}`)
    } catch {
      /* logger may be absent under test */
    }
    void appendLog(dshHome, line)
  }

  // Effective config is re-read on demand so `provision_config` applies to the
  // next turn without a restart. Warnings are only logged once per file state.
  let cachedConfig = null
  let lastWarningKey = ''
  async function getConfig() {
    const loaded = await loadConfig({
      profileConfig: rawConfig,
      dshHome,
      agentsHome,
      bundledSkillDir: rawConfig.bundledSkillDir ?? process.env.DSH_BUNDLED_SKILL_DIR,
    })
    cachedConfig = loaded.config
    const key = loaded.warnings.join('|')
    if (key !== '' && key !== lastWarningKey) {
      lastWarningKey = key
      for (const w of loaded.warnings) log(`config warning: ${w}`)
    }
    return cachedConfig
  }

  async function saveConfig(patch) {
    const saved = await saveUserConfig(patch, { dshHome })
    if (!saved.ok) return saved
    cachedConfig = null
    log('settings changed: ' + Object.keys(patch).join(', '))
    return { ok: saved.ok, path: saved.path }
  }

  // -------------------------------------------------------------------------
  // Capability resolution: catalog entry + rule-level kind/lifetime
  // -------------------------------------------------------------------------

  const network = () => ({ dshHome, pluginMarket: service('pluginMarket') })

  async function resolveCapability(config, id, kind) {
    const entry = Object.hasOwn(config.catalog, id) ? config.catalog[id] : null
    kind = entry?.kind ?? kind ?? config.rules.flatMap(r => r.capabilities).find(c => c.id === id)?.kind ??
      (id.startsWith('dsh-') ? 'plugin' : 'skill')
    if (kind === 'skill' && SKILL_NAME_RE.test(id)) {
      const root = skillRootFor(config.skillScope, { dshHome })
      for (const path of [join(root, id, 'SKILL.md'), join(root, id + '.md')]) {
        if (await stat(path).then(s => s.isFile(), () => false)) return { kind, id, existing: path }
      }
    }
    if (entry && (entry.channel !== 'local' || await stat(entry.path ?? '').then(() => true, () => false))) {
      return { ...entry, rowId: entry.rowId ?? id }
    }
    if (!validQuery.test(id)) return { ok: false, code: 'EINVALID', reason: '无效能力名' }
    const result = await discover(id, kind, config, network())
    if (!result.ok) return result
    if (result.warnings.length) log('search ' + id + ' ' + result.warnings.join(', '))
    return result.selected ?? { ok: false, code: 'EUNTRUSTED', reason: '没有匹配已信任来源的候选，请使用 provision_search 查看', detail: result }
  }

  // -------------------------------------------------------------------------
  // Multiple registration paths (events and tools) collect their
  // disposers here, so the teardown is declared once, for all of them.
  const push = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer)
  }

  // Provisioner facade — what the tools and the lifecycle both call.
  // -------------------------------------------------------------------------

  const provisioner = {
    async search(query, kind) {
      return discover(query, kind, await getConfig(), network())
    },

    async acquire(sessionId, capabilityId, { kind } = {}) {
      const config = await getConfig()
      if (!config.enabled) return { ok: false, code: 'EDISABLED' }
      const cap = await resolveCapability(config, capabilityId, kind)
      if (cap.ok === false) return cap
      if (cap.kind === 'skill') {
        const root = skillRootFor(config.skillScope, { dshHome })
        return resources.acquire(sessionId, capabilityId, join(root, capabilityId), async () => {
          if (cap.existing) return { ok: true, kind: 'skill', path: cap.existing, skipped: true, lifetime: 'persistent' }
          const installed = cap.commit ? await installGitHubSkill(cap, config, network()) : await installSkill({
            scope: config.skillScope,
            channel: cap.channel,
            path: cap.path,
            package: cap.package,
            name: capabilityId,
            overwrite: false,
          }, { dshHome })
          if (!installed.ok) return installed
          const cleanup = config.skillAfterTask === 'delete' ? await temporarySkill(root, installed) : undefined
          return {
            ok: true, kind: 'skill', cleanup, path: installed.targetPath,
            lifetime: cleanup ? 'ephemeral' : 'persistent', skipped: installed.skipped,
          }
        })
      }

      const manager = service('pluginManager')
      const profile = manager ? null : await lastProfile()
      const key = 'plugin:' + (packageIdentity(cap) ?? capabilityId)
      return resources.acquire(sessionId, capabilityId, key,
        () => prepareBundle(manager, cap, config.pluginAfterTask, profile))
    },

    /** Snapshot of live leases — read-only. */
    snapshot(sessionId) {
      return { ...lifecycle.snapshot(sessionId), lastAutomatic: automaticReports.get(sessionId) ?? [] }
    },
  }

  async function lastProfile() {
    const dir = service('profileContext')?.dir
    return dir ? { ok: true, dir } : resolveProfileDir(cachedConfig ?? {}, dshHome)
  }

  // -------------------------------------------------------------------------
  // Lifecycle: turn/end -> grace -> release
  // -------------------------------------------------------------------------

  const lifecycle = createLifecycle({
    // Called only when the capability is not already leased for this session.
    // The lease does not exist yet, so the context carries the session id.
    onAcquire(capability, context) {
      return provisioner.acquire(context.sessionId, capability.id, { kind: capability.kind })
    },

    async onRelease(lease, reason) {
      const id = lease.capability.id
      const result = await resources.release(lease.sessionId, id)
      if (cachedConfig?.announce || !result.ok) log(`release ${id} -> ${result.code ?? result.action ?? result.skipped ?? 'ok'}`)
      return result
    },

    // Lazy so a runtime `graceMs` change applies to the very next turn.
    graceMs: () => cachedConfig?.graceMs ?? 5000,
  })

  // -------------------------------------------------------------------------
  // Host event wiring
  // -------------------------------------------------------------------------

  function wire(target) {
    if (typeof target?.on !== 'function') return

    // Per-turn lifecycle, driven by the session event feed.
    try {
      push(
        target.on('session/event', (session, event) => {
          if (disposed || !event) return
          const id = session?.id ?? session?.sessionId
          if (!id) return
          if (event.type === 'turn/start') {
            lifecycle.noteTurnStarted(id)
          } else if (event.type === 'turn/end') {
            const kind = event.data?.reason?.kind
            log(`turn/end session=${id} turn=${event.data?.turn} reason=${kind ?? 'unknown'}`)
            // DSH records seven terminal reasons: completed, aborted, blocked,
            // error, max-tokens, interrupted, forked. Only `completed` means
            // the task actually finished. Every other kind is a turn that was
            // cut short — usually retried at once, or continued by a steering
            // message — so tearing the capability down would leave the retry
            // without the tool it was using. Those turns keep the lease; the
            // next completed turn (or session disposal) releases it.
            if (kind === 'completed') lifecycle.noteTurnEnded(id, { reason: 'turn-completed' })
          }
        }),
      )
    } catch (e) {
      log(`wiring session/event failed: ${e?.message ?? e}`)
    }

    // Session disposal drops every lease immediately — nothing will use them.
    try {
      push(
        target.on('session/disposed', (session) => {
          const id = session?.id
          if (!id) return
          automaticReports.delete(id)
          void lifecycle.releaseAll(id, 'session-disposed')
        }),
      )
    } catch {
      /* older hosts may not declare this event */
    }

    // Auto-acquire straight from the user's message, before the model runs.
    // This is what makes the feature feel automatic instead of "the model
    // remembered to call a tool".
    try {
      const d = target.on('agent/pre-step', async ({ agent, messages }, next) => {
        const decision = await next()
        if (disposed || decision?.kind === 'reject') return decision
        const text = lastUserText(messages)
        if (!text) return decision
        const config = await getConfig()
        if (!config.enabled || !config.autoAcquire) return decision
        const compiled = compileRules(config)
        if (!compiled.ok) {
          log(`rules invalid, auto-acquire skipped: ${compiled.reason}`)
          return decision
        }
        const matched = matchTask(compiled.rules, text, { workspace: agent?.session?.meta?.cwd })
        if (matched.matches.length === 0) return decision
        const sessionId = agent?.session?.id ?? agent?.id ?? 'default'
        const report = []
        automaticReports.set(sessionId, report)
        let budget = config.maxAcquirePerTurn
        for (const hit of matched.matches) {
          if (budget <= 0) break
          // `matchTask` reports the matched capability as the rule's object;
          // the lifecycle keys leases by the bare id string.
          const id = typeof hit.capability === 'string' ? hit.capability : hit.capability?.id
          if (typeof id !== 'string' || id === '') continue
          budget -= 1
          const r = await lifecycle.acquire(sessionId, { id, kind: hit.capability.kind }, `rule:${hit.ruleId}`)
          report.push({ id, ok: r.ok, code: r.code, needsRestart: r.needsRestart,
            skipped: r.skipped, installedNow: r.installedNow, shared: r.shared })
          if (config.announce || !r.ok) log(`auto-acquire ${id} ${r.code ?? (r.needsRestart ? 'needs-restart' : 'ok')}`)
        }
        return decision
      })
      push(d)
    } catch (e) {
      log(`wiring agent/pre-step failed: ${e?.message ?? e}`)
    }
  }

  wire(ctx)

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  for (const def of buildTools({ getConfig, saveConfig, provisioner, lifecycle, log })) {
    try {
      push(ctx.tools.register(toTextTool(def)))
    } catch (e) {
      log(`registering tool ${def.name} failed: ${e?.message ?? e}`)
    }
  }

  log(`mounted (dshHome=${dshHome})`)

  return () => {
    disposed = true
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* already disposed */
      }
    }
    disposers.length = 0
    return lifecycle.dispose()
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Pull the newest user-authored text out of a pre-step message batch. */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || (m.source ? m.source.kind !== 'user' : m.role !== 'user')) continue
    const { content } = m
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
        .map((p) => p.text ?? '')
        .join('\n')
    }
  }
  return ''
}

/** Adapt one of our plain tool definitions to the host's defineTool contract. */
function toTextTool(def) {
  return {
    ...def,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    presentCall: (a) => ({
      card: 'generic',
      kind: 'other',
      title: def.name.replace(/_/g, ' '),
      rawInput: a,
    }),
  }
}
