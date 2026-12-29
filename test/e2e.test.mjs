/**
 * End-to-end wiring test: drive the real plugin entry point against a fake
 * host context and a throwaway DSH_HOME.
 *
 * This is the test that would have caught signature drift between `index.mjs`
 * and the lib modules — the unit tests each prove their own module, but only
 * this one proves the plugin actually mounts, registers tools, acquires on a
 * user message, and releases a plugin at turn end while leaving the skill.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.mjs'

/** A fake cordis context that records what the plugin registers. */
function makeCtx() {
  const handlers = new Map()
  const tools = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const cur = handlers.get(event) ?? []
        handlers.set(event, cur.filter((h) => h !== handler))
      }
    },
    tools: {
      register(def) {
        tools.push(def)
        return () => {}
      },
    },
    // The plugin only uses ctx.inject for the optional webServer routes.
    inject() {},
    get() {
      return undefined
    },
  }
  return {
    ctx,
    tools,
    handlers,
    async emit(event, ...args) {
      const out = []
      for (const h of handlers.get(event) ?? []) out.push(await h(...args))
      return out
    },
    has(event) {
      return (handlers.get(event) ?? []).length > 0
    },
  }
}

/** Build a temp DSH home with one profile and one source skill. */
async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'ap-e2e-'))
  const dshHome = join(root, '.dsh')
  const profileDir = join(dshHome, 'profiles', 'desktop')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'cordis.patch.yml'), '# patch\n[]\n', 'utf8')
  await writeFile(
    join(profileDir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2),
    'utf8',
  )

  // A local skill the catalog can point at.
  const skillSrc = join(root, 'src-skill')
  await mkdir(skillSrc, { recursive: true })
  await writeFile(
    join(skillSrc, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: A demo skill used by the end-to-end test only.\n---\n\n# Demo\n\nBody.\n',
    'utf8',
  )

  const config = {
    enabled: true,
    autoAcquire: true,
    graceMs: 0,
    maxAcquirePerTurn: 4,
    rules: [
      {
        id: 'demo-rule',
        when: { anyKeywords: ['demo-task'] },
        minScore: 1,
        capabilities: [{ id: 'demo-skill', kind: 'skill', lifetime: 'persistent' }],
      },
    ],
    catalog: {
      'demo-skill': { kind: 'skill', channel: 'local', path: skillSrc },
    },
  }
  await mkdir(join(dshHome, 'auto-provision'), { recursive: true })
  await writeFile(join(dshHome, 'auto-provision', 'config.json'), JSON.stringify(config, null, 2), 'utf8')

  return { root, dshHome, profileDir, skillSrc }
}

test('e2e: 插件能挂载、注册全部工具、监听关键事件', async () => {
  const home = await makeHome()
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home.dshHome
  try {
    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })
    assert.equal(typeof dispose, 'function')

    const names = fake.tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      'provision_acquire',
      'provision_config',
      'provision_install_plugin',
      'provision_install_skill',
      'provision_plan',
      'provision_release',
      'provision_search',
      'provision_status',
    ])

    assert.ok(fake.has('session/event'), 'must observe the session event feed')
    assert.ok(fake.has('agent/pre-step'), 'must observe agent/pre-step for auto-acquire')

    await dispose()
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(home.root, { recursive: true, force: true })
  }
})

test('e2e: provision_plan 不装任何东西，只报告命中', async () => {
  const home = await makeHome()
  try {
    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })
    const planTool = fake.tools.find((t) => t.name === 'provision_plan')

    const raw = await planTool.execute({ task: 'demo-task please' })
    const plan = JSON.parse(raw)
    assert.equal(plan.ok, true)
    assert.equal(plan.matches.length, 1)
    assert.equal(plan.matches[0].capability, 'demo-skill')
    assert.equal(plan.matches[0].kind, 'skill')
    assert.deepEqual(plan.matches[0].evidence.keywords, ['demo-task'])

    // Nothing installed yet.
    const target = join(home.dshHome, 'skills', 'demo-skill', 'SKILL.md')
    await assert.rejects(readFile(target), 'plan must not install')

    await dispose()
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

test('e2e: provision_acquire 安装技能，且技能永久保留', async () => {
  const home = await makeHome()
  try {
    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })
    const acquire = fake.tools.find((t) => t.name === 'provision_acquire')

    const res = JSON.parse(await acquire.execute({ task: 'demo-task', session: 's1' }))
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.acquired.length, 1)
    assert.equal(res.acquired[0].kind, 'skill')

    const installed = await readFile(join(home.dshHome, 'skills', 'demo-skill', 'SKILL.md'), 'utf8')
    assert.match(installed, /name: demo-skill/)

    // Turn ends: a skill lease must NOT remove the skill.
    await fake.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise((r) => setTimeout(r, 30))

    const stillThere = await readFile(join(home.dshHome, 'skills', 'demo-skill', 'SKILL.md'), 'utf8')
    assert.match(stillThere, /name: demo-skill/, 'skills persist across task end')

    await dispose()
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

test('e2e: 自动模式在 pre-step 里就把技能备好', async () => {
  const home = await makeHome()
  try {
    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })

    const messages = [{ role: 'user', content: 'please run demo-task now' }]
    const next = async () => ({ kind: 'enter', messages })
    await fake.emit('agent/pre-step', { agent: { id: 's2' }, messages }, next)

    const installed = await readFile(join(home.dshHome, 'skills', 'demo-skill', 'SKILL.md'), 'utf8')
    assert.match(installed, /name: demo-skill/)

    await dispose()
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

/** Read the `disabled:` state of one patch row, or undefined when absent. */
function rowDisabledState(patch, rowId) {
  const lines = patch.split(/\r?\n/u)
  const start = lines.findIndex((l) => l.startsWith(`- id: ${rowId}`))
  if (start === -1) return undefined
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.startsWith('- ')) break // next row
    const m = /^\s{2}disabled:\s*(true|false)\s*$/u.exec(line)
    if (m) return m[1] === 'true'
  }
  return false
}

test('e2e: 插件型能力在 turn/end 后写 disabled:true', async () => {
  const home = await makeHome()
  try {
    // Point the catalog at a plugin whose row already exists in the patch layer,
    // so acquire must not need pnpm at all (already-installed path).
    const patchPath = join(home.profileDir, 'cordis.patch.yml')
    // No `[]` placeholder here: once a file carries entries it must be a plain
    // entry list, and mixing the placeholder with real entries is rejected.
    await writeFile(
      patchPath,
      ['# patch', '- id: demo-row', "  name: 'demo-plugin'", '  disabled: true', ''].join('\n'),
      'utf8',
    )
    await writeFile(
      join(home.profileDir, 'package.json'),
      JSON.stringify(
        { name: 'p', private: true, dependencies: { 'demo-plugin': '1.0.0' }, dsh: { profile: { bundles: ['demo-plugin'] } } },
        null,
        2,
      ),
      'utf8',
    )
    await mkdir(join(home.profileDir, 'node_modules', 'demo-plugin'), { recursive: true })
    await writeFile(
      join(home.profileDir, 'node_modules', 'demo-plugin', 'package.json'),
      JSON.stringify({ name: 'demo-plugin', version: '1.0.0', main: 'index.js' }),
      'utf8',
    )

    const cfgPath = join(home.dshHome, 'auto-provision', 'config.json')
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'))
    cfg.rules[0].capabilities = [{ id: 'demo-plugin', kind: 'plugin', lifetime: 'ephemeral' }]
    cfg.catalog = {
      'demo-plugin': { kind: 'plugin', channel: 'npm', package: 'demo-plugin', rowId: 'demo-row' },
    }
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')

    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })
    const acquire = fake.tools.find((t) => t.name === 'provision_acquire')

    const res = JSON.parse(await acquire.execute({ task: 'demo-task', session: 's3' }))
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.acquired[0].kind, 'plugin')

    // Acquire force-enables the row.
    let patch = await readFile(patchPath, 'utf8')
    assert.equal(
      rowDisabledState(patch, 'demo-row'),
      false,
      `row should be enabled, got:\n${patch}`,
    )

    // Turn completes -> grace 0 -> release disables the row again.
    await fake.emit('session/event', { id: 's3' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise((r) => setTimeout(r, 250))

    patch = await readFile(patchPath, 'utf8')
    assert.equal(
      rowDisabledState(patch, 'demo-row'),
      true,
      `row should be disabled again, got:\n${patch}`,
    )

    // The package itself must still be installed — we only switch it off.
    const pkg = JSON.parse(await readFile(join(home.profileDir, 'node_modules', 'demo-plugin', 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'demo-plugin')

    await dispose()
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

test('e2e: aborted 轮次不回收（重试还需要它）', async () => {
  const home = await makeHome()
  try {
    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })
    const acquire = fake.tools.find((t) => t.name === 'provision_acquire')

    await acquire.execute({ task: 'demo-task', session: 's4' })
    await fake.emit('session/event', { id: 's4' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
    await new Promise((r) => setTimeout(r, 50))

    const status = JSON.parse(
      await fake.tools.find((t) => t.name === 'provision_status').execute({ session: 's4' }),
    )
    assert.equal(status.leases.length, 1, 'aborted turn must keep the lease')

    await dispose()
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

test('e2e: provision_config 改动立即生效，不用重启', async () => {
  const home = await makeHome()
  try {
    const fake = makeCtx()
    const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir })

    const before = JSON.parse(await fake.tools.find((t) => t.name === 'provision_status').execute({}))
    assert.equal(before.enabled, true)

    await fake.tools.find((t) => t.name === 'provision_config').execute({ action: 'set', patch: { enabled: false } })

    const after = JSON.parse(await fake.tools.find((t) => t.name === 'provision_status').execute({}))
    assert.equal(after.enabled, false)

    const acquire = fake.tools.find((t) => t.name === 'provision_acquire')
    const refused = JSON.parse(await acquire.execute({ task: 'demo-task', session: 's5' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'EDISABLED')

    await dispose()
  } finally {
    await rm(home.root, { recursive: true, force: true })
  }
})

async function fixture(t, options = {}, services = {}) {
  const home = await makeHome()
  const fake = makeCtx()
  fake.ctx.get = key => services[key]
  const dispose = apply(fake.ctx, { dshHome: home.dshHome, profileDir: home.profileDir, ...options })
  t.after(async () => {
    await dispose()
    await rm(home.root, { recursive: true, force: true, maxRetries: 3 })
  })
  const call = async (name, input = {}, session = 'a') => JSON.parse(
    await fake.tools.find(x => x.name === 'provision_' + name).execute(input, { agent: { id: 'agent-' + session, session: { id: session } } }),
  )
  return { ...home, ...fake, call, skill: join(home.dshHome, 'skills', 'demo-skill', 'SKILL.md') }
}

test('temporary skills survive concurrent sessions until the last release', async t => {
  const { call, skill } = await fixture(t, { skillAfterTask: 'delete' })
  const results = await Promise.all(['a', 'b'].map(s => call('acquire', { task: 'demo-task' }, s)))
  assert.ok(results.every(r => r.ok), JSON.stringify(results))
  await call('release', {}, 'a')
  assert.match(await readFile(skill, 'utf8'), /Body/)
  await call('release', {}, 'b')
  await assert.rejects(readFile(skill), { code: 'ENOENT' })
})

test('temporary mode preserves pre-existing skills and edits, including extra files', async t => {
  const { call, skill } = await fixture(t, { skillAfterTask: 'delete' })
  await call('acquire', { task: 'demo-task' })
  const note = join(skill, '..', 'mine.txt')
  await writeFile(note, 'mine')
  await call('release')
  assert.equal(await readFile(note, 'utf8'), 'mine')
  await call('acquire', { task: 'demo-task' })
  await call('release')
  assert.match(await readFile(skill, 'utf8'), /Body/)
})

test('only real DSH user messages trigger automation, and tools use the host session', async t => {
  const { emit, skill, call } = await fixture(t, { skillAfterTask: 'delete' })
  const step = kind => emit('agent/pre-step', {
    agent: { id: 'worker', session: { id: 'a' } },
    messages: [{ role: 'user', source: { kind }, content: [{ type: 'text', text: 'demo-task' }] }],
  }, async () => ({ kind: 'enter' }))
  await step('skill-invocation')
  await assert.rejects(readFile(skill), { code: 'ENOENT' })
  await step('user')
  assert.equal((await call('status')).leases.length, 1)
  await call('release')
  await assert.rejects(readFile(skill), { code: 'ENOENT' })
})

function manager(initial) {
  const actions = []
  const applied = { application: 'applied', changed: true }
  return {
    actions, current: initial,
    async listBundles() { return this.current ? [this.current] : [] },
    async installBundle(spec, opts) {
      actions.push(['install', spec, opts])
      this.current = { name: 'demo-plugin', installed: true, enabled: true, removable: true, version: '1.2.3' }
      return { ...applied, bundle: this.current.name, version: this.current.version }
    },
    async setBundleEnabled(name, enabled) {
      actions.push(['enable', name, enabled])
      this.current.enabled = enabled
      return applied
    },
    async removeBundle(name) {
      actions.push(['remove', name])
      this.current = null
      return applied
    },
  }
}
const pluginCatalog = { demo: { kind: 'plugin', package: 'demo-plugin@1.2.3', channel: 'npm' } }
for (const policy of ['keep', 'disable', 'uninstall']) {
  test('native bundle policy ' + policy + ' runs once on last release', async t => {
    const pluginManager = manager()
    const { call, profileDir } = await fixture(t, { pluginAfterTask: policy, catalog: pluginCatalog }, { pluginManager })
    // Old host fallback would regard this as installed. The native inventory takes precedence.
    await mkdir(join(profileDir, 'node_modules', 'demo-plugin'), { recursive: true })
    for (const session of ['a', 'b']) assert.ok((await call('acquire', { capabilities: ['demo'] }, session)).ok)
    await call('release', {}, 'a')
    assert.deepEqual(pluginManager.actions, [['install', 'demo-plugin@1.2.3', { enabled: true, saveExact: true }]])
    assert.ok((await call('release', {}, 'b')).ok)
    assert.deepEqual(pluginManager.actions.slice(1), policy === 'keep' ? [] :
      policy === 'disable' ? [['enable', 'demo-plugin', false]] : [['remove', 'demo-plugin']])
    assert.equal(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), '# patch\n[]\n')
  })
}

test('uninstall never removes pre-existing bundles or user upgrades', async t => {
  const pluginManager = manager({ name: 'demo-plugin', installed: true, enabled: false, version: '1.0.0' })
  const { call, profileDir } = await fixture(t, { pluginAfterTask: 'uninstall', catalog: pluginCatalog }, { pluginManager })
  await mkdir(join(profileDir, 'node_modules', 'demo-plugin'), { recursive: true })
  for (const initial of [false, true, null]) {
    if (initial === null) pluginManager.current = null
    else pluginManager.current.enabled = initial
    assert.ok((await call('acquire', { capabilities: ['demo'] })).ok)
    if (initial === null) pluginManager.current.version = '2.0.0'
    await call('release')
    assert.equal(pluginManager.current.enabled, initial ?? true)
  }
  assert.deepEqual(pluginManager.actions.map(x => x[0]), ['enable', 'enable', 'install'])
})

test('a rule without a catalog entry can discover, install and retire a trusted bundle', async t => {
  const pluginManager = manager()
  const calls = []
  const pluginMarket = {
    listIndexes: () => [{ url: 'market' }],
    async search(url, { text }) {
      calls.push(text)
      return { entries: [{ name: 'demo-plugin', repository: { url: 'https://github.com/org/demo-plugin' },
        versions: [{ version: '1.2.3', source: { type: 'npm' } }] }] }
    },
  }
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url)
    return Response.json({ items: [], objects: [], full_name: 'org/demo-plugin' })
  })
  const rule = { id: 'task', when: { anyKeywords: ['绘图'] }, capabilities: [{ id: 'demo-plugin', kind: 'plugin' }] }
  const { emit, call } = await fixture(t, {
    pluginAfterTask: 'uninstall', rules: [rule],
    discovery: { trustedPlugins: { 'demo-plugin@1.2.3': 'org/demo-plugin' } },
  }, { pluginManager, pluginMarket })
  const task = '绘图 secret-project-42'
  assert.ok((await call('acquire', { task, dryRun: true })).ok)
  assert.deepEqual(calls, [])
  await emit('agent/pre-step', { agent: { id: 'a' }, messages: [{ source: { kind: 'user' }, content: task }] },
    async () => ({ kind: 'enter' }))
  assert.equal(calls[0], 'demo-plugin')
  assert.equal(calls.some(x => x.includes('secret-project')), false)
  assert.equal(pluginManager.actions[0][0], 'install')
  await emit('session/event', { id: 'a' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(pluginManager.actions[1][0], 'remove')
})

test('default rules identify document tasks and calculator requests without network during plan', async t => {
  const { call, dshHome } = await fixture(t)
  await writeFile(join(dshHome, 'auto-provision/config.json'), '{}')
  const plan = await call('plan', { task: '帮我提取 PDF 中的表格，再用计算器验算' })
  assert.ok(plan.matches.some(x => x.capability === 'pdf' && x.kind === 'skill'))
  assert.ok(plan.matches.some(x => x.capability === 'dsh-calc-tool' && x.kind === 'plugin'))
})

test('tool settings validate policy values and never grant trust, redirect installs or run arbitrary packages', async t => {
  const { call } = await fixture(t, {}, { pluginManager: manager() })
  for (const patch of [{ pluginAfterTask: 'typo' }, { discovery: { trustedSkills: {} } }, { catalog: {} }, { reset: true }]) {
    assert.equal((await call('config', { action: 'set', patch })).ok, false)
  }
  assert.equal((await call('install_plugin', { channel: 'npm', source: 'evil', rowId: 'evil' })).code, 'EUNTRUSTED')
  assert.equal((await call('config', { action: 'set', patch: { skillAfterTask: 'delete', pluginAfterTask: 'keep' } })).ok, true)
  assert.equal((await call('status')).skillAfterTask, 'delete')
})

test('invalid config never silently enables networking or gets overwritten', async t => {
  const { call, dshHome } = await fixture(t)
  const path = join(dshHome, 'auto-provision/config.json')
  await writeFile(path, '{"enabled": false,')
  assert.equal((await call('status')).enabled, false)
  assert.equal((await call('config', { action: 'set', patch: { graceMs: 20 } })).ok, false)
  assert.equal(await readFile(path, 'utf8'), '{"enabled": false,')
})

test('parallel updates persist both policies without losing rules', async t => {
  const { call } = await fixture(t)
  await Promise.all([{ skillAfterTask: 'delete' }, { pluginAfterTask: 'keep' }].map(patch =>
    call('config', { action: 'set', patch })))
  const status = await call('status')
  assert.equal(status.skillAfterTask, 'delete')
  assert.equal(status.pluginAfterTask, 'keep')
  assert.equal(status.rules[0].id, 'demo-rule')
})

test('explicit ability names work with custom rules, opt out and dry runs never install', async t => {
  const { emit, call, skill } = await fixture(t)
  const plan = await call('plan', { task: '请用 skill:demo-skill 和 plugin:dsh-calc-tool' })
  assert.deepEqual(plan.matches.map(x => [x.capability, x.kind]), [['demo-skill', 'skill'], ['dsh-calc-tool', 'plugin']])
  const step = content => emit('agent/pre-step', {
    agent: { id: 'a' }, messages: [{ source: { kind: 'user' }, content }],
  }, async () => ({ kind: 'enter' }))
  await step('demo-task，不要自动安装任何东西')
  await assert.rejects(readFile(skill), { code: 'ENOENT' })
  await step('请用 skill:demo-skill')
  assert.match(await readFile(skill, 'utf8'), /Body/)
})

test('after failed activation the host continues, user can see the error without the task text', async t => {
  const pluginManager = manager()
  pluginManager.installBundle = async () => ({ application: 'failed', error: { code: 'incompatible-version' } })
  const { emit, call } = await fixture(t, {
    catalog: pluginCatalog,
    rules: [{ id: 'example', when: { anyKeywords: ['demo-task'] }, capabilities: [{ id: 'demo', kind: 'plugin' }] }],
  }, { pluginManager })
  const [decision] = await emit('agent/pre-step', { agent: { id: 'a' }, messages: [{ role: 'user', content: 'demo-task secret' }] },
    async () => ({ kind: 'enter' }))
  assert.equal(decision.kind, 'enter')
  const report = await call('status')
  assert.equal(report.lastAutomatic[0].code, 'EMANAGER')
  assert.ok(!JSON.stringify(report.lastAutomatic).includes('secret'))
})
