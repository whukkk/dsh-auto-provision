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
  const { getConfig, saveConfig, provisioner, lifecycle, log } = deps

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
      const entry = config.catalog[capId]
      wanted.push({
        capability: capId,
        score: hit.score,
        evidence: hit.evidence,
        ruleId: hit.ruleId,
        kind: ruleCap?.kind ?? hit.capability?.kind ?? entry?.kind ?? 'skill',
        lifetime: ruleCap?.lifetime
          ?? hit.capability?.lifetime
          ?? (entry?.kind === 'plugin' ? 'ephemeral' : 'persistent'),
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
        'Skills are copied into the persistent skill library and are NEVER removed afterwards — later sessions keep them. ' +
        'Plugins acquired this way are switched off again when the task ends. ' +
        'Pass `task` to auto-match, or `capabilities` to name ids from the catalog explicitly.',
      parameters: {
        task: { type: 'string', description: 'Task text; matched against the configured rules.' },
        capabilities: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit capability ids from config.catalog, bypassing rule matching.',
        },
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
        const known = ids.filter((id) => config.catalog[id] !== undefined)
        const unknown = ids.filter((id) => config.catalog[id] === undefined)
        if (known.length === 0) {
          return fail('ENOTFOUND', 'none of the requested capability ids exist in config.catalog', { unknown })
        }

        if (a.dryRun) {
          return json({
            ok: true,
            dryRun: true,
            wouldAcquire: known.map((id) => config.catalog[id]),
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
          const r = await lifecycle.acquire(sessionId, { id }, why)
          results.push({ id, ...r })
        }
        return json({ ok: results.every((r) => r.ok !== false), session: sessionId, acquired: results, unknown })
      },
    },
    {
      name: 'provision_release',
      description:
        'End the task now: switch off every plugin acquired with provision_acquire for this session. ' +
        'Skills are deliberately left in place — they are a permanent library. ' +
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
        const snap = lifecycle.snapshot(sessionId)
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
      description:
        'Read or change dsh-auto-provision configuration. action "get" returns the effective config. ' +
        'action "set" persists a partial patch to <DSH_HOME>/auto-provision/config.json ' +
        '(e.g. {"enabled":false} or {"graceMs":15000}); it is deep-merged, so send only the keys you change. ' +
        'action "reset" deletes the user file so the shipped defaults apply again.',
      parameters: {
        action: { type: 'string', required: true, enum: ['get', 'set', 'reset'], description: 'get | set | reset' },
        patch: { type: 'object', description: 'Partial config for action=set.' },
      },
      async execute(input) {
        const a = args(input)
        if (a.action === 'get') {
          const config = await getConfig()
          return json({ ok: true, config })
        }
        if (a.action === 'set') {
          if (a.patch === null || typeof a.patch !== 'object') return fail('EINVALID', 'patch must be an object')
          const saved = await saveConfig(a.patch)
          return json({ ok: true, ...saved })
        }
        if (a.action === 'reset') {
          const saved = await saveConfig({ reset: true })
          return json({ ok: true, ...saved })
        }
        return fail('EINVALID', `unknown action ${a.action}`)
      },
    },
    {
      name: 'provision_install_skill',
      description:
        'Install one skill into the persistent skill library without creating a lease. ' +
        'channel "local" copies from an existing directory or .md file; channel "npm" or "github" fetches the package first. ' +
        'The skill survives the session — it is never removed automatically.',
      parameters: {
        channel: { type: 'string', required: true, enum: ['local', 'npm', 'github'], description: 'Where to fetch from.' },
        source: { type: 'string', required: true, description: 'Local path, npm package name, or github:owner/repo#ref.' },
        name: { type: 'string', description: 'Expected skill name (validated against SKILL.md frontmatter).' },
        scope: { type: 'string', description: "'' for $DSH_HOME/skills (default, global), or a workspace path." },
        overwrite: { type: 'boolean', description: 'Replace an existing skill with the same name.' },
      },
      async execute(input) {
        const a = args(input)
        if (!a.channel || !a.source) return fail('EINVALID', 'channel and source are required')
        const r = await provisioner.installSkill({
          channel: a.channel,
          path: a.channel === 'local' ? a.source : undefined,
          package: a.channel === 'local' ? undefined : a.source,
          name: a.name,
          scope: a.scope ?? '',
          overwrite: a.overwrite === true,
        })
        log(`install_skill ${a.channel}:${a.source} -> ${r.ok ? 'ok' : r.code}`)
        return json(r)
      },
    },
    {
      name: 'provision_install_plugin',
      description:
        'Install (and insert into the profile) one plugin. It stays enabled until something switches it off. ' +
        'A freshly installed plugin needs a host restart before its rows load; after that, enable/disable is hot. ' +
        'Prefer provision_acquire for task-scoped plugins — that path also schedules the automatic switch-off.',
      parameters: {
        channel: { type: 'string', required: true, enum: ['npm', 'github'], description: 'Where to fetch from.' },
        source: { type: 'string', required: true, description: 'npm package name or github:owner/repo#ref.' },
        rowId: { type: 'string', required: true, description: 'Patch-layer row id for this plugin (kebab-case).' },
      },
      async execute(input) {
        const a = args(input)
        if (!a.channel || !a.source || !a.rowId) return fail('EINVALID', 'channel, source and rowId are required')
        const r = await provisioner.installPlugin({
          channel: a.channel,
          package: a.source,
          rowId: a.rowId,
        })
        log(`install_plugin ${a.channel}:${a.source} -> ${r.ok ? 'ok' : r.code}`)
        return json(r)
      },
    },
  ]
}
