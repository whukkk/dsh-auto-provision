import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, realpath, readdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

// Per host instance. The same package can have multiple catalog aliases.
// Capture the cleanup function at acquisition, never re-resolve a mutable path.
export function createResources() {
  const resources = new Map()
  const sessions = new Map()
  let pending = Promise.resolve()
  function serial(fn) {
    const next = pending.then(fn)
    pending = next.catch(() => {})
    return next
  }
  return {
    acquire(session, id, key, prepare) {
      return serial(async () => {
        let entry = resources.get(key)
        if (!entry) {
          const { cleanup, ...result } = await prepare()
          if (!result.ok) return result
          entry = { result, cleanup, count: 0 }
          resources.set(key, entry)
        }
        if (!sessions.has(session)) sessions.set(session, new Map())
        sessions.get(session).set(id, key)
        entry.count++
        return { ...entry.result, id, shared: entry.count > 1 }
      })
    },
    release(session, id) {
      return serial(async () => {
        const ids = sessions.get(session)
        const key = ids?.get(id)
        if (!key) return { ok: true, skipped: 'not-held' }
        ids.delete(id)
        if (!ids.size) sessions.delete(session)
        const entry = resources.get(key)
        if (--entry.count) return { ok: true, skipped: 'in-use' }
        resources.delete(key)
        return entry.cleanup ? entry.cleanup() : { ok: true, skipped: 'keep' }
      })
    },
  }
}

// Only a fresh copy with the same root, identity and entire file tree may go.
async function fingerprint(path) {
  const hash = createHash('sha256')
  async function visit(file, name) {
    const s = await lstat(file, { bigint: true })
    if (s.isSymbolicLink() || !(s.isDirectory() || s.isFile())) throw Error('unsafe file type')
    hash.update(JSON.stringify([name, String(s.dev), String(s.ino), String(s.birthtimeNs), String(s.mtimeNs), String(s.size)]))
    if (s.isDirectory()) {
      for (const child of (await readdir(file)).sort()) await visit(join(file, child), name + '/' + child)
    } else {
      for await (const bytes of createReadStream(file)) hash.update(bytes)
    }
  }
  await visit(path, '')
  return hash.digest('hex')
}

export async function temporarySkill(root, installed) {
  const path = resolve(installed.targetPath)
  if (installed.skipped || dirname(path) !== resolve(root)) return
  const originalRoot = await realpath(root)
  const original = await fingerprint(path)
  return async () => {
    try {
      if (await realpath(root) !== originalRoot || await fingerprint(path) !== original) {
        return { ok: true, skipped: 'modified' }
      }
      await rm(path, { recursive: installed.kind === 'dir' })
      return { ok: true, action: 'delete' }
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: true, skipped: 'missing' }
      return { ok: false, code: 'EPRESERVED', reason: '无法安全确认或删除临时技能，已停止清理' }
    }
  }
}
