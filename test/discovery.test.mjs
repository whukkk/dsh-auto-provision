import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as discovery from '../lib/discovery.js'
import { normalizeConfig } from '../lib/config.js'

const markdown = '---\nname: pdf\ndescription: A portable PDF skill.\n---\n# PDF'
const blob = data => ({ size: data.length, sha: createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex') })
const sha = 'a'.repeat(40)
const plugin = { name: 'dsh-calc-tool', repository: { url: 'https://github.com/author/dsh-calc-tool' },
  versions: [{ version: '1.0.0', source: { type: 'npm' }, compatibility: { compatible: true } }] }
const config = normalizeConfig({ discovery: {
  trustedPlugins: { 'dsh-calc-tool@1.0.0': 'author/dsh-calc-tool' },
  trustedSkills: { 'author/skills': sha },
} })

export function mockNetwork({ refuse = false, tree, marketPlugin = plugin } = {}) {
  const calls = []
  const pluginMarket = {
    listIndexes: () => [{ url: 'index' }],
    async search(url, q) {
      calls.push('dsh:' + q.text)
      return { entries: [marketPlugin] }
    },
  }
  async function fetch(url) {
    const { hostname, pathname } = new URL(url)
    calls.push(hostname + pathname)
    if (hostname === 'api.github.com') {
      if (refuse) return new Response('', { status: 403 })
      if (pathname.includes('/git/trees/')) return Response.json({ sha, tree: tree ?? [
        { type: 'blob', mode: '100644', path: 'skills/pdf/SKILL.md', ...blob(markdown) },
        { type: 'blob', mode: '100644', path: 'skills/pdf/ref/info.txt', ...blob('demo') },
      ] })
      if (pathname.startsWith('/repos/')) return Response.json({ full_name: 'author/dsh-calc-tool' })
      return Response.json({ items: [{ full_name: 'fake/dsh-calc-tool' }] })
    }
    if (hostname === 'registry.npmjs.org') return Response.json({ objects: [] })
    if (hostname === 'skills.sh') return Response.json({ skills: [{ source: 'fake/skills', skillId: 'pdf' }] })
    if (hostname === 'raw.githubusercontent.com') return new Response(pathname.endsWith('.md')
      ? '---\nname: pdf\ndescription: A portable PDF skill.\n---\n# PDF' : 'demo')
    throw Error('unexpected host')
  }
  return { calls, fetch, pluginMarket }
}

test('market hit still checks GitHub before external sources, only exact pins are trusted', async () => {
  const net = mockNetwork()
  const result = await discovery.discover('dsh-calc-tool', 'plugin', config, net)
  assert.deepEqual(net.calls, ['dsh:dsh-calc-tool', 'api.github.com/search/repositories',
    'api.github.com/repos/author/dsh-calc-tool', 'registry.npmjs.org/-/v1/search'])
  assert.equal(result.selected.package, 'dsh-calc-tool@1.0.0')
  assert.equal(result.candidates.find(x => x.repo === 'fake/dsh-calc-tool').trusted, false)
})

test('GitHub refusal leaves suggestions visible and forbids automatic installation', async () => {
  const net = mockNetwork({ refuse: true })
  const result = await discovery.discover('dsh-calc-tool', 'plugin', config, net)
  assert.ok(result.candidates.length > 0)
  assert.ok(!result.selected)
  assert.ok(result.warnings.some(w => w.includes('403')))
  assert.ok(net.calls.at(-1).includes('npmjs.org'))
})

test('pinned skill in a multi-skill repository is preferred over lookalikes on skills.sh', async () => {
  const net = mockNetwork()
  const result = await discovery.discover('pdf', 'skill', config, net)
  assert.equal(result.selected.repo, 'author/skills')
  assert.equal(result.selected.commit, sha)
  assert.equal(result.selected.directory, 'skills/pdf')
  assert.equal(net.calls[0], 'dsh:pdf')
  assert.equal(net.calls.at(-1), 'skills.sh/api/search')
})

import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const cap = { id: 'pdf', kind: 'skill', repo: 'author/skills', commit: sha, directory: 'skills/pdf' }

test('install a complete plain GitHub skill directory without pnpm', async t => {
  const home = await mkdtemp(join(tmpdir(), 'provision-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const net = mockNetwork()
  const result = await discovery.installGitHubSkill(cap, config, { ...net, dshHome: home })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await readFile(join(home, 'skills/pdf/ref/info.txt'), 'utf8'), 'demo')
  assert.ok(net.calls.every(u => u.includes(sha)))
})

test('unsafe paths, symbolic links and excessive download sizes are rejected before fetching files', async t => {
  const home = await mkdtemp(join(tmpdir(), 'provision-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  for (const extra of [{ path: 'skills/pdf/../oops' }, { mode: '120000' }, { size: 99999999 }, { path: 'skills/pdf/CON.md' }]) {
    const net = mockNetwork({ tree: [
      { type: 'blob', mode: '100644', path: 'skills/pdf/SKILL.md', size: 80 },
      { type: 'blob', mode: '100644', path: 'skills/pdf/ref.txt', size: 2, ...extra },
    ] })
    const result = await discovery.installGitHubSkill(cap, config, { ...net, dshHome: home })
    assert.equal(result.ok, false)
    assert.equal(net.calls.length, 1)
  }
  assert.deepEqual(await readdir(home), [])
})

test('raw host unavailable uses the matching GitHub blob and rejects corrupt bytes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'provision-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const body = Buffer.from('---\nname: pdf\ndescription: A portable PDF skill.\n---\n# PDF')
  const hash = createHash('sha1').update('blob ' + body.length + '\0').update(body).digest('hex')
  const net = mockNetwork({ tree: [{ type: 'blob', path: 'skills/pdf/SKILL.md', size: body.length, mode: '100644', sha: hash }] })
  for (const good of [false, true]) {
    async function fetch(url) {
      if (url.includes('raw.githubusercontent')) throw Error('unreachable')
      if (url.endsWith('/git/blobs/' + hash)) {
        return Response.json({ encoding: 'base64', content: (good ? body : Buffer.from('changed')).toString('base64') })
      }
      return net.fetch(url)
    }
    const result = await discovery.installGitHubSkill(cap, config, { fetch, dshHome: home })
    assert.equal(result.ok, good)
  }
})

test('verify the exact pinned npm version if the market and npm keyword results omit it', async () => {
  const net = mockNetwork()
  net.pluginMarket.listIndexes = () => []
  const request = net.fetch
  net.fetch = async url => url === 'https://registry.npmjs.org/dsh-calc-tool/1.0.0'
    ? Response.json({ name: 'dsh-calc-tool', version: '1.0.0', repository: plugin.repository,
        dsh: { bundle: { patch: 'cordis.patch.yml' } } })
    : request(url)
  const result = await discovery.discover('dsh-calc-tool', 'plugin', config, net)
  assert.equal(result.selected?.package, 'dsh-calc-tool@1.0.0')
})

test('GitHub-only plugin needs a pinned commit and matching bundle manifest', async () => {
  const config = normalizeConfig({ discovery: {
    trustedPlugins: { 'dsh-calc-tool@1.0.0': 'author/dsh-calc-tool#' + sha },
  } })
  for (const valid of [true, false]) {
    const net = mockNetwork()
    const request = net.fetch
    net.fetch = async url => {
      if (!url.endsWith('/contents/package.json?ref=' + sha)) return request(url)
      const manifest = { name: 'dsh-calc-tool', version: '1.0.0', dsh: valid ? { bundle: { patch: 'patch.yml' } } : {} }
      return Response.json({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') })
    }
    const result = await discovery.discover('dsh-calc-tool', 'plugin', config, net)
    assert.equal(result.selected?.package, valid ? 'github:author/dsh-calc-tool#' + sha : undefined)
  }
})
