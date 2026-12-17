// 工具输出存档：超过预算的工具结果整份存进这个会话自己的目录，上下文里只留预览和编号（o1、o2…），
// 模型要细节时用 saved_output 按关键词搜、或按行读。思路借鉴 context-mode（大块输出不进上下文、
// 分块建索引、搜索只回最相关的片段），代码独立实现。
// 不用 SQLite：一个会话的存档有总量上限，搜索时在内存里给分块打分就够快；手机上没有 node:sqlite 也能用。
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readJson, writeJsonAtomic } from '../storage/json-file.mjs'
import { queryTokens, searchTokens } from './memory/memory-tokenizer.mjs'

export const TOOL_OUTPUT_LIMITS = Object.freeze({
  // 单份存档最多存这么多，再大的日志只存开头，并在条目里注明。
  outputBytes: 8 * 1024 * 1024,
  // 一个会话的总量，超了先删最早的存档。
  sessionBytes: 64 * 1024 * 1024,
  chunkBytes: 4 * 1024,
  snippetBytes: 800,
  replyBytes: 6 * 1024,
  readBytes: 10 * 1024,
  readLines: 250,
  // 压缩后带回的存档清单。
  noteBytes: 2 * 1024,
  // 存档只在当时有用：超过这么久的删掉。
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
})

// 启动后等一会儿再扫（不占启动时间），之后每天一次。
const SWEEP_DELAY_MS = 30_000
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000

const INDEX_VERSION = 1
const FILE_MODE = 0o600
const ID_PATTERN = /^o[1-9]\d{0,6}$/
// 分好的块按存档缓存，搜同一份存档时不重复切分和分词；总字节数有上限。
const CACHE_BYTES = 32 * 1024 * 1024
const BM25_K1 = 1.2
const BM25_B = 0.75

const byteLength = (text) => Buffer.byteLength(text, 'utf8')
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

function prefixWithinBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  // 去掉被切断的多字节字符留下的替换符。
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/�$/, '')
}

export function isSavedOutputId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

// 工具结果里的存档编号（预览里的“saved as o3”），界面据此显示“查看完整输出”。
export function savedOutputIdIn(text) {
  const match = String(text || '').match(/\bsaved as (o[1-9]\d{0,6})\b/)
  return match ? match[1] : ''
}

/**
 * 按行切块，每块不超过 chunkBytes。Markdown 标题另起一块并作为之后各块的标题；
 * 单行超长时按字节再切，行号仍记那一行。
 */
export function chunkOutput(text, chunkBytes = TOOL_OUTPUT_LIMITS.chunkBytes) {
  const chunks = []
  let current = null
  let heading = ''
  const flush = () => {
    if (current) {
      const { start, end, heading: title, parts } = current
      chunks.push({ start, end, heading: title, text: parts.join('\n') })
    }
    current = null
  }
  String(text)
    .split('\n')
    .forEach((line, index) => {
      const number = index + 1
      if (/^#{1,6}\s+\S/.test(line)) {
        flush()
        heading = line
          .replace(/^#+\s+/, '')
          .trim()
          .slice(0, 120)
      }
      let rest = line
      do {
        let piece = byteLength(rest) > chunkBytes ? prefixWithinBytes(rest, chunkBytes) : rest
        if (!piece && rest) piece = rest.slice(0, 1)
        rest = rest.slice(piece.length)
        const size = byteLength(piece) + 1
        if (current && current.bytes + size > chunkBytes) flush()
        current ||= { start: number, end: number, heading, parts: [], bytes: 0 }
        current.parts.push(piece)
        current.bytes += size
        current.end = number
      } while (rest)
    })
  flush()
  return chunks
}

// 片段：块里命中查询词最多的那一行为中心，往两边扩到 snippetBytes。
function snippetOf(chunk, words, maxBytes) {
  const lines = chunk.text.split('\n')
  let best = 0
  let bestCount = -1
  lines.forEach((line, index) => {
    const lower = line.toLowerCase()
    const count = words.reduce((sum, word) => sum + (lower.includes(word) ? 1 : 0), 0)
    if (count > bestCount) {
      best = index
      bestCount = count
    }
  })
  let from = best
  let to = best
  let size = byteLength(lines[best]) + 1
  for (let grew = true; grew;) {
    grew = false
    if (from > 0 && size + byteLength(lines[from - 1]) + 1 <= maxBytes) {
      from -= 1
      size += byteLength(lines[from]) + 1
      grew = true
    }
    if (to < lines.length - 1 && size + byteLength(lines[to + 1]) + 1 <= maxBytes) {
      to += 1
      size += byteLength(lines[to]) + 1
      grew = true
    }
  }
  // 行号只在块不含超长行切片时精确；超长行切片里各段都记作同一行。
  const exact = chunk.end - chunk.start + 1 === lines.length
  return {
    start: exact ? chunk.start + from : chunk.start,
    end: exact ? chunk.start + to : chunk.end,
    text: prefixWithinBytes(lines.slice(from, to + 1).join('\n'), maxBytes),
  }
}

function emptyIndex() {
  return { version: INDEX_VERSION, next: 1, outputs: [] }
}

function validEntry(entry) {
  return (
    entry &&
    isSavedOutputId(entry.id) &&
    Number.isFinite(entry.bytes) &&
    Number.isFinite(entry.lines) &&
    typeof entry.tool === 'string'
  )
}

export class ToolOutputStore {
  constructor({
    dataDir,
    limits = TOOL_OUTPUT_LIMITS,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    this.root = join(dataDir, 'tool-outputs')
    this.limits = limits
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.sweepTimer = null
    this.queues = new Map()
    this.chunkCache = new Map()
    this.cachedBytes = 0
    // 子代理会话 → 父会话：子代理的存档放进父会话的目录，删父会话时一起删，父会话也查得到。
    this.parents = new Map()
  }

  link(childSessionId, parentSessionId) {
    if (childSessionId && parentSessionId && childSessionId !== parentSessionId)
      this.parents.set(String(childSessionId), String(parentSessionId))
  }

  owner(sessionId) {
    return this.parents.get(String(sessionId)) || String(sessionId)
  }

  sessionDir(sessionId) {
    return join(this.root, sha256(this.owner(sessionId)).slice(0, 32))
  }

  outputPath(sessionId, id) {
    return join(this.sessionDir(sessionId), `${id}.txt`)
  }

  // 同一目录的写入排队，编号和总量统计不会互相覆盖；清理按目录排在同一条队里。
  serialize(sessionId, task) {
    return this.serializeDir(this.sessionDir(sessionId), task)
  }

  serializeDir(key, task) {
    const previous = this.queues.get(key) || Promise.resolve()
    const current = previous.catch(() => {}).then(task)
    const settled = current.catch(() => {})
    this.queues.set(key, settled)
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    return current
  }

  async loadIndex(sessionId) {
    return (await this.readIndex(this.sessionDir(sessionId))) || emptyIndex()
  }

  // 读不到或格式不对时返回 null。
  async readIndex(dir) {
    const data = await readJson(join(dir, 'index.json'), null).catch(() => null)
    if (data?.version !== INDEX_VERSION || !Array.isArray(data.outputs)) return null
    const outputs = data.outputs.filter(validEntry)
    const highest = outputs.reduce((max, entry) => Math.max(max, Number(entry.id.slice(1))), 0)
    return { ...emptyIndex(), next: Math.max(Number(data.next) || 1, highest + 1), outputs }
  }

  /**
   * 存一份输出，返回 { id, bytes, lines, truncated }。tool 和 label 只用来在清单里认出它。
   */
  save(sessionId, { tool, label = '', text }) {
    return this.serialize(sessionId, async () => {
      const full = String(text ?? '')
      const body = prefixWithinBytes(full, this.limits.outputBytes)
      const index = await this.loadIndex(sessionId)
      const id = `o${index.next}`
      const entry = {
        id,
        tool: String(tool || 'tool').slice(0, 80),
        label: String(label || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 160),
        bytes: byteLength(body),
        lines: body.split('\n').length,
        truncated: body.length < full.length,
        savedAt: new Date(this.now()).toISOString(),
        // 存的是哪个会话（父会话或它的子代理）：压缩后的清单只列自己存的。
        by: String(sessionId),
      }
      await mkdir(this.sessionDir(sessionId), { recursive: true })
      await writeFile(this.outputPath(sessionId, id), body, { mode: FILE_MODE })
      index.next += 1
      index.outputs.push(entry)
      // 超过会话总量时删最早的存档，刚存的这份留着。
      let total = index.outputs.reduce((sum, item) => sum + item.bytes, 0)
      while (total > this.limits.sessionBytes && index.outputs.length > 1) {
        const [oldest] = index.outputs.splice(0, 1)
        total -= oldest.bytes
        this.forgetChunks(sessionId, oldest.id)
        await unlink(this.outputPath(sessionId, oldest.id)).catch(() => {})
      }
      await writeJsonAtomic(join(this.sessionDir(sessionId), 'index.json'), index, {
        mode: FILE_MODE,
      })
      return { id, bytes: entry.bytes, lines: entry.lines, truncated: entry.truncated }
    })
  }

  async list(sessionId) {
    return (await this.loadIndex(sessionId)).outputs
  }

  async entry(sessionId, id) {
    if (!isSavedOutputId(id)) return null
    return (await this.list(sessionId)).find((item) => item.id === id) || null
  }

  async text(sessionId, id) {
    return readFile(this.outputPath(sessionId, id), 'utf8')
  }

  cacheKey(sessionId, id) {
    return `${this.sessionDir(sessionId)}/${id}`
  }

  forgetChunks(sessionId, id) {
    this.forgetCached(this.cacheKey(sessionId, id))
  }

  forgetCached(key) {
    const cached = this.chunkCache.get(key)
    if (!cached) return
    this.chunkCache.delete(key)
    this.cachedBytes -= cached.bytes
  }

  async chunks(sessionId, entry) {
    const key = this.cacheKey(sessionId, entry.id)
    const cached = this.chunkCache.get(key)
    if (cached) {
      this.chunkCache.delete(key)
      this.chunkCache.set(key, cached)
      return cached.chunks
    }
    const chunks = chunkOutput(await this.text(sessionId, entry.id), this.limits.chunkBytes).map(
      (chunk) => ({ ...chunk, tokens: new Set(searchTokens(chunk.text, { unigrams: true })) }),
    )
    this.chunkCache.set(key, { chunks, bytes: entry.bytes })
    this.cachedBytes += entry.bytes
    for (const [oldest, value] of this.chunkCache) {
      if (this.cachedBytes <= CACHE_BYTES || oldest === key) break
      this.chunkCache.delete(oldest)
      this.cachedBytes -= value.bytes
    }
    return chunks
  }

  /**
   * 按行读一段存档：offset 从 1 开始，最多 limit 行且不超过 readBytes。
   */
  async read(sessionId, id, { offset = 1, limit = this.limits.readLines } = {}) {
    const entry = await this.entry(sessionId, id)
    if (!entry) return null
    const lines = (await this.text(sessionId, id)).split('\n')
    const start = Math.min(Math.max(1, Math.floor(Number(offset) || 1)), lines.length)
    const wanted = Math.min(
      this.limits.readLines,
      Math.max(1, Math.floor(Number(limit) || this.limits.readLines)),
    )
    const kept = []
    let size = 0
    for (const line of lines.slice(start - 1, start - 1 + wanted)) {
      const lineBytes = byteLength(line) + 1
      if (kept.length && size + lineBytes > this.limits.readBytes) break
      kept.push(kept.length ? line : prefixWithinBytes(line, this.limits.readBytes))
      size += lineBytes
    }
    return { entry, start, end: start + kept.length - 1, text: kept.join('\n') }
  }

  /**
   * 搜存档：每个查询各自按 BM25 给块打分（整句原样出现再加分），返回最相关的片段。
   * source 限定一份存档，不给就搜这个会话的全部存档。
   */
  async search(sessionId, { queries = [], source, limit = 5 } = {}) {
    const outputs = await this.list(sessionId)
    const targets = source ? outputs.filter((item) => item.id === source) : outputs
    const candidates = []
    for (const entry of targets) {
      const chunks = await this.chunks(sessionId, entry).catch(() => [])
      for (const chunk of chunks) candidates.push({ entry, chunk })
    }
    const averageLength =
      candidates.reduce((sum, { chunk }) => sum + chunk.tokens.size, 0) /
      Math.max(1, candidates.length)
    return queries.map((query) => {
      const tokens = queryTokens(query)
      const phrase = String(query).trim().toLowerCase()
      const words = phrase.split(/\s+/).filter(Boolean)
      const weights = tokens.map((token) => {
        const frequency = candidates.reduce(
          (count, { chunk }) => count + (chunk.tokens.has(token) ? 1 : 0),
          0,
        )
        return Math.log(1 + (candidates.length - frequency + 0.5) / (frequency + 0.5))
      })
      const scored = []
      for (const candidate of candidates) {
        const { tokens: chunkTokens } = candidate.chunk
        const norm = BM25_K1 * (1 - BM25_B + (BM25_B * chunkTokens.size) / (averageLength || 1))
        let score = 0
        tokens.forEach((token, index) => {
          if (chunkTokens.has(token)) score += (weights[index] * (BM25_K1 + 1)) / (1 + norm)
        })
        if (!score) continue
        if (phrase.length > 2 && candidate.chunk.text.toLowerCase().includes(phrase)) score *= 2
        scored.push({ ...candidate, score })
      }
      scored.sort((left, right) => right.score - left.score)
      const hits = scored.slice(0, limit).map(({ entry, chunk }) => ({
        id: entry.id,
        tool: entry.tool,
        label: entry.label,
        heading: chunk.heading,
        ...snippetOf(chunk, words, this.limits.snippetBytes),
      }))
      return { query, hits, total: scored.length }
    })
  }

  // 压缩后带回的清单：最近的存档在前，总长不超过 noteBytes。
  async note(sessionId) {
    const outputs = (await this.list(sessionId).catch(() => [])).filter(
      (entry) => !entry.by || entry.by === String(sessionId),
    )
    const lines = []
    let size = 0
    for (const entry of [...outputs].reverse()) {
      const line = `${entry.id} ${entry.tool}${entry.label ? `: ${entry.label}` : ''} (${entry.lines} lines)`
      const next = prefixWithinBytes(line, 240)
      if (size + byteLength(next) + 1 > this.limits.noteBytes) break
      lines.push(next)
      size += byteLength(next) + 1
    }
    return { lines, total: outputs.length }
  }

  /**
   * 删掉超过 maxAgeMs 的存档。索引留着（只剩编号计数）：会话里旧预览提到的 o1 不能被新存档复用，
   * 否则模型会取回别的内容。索引读不到的目录按目录的修改时间整个删。返回删掉的存档数。
   */
  async sweep() {
    let names = []
    try {
      names = await readdir(this.root)
    } catch {
      return 0
    }
    const cutoff = this.now() - this.limits.maxAgeMs
    let removed = 0
    for (const name of names) {
      if (!/^[0-9a-f]{32}$/.test(name)) continue
      const dir = join(this.root, name)
      removed += await this.serializeDir(dir, async () => {
        const index = await this.readIndex(dir)
        if (!index) {
          const info = await stat(dir).catch(() => null)
          if (info && info.mtimeMs < cutoff) await rm(dir, { recursive: true, force: true })
          return 0
        }
        const expired = index.outputs.filter((entry) => !(Date.parse(entry.savedAt) >= cutoff))
        if (!expired.length) return 0
        for (const entry of expired) {
          this.forgetCached(`${dir}/${entry.id}`)
          await unlink(join(dir, `${entry.id}.txt`)).catch(() => {})
        }
        const gone = new Set(expired.map((entry) => entry.id))
        index.outputs = index.outputs.filter((entry) => !gone.has(entry.id))
        await writeJsonAtomic(join(dir, 'index.json'), index, { mode: FILE_MODE })
        return expired.length
      })
    }
    return removed
  }

  // 定时清理：启动后稍等一会儿扫一次，之后每天一次。不阻塞进程退出。
  startSweeping() {
    if (this.sweepTimer) return
    const run = (delay) => {
      this.sweepTimer = this.setTimer(() => {
        void this.sweep()
          .catch(() => 0)
          .finally(() => {
            if (this.sweepTimer) run(SWEEP_INTERVAL_MS)
          })
      }, delay)
      this.sweepTimer?.unref?.()
    }
    run(SWEEP_DELAY_MS)
  }

  stopSweeping() {
    if (this.sweepTimer) this.clearTimer(this.sweepTimer)
    this.sweepTimer = null
  }

  // 删会话时一起删；排在还没写完的存档后面，删完不会再被写回来。
  clear(sessionId) {
    return this.serialize(sessionId, async () => {
      const prefix = `${this.sessionDir(sessionId)}/`
      for (const [key, value] of [...this.chunkCache])
        if (key.startsWith(prefix)) {
          this.cachedBytes -= value.bytes
          this.chunkCache.delete(key)
        }
      await rm(this.sessionDir(sessionId), { recursive: true, force: true })
    })
  }
}
