import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { unlink } from 'node:fs/promises'
import { pisperError } from '../../../shared/errors.mjs'
import { readJson, writeJsonAtomic } from '../../storage/json-file.mjs'

const versionFields = ['instructions', 'model', 'thinking']
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function botChanges(before, after) {
  return versionFields.flatMap((kind) =>
    same(before[kind], after[kind])
      ? []
      : [{ kind, before: before[kind] ?? null, after: after[kind] ?? null }],
  )
}

export function nextBotRuns(bot, state, now = Date.now()) {
  const { enabled, brief, briefAt, everyHours } = bot.proactive
  if (!bot.enabled || bot.workspace.environmentId !== 'local' || !bot.threadSessionId)
    return { check: null, brief: null }
  const last = Date.parse(state.lastCheckAt)
  const date = new Date(now)
  const today = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
  if (state.lastBriefDay === today) date.setDate(date.getDate() + 1)
  const [hour, minute] = briefAt.split(':').map(Number)
  date.setHours(hour, minute, 0, 0)
  return {
    check: enabled
      ? new Date(Number.isFinite(last) ? last + everyHours * 3600000 : now).toISOString()
      : null,
    brief: brief ? date.toISOString() : null,
  }
}

// 只保留本机最近的记录。失败的投递才需要留正文，接口不会返回补发载荷。
export class BotHistory {
  constructor({ dataDir }) {
    this.dataDir = dataDir
    this.writes = new Map()
    this.context = new AsyncLocalStorage()
    this.instance = randomUUID()
    this.retrying = new Set()
  }

  file(botId, section) {
    if (!/^bot_[A-Za-z0-9_-]{6,40}$/.test(botId) || !['versions', 'runs'].includes(section))
      throw pisperError('not_found', 'bot')
    return join(this.dataDir, 'bots', botId, section + '.json')
  }

  async read(botId, section) {
    const data = await readJson(this.file(botId, section), null)
    return Array.isArray(data?.items) ? data.items : []
  }

  queue(botId, section, action) {
    const file = this.file(botId, section)
    const previous = this.writes.get(file) || Promise.resolve()
    const work = previous
      .catch(() => {})
      .then(async () => {
        const items = await this.read(botId, section)
        const save = (list) => writeJsonAtomic(file, { version: 1, items: list }, { mode: 0o600 })
        return action(items, save)
      })
      .finally(() => {
        if (this.writes.get(file) === work) this.writes.delete(file)
      })
    this.writes.set(file, work)
    return work
  }

  async remove(botId) {
    for (const section of ['versions', 'runs']) {
      await this.queue(botId, section, async () => {
        await unlink(this.file(botId, section)).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
      })
    }
  }

  // 先保护旧值，写入目标失败时撤回本次记录。恢复也走相同入口，因此可以撤销恢复。
  change(botId, changes, commit) {
    if (!changes.length) return commit()
    return this.queue(botId, 'versions', async (items, save) => {
      const at = new Date().toISOString()
      const entries = changes.map((change) => ({ ...change, at, id: randomUUID() }))
      await save([...entries, ...items].slice(0, 50))
      try {
        return await commit()
      } catch (error) {
        await save(items)
        throw error
      }
    })
  }

  async version(botId, id) {
    const entry = (await this.read(botId, 'versions')).find((item) => item.id === id)
    if (!entry || ![...versionFields, 'skill'].includes(entry.kind))
      throw pisperError('not_found', 'bot')
    return entry
  }

  async start(botId, taskId, now = Date.now(), id = randomUUID()) {
    const run = {
      id,
      taskId,
      startedAt: new Date(now).toISOString(),
      status: 'running',
      destination: 'conversation',
      deliveries: [],
      instance: this.instance,
    }
    await this.queue(botId, 'runs', async (items, save) => {
      const retained = items.filter((item) => item.id !== id)
      await save([
        run,
        ...retained.filter(
          (item, index) =>
            index < 99 || (item.status === 'running' && item.instance === this.instance),
        ),
      ])
    })
    return { botId, id }
  }

  update({ botId, id }, change) {
    return this.queue(botId, 'runs', async (items, save) => {
      const run = items.find((item) => item.id === id)
      if (!run) return
      change(run)
      await save(items)
    })
  }

  finish(ref, status, destination = 'conversation') {
    return this.update(ref, (run) => {
      run.status = status
      run.destination = destination
    })
  }

  async delivery(ref, target, sent) {
    if (!ref) return
    await this.update(ref, (run) => {
      run.deliveries.push({
        id: randomUUID(),
        platform: target.platform,
        group: target.group || '',
        status: sent ? 'sent' : 'failed',
        ...(!sent && { payload: target }),
      })
    })
  }

  async retry(botId, runId, deliveryId, send) {
    const key = [botId, runId, deliveryId].join('/')
    if (this.retrying.has(key)) throw pisperError('busy', 'bot')
    this.retrying.add(key)
    try {
      const run = (await this.read(botId, 'runs')).find((item) => item.id === runId)
      const delivery = run?.deliveries.find((item) => item.id === deliveryId)
      if (delivery?.status !== 'failed' || !delivery.payload) throw pisperError('not_found', 'bot')
      await send(delivery.payload)
      let report
      await this.update({ botId, id: runId }, (current) => {
        const item = current.deliveries.find((value) => value.id === deliveryId)
        item.status = 'sent'
        delete item.payload
        report = {
          event: delivery.payload.event,
          failed: current.deliveries
            .filter((value) => value.payload?.event)
            .map((value) => value.platform),
        }
      })
      return report
    } finally {
      this.retrying.delete(key)
    }
  }

  async timeline(bot, state, schedules) {
    const runs = await this.runs(bot.id)
    const tasks = schedules.tasks.filter(
      (task) => task.targetType === 'bot' && task.botId === bot.id,
    )
    const ids = new Set(tasks.map((task) => task.id))
    const known = new Set(runs.map((run) => run.id))
    for (const task of tasks) {
      if (task.lastStatus === 'missed')
        runs.push({
          id: task.id,
          taskId: task.id,
          status: 'missed',
          startedAt: task.updatedAt,
          destination: 'conversation',
          deliveries: [],
        })
    }
    const visible = runs.filter(
      (run) => ['check', 'brief'].includes(run.taskId) || ids.has(run.taskId),
    )
    for (const run of schedules.runs) {
      if (!ids.has(run.taskId) || known.has(run.id)) continue
      visible.push({
        id: run.id,
        taskId: run.taskId,
        startedAt: run.startedAt,
        status: run.status === 'completed' ? 'submitted' : run.status,
        destination: 'conversation',
        deliveries: [],
        legacyFailure: Boolean(run.notificationError),
      })
    }
    return {
      next: nextBotRuns(bot, state),
      runs: visible.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    }
  }

  async versions(botId) {
    const display = (value) =>
      typeof value === 'string'
        ? value
        : value?.body
          ? [value.description, value.body].join('\n\n')
          : value?.ref || value?.tier || ''
    return (await this.read(botId, 'versions')).map(({ id, kind, name, at, before, after }) => ({
      id,
      kind,
      name: name || '',
      at,
      before: display(before),
      after: display(after),
    }))
  }

  async runs(botId) {
    return (await this.read(botId, 'runs')).map(({ instance, deliveries, ...run }) => ({
      ...run,
      status: run.status === 'running' && instance !== this.instance ? 'interrupted' : run.status,
      deliveries: deliveries.map(({ id, platform, group, status }) => ({
        id,
        platform,
        group,
        status,
      })),
    }))
  }
}
