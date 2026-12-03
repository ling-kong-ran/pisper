import { join } from 'node:path'
import { readJson, writeJsonAtomic } from '../storage/json-file.mjs'
import { pisperError } from '../../shared/errors.mjs'

export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function sessionIds(input) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > 10000 ||
    input.some((id) => typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id))
  )
    throw pisperError('invalid', 'session')
  return [...new Set(input)]
}

// 原文件、附件和整理信息留在原位；独立的原子索引让异常退出后的清理可以继续。
export class SessionTrash {
  constructor({ dataDir, lookup, busy, purge, changed, now = Date.now }) {
    this.path = join(dataDir, 'pisper-session-trash.json')
    this.lookup = lookup
    this.busy = busy
    this.purge = purge
    this.changed = changed
    this.now = now
    this.entries = new Map()
    this.moving = new Set()
    this.tail = Promise.resolve()
  }

  async init() {
    const rows = await readJson(this.path, [])
    if (
      !Array.isArray(rows) ||
      rows.some(
        (row) =>
          !row ||
          typeof row.name !== 'string' ||
          !Number.isSafeInteger(row.deletedAt) ||
          row.deletedAt <= 0 ||
          typeof row.id !== 'string' ||
          !/^[\w-]{1,200}$/.test(row.id),
      )
    )
      throw new Error('Invalid session trash index')
    this.entries = new Map(rows.map((row) => [row.id, row]))
  }

  enqueue(action) {
    const next = this.tail.then(action)
    this.tail = next.catch(() => {})
    return next
  }

  has(id) {
    return this.entries.has(id) || this.moving.has(id)
  }

  list() {
    return [...this.entries.values()]
      .map((entry) => ({ ...entry, expiresAt: entry.deletedAt + TRASH_RETENTION_MS }))
      .filter((entry) => entry.expiresAt > this.now())
      .sort((a, b) => b.deletedAt - a.deletedAt)
  }

  async save(next) {
    await writeJsonAtomic(this.path, [...next.values()], { mode: 0o600 })
    this.entries = next
  }

  move(input) {
    const ids = sessionIds(input)
    return this.enqueue(async () => {
      const fresh = ids.filter((id) => !this.entries.has(id))
      if (!fresh.length) return ids
      const summaries = new Map((await this.lookup(fresh)).map((row) => [row.id, row]))
      if (fresh.some((id) => !summaries.has(id))) throw pisperError('not_found', 'session')
      if (fresh.some((id) => this.busy(id))) throw pisperError('busy', 'session')
      const next = new Map(this.entries)
      const deletedAt = this.now()
      for (const id of fresh) {
        const { name, cwd } = summaries.get(id)
        next.set(id, { id, name: name || '', cwd: cwd || '', deletedAt })
        this.moving.add(id)
      }
      try {
        await this.save(next)
      } finally {
        this.moving.clear()
      }
      this.changed(fresh, true)
      return ids
    })
  }

  restore(input) {
    const ids = sessionIds(input)
    return this.enqueue(async () => {
      const next = new Map(this.entries)
      for (const id of ids) {
        const entry = next.get(id)
        if (!entry || entry.deletedAt + TRASH_RETENTION_MS <= this.now())
          throw pisperError('not_found', 'session')
        next.delete(id)
      }
      await this.save(next)
      this.changed(ids, false)
      return ids
    })
  }

  sweep() {
    if (![...this.entries.values()].some((row) => row.deletedAt + TRASH_RETENTION_MS <= this.now()))
      return this.tail
    return this.enqueue(async () => {
      const next = new Map(this.entries)
      const failures = []
      for (const entry of this.entries.values()) {
        if (entry.deletedAt + TRASH_RETENTION_MS > this.now()) continue
        try {
          await this.purge(entry.id)
          next.delete(entry.id)
        } catch (error) {
          failures.push(error)
        }
      }
      if (next.size !== this.entries.size) await this.save(next)
      if (failures.length) throw new AggregateError(failures, 'Session trash cleanup failed')
    })
  }
}
