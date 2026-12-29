/**
 * test/install.test.mjs — lib/install-skill.js + lib/install-plugin.js
 *
 * 覆盖 CONTRACT.md §4 / §5：
 *   §4 local 目录式、local 扁平 .md、workspace scope、重名跳过、overwrite 覆盖、
 *      非法 frontmatter 拒绝（不落盘）、原子写失败不留半个技能、pnpm 成功抽取、
 *      pnpm 失败 EINSTALL_FAILED、github spec 透传、多技能需 name、listInstalledSkills。
 *   §5 首次安装（pnpm + ensureInsertRow + 只首次追加 bundles）、已装幂等、pnpm 失败、
 *      isPluginInstalled、patch-layer 失败时如实上报部分完成、needsRestart 语义。
 *
 * 全程不联网、不真装包：pnpm 走 deps.runPnpm mock，文件系统是 mkdtemp 出来的临时目录。
 * 跑法：node --test test/install.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  installSkill,
  listInstalledSkills,
  parseSkillFrontmatter,
  validateSkillMeta,
  parseSourceSpec,
  npmNameFromSpec,
  skillRootFor,
  defaultRunPnpm,
  SKILL_NAME_RE,
} from '../lib/install-skill.js'

import {
  installPlugin,
  isPluginInstalled,
  pluginArgsFor,
  resolveProfileDir,
  PATCH_FILENAME,
} from '../lib/install-plugin.js'

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

const PATCH_BODY = `# patch layer
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
`

async function makeHome() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-ap-test-'))
  const dshHome = path.join(dir, 'dsh-home')
  await fsp.mkdir(dshHome, { recursive: true })
  return { dir, dshHome, deps: { dshHome, homeDir: dir, tmpRoot: dir, env: {} } }
}

async function cleanup(dir) {
  try {
    await fsp.rm(dir, { recursive: true, force: true })
  } catch {
    /* 测试清理，忽略 */
  }
}

async function writeFileRec(p, content) {
  await fsp.mkdir(path.dirname(p), { recursive: true })
  await fsp.writeFile(p, content)
}

/** 造一个目录式技能源。 */
async function makeDirSkill(parent, dirName, { name, description, extra } = {}) {
  const src = path.join(parent, dirName)
  const body = `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n正文内容。\n`
  await writeFileRec(path.join(src, 'SKILL.md'), body)
  await writeFileRec(path.join(src, 'notes.md'), `notes for ${name}\n`)
  if (extra) await writeFileRec(path.join(src, 'assets', 'data.json'), JSON.stringify(extra))
  return src
}

/** 造一个扁平 .md 技能源。 */
async function makeFlatSkill(parent, fileName, { name, description } = {}) {
  const src = path.join(parent, fileName)
  await writeFileRec(src, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`)
  return src
}

/** 在临时目录里模拟 pnpm add：按 spec 造出 node_modules 结构，并像真 pnpm 一样写 dependencies。 */
function fakePnpm({ packages = [], fail = false, onCall } = {}) {
  const calls = []
  const run = async (args, opts = {}) => {
    calls.push({ args, opts })
    if (onCall) await onCall({ args, opts, calls })
    if (fail) {
      return { ok: false, code: 1, timedOut: false, stdout: '', stderr: 'ERR_PNPM_FETCH_404  Not found' }
    }
    const dir = String(args[args.indexOf('--dir') + 1] || opts.cwd || '')
    for (const pkg of packages) {
      const pkgDir = path.join(dir, 'node_modules', ...pkg.name.split('/'))
      await writeFileRec(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version || '1.0.0' }))
      await writeFileRec(path.join(pkgDir, 'index.mjs'), 'export default {}\n')
      for (const skill of pkg.skills || []) {
        if (skill.kind === 'flat') {
          await writeFileRec(path.join(pkgDir, 'skills', `${skill.name}.md`), `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n`)
          continue
        }
        await writeFileRec(
          path.join(pkgDir, 'skills', skill.dir || skill.name, 'SKILL.md'),
          `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n# ${skill.name}\n`,
        )
      }
      if (pkg.selfSkill) {
        await writeFileRec(
          path.join(pkgDir, 'SKILL.md'),
          `---\nname: ${pkg.selfSkill.name}\ndescription: ${pkg.selfSkill.description}\n---\n`,
        )
      }
      // 真 pnpm 会把包装进 profile package.json 的 dependencies（github:/tarball spec 也一样）
      const manifestPath = path.join(dir, 'package.json')
      const manifest = await fsp.readFile(manifestPath, 'utf8').then(JSON.parse).catch(() => null)
      if (manifest) {
        manifest.dependencies = { ...(manifest.dependencies || {}), [pkg.name]: pkg.version || '1.0.0' }
        await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      }
    }
    return { ok: true, code: 0, stdout: 'done', stderr: '' }
  }
  run.calls = calls
  return run
}

const LONG_DESC = '把表格和演示文稿整理成结构化输出，用于办公文档任务。'

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('frontmatter: 解析单行 key: value 与引号字符串', () => {
  const parsed = parseSkillFrontmatter('---\nname: office-xlsx\ndescription: "a:b 带冒号的描述"\nwhenToUse: \'单引号\'\n---\n\nbody\n')
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.name, 'office-xlsx')
  assert.equal(parsed.data.description, 'a:b 带冒号的描述')
  assert.equal(parsed.data.whenToUse, '单引号')
  assert.match(parsed.body, /body/)
})

test('frontmatter: 缺失 / 未闭合直接拒绝', () => {
  assert.equal(parseSkillFrontmatter('# 没有 frontmatter\n').code, 'EUNSUPPORTED')
  assert.equal(parseSkillFrontmatter('---\nname: x\n').code, 'EUNSUPPORTED')
})

test('validateSkillMeta: kebab-case 与 description ≥10', () => {
  const { name, description } = { name: 'office-xlsx', description: LONG_DESC }
  assert.equal(validateSkillMeta({ name, description }).ok, true)

  const badName = validateSkillMeta({ name: 'Office_XLSX', description: LONG_DESC })
  assert.equal(badName.ok, false)
  assert.equal(badName.code, 'EUNSUPPORTED')
  assert.equal(SKILL_NAME_RE.test('Office_XLSX'), false)

  assert.equal(validateSkillMeta({ name: 'a1-b2', description: LONG_DESC }).ok, true)
  assert.equal(validateSkillMeta({ name: '-bad', description: LONG_DESC }).ok, false)

  const shortDesc = validateSkillMeta({ name: 'ok', description: '太短' })
  assert.equal(shortDesc.ok, false)
  assert.equal(shortDesc.code, 'EUNSUPPORTED')

  assert.equal(validateSkillMeta({ description: LONG_DESC }).ok, false)
  assert.equal(validateSkillMeta({ name: 'ok' }).ok, false)
})

test('parseSourceSpec: github / npm / url 形态分类', () => {
  assert.deepEqual(
    parseSourceSpec('github:owner/repo#v1.2.0').repo,
    'owner/repo',
  )
  assert.equal(parseSourceSpec('github:owner/repo#v1.2.0').ref, 'v1.2.0')
  assert.equal(parseSourceSpec('github:owner/repo').ref, '')
  const sub = parseSourceSpec('github:owner/repo#main#path:skills/office')
  assert.equal(sub.ref, 'main')
  assert.equal(sub.subdir, 'skills/office')
  assert.equal(parseSourceSpec('https://example.com/pkg.tgz').kind, 'url')
  assert.equal(parseSourceSpec('some-pkg@1.2.3').name, 'some-pkg')
  assert.equal(parseSourceSpec('@scope/pkg@2.0.0').name, '@scope/pkg')

  assert.equal(npmNameFromSpec('foo@1.0.0'), 'foo')
  assert.equal(npmNameFromSpec('@s/f@1.0.0'), '@s/f')
  assert.equal(npmNameFromSpec('github:a/b'), '')
  assert.equal(npmNameFromSpec('https://x/y.tgz'), '')
})

test('skillRootFor: 默认 $DSH_HOME/skills，scope 走 .dsh/skills，不碰 ~/.agents', async () => {
  const home = await makeHome()
  try {
    assert.equal(skillRootFor('', home.deps), path.join(home.dshHome, 'skills'))
    const ws = path.join(home.dir, 'ws')
    assert.equal(skillRootFor(ws, home.deps), path.join(ws, '.dsh', 'skills'))
    assert.ok(!skillRootFor('', home.deps).includes('.agents'))
  } finally {
    await cleanup(home.dir)
  }
})

test('pluginArgsFor: 有 pnpm-workspace.yaml 时 add 带 -w', () => {
  assert.deepEqual(pluginArgsFor(false, ['add', 'x']), ['add', 'x'])
  assert.deepEqual(pluginArgsFor(true, ['add', 'x']), ['add', '-w', 'x'])
  assert.deepEqual(pluginArgsFor(true, ['remove', 'x']), ['remove', '-w', 'x'])
  assert.deepEqual(pluginArgsFor(true, ['list']), ['list'])
})

test('resolveProfileDir: 默认 $DSH_HOME/profiles/desktop，可覆盖', () => {
  assert.equal(resolveProfileDir({ dshHome: '/x/.dsh', env: {} }), path.join('/x/.dsh', 'profiles', 'desktop'))
  assert.equal(
    resolveProfileDir({ dshHome: '/x/.dsh', env: {}, profile: 'web' }),
    path.join('/x/.dsh', 'profiles', 'web'),
  )
  assert.equal(resolveProfileDir({ profileDir: '/p/desk' }, {}), path.resolve('/p/desk'))
})

test('defaultRunPnpm: 失败不抛异常（不联网的命令）', async () => {
  const res = await defaultRunPnpm(['--definitely-not-a-pnpm-flag'], { cwd: os.tmpdir(), timeoutMs: 5000 })
  assert.equal(typeof res.ok, 'boolean')
  if (!res.ok) {
    assert.equal(typeof res.reason, 'string')
    assert.equal(res.ok, false)
  }
})

// ---------------------------------------------------------------------------
// §4 installSkill — local 渠道
// ---------------------------------------------------------------------------

test('installSkill(local 目录式): 整目录复制到 $DSH_HOME/skills/<name>', async () => {
  const home = await makeHome()
  try {
    const src = await makeDirSkill(home.dir, 'src-skill', { name: 'office-xlsx', description: LONG_DESC, extra: { a: 1 } })
    const res = await installSkill({ channel: 'local', path: src }, home.deps)

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.name, 'office-xlsx')
    assert.equal(res.mode, 'copy')
    assert.equal(res.scope, '')
    assert.equal(res.kind, 'dir')
    assert.equal(res.skipped, false)
    assert.equal(res.targetPath, path.join(home.dshHome, 'skills', 'office-xlsx'))
    assert.equal(res.skillDir, res.targetPath)

    assert.equal(await fsp.readFile(path.join(res.targetPath, 'SKILL.md'), 'utf8').then((t) => t.includes('office-xlsx')), true)
    assert.equal(await fsp.stat(path.join(res.targetPath, 'notes.md')).then((s) => s.isFile()), true)
    assert.equal(await fsp.stat(path.join(res.targetPath, 'assets', 'data.json')).then((s) => s.isFile()), true)

    const listing = await listInstalledSkills('', home.deps)
    assert.equal(listing.ok, true)
    assert.ok(listing.names.includes('office-xlsx'))
    assert.equal(listing.count, 1)
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(local 扁平 .md): 复制成 <root>/<name>.md', async () => {
  const home = await makeHome()
  try {
    const src = await makeFlatSkill(home.dir, 'flat-source.md', { name: 'office-docs', description: LONG_DESC })
    const res = await installSkill({ channel: 'local', path: src }, home.deps)

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.kind, 'flat')
    assert.equal(res.targetPath, path.join(home.dshHome, 'skills', 'office-docs.md'))
    assert.equal(res.skillDir, path.join(home.dshHome, 'skills'))
    assert.match(await fsp.readFile(res.targetPath, 'utf8'), /name: office-docs/)

    const listing = await listInstalledSkills('', home.deps)
    assert.deepEqual(listing.names, ['office-docs'])
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(scope=workspace): 装到 <ws>/.dsh/skills，全局根本不受影响', async () => {
  const home = await makeHome()
  try {
    const ws = path.join(home.dir, 'my-workspace')
    const src = await makeDirSkill(home.dir, 'src-ws', { name: 'ws-skill', description: LONG_DESC })
    const res = await installSkill({ channel: 'local', path: src, scope: ws }, home.deps)

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.scope, ws)
    assert.equal(res.targetPath, path.join(ws, '.dsh', 'skills', 'ws-skill'))
    assert.equal(await fsp.stat(path.join(ws, '.dsh', 'skills', 'ws-skill', 'SKILL.md')).then((s) => s.isFile()), true)

    const globalRoot = path.join(home.dshHome, 'skills')
    await assert.rejects(fsp.stat(globalRoot))
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: 目标已存在且未 overwrite → Ok({skipped:true})，原内容不动', async () => {
  const home = await makeHome()
  try {
    const first = await makeDirSkill(home.dir, 'src-a', { name: 'dup-skill', description: LONG_DESC })
    const a = await installSkill({ channel: 'local', path: first }, home.deps)
    assert.equal(a.ok, true, a.reason)

    const second = await makeDirSkill(home.dir, 'src-b', { name: 'dup-skill', description: `${LONG_DESC}（新版）` })
    const b = await installSkill({ channel: 'local', path: second }, home.deps)
    assert.equal(b.ok, true)
    assert.equal(b.skipped, true)
    assert.equal(b.targetPath, a.targetPath)
    assert.ok(!(await fsp.readFile(path.join(b.targetPath, 'SKILL.md'), 'utf8')).includes('新版'))
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(overwrite): 覆盖成功，且技能目录仍然只有一个', async () => {
  const home = await makeHome()
  try {
    const first = await makeDirSkill(home.dir, 'src-a', { name: 'ow-skill', description: LONG_DESC })
    const a = await installSkill({ channel: 'local', path: first }, home.deps)
    assert.equal(a.ok, true)

    const second = await makeDirSkill(home.dir, 'src-b', { name: 'ow-skill', description: `${LONG_DESC}（新版）` })
    const b = await installSkill({ channel: 'local', path: second, overwrite: true }, home.deps)
    assert.equal(b.ok, true, b.reason)
    assert.equal(b.skipped, false)
    assert.match(await fsp.readFile(path.join(b.targetPath, 'SKILL.md'), 'utf8'), /新版/)

    const entries = await fsp.readdir(path.join(home.dshHome, 'skills'))
    assert.deepEqual(entries.sort(), ['ow-skill'])
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: 非法 frontmatter 一律 EUNSUPPORTED 且不落盘', async () => {
  const home = await makeHome()
  const cases = [
    { label: 'name 非 kebab-case', body: `---\nname: Office_XLSX\ndescription: ${LONG_DESC}\n---\n` },
    { label: 'description 太短', body: `---\nname: tiny\ndescription: 短\n---\n` },
    { label: '缺 description', body: '---\nname: nodesc\n---\n' },
    { label: '缺 name', body: `---\ndescription: ${LONG_DESC}\n---\n` },
    { label: '没有 frontmatter', body: '# 裸 markdown\n' },
  ]
  try {
    for (const c of cases) {
      const src = path.join(home.dir, `bad-${c.label.length}-${Math.random().toString(36).slice(2)}.md`)
      await writeFileRec(src, c.body)
      const res = await installSkill({ channel: 'local', path: src }, home.deps)
      assert.equal(res.ok, false, `${c.label} 应被拒绝`)
      assert.equal(res.code, 'EUNSUPPORTED', c.label)
      assert.ok(res.reason.length > 0)
    }
    await assert.rejects(fsp.stat(path.join(home.dshHome, 'skills')))
    assert.deepEqual(await listInstalledSkills('', home.deps).then((r) => r.names), [])
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: 源不存在 / 目录缺 SKILL.md / 非 .md → ESOLVE 或 EUNSUPPORTED', async () => {
  const home = await makeHome()
  try {
    const missing = await installSkill({ channel: 'local', path: path.join(home.dir, 'nope') }, home.deps)
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'ESOURCE_UNRESOLVED')

    const emptyDir = path.join(home.dir, 'empty-dir')
    await fsp.mkdir(emptyDir, { recursive: true })
    const noMd = await installSkill({ channel: 'local', path: emptyDir }, home.deps)
    assert.equal(noMd.ok, false)
    assert.equal(noMd.code, 'ESOURCE_UNRESOLVED')

    const txt = path.join(home.dir, 'skill.txt')
    await writeFileRec(txt, 'x')
    const badExt = await installSkill({ channel: 'local', path: txt }, home.deps)
    assert.equal(badExt.ok, false)
    assert.equal(badExt.code, 'EUNSUPPORTED')
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: 未知渠道 → EUNSUPPORTED，不抛异常', async () => {
  const home = await makeHome()
  try {
    const res = await installSkill({ channel: 'carrier-pigeon', path: 'x' }, home.deps)
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EUNSUPPORTED')
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: 原子写——rename 失败时不留下半个技能目录', async () => {
  const home = await makeHome()
  try {
    const src = await makeDirSkill(home.dir, 'src-fail', { name: 'atomic-skill', description: LONG_DESC })
    const fsMock = Object.create(fsp)
    let renames = 0
    fsMock.rename = async (...args) => {
      renames += 1
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
    }
    const res = await installSkill({ channel: 'local', path: src }, { ...home.deps, fs: fsMock })

    assert.equal(renames > 0, true)
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EIO')
    const root = path.join(home.dshHome, 'skills')
    const entries = await fsp.readdir(root).catch(() => [])
    assert.deepEqual(entries.filter((e) => e === 'atomic-skill'), [])
    assert.deepEqual(entries.filter((e) => e.startsWith('.tmp-')), [])
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: overwrite 时 rename 失败会把旧版本放回原位（技能不丢）', async () => {
  const home = await makeHome()
  try {
    const src = await makeDirSkill(home.dir, 'src-v1', { name: 'keep-skill', description: LONG_DESC })
    const first = await installSkill({ channel: 'local', path: src }, home.deps)
    assert.equal(first.ok, true)

    const src2 = await makeDirSkill(home.dir, 'src-v2', { name: 'keep-skill', description: `${LONG_DESC}（v2）` })
    // 第二次 rename（staged → target）失败：先备份的旧版本必须回到原位。
    let n = 0
    const fsMock = Object.create(fsp)
    fsMock.rename = async (...args) => {
      n += 1
      if (n === 2) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return await fsp.rename(...args)
    }
    const res = await installSkill({ channel: 'local', path: src2, overwrite: true }, { ...home.deps, fs: fsMock })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EIO')

    const text = await fsp.readFile(path.join(home.dshHome, 'skills', 'keep-skill', 'SKILL.md'), 'utf8')
    assert.match(text, /keep-skill/)
    assert.ok(!text.includes('v2'))
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(npm): pnpm 在临时目录里跑，成功后从包内 skills/ 抽取并装好', async () => {
  const home = await makeHome()
  try {
    const runPnpm = fakePnpm({
      packages: [{ name: '@acme/skills-pack', skills: [{ name: 'office-pack', description: LONG_DESC }] }],
    })
    const res = await installSkill(
      { channel: 'npm', package: '@acme/skills-pack@1.2.3' },
      { ...home.deps, runPnpm },
    )

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.name, 'office-pack')
    assert.equal(res.targetPath, path.join(home.dshHome, 'skills', 'office-pack'))
    assert.match(await fsp.readFile(path.join(res.targetPath, 'SKILL.md'), 'utf8'), /office-pack/)

    assert.equal(runPnpm.calls.length, 1)
    const { args, opts } = runPnpm.calls[0]
    assert.equal(args[0], 'add')
    assert.equal(args[1], '@acme/skills-pack@1.2.3')
    assert.equal(args[2], '--dir')
    assert.equal(typeof opts.timeoutMs, 'number')
    // 临时目录已清理
    await assert.rejects(fsp.stat(args[3]))
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(github): spec 原样透传给 pnpm，包根 SKILL.md 也能作为技能', async () => {
  const home = await makeHome()
  try {
    const runPnpm = fakePnpm({
      packages: [{ name: 'gh-pkg', selfSkill: { name: 'gh-skill', description: LONG_DESC } }],
    })
    const spec = 'github:owner/repo#v1.0.0'
    const res = await installSkill({ channel: 'github', package: spec }, { ...home.deps, runPnpm })
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.name, 'gh-skill')
    assert.equal(runPnpm.calls[0].args[1], spec)
    assert.equal(await fsp.stat(path.join(home.dshHome, 'skills', 'gh-skill', 'SKILL.md')).then((s) => s.isFile()), true)
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(npm): pnpm 失败 → EINSTALL_FAILED，且不落盘', async () => {
  const home = await makeHome()
  try {
    const runPnpm = fakePnpm({ fail: true })
    const res = await installSkill({ channel: 'npm', package: 'broken-pkg' }, { ...home.deps, runPnpm })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EINSTALL_FAILED')
    assert.match(res.reason, /ERR_PNPM_FETCH_404|失败/)
    assert.equal(res.detail.code, 1)
    await assert.rejects(fsp.stat(path.join(home.dshHome, 'skills')))
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(npm): runPnpm 抛异常也被折成 EINSTALL_FAILED', async () => {
  const home = await makeHome()
  try {
    const runPnpm = async () => {
      throw new Error('spawn pnpm ENOENT')
    }
    const res = await installSkill({ channel: 'npm', package: 'x' }, { ...home.deps, runPnpm })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EINSTALL_FAILED')
    assert.match(res.reason, /ENOENT/)
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(npm): 包内多个技能需要 spec.name；指定不存在的名字 → ESOLVE', async () => {
  const home = await makeHome()
  try {
    const packages = [
      {
        name: 'multi-pack',
        skills: [
          { name: 'skill-a', description: LONG_DESC },
          { name: 'skill-b', description: LONG_DESC },
        ],
      },
    ]
    const ambiguous = await installSkill({ channel: 'npm', package: 'multi-pack' }, { ...home.deps, runPnpm: fakePnpm({ packages }) })
    assert.equal(ambiguous.ok, false)
    assert.equal(ambiguous.code, 'ESOURCE_UNRESOLVED')
    assert.deepEqual(ambiguous.detail.available.sort(), ['skill-a', 'skill-b'])

    const picked = await installSkill(
      { channel: 'npm', package: 'multi-pack', name: 'skill-b' },
      { ...home.deps, runPnpm: fakePnpm({ packages }) },
    )
    assert.equal(picked.ok, true, picked.reason)
    assert.equal(picked.name, 'skill-b')

    const wrong = await installSkill(
      { channel: 'npm', package: 'multi-pack', name: 'nope' },
      { ...home.deps, runPnpm: fakePnpm({ packages }) },
    )
    assert.equal(wrong.ok, false)
    assert.equal(wrong.code, 'ESOURCE_UNRESOLVED')
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill(npm): 包里没有 skills/ 也没有 SKILL.md → ESOLVE', async () => {
  const home = await makeHome()
  try {
    const res = await installSkill(
      { channel: 'npm', package: 'plain-lib' },
      { ...home.deps, runPnpm: fakePnpm({ packages: [{ name: 'plain-lib' }] }) },
    )
    assert.equal(res.ok, false)
    assert.equal(res.code, 'ESOURCE_UNRESOLVED')
  } finally {
    await cleanup(home.dir)
  }
})

test('installSkill: spec.name 与实际 frontmatter 不一致 → EUNSUPPORTED', async () => {
  const home = await makeHome()
  try {
    const src = await makeDirSkill(home.dir, 'src-named', { name: 'real-name', description: LONG_DESC })
    const res = await installSkill({ channel: 'local', path: src, name: 'other-name' }, home.deps)
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EUNSUPPORTED')
  } finally {
    await cleanup(home.dir)
  }
})

test('listInstalledSkills: 空目录 → Ok，跳过临时目录与非技能文件', async () => {
  const home = await makeHome()
  try {
    const root = path.join(home.dshHome, 'skills')
    await fsp.mkdir(path.join(root, '.tmp-stale-1-2'), { recursive: true })
    await writeFileRec(path.join(root, 'README.md'), '# not a skill\n')
    const res = await listInstalledSkills('', home.deps)
    assert.equal(res.ok, true)
    assert.deepEqual(res.names, [])

    await makeFlatSkill(root, 'flat-one.md', { name: 'flat-one', description: LONG_DESC })
    await makeDirSkill(root, 'dir-one', { name: 'dir-one', description: LONG_DESC })
    const again = await listInstalledSkills('', home.deps)
    assert.deepEqual(again.names, ['dir-one', 'flat-one'])
    assert.equal(again.count, 2)
  } finally {
    await cleanup(home.dir)
  }
})

test('listInstalledSkills: 也能看到别的工具用 link 模式装的技能（符号链接目录）', async (t) => {
  const home = await makeHome()
  try {
    const root = path.join(home.dshHome, 'skills')
    await fsp.mkdir(root, { recursive: true })
    const external = await makeDirSkill(home.dir, 'external-skill', { name: 'linked-skill', description: LONG_DESC })
    try {
      await fsp.symlink(external, path.join(root, 'linked-skill'), 'junction')
    } catch (e) {
      t.skip(`符号链接不可用：${e.code || e.message}`)
      return
    }
    const res = await listInstalledSkills('', home.deps)
    assert.deepEqual(res.names, ['linked-skill'])
  } finally {
    await cleanup(home.dir)
  }
})

// ---------------------------------------------------------------------------
// §5 installPlugin
// ---------------------------------------------------------------------------

async function makeProfile(root, { bundles = ['@deepseek-ai/dsh-base'], deps = {} } = {}) {
  const profileDir = path.join(root, 'profiles', 'desktop')
  await writeFileRec(
    path.join(profileDir, 'package.json'),
    `${JSON.stringify({ name: 'dsh-profile-desktop', private: true, dependencies: deps, dsh: { profile: { bundles } } }, null, 2)}\n`,
  )
  await writeFileRec(path.join(profileDir, PATCH_FILENAME), PATCH_BODY)
  return profileDir
}

function fakePatchLayer({ fail = false } = {}) {
  const calls = []
  // 模拟 patch-layer 的真实语义：读补丁文件，已有同 id 就不重复插，并真的把行写进去。
  const layer = {
    calls,
    async ensureInsertRow(patchPath, rowId, packageName, config) {
      calls.push([patchPath, rowId, packageName, config])
      if (fail) return { ok: false, code: 'EPATCH_INVALID', reason: '补丁层解析失败（mock）' }
      const current = await fsp.readFile(String(patchPath), 'utf8').catch(() => '')
      if (new RegExp(`^\\s*-?\\s*id:\\s*["']?${String(rowId)}["']?\\s*$`, 'm').test(current)) {
        return { ok: true, added: false }
      }
      const block = `- insert:\n    - id: ${rowId}\n      name: '${packageName}'\n`
      await fsp.appendFile(String(patchPath), block)
      return { ok: true, added: true }
    },
  }
  return layer
}

async function readManifest(profileDir) {
  return JSON.parse(await fsp.readFile(path.join(profileDir, 'package.json'), 'utf8'))
}

test('installPlugin: 首次安装 → pnpm + ensureInsertRow + 只首次追加 bundles，needsRestart=true', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    const runPnpm = fakePnpm({ packages: [{ name: 'dsh-demo-plugin' }] })
    const patchLayer = fakePatchLayer()

    const res = await installPlugin(
      { channel: 'npm', package: 'dsh-demo-plugin', rowId: 'dsh-demo-plugin', config: { verbose: true } },
      { ...home.deps, runPnpm, patchLayer, profileDir },
    )

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.rowId, 'dsh-demo-plugin')
    assert.equal(res.packageName, 'dsh-demo-plugin')
    assert.equal(res.installed, true)
    assert.equal(res.installedNow, true)
    assert.equal(res.alreadyInstalled, false)
    assert.equal(res.needsRestart, true)
    assert.equal(res.skipped, false)
    assert.equal(res.patchPath, path.join(profileDir, PATCH_FILENAME))
    assert.equal(res.bundlesAdded, true)
    assert.equal(res.insertAdded, true)

    assert.equal(runPnpm.calls.length, 1)
    assert.equal(runPnpm.calls[0].args[0], 'add')
    assert.equal(runPnpm.calls[0].args[1], 'dsh-demo-plugin')
    assert.equal(runPnpm.calls[0].opts.cwd, profileDir)

    assert.equal(patchLayer.calls.length, 1)
    assert.deepEqual(patchLayer.calls[0], [
      path.join(profileDir, PATCH_FILENAME),
      'dsh-demo-plugin',
      'dsh-demo-plugin',
      { verbose: true },
    ])

    const manifest = await readManifest(profileDir)
    assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'dsh-demo-plugin'])
    assert.equal(await isPluginInstalled(profileDir, 'dsh-demo-plugin', home.deps), true)
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: 已装幂等 → 不再 pnpm add，bundles 不重复，needsRestart=false', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    const first = await installPlugin(
      { channel: 'npm', package: 'dsh-demo-plugin', rowId: 'dsh-demo-plugin' },
      { ...home.deps, runPnpm: fakePnpm({ packages: [{ name: 'dsh-demo-plugin' }] }), patchLayer: fakePatchLayer(), profileDir },
    )
    assert.equal(first.ok, true, first.reason)
    const bundlesAfterFirst = (await readManifest(profileDir)).dsh.profile.bundles

    const runPnpm = fakePnpm({ packages: [{ name: 'dsh-demo-plugin' }] })
    const patchLayer = fakePatchLayer()
    const second = await installPlugin(
      { channel: 'npm', package: 'dsh-demo-plugin', rowId: 'dsh-demo-plugin' },
      { ...home.deps, runPnpm, patchLayer, profileDir },
    )

    assert.equal(second.ok, true, second.reason)
    assert.equal(second.alreadyInstalled, true)
    assert.equal(second.installedNow, false)
    assert.equal(second.skipped, true)
    assert.equal(second.bundlesAdded, false)
    assert.equal(second.needsRestart, false)
    assert.equal(runPnpm.calls.length, 0)
    // insert 行仍然幂等检查一次（patch-layer 自己保证不重复插）
    assert.equal(patchLayer.calls.length, 1)

    const bundlesAfterSecond = (await readManifest(profileDir)).dsh.profile.bundles
    assert.deepEqual(bundlesAfterSecond, bundlesAfterFirst)
    assert.equal(bundlesAfterSecond.filter((b) => b === 'dsh-demo-plugin').length, 1)
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: bundles 里已有该包时不会再加一遍（只首次加一次）', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir, {
      bundles: ['@deepseek-ai/dsh-base', 'already-listed'],
    })
    const res = await installPlugin(
      { channel: 'npm', package: 'already-listed', rowId: 'already-listed', force: true },
      { ...home.deps, runPnpm: fakePnpm({ packages: [{ name: 'already-listed' }] }), patchLayer: fakePatchLayer(), profileDir },
    )
    assert.equal(res.ok, true, res.reason)
    assert.equal(res.bundlesAdded, false)
    const manifest = await readManifest(profileDir)
    assert.equal(manifest.dsh.profile.bundles.filter((b) => b === 'already-listed').length, 1)
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: 已有 pnpm-workspace.yaml 时 add 带 -w', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    await writeFileRec(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
    const runPnpm = fakePnpm({ packages: [{ name: 'ws-plugin' }] })
    const res = await installPlugin(
      { channel: 'npm', package: 'ws-plugin', rowId: 'ws-plugin' },
      { ...home.deps, runPnpm, patchLayer: fakePatchLayer(), profileDir },
    )
    assert.equal(res.ok, true, res.reason)
    assert.deepEqual(runPnpm.calls[0].args, ['add', '-w', 'ws-plugin', '--dir', profileDir])
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: pnpm 失败 → EINSTALL_FAILED，patch 与 bundles 都不动', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    const patchLayer = fakePatchLayer()
    const res = await installPlugin(
      { channel: 'github', package: 'github:owner/repo#v1', rowId: 'gh-plugin' },
      { ...home.deps, runPnpm: fakePnpm({ fail: true }), patchLayer, profileDir },
    )
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EINSTALL_FAILED')
    assert.equal(res.detail.timedOut, false)
    assert.equal(patchLayer.calls.length, 0)
    assert.deepEqual((await readManifest(profileDir)).dsh.profile.bundles, ['@deepseek-ai/dsh-base'])
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: patch-layer 失败 → 如实上报 EPATCH_INVALID + partiallyApplied', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    const res = await installPlugin(
      { channel: 'npm', package: 'half-plugin', rowId: 'half-plugin' },
      { ...home.deps, runPnpm: fakePnpm({ packages: [{ name: 'half-plugin' }] }), patchLayer: fakePatchLayer({ fail: true }), profileDir },
    )
    assert.equal(res.ok, false)
    assert.equal(res.code, 'EPATCH_INVALID')
    assert.deepEqual(res.detail.partiallyApplied, { pnpmInstalled: true, insertRow: false, bundleAdded: false })
    assert.equal(res.detail.installed, true)
    assert.equal(res.detail.needsRestart, true)
    // bundles 没被写
    assert.deepEqual((await readManifest(profileDir)).dsh.profile.bundles, ['@deepseek-ai/dsh-base'])
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: rowId / package 校验与 profile 缺失', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    const noRow = await installPlugin({ channel: 'npm', package: 'x' }, { ...home.deps, profileDir })
    assert.equal(noRow.ok, false)
    assert.equal(noRow.code, 'EUNSUPPORTED')

    const badRow = await installPlugin(
      { channel: 'npm', package: 'x', rowId: 'Bad_Row' },
      { ...home.deps, profileDir },
    )
    assert.equal(badRow.ok, false)
    assert.equal(badRow.code, 'EUNSUPPORTED')

    const noPkg = await installPlugin({ channel: 'npm', rowId: 'some-row' }, { ...home.deps, profileDir })
    assert.equal(noPkg.ok, false)
    assert.equal(noPkg.code, 'ESOURCE_UNRESOLVED')

    const badChannel = await installPlugin(
      { channel: 'local', package: 'x', rowId: 'some-row' },
      { ...home.deps, profileDir },
    )
    assert.equal(badChannel.ok, false)
    assert.equal(badChannel.code, 'EUNSUPPORTED')

    const missingProfile = path.join(home.dir, 'profiles', 'nope')
    const res = await installPlugin(
      { channel: 'npm', package: 'x', rowId: 'some-row' },
      { ...home.deps, profileDir: missingProfile, runPnpm: fakePnpm({}), patchLayer: fakePatchLayer() },
    )
    assert.equal(res.ok, false)
    assert.equal(res.code, 'ENOTFOUND')
  } finally {
    await cleanup(home.dir)
  }
})

test('isPluginInstalled: dependencies 命中 / node_modules 命中 / 都没有 → false', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir, { deps: { 'dep-hit': '1.0.0' } })
    assert.equal(await isPluginInstalled(profileDir, 'dep-hit', home.deps), true)
    assert.equal(await isPluginInstalled(profileDir, 'nope', home.deps), false)

    await writeFileRec(path.join(profileDir, 'node_modules', 'nm-hit', 'package.json'), '{"name":"nm-hit"}')
    assert.equal(await isPluginInstalled(profileDir, 'nm-hit', home.deps), true)

    await writeFileRec(path.join(profileDir, 'node_modules', '@scope', 'pkg', 'package.json'), '{"name":"@scope/pkg"}')
    assert.equal(await isPluginInstalled(profileDir, '@scope/pkg', home.deps), true)

    assert.equal(await isPluginInstalled(path.join(home.dir, 'missing'), 'x', home.deps), false)
    assert.equal(await isPluginInstalled(profileDir, '', home.deps), false)
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: packageName 可与 spec 分离（github spec 用包名做 row/bundle）', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir, {
      deps: {},
    })
    const runPnpm = fakePnpm({ packages: [{ name: 'gh-named-plugin' }] })
    const res = await installPlugin(
      {
        channel: 'github',
        package: 'github:owner/repo#abc123',
        packageName: 'gh-named-plugin',
        rowId: 'gh-named-plugin',
      },
      { ...home.deps, runPnpm, patchLayer: fakePatchLayer(), profileDir },
    )
    assert.equal(res.ok, true, res.reason)
    assert.equal(runPnpm.calls[0].args[1], 'github:owner/repo#abc123')
    assert.deepEqual((await readManifest(profileDir)).dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'gh-named-plugin'])
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: github spec 未给 packageName 时从 dependencies 增量推导包名', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir, { deps: { '@deepseek-ai/dsh-base': '1.0.0' } })
    const runPnpm = fakePnpm({ packages: [{ name: 'derived-plugin' }] })
    const patchLayer = fakePatchLayer()
    const res = await installPlugin(
      { channel: 'github', package: 'github:owner/repo#deadbeef', rowId: 'derived-plugin' },
      { ...home.deps, runPnpm, patchLayer, profileDir },
    )

    assert.equal(res.ok, true, res.reason)
    assert.equal(res.packageName, 'derived-plugin')
    assert.deepEqual(res.dependencyDiff, ['derived-plugin'])
    // insert 行与 bundles 都必须拿到真实包名，而不是 github: spec
    assert.equal(patchLayer.calls[0][2], 'derived-plugin')
    assert.deepEqual((await readManifest(profileDir)).dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'derived-plugin'])
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: github spec 装完 dependencies 无变化 → ESOLVE，要求显式 packageName', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir)
    // 模拟 pnpm 没写 dependencies（--no-save / 缓存命中等）
    const runPnpm = async () => ({ ok: true, code: 0, stdout: '', stderr: '' })
    const res = await installPlugin(
      { channel: 'github', package: 'github:owner/repo#x', rowId: 'gh-plugin' },
      { ...home.deps, runPnpm, patchLayer: fakePatchLayer(), profileDir },
    )
    assert.equal(res.ok, false)
    assert.equal(res.code, 'ESOURCE_UNRESOLVED')
    assert.match(res.reason, /packageName/)
  } finally {
    await cleanup(home.dir)
  }
})

test('installPlugin: 契约 §1.2 —— 不卸载、不从 bundles 摘名字（release 不归本模块）', async () => {
  const home = await makeHome()
  try {
    const profileDir = await makeProfile(home.dir, { bundles: ['@deepseek-ai/dsh-base', 'other-plugin'] })
    const res = await installPlugin(
      { channel: 'npm', package: 'other-plugin', rowId: 'other-plugin', force: true },
      { ...home.deps, runPnpm: fakePnpm({ packages: [{ name: 'other-plugin' }] }), patchLayer: fakePatchLayer(), profileDir },
    )
    assert.equal(res.ok, true, res.reason)
    const bundles = (await readManifest(profileDir)).dsh.profile.bundles
    assert.deepEqual(bundles, ['@deepseek-ai/dsh-base', 'other-plugin'])
    // node_modules 里的东西一个没少
    assert.equal(await fsp.stat(path.join(profileDir, 'node_modules', 'other-plugin', 'package.json')).then((s) => s.isFile()), true)
  } finally {
    await cleanup(home.dir)
  }
})

test('skill package specs reject flags and shell syntax before invoking the package manager', async () => {
  for (const spec of ['--config.ignore-scripts=false', 'bad package', 'github:me/repo#bad&arg']) {
    let called = false
    const installed = await installSkill({ channel: spec.startsWith('github:') ? 'github' : 'npm', package: spec },
      { runPnpm: async () => { called = true } })
    assert.equal(installed.ok, false)
    assert.equal(called, false)
  }
})

test('skill package installation always disables lifecycle scripts', async () => {
  let argv
  await installSkill({ channel: 'npm', package: 'demo@1.0.0' }, { runPnpm: async args => { argv = args } })
  assert.ok(argv.includes('--ignore-scripts'))
})
