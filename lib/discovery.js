import { createHash } from 'node:crypto'
import { installSkill } from './install-skill.js'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { npmName, repoName } from './bundles.js'

const github = 'https://api.github.com'
const indexUrl = 'https://awesome-dsh-plugin.com/plugins.json'
const list = value => Array.isArray(value) ? value : []
const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
export const commitId = /^[a-f0-9]{40}$/
export const validQuery = /^[a-z0-9][a-z0-9._-]{1,63}$/
const arrayLimit = 40 * 1024 * 1024

export async function download(url, deps, timeoutMs, max = 2 * 1024 * 1024) {
  const response = await (deps.fetch ?? fetch)(url, {
    signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    headers: { 'User-Agent': 'dsh-auto-provision' },
  })
  if (!response.ok) throw Error('HTTP ' + response.status)
  const chunks = []
  let received = 0
  for await (const chunk of response.body) {
    received += chunk.length
    if (received > max) throw Error('response too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function repoOf(url) {
  if (typeof url !== 'string') return
  const repo = /^(?:git\+)?https:\/\/github\.com\/([^/]+\/[^/#?]+?)(?:\.git)?\/?$/.exec(url)?.[1]
  return repo && repoName.test(repo) ? repo : undefined
}

async function cachedMarket(home) {
  if (!home) return
  const dir = join(home, 'dsh-market', 'catalog-served', 'v1')
  for (const file of await readdir(dir).catch(() => [])) {
    if (!/^[0-9a-f]+\.json$/.test(file)) continue
    const path = join(dir, file)
    try {
      if ((await stat(path)).size > arrayLimit) continue
      const cache = JSON.parse(await readFile(path, 'utf8'))
      if (cache.schema === 'dsh-market/catalog-served/v1' && cache.data?.name === 'awesome-dsh-plugin') return cache.data
    } catch { /* try the next cache */ }
  }
}

async function deadline(work, ms) {
  let timer
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('timeout')), ms)
    })])
  } finally { clearTimeout(timer) }
}

export async function skillTree(repo, commit, deps, ms) {
  if (!repoName.test(repo) || !commitId.test(commit)) throw Error('invalid GitHub pin')
  const url = github + '/repos/' + repo + '/git/trees/' + commit + '?recursive=1'
  const data = JSON.parse(await download(url, deps, ms, 8 * 1024 * 1024))
  if (data.truncated || !Array.isArray(data.tree)) throw Error('incomplete GitHub tree')
  return data.tree
}

export async function discover(query, kind, config, deps = {}) {
  const { enabled, timeoutMs: ms, trustedSkills, trustedPlugins } = config.discovery
  if (!config.enabled || !enabled) return { ok: false, code: 'EDISABLED', reason: '已关闭联网发现' }
  if (!validQuery.test(query) || !['skill', 'plugin'].includes(kind)) {
    return { ok: false, code: 'EQUERY', reason: '请提供简短的公开能力名，如 pdf 或 dsh-calc-tool' }
  }
  const candidates = []
  const warnings = []
  const json = async (url, limit) => JSON.parse(await download(url, deps, ms, limit))
  async function attempt(source, work) {
    try { return await work() }
    catch (e) {
      warnings.push(source + ': ' + (/^(HTTP \d+|timeout|response too large)$/.test(e.message) ? e.message : 'unavailable'))
    }
  }
  function add(source, type, id, repo, version) {
    if (type !== kind || typeof id !== 'string' || !npmName.test(id) || !repoName.test(repo ?? '')) return
    if (source === 'npm' && !id.includes(query) && !repo.toLowerCase().includes(query)) return
    const exact = id === query || id.split('/').at(-1) === query
    const score = exact ? 100 : id.includes(query) ? 50 : 10
    candidates.push({ source, kind, id, repo, version, trusted: false, score })
  }

  // 1. Native DSH market, then the community market's local snapshot or public feed.
  if (deps.pluginMarket) await attempt('dsh', async () => {
    const indexes = list(await deadline(deps.pluginMarket.listIndexes(), ms)).slice(0, 4)
    await Promise.all(indexes.map(({ url }) => attempt('dsh', async () => {
      const page = await deadline(deps.pluginMarket.search(url, {
        text: query, sort: { kind: 'relevance' }, offset: 0, limit: 12,
      }), ms)
      for (const item of list(page.entries)) {
        const v = list(item.versions).find(x => x.compatibility?.compatible !== false && x.source?.type === 'npm')
        const git = list(item.versions).find(x => x.source?.type === 'git')
        add('dsh', 'plugin', item.name, repoOf(item.repository?.url ?? git?.source.url), v?.version)
      }
    })))
  })
  if (!deps.pluginMarket || (!candidates.length && kind === 'plugin')) {
    await attempt('dsh-market', async () => {
      const catalog = await cachedMarket(deps.dshHome) ?? await json(indexUrl, arrayLimit)
      let fuzzy = 0
      for (const item of list(catalog.plugins)) {
        const name = item?.npm ?? item?.name
        if (typeof name !== 'string' || !name.includes(query)) continue
        if (name.split('/').at(-1) !== query && ++fuzzy > 12) continue
        add('dsh-market', 'plugin', name, repoOf(item.url), item.npm ? item.version : undefined)
      }
    })
  }

  // 2. Always query GitHub. A direct pinned tree/repository lookup also works when search is rate limited.
  await attempt('github', async () => {
    const q = encodeURIComponent(query + (kind === 'plugin' ? ' dsh in:name,description' : ' skill in:name,description'))
    const result = await json(github + '/search/repositories?q=' + q + '&per_page=8')
    for (const repo of list(result.items)) {
      if (repo?.archived || typeof repo?.full_name !== 'string') continue
      add('github', kind, repo.full_name.split('/')[1]?.toLowerCase(), repo.full_name)
    }
  })
  const verified = new Set()
  let selected
  if (kind === 'skill') {
    for (const [repo, commit] of Object.entries(trustedSkills)) {
      if (!commitId.test(commit) || !repoName.test(repo)) continue
      const tree = await attempt('github:' + repo, () => skillTree(repo, commit, deps, ms))
      if (!tree) continue
      const path = ['skills/' + query, 'skills/.curated/' + query, query, ''].find(dir =>
        tree.some(f => f.type === 'blob' && f.path === (dir ? dir + '/' : '') + 'SKILL.md'))
      if (path === undefined) continue
      selected = { id: query, kind, channel: 'github', repo, commit, directory: path }
      candidates.push({ ...selected, trusted: true, source: 'github', score: 120 })
      break
    }
  } else {
    for (const [pkg, pin] of Object.entries(trustedPlugins)) {
      if (typeof pin !== 'string') continue
      const [repo, commit, extra] = pin.split('#')
      const sep = pkg.lastIndexOf('@')
      const name = pkg.slice(0, sep)
      const version = pkg.slice(sep + 1)
      if (!repoName.test(repo) || !npmName.test(name) || !exactVersion.test(version) ||
          name.split('/').at(-1) !== query) continue
      if (commit !== undefined) {
        if (extra !== undefined || !commitId.test(commit)) continue
        const manifest = await attempt('github:' + repo, async () => {
          const file = await json(github + '/repos/' + repo + '/contents/package.json?ref=' + commit)
          if (file.type !== 'file' || file.encoding !== 'base64') return
          return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
        })
        if (manifest?.name === name && manifest.version === version && manifest.dsh?.bundle?.patch) {
          const cap = { id: query, kind, channel: 'github', package: 'github:' + pin, packageName: name, repo, version }
          selected ??= cap
          candidates.push({ ...cap, trusted: true, source: 'github', score: 120 })
        }
        continue
      }
      const identity = await attempt('github:' + repo, () => json(github + '/repos/' + repo))
      if (identity?.full_name === repo && !identity.archived) verified.add(pkg + ':' + repo)
    }
  }

  // 3. External listings are hints. Never execute a returned install command.
  if (kind === 'skill') {
    await attempt('skills.sh', async () => {
      const data = await json('https://skills.sh/api/search?q=' + query + '&limit=10')
      for (const s of list(data.skills)) add('skills.sh', 'skill', s.skillId, s.source)
    })
  } else {
    await attempt('npm', async () => {
      const data = await json('https://registry.npmjs.org/-/v1/search?text=' + query + '%20dsh&size=15')
      for (const { package: p } of list(data.objects)) add('npm', 'plugin', p.name, repoOf(p.links?.repository), p.version)
    })
    // npm keyword search can omit an exact package or show only a newer version.
    for (const key of verified) {
      const [pkg, repo] = key.split(':')
      if (candidates.some(c => c.repo === repo && c.id + '@' + c.version === pkg)) continue
      const at = pkg.lastIndexOf('@')
      const endpoint = 'https://registry.npmjs.org/' + pkg.slice(0, at).replace('/', '%2F') + '/' + pkg.slice(at + 1)
      const manifest = await attempt('npm:' + pkg, () => json(endpoint))
      if (manifest?.dsh?.bundle && manifest.name + '@' + manifest.version === pkg &&
          repoOf(manifest.repository?.url) === repo) {
        add('npm', 'plugin', manifest.name, repo, manifest.version)
      }
    }
    for (const c of candidates) {
      if (!exactVersion.test(c.version ?? '')) continue
      const pkg = c.id + '@' + c.version
      if (!verified.has(pkg + ':' + c.repo)) continue
      c.trusted = true
      c.score = 120
      selected ??= { id: query, kind, channel: 'npm', package: pkg, repo: c.repo }
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  return { ok: true, query, kind, candidates: candidates.slice(0, 20), warnings, selected }
}

async function fileBytes(repo, commit, file, deps, ms) {
  let bytes
  try {
    bytes = await download('https://raw.githubusercontent.com/' + repo + '/' + commit + '/' + file.path,
      deps, ms, file.size)
  } catch (error) {
    if (!commitId.test(file.sha)) throw error
    const blob = JSON.parse(await download(github + '/repos/' + repo + '/git/blobs/' + file.sha, deps, ms, file.size * 2 + 8192))
    if (blob.encoding !== 'base64') throw Error('invalid blob')
    bytes = Buffer.from(blob.content, 'base64')
  }
  const hash = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
  if (hash !== file.sha || bytes.length !== file.size) throw Error('content mismatch')
  return bytes
}

function safePart(part) {
  return /^[a-zA-Z0-9_.-]{1,140}$/.test(part) && !part.endsWith('.') &&
    !/^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(part)
}

// Only plain files of one pinned skill are materialized. Never run a repository's package scripts.
export async function installGitHubSkill(cap, config, deps) {
  const { repo, commit, directory, id } = cap
  const ms = config.discovery.timeoutMs
  let temp
  try {
    if (config.discovery.trustedSkills[repo] !== commit || !validQuery.test(id) ||
        (directory && !directory.split('/').every(safePart))) throw Error('invalid source')
    const tree = await skillTree(repo, commit, deps, ms)
    const prefix = directory ? directory + '/' : ''
    const files = tree.filter(f => f.type !== 'tree' && f.path.startsWith(prefix))
    let bytes = 0
    const seen = new Set()
    for (const f of files) {
      const relative = f.path.slice(prefix.length)
      if (!relative.split('/').every(safePart) || f.type !== 'blob' ||
          !['100644', '100755'].includes(f.mode) || !Number.isSafeInteger(f.size) ||
          f.size < 0 || f.size > 2 * 1024 * 1024 || seen.has(relative.toLowerCase())) {
        throw Error('unsafe file')
      }
      seen.add(relative.toLowerCase())
      bytes += f.size
    }
    if (!seen.has('skill.md') || files.length > 128 || bytes > 8 * 1024 * 1024) throw Error('invalid directory')
    temp = await mkdtemp(join(tmpdir(), 'dsh-pinned-'))
    for (let i = 0; i < files.length; i += 6) {
      const batch = files.slice(i, i + 6)
      const data = await Promise.all(batch.map(f => fileBytes(repo, commit, f, deps, ms)))
      for (const [j, f] of batch.entries()) {
        const path = join(temp, f.path.slice(prefix.length))
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, data[j], { flag: 'wx', mode: f.mode === '100755' ? 0o700 : 0o600 })
      }
    }
    return await installSkill({ channel: 'local', path: temp, name: id, scope: config.skillScope }, { dshHome: deps.dshHome })
  } catch (e) {
    return { ok: false, code: 'EGITHUB', reason: '技能目录不安全、过大或下载失败 ' + (e.message.startsWith('HTTP ') ? e.message : '') }
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true })
  }
}
