/**
 * Model-facing tools for dsh-auto-provision.
 *
 * Every tool returns a plain JSON string: the model reads it, the UI renders it
 * as text. Failures come back as `{ok:false, code, reason}` rather than thrown
 * errors, so a bad capability id cannot abort a turn.
 *
 * @module dsh-auto-provision/tools
 */

import { compileRules, matchTask } from './rules.js'

/** Normalize whatever the tool framework hands us into a stable arg object. */
function args(input) {
  return input !== null && typeof input === 'object' ? input : {}
}

function json(value) {
  return JSON.stringify(value, null, 2)
}

function fail(code, reason, detail) {
  return json({ ok: false, code, reason, ...(detail === undefined ? {} : { detail }) })
}

/**
 * Build the tool definitions.
 *
 * @param {object} deps
 * @param {() => Promise<object>} deps.getConfig   current effective config
 * @param {(patch: object) => Promise<object>} deps.saveConfig
 * @param {object} deps.provisioner  install / snapshot / release facade
 * @param {object} deps.lifecycle    lease state machine (acquire / releaseAll / snapshot)
 * @param {(msg: string) => void} deps.log
 */
export function buildTools(deps) {
  const { getConfig, saveConfig, provisioner, lifecycle } = deps

  /** Shared: resolve + match a task string against the compiled rules. */
  async function planFor(text, ctx = {}) {
    const config = await getConfig()
    const compiled = compileRules(config)
    if (!compiled.ok) return { ok: false, code: compiled.code, reason: compiled.reason }
    const matched = matchTask(compiled.rules, text, ctx)
    const wanted = []
    for (const hit of matched.matches) {
      const rule = config.rules.find((r) => r.id === hit.ruleId)
      // `matchTask` reports the capability as the rule's own object (id + kind +
      // lifetime); accept a bare id string too, since that shape is what the
      // CONTRACT documented first and hand-written callers may use it.
      const capId = typeof hit.capability === 'string' ? hit.capability : hit.capability?.id
      if (typeof capId !== 'string' || capId === '') continue
      const ruleCap = rule?.capabilities.find((c) => c.id === capId)
      const entry = Object.hasOwn(config.catalog, capId) ? config.catalog[capId] : undefined
      const kind = entry?.kind ?? ruleCap?.kind ?? hit.capability?.kind ?? 'skill'
      const afterTask = kind === 'plugin' ? config.pluginAfterTask : config.skillAfterTask
      wanted.push({
        capability: capId,
        score: hit.score,
        evidence: hit.evidence,
        ruleId: hit.ruleId,
        kind,
        afterTask,
        lifetime: afterTask === 'keep' ? 'persistent' : 'ephemeral',
        inCatalog: entry !== undefined,
        source: entry === undefined
          ? undefined
          : entry.channel === 'local'
            ? entry.path
            : entry.package,
      })
    }
    return {
      ok: true,
      matches: wanted,
      conflicts: matched.conflicts,
      suppressed: matched.suppressed,
      // A rule can name a capability that no catalog entry provides. Report it
      // instead of silently pretending the plan is complete.
      missingFromCatalog: wanted.filter((w) => !w.inCatalog).map((w) => w.capability),
    }
  }

  return [
    {
      name: 'provision_search',
      description: 'Find a skill or DSH plugin without installing. Use a short public capability slug, never private data. Only candidates with trusted=true can be acquired automatically.',
      parameters: {
        query: { type: 'string', required: true, description: 'Public capability name, e.g. pdf or dsh-calc-tool.' },
        kind: { type: 'string', required: true, enum: ['skill', 'plugin'], description: 'Capability type.' },
      },
      async execute({ query, kind }) {
        return json(await provisioner.search(String(query ?? '').trim().toLowerCase(), kind))
      },
    },
    {
      name: 'provision_plan',
      description:
        'Preview which skills or plugins dsh-auto-provision would prepare for a task, WITHOUT installing anything. ' +
        'Pass the task text (the user request, or a short summary). Returns each matched capability with its rule, ' +
        'score and the evidence that matched. Use this before provision_acquire when you want to know what would happen.',
      parameters: {
        task: { type: 'string', required: true, description: 'Task text to classify (user request verbatim or a summary).' },
        workspace: { type: 'string', description: 'Optional workspace path, used by workspaceGlobs rules.' },
      },
      async execute(input) {
        const a = args(input)
        if (!a.task) return fail('EINVALID', 'task is required')
        const p = await planFor(String(a.task), { workspace: a.workspace })
        return json(p)
      },
    },
    {
      name: 'provision_acquire',
      description:
        'Install (skills) or install+enable (plugins) the capabilities a task needs, and register them on a lease. ' +
        'Cleanup follows pluginAfterTask and skillAfterTask. Pass task or exact capability names. Missing capabilities are searched by public name and must match trusted sources.',
      parameters: {
        task: { type: 'string', description: 'Task text; matched against the configured rules.' },
        capabilities: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit capability ids from config.catalog, bypassing rule matching.',
        },
        kind: { type: 'string', enum: ['skill', 'plugin'], description: 'Type for explicit, uncatalogued capability names.' },
        session: { type: 'string', description: 'Session id to hold the lease (defaults to the current session).' },
        dryRun: { type: 'boolean', description: 'Resolve the plan but do not install anything.' },
      },
      async execute(input, ctx) {
        const a = args(input)
        if (!a.task && !(Array.isArray(a.capabilities) && a.capabilities.length)) {
          return fail('EINVALID', 'provide task or capabilities')
        }
        const config = await getConfig()
        if (!config.enabled) return fail('EDISABLED', 'auto-provision is disabled in config')

        let ids = Array.isArray(a.capabilities) ? a.capabilities.map(String) : []
        let plan = null
        if (ids.length === 0) {
          plan = await planFor(String(a.task), {})
          if (!plan.ok) return json(plan)
          ids = plan.matches.map((m) => m.capability)
        }
        if (ids.length === 0) {
          return json({ ok: true, acquired: [], note: 'no rule matched this task; nothing to do' })
        }
        const known = [...new Set(ids)]
        const unknown = known.filter(id => !Object.hasOwn(config.catalog, id))
        if (a.dryRun) {
          return json({
            ok: true,
            dryRun: true,
            wouldAcquire: known.map(id => Object.hasOwn(config.catalog, id) ? config.catalog[id] : { id, requiresDiscovery: true }),
            unknown,
            plan,
          })
        }

        const sessionId = String(ctx?.agent?.session?.id ?? ctx?.session?.id ?? a.session ?? ctx?.agent?.id ?? 'default')
        const results = []
        let budget = config.maxAcquirePerTurn
        for (const id of known) {
          if (budget <= 0) {
            results.push({ id, ok: false, code: 'EBUDGET', reason: 'per-turn acquire budget exhausted' })
            continue
          }
          budget -= 1
          // Go through the lease, not straight to the installer: only a lease
          // gives the task-end hook something to release. Calling the
          // provisioner directly would install a plugin that then never gets
          // switched off — the one thing this plugin exists to prevent.
          const why = plan
            ? `rule:${plan.matches.find((m) => m.capability === id)?.ruleId ?? 'explicit'}`
            : 'explicit'
          const kind = plan?.matches.find(m => m.capability === id)?.kind ?? a.kind
          const r = await lifecycle.acquire(sessionId, { id, kind }, why)
          results.push({ id, ...r })
        }
        return json({ ok: results.every((r) => r.ok !== false), session: sessionId, acquired: results, unknown })
      },
    },
    {
      name: 'provision_release',
      description:
        'Release task capabilities according to the cleanup settings. Shared resources stay active until the final release. ' +
        'Normally you do not need this: leases are released automatically when the task (turn) ends.',
      parameters: {
        session: { type: 'string', description: 'Session id whose leases to release (defaults to current session).' },
        reason: { type: 'string', description: 'Human-readable reason, recorded in the log.' },
      },
      async execute(input, ctx) {
        const a = args(input)
        const sessionId = String(ctx?.agent?.session?.id ?? ctx?.session?.id ?? a.session ?? ctx?.agent?.id ?? 'default')
        const results = await lifecycle.releaseAll(sessionId, a.reason ?? 'manual release')
        return json({ ok: results.every((r) => r.ok !== false), session: sessionId, released: results })
      },
    },
    {
      name: 'provision_status',
      description:
        'Report dsh-auto-provision state: effective config summary, live leases (what is currently provisioned ' +
        'for this session), and which capability ids are available in the catalog.',
      parameters: {
        session: { type: 'string', description: 'Session id to report (defaults to current session).' },
      },
      async execute(input, ctx) {
        const a = args(input)
        const sessionId = String(ctx?.agent?.session?.id ?? ctx?.session?.id ?? a.session ?? ctx?.agent?.id ?? 'default')
        const config = await getConfig()
        const snap = provisioner.snapshot(sessionId)
        return json({
          ok: true,
          enabled: config.enabled,
          autoAcquire: config.autoAcquire,
          graceMs: config.graceMs,
          pluginAfterTask: config.pluginAfterTask,
          skillAfterTask: config.skillAfterTask,
          skillScope: config.skillScope === '' ? '$DSH_HOME/skills' : config.skillScope,
          session: sessionId,
          leases: snap.leases,
          lastAutomatic: snap.lastAutomatic,
          discoveryEnabled: config.discovery.enabled,
          catalog: Object.values(config.catalog).map((c) => ({
            id: c.id,
            kind: c.kind,
            channel: c.channel,
            source: c.channel === 'local' ? c.path : c.package,
            description: c.description,
          })),
          rules: config.rules.map((r) => ({
            id: r.id,
            description: r.description,
            minScore: r.minScore,
            capabilities: r.capabilities.map((c) => c.id),
          })),
        })
      },
    },
    {
      name: 'provision_config',
      description: 'Read settings or set pluginAfterTask (keep, disable, uninstall), skillAfterTask (keep, delete), enabled, autoAcquire, graceMs, maxAcquirePerTurn and announce. Reset restores these settings only. Trust and paths can only be edited locally.',
      parameters: {
        action: { type: 'string', required: true, enum: ['get', 'set', 'reset'], description: 'get | set | reset' },
        patch: {
          type: 'object', description: 'Partial settings for action=set.',
          properties: {
            pluginAfterTask: { type: 'string', enum: ['keep', 'disable', 'uninstall'] },
            skillAfterTask: { type: 'string', enum: ['keep', 'delete'] },
            enabled: { type: 'boolean' }, autoAcquire: { type: 'boolean' }, announce: { type: 'boolean' },
            graceMs: { type: 'integer' }, maxAcquirePerTurn: { type: 'integer' },
          },
        },
      },
      async execute(input) {
        const { action, patch } = args(input)
        const config = await getConfig()
        const defaults = { enabled: true, autoAcquire: true, announce: true, graceMs: 5000,
          maxAcquirePerTurn: 4, pluginAfterTask: 'disable', skillAfterTask: 'keep' }
        if (action === 'get') {
          const settings = Object.fromEntries(Object.keys(defaults).map(k => [k, config[k]]))
          return json({ ok: true, config: settings, discoveryEnabled: config.discovery.enabled })
        }
        if (action === 'reset') return json(await saveConfig(defaults))
        if (action !== 'set' || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return fail('EINVALID', '请提供有效的设置对象')
        }
        for (const [key, value] of Object.entries(patch)) {
          if (!Object.hasOwn(defaults, key) || typeof value !== typeof defaults[key] ||
              (key === 'pluginAfterTask' && !['keep', 'disable', 'uninstall'].includes(value)) ||
              (key === 'skillAfterTask' && !['keep', 'delete'].includes(value)) ||
              (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0 ||
                value > (key === 'graceMs' ? 86400000 : 32)))) {
            return fail('EINVALID', '不支持的设置或取值 ' + key)
          }
        }
        return json(await saveConfig(patch))
      },
    },
    ...['skill', 'plugin'].map(kind => ({
      name: 'provision_install_' + kind,
      description: 'Acquire a configured ' + kind + ' for the task. Only exact catalog sources are allowed. For other names use provision_search and provision_acquire.',
      parameters: {
        channel: { type: 'string', required: true, enum: ['local', 'npm', 'github'], description: 'Catalog channel.' },
        source: { type: 'string', required: true, description: 'Exact catalog path or package spec.' },
      },
      async execute(input, ctx) {
        const config = await getConfig()
        if (!config.enabled) return fail('EDISABLED', '已关闭')
        const { channel, source } = args(input)
        const cap = Object.values(config.catalog).find(c =>
          c.kind === kind && c.channel === channel && source && source === (channel === 'local' ? c.path : c.package))
        if (!cap) return fail('EUNTRUSTED', '请先在本地配置中指定来源')
        const session = ctx?.agent?.session?.id ?? ctx?.session?.id ?? ctx?.agent?.id ?? 'default'
        return json(await lifecycle.acquire(session, { id: cap.id, kind }, 'explicit'))
      },
    })),
  ]
}
