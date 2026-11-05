/**
 * dsh-auto-provision — host half.
 *
 * Task-scoped capability provisioning for DeepSeek Harness.
 *
 * The contract this plugin implements:
 *
 *   - SKILLS PERSIST. A skill acquired for a task is copied into the shared
 *     skill library and stays there forever. DSH re-discovers the skill
 *     directory on the same turn the copy lands, so the very next model call
 *     already sees it — no restart, no new session. The library grows as you
 *     work, which is the point.
 *
 *   - PLUGINS ARE LEASED. A plugin acquired for a task is switched off again
 *     when the task ends, so a one-off capability does not keep loading
 *     forever. "Switched off" means a `disabled: true` row in the profile's
 *     patch layer — never an uninstall, never a bundle-list edit. The package
 *     stays on disk so re-enabling is instant.
 *
 * How "task end" is detected: the `session/event` feed. `turn/start` cancels
 * a pending release; `turn/end` with `reason.kind === 'completed'` starts a
 * grace timer. If the user keeps talking inside that window the lease is kept.
 *
 * @module dsh-auto-provision
 */

import { join, resolve } from 'node:path'
import { mkdir, readFile, readdir, appendFile, rm, rename, writeFile } from 'node:fs/promises'

import {
  loadConfig,
  saveUserConfig,
  resolveDshHome,
  resolveAgentsHome,
  configDir,
  configPath,
} from './lib/config.js'
import { compileRules, matchTask } from './lib/rules.js'
import { createLifecycle } from './lib/lifecycle.js'
import { readPatchState, disableRow, enableRow } from './lib/patch-layer.js'
import { installSkill } from './lib/install-skill.js'
import { installPlugin } from './lib/install-plugin.js'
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
    if (patch && patch.reset === true) {
      try {
        await rm(configPath(dshHome), { force: true })
      } catch {
        /* already gone */
      }
      cachedConfig = null
      lastWarningKey = ''
      log('config reset to shipped defaults')
      return { reset: true, path: configPath(dshHome) }
    }
    const saved = await saveUserConfig(patch, { dshHome })
    cachedConfig = null
    log(`config updated: ${JSON.stringify(patch)}`)
    return saved
  }

  // -------------------------------------------------------------------------
  // Capability resolution: catalog entry + rule-level kind/lifetime
  // -------------------------------------------------------------------------

  function capabilityDef(config, id) {
    const entry = config.catalog[id]
    if (entry === undefined) return undefined
    let ruleCap
    for (const rule of config.rules) {
      const found = rule.capabilities.find((c) => c.id === id)
      if (found !== undefined) {
        ruleCap = found
        break
      }
    }
    const kind = ruleCap?.kind ?? entry.kind ?? 'skill'
    return {
      ...entry,
      kind,
      // Skills always persist — accumulating the library is the whole point.
      // A plugin defaults to ephemeral, so a one-off need does not stick.
      lifetime: kind === 'skill' ? 'persistent' : (ruleCap?.lifetime ?? 'ephemeral'),
      rowId: entry.rowId ?? id,
    }
  }

  // -------------------------------------------------------------------------
  // Multiple registration paths (events, tools, HTTP routes) collect their
  // disposers here, so the teardown is declared once, for all of them.
  const push = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer)
  }

  // Provisioner facade — what the tools and the lifecycle both call.
  // -------------------------------------------------------------------------

  const provisioner = {
    /**
     * Install one skill into the persistent library. Never removes anything.
     *
     * `dshHome` is passed explicitly: the installer defaults to the real
     * `$DSH_HOME`, and a profile configured with a different home (tests, or
     * a side-by-side install) must not write into the user's live library.
     */
    async installSkill(spec) {
      const config = await getConfig()
      const scope = spec.scope ?? config.skillScope
      return installSkill({ ...spec, scope }, { dshHome })
    },

    /** Install (and insert) one plugin into the profile. */
    async installPlugin(spec) {
      const profile = await lastProfile()
      if (!profile.ok) return profile
      return installPlugin({ ...spec, profileDir: profile.dir }, { dshHome })
    },

    /**
     * Acquire one capability for a session.
     *
     * Skills: install into the persistent library if missing. There is no
     * release path for a skill — that is the feature.
     * Plugins: install if missing, then ensure the patch row is ENABLED so the
     * lease has something to switch off at task end.
     */
    async acquire(sessionId, capabilityId, { why = '' } = {}) {
      const config = await getConfig()
      const cap = capabilityDef(config, capabilityId)
      if (cap === undefined) {
        return { ok: false, code: 'ENOTFOUND', reason: `catalog 里没有 ${capabilityId}` }
      }

      if (cap.kind === 'skill') {
        const installed = await provisioner.installSkill({
          channel: cap.channel,
          path: cap.channel === 'local' ? cap.path : undefined,
          package: cap.channel === 'local' ? undefined : cap.package,
          name: capabilityId,
          overwrite: false,
        })
        if (!installed.ok) return installed
        return {
          ok: true,
          kind: 'skill',
          id: capabilityId,
          lifetime: 'persistent',
          path: installed.targetPath,
          skipped: installed.skipped === true,
        }
      }

      const profile = await lastProfile()
      if (!profile.ok) return profile
      const patchPath = join(profile.dir, 'cordis.patch.yml')

      const plug = await installPlugin({
        channel: cap.channel === 'local' ? 'npm' : cap.channel,
        package: cap.package,
        rowId: cap.rowId,
        profileDir: profile.dir,
        config: cap.config,
      })
      if (!plug.ok) return plug

      const enabled = await enableRow(patchPath, cap.rowId, {
        packageName: cap.package,
        // A bundled row can ship `disabled: true` on purpose. Acquiring the
        // capability is an explicit request to have it, so force the row on
        // rather than leaving it dark because a lower layer said "off".
        force: true,
      })
      if (!enabled.ok) return enabled

      return {
        ok: true,
        kind: 'plugin',
        id: capabilityId,
        rowId: cap.rowId,
        lifetime: cap.lifetime,
        needsRestart: plug.needsRestart === true,
        patchPath,
      }
    },

    /** Snapshot of live leases — read-only. */
    snapshot(sessionId) {
      return lifecycle.snapshot(sessionId)
    },

    /** Release a session's leases now (manual release / session disposal). */
    async releaseSession(sessionId, reason = 'manual') {
      return lifecycle.releaseAll(sessionId, reason)
    },
  }

  async function lastProfile() {
    return resolveProfileDir(cachedConfig ?? {}, dshHome)
  }

  // -------------------------------------------------------------------------
  // Lifecycle: turn/end -> grace -> release
  // -------------------------------------------------------------------------

  const lifecycle = createLifecycle({
    // Called only when the capability is not already leased for this session.
    // The lease does not exist yet, so the context carries the session id.
    onAcquire(capability, context) {
      return provisioner.acquire(context.sessionId, capability.id, { why: context.why })
    },

    async onRelease(lease, reason) {
      const config = await getConfig()
      const cap = capabilityDef(config, lease.capability.id)
      if (cap === undefined) return { ok: true, skipped: 'unknown-capability' }
      if (cap.kind === 'skill') {
        // Skills persist by design: never touch the library on release.
        log(`release skipped for skill ${cap.id} (skills are permanent)`)
        return { ok: true, skipped: 'skill-persists' }
      }
      const profile = await resolveProfileDir(config, dshHome)
      if (!profile.ok) return profile
      const r = await disableRow(join(profile.dir, 'cordis.patch.yml'), cap.rowId, { packageName: cap.package })
      log(`release plugin ${cap.id} (${cap.rowId}) reason=${reason} -> ${r.ok ? 'ok' : r.code}`)
      return r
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
        const config = cachedConfig ?? (await getConfig())
        if (!config.enabled || !config.autoAcquire) return decision
        const text = lastUserText(messages)
        if (!text) return decision
        const compiled = compileRules(config)
        if (!compiled.ok) {
          log(`rules invalid, auto-acquire skipped: ${compiled.reason}`)
          return decision
        }
        const matched = matchTask(compiled.rules, text, {})
        if (matched.matches.length === 0) return decision
        const sessionId = agent?.session?.id ?? agent?.id ?? 'default'
        let budget = config.maxAcquirePerTurn
        for (const hit of matched.matches) {
          if (budget <= 0) break
          // `matchTask` reports the matched capability as the rule's object;
          // the lifecycle keys leases by the bare id string.
          const id = typeof hit.capability === 'string' ? hit.capability : hit.capability?.id
          if (typeof id !== 'string' || id === '') continue
          budget -= 1
          const r = await lifecycle.acquire(sessionId, { id }, `rule:${hit.ruleId}`)
          if (r?.ok === false) log(`auto-acquire ${id} failed: ${r.code} ${r.reason ?? ''}`)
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

  // -------------------------------------------------------------------------
  // HTTP routes for the browser panel (web profile only, mounted reactively)
  // -------------------------------------------------------------------------

  try {
    ctx.inject?.(['webServer'], (scope) => {
      const server = scope.get?.('webServer') ?? scope.webServer
      if (!server?.register) return
      const route = (p, handler) => {
        const d = server.register({ name: `auto-provision:${p}`, kind: 'exact', path: `/dsh-auto-provision${p}`, handler })
        if (typeof d === 'function') disposers.push(d)
      }
      route('/status', async (req, res) => {
        const url = new URL(req.url, 'http://localhost')
        const sessionId = url.searchParams.get('session') ?? 'default'
        const config = await getConfig()
        sendJson(res, { ok: true, enabled: config.enabled, session: sessionId, ...provisioner.snapshot(sessionId) })
      })
      route('/config', async (req, res) => {
        if (req.method === 'GET') return sendJson(res, { ok: true, config: await getConfig() })
        sendJson(res, { ok: true, ...(await saveConfig(await readJsonBody(req))) })
      })
    })
  } catch {
    /* webServer is absent outside the web profile */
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
    void lifecycle.dispose()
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
    if (!m || m.role !== 'user') continue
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

function sendJson(res, data, status = 200) {
  try {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  } catch {
    /* client went away */
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}
