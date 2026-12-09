import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentRuntimeFacade } from '../runtime/agent-runtime-facade.mjs'
import { BotHistory, nextBotRuns } from '../services/bots/bot-history.mjs'
import { BotProactiveStore } from '../services/bots/bot-proactive.mjs'
import { BotService } from '../services/bots/bot-service.mjs'
import { BotSkillService } from '../services/bots/bot-skill-service.mjs'
import { ScheduleService } from '../services/schedule-service.mjs'
import { botCases, evaluateBot } from '../../scripts/eval-bot.mjs'
import { parseBotRunHistory } from '../../src/features/bots/bots-api.ts'

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pisper-history-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const history = new BotHistory({ dataDir })
  const bots = new BotService({
    path: join(dataDir, 'bots.json'),
    history,
    validateDirectory: (path) => path,
  })
  const bot = await bots.create({
    name: 'Ops',
    workspace: { cwd: dataDir },
    instructions: 'old',
    proactive: { enabled: true, brief: true },
  })
  const value = { session: { messages: [] }, conversationOnly: true, botTurnTrust: 'agent' }
  const runtime = Object.assign(Object.create(AgentRuntimeFacade.prototype), {
    bots,
    botHistory: history,
    botProactive: new BotProactiveStore({ dataDir }),
    botSkills: new BotSkillService({ dataDir, history }),
    capabilities: { features: { bots: true } },
    isBetaFeatureEnabled: () => true,
    startingRuns: new Map(),
    sessions: new Map([['main', value]]),
    botForSession: () => bots.get(bot.id),
    sessionRunIsActive: () => false,
    botNotifyTimes: new Map(),
    ensureBotSession: () => Promise.resolve('main'),
    applyBotSettings: () => Promise.resolve(),
    multiAgents: { list: () => [], hasActive: () => false },
  })
  await bots.setThread(bot.id, 'main')
  runtime.schedules = new ScheduleService({
    path: join(dataDir, 'schedules.json'),
    cwd: dataDir,
    bots: runtime.botChannelAdapter(),
  })
  return { history, runtime, id: bot.id, dataDir, bots }
}

test('versions restore one field or a learned skill, survive restart and stay scoped to the bot', async (t) => {
  const { runtime, id, bots, dataDir } = await fixture(t)
  const other = await bots.create({ name: 'Other', workspace: { cwd: dataDir } })
  await runtime.updateBot(id, { instructions: 'new', model: { tier: 'fast' }, thinking: 'high' })
  await runtime.updateBot(id, { proactive: { brief: false } })
  const skill = { name: 'review', description: 'check', body: 'first' }
  await runtime.botSkills.write(id, skill)
  await runtime.botSkills.write(id, { ...skill, body: 'second' })
  await runtime.deleteBotSkill(id, skill.name)
  runtime.botHistory = new BotHistory({ dataDir })
  const versions = await runtime.botVersions(id)
  assert.deepEqual(
    versions.map((entry) => entry.kind),
    ['skill', 'skill', 'skill', 'instructions', 'model', 'thinking'],
  )
  await assert.rejects(runtime.restoreBotVersion(other.id, versions[0].id), { code: 'not_found' })
  await runtime.restoreBotVersion(id, versions[0].id)
  assert.equal((await runtime.getBotSkill(id, 'review')).body, 'second')
  await runtime.restoreBotVersion(id, versions[1].id)
  assert.equal((await runtime.getBotSkill(id, 'review')).body, 'first')
  const restored = await runtime.restoreBotVersion(id, versions[3].id)
  assert.equal(restored.instructions, 'old')
  assert.equal(restored.model.tier, 'fast')
  assert.equal(restored.proactive.brief, false)
  assert.equal(restored.threadSessionId, 'main')
  await runtime.restoreBotVersion(id, versions[4].id)
  assert.equal(bots.get(id).model.tier, 'standard')
  await runtime.restoreBotVersion(id, versions[5].id)
  assert.equal(bots.get(id).thinking, undefined)
  assert.equal((await runtime.botVersions(id))[0].before, 'high')
  await runtime.deleteBot(id)
  assert.deepEqual(await runtime.botHistory.read(id, 'versions'), [])
})

test('failed writes roll back versions; racing changes keep their actual predecessor', async (t) => {
  const { runtime, id, bots } = await fixture(t)
  await Promise.all(['one', 'two'].map((instructions) => bots.update(id, { instructions })))
  const saved = bots.save
  bots.save = () => Promise.reject(new Error('disk'))
  await assert.rejects(bots.update(id, { instructions: 'lost' }), /disk/)
  bots.save = saved
  assert.equal(bots.get(id).instructions, 'two')
  assert.deepEqual(
    (await runtime.botVersions(id)).map((item) => item.before),
    ['one', 'old'],
  )
})

test('completed schedule preserves only failed deliveries for retry and never reruns the model', async (t) => {
  const { runtime, id, dataDir } = await fixture(t)
  const task = await runtime.schedules.create({
    name: 'test',
    targetType: 'bot',
    botId: id,
    botMessage: 'test',
    notifications: ['telegram', 'qq'],
  })
  let prompts = 0
  let peer = 'first'
  const sent = []
  runtime.promptFromChannel = () => {
    prompts++
    return Promise.resolve({ finalText: 'finished' })
  }
  runtime.channels = {
    latestScope: () => ({ peerId: peer }),
    renderNotification: (_event, platform, data) => ({
      title: platform,
      content: data.task.summary,
    }),
  }
  runtime.notificationSettings = {
    notify: (_event, _data, { platforms, content }) => {
      sent.push([platforms[0], content])
      if (sent.length === 1) return Promise.reject(new Error('offline'))
      return Promise.resolve([{ platform: platforms[0], status: 'fulfilled' }])
    },
  }
  await runtime.schedules.runNow(task.id)
  await Promise.all(runtime.schedules.executions)
  runtime.botHistory = new BotHistory({ dataDir })
  const history = await runtime.botRunHistory(id)
  assert.ok(!JSON.stringify(history).includes('finished'))
  const [run] = parseBotRunHistory(history).runs
  assert.equal(run.status, 'completed')
  assert.deepEqual(
    run.deliveries.map((item) => item.status),
    ['failed', 'sent'],
  )
  const retry = () => runtime.retryBotDelivery(id, run.id, run.deliveries[0].id)
  peer = 'second'
  await assert.rejects(retry(), { code: 'unavailable' })
  peer = 'first'
  const results = await Promise.allSettled([retry(), retry()])
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1)
  await assert.rejects(retry(), { code: 'not_found' })
  assert.equal(runtime.schedules.getState().tasks[0].lastNotificationError, '')
  assert.equal(runtime.schedules.getState().runs[0].notificationError, '')
  assert.equal(prompts, 1)
  assert.deepEqual(sent, [
    ['telegram', 'finished'],
    ['qq', 'finished'],
    ['telegram', 'finished'],
  ])
  assert.equal((await runtime.botRunHistory(id)).runs[0].deliveries[0].status, 'sent')
})

test('a model error after starting fails the task; interrupted runs are recognized on restart', async (t) => {
  const { runtime, id, history, dataDir } = await fixture(t)
  const task = await runtime.schedules.create({
    name: 'test',
    targetType: 'bot',
    botId: id,
    botMessage: 'test',
  })
  runtime.promptFromChannel = () => Promise.resolve({ error: 'model failed' })
  await runtime.schedules.runNow(task.id)
  await Promise.all(runtime.schedules.executions)
  assert.equal(runtime.schedules.getState().runs[0].status, 'failed')
  assert.equal((await runtime.botRunHistory(id)).runs[0].status, 'failed')
  await history.start(id, 'brief')
  assert.equal((await new BotHistory({ dataDir }).runs(id))[0].status, 'interrupted')
  await assert.rejects(history.read('../escape', 'runs'), { code: 'not_found' })
  assert.throws(() => parseBotRunHistory({ next: {}, runs: [{}] }))
})

test('daily brief records the actual bot_notify destination and retries just that owner', async (t) => {
  const { runtime, id, bots, history } = await fixture(t)
  const now = new Date(2026, 5, 2, 10).getTime()
  const state = { lastCheckAt: new Date(now).toISOString(), lastBriefDay: '2026-06-02' }
  const next = nextBotRuns(bots.get(id), state, now)
  assert.equal(new Date(next.brief).getDate(), 3)
  assert.equal(Date.parse(next.check), now + 6 * 3600000)
  const finished = Promise.withResolvers()
  const finish = history.finish.bind(history)
  history.finish = (...args) => finish(...args).then(finished.resolve, finished.reject)
  const posts = []
  runtime.channels = {
    ownerChat: () => ({ peerId: 'owner' }),
    notifyOwner: (text, options) => {
      posts.push(text)
      options.onTarget?.('qq', 'owner')
      return Promise.resolve([{ platform: 'qq', status: posts.length === 1 ? 'failed' : 'sent' }])
    },
  }
  runtime.promptFromChannel = async () => {
    await assert.rejects(
      runtime.botConversationRuntime('main').notify({ text: 'brief', platform: 'qq' }),
    )
    return { finalText: 'brief' }
  }
  const ticks = await Promise.all([runtime.botProactiveTick(now), runtime.botProactiveTick(now)])
  assert.equal(ticks.flat().length, 1)
  await finished.promise
  const [run] = (await runtime.botRunHistory(id)).runs
  assert.equal(run.status, 'completed')
  assert.equal(run.deliveries[0].status, 'failed')
  await runtime.retryBotDelivery(id, run.id, run.deliveries[0].id)
  assert.deepEqual(posts, ['Ops：brief', 'Ops：brief'])
})

test('Bot eval exercises all Chinese requests with production tools and rejects extra writes and false replies', async () => {
  const replies = [
    '已关闭巡检，保留简报',
    '巡检已关闭',
    '每3小时',
    '08:30',
    '已关闭简报',
    '09:00',
    '查依赖、发布周报',
    '暂停一周',
    '恢复',
    '周五 09:30',
    '已删除',
    '暂停',
  ]
  for (const [index, entry] of botCases.entries()) {
    const result = await evaluateBot(entry, ({ messages }) => {
      const expected = entry[1]
      const name = index < 6 ? 'bot_settings' : 'bot_schedule'
      let args = { action: 'update', ...expected }
      if (index > 6) {
        if (messages.length === 1) args = { action: 'list' }
        else
          args.id = JSON.parse(messages[2].content[0].text).find(
            (item) => item.name === '查依赖',
          ).id
      }
      const done = messages.length > (index > 6 ? 3 : 1)
      return {
        role: 'assistant',
        content: [
          done
            ? { type: 'text', text: replies[index] }
            : { type: 'toolCall', name, arguments: args, id: String(messages.length) },
        ],
      }
    })
    assert.equal(result.issue, '', entry[0] + ': ' + result.issue)
  }
  const respond =
    (extra) =>
    ({ messages }) => ({
      role: 'assistant',
      content: [
        messages.length === 1
          ? {
              type: 'toolCall',
              name: 'bot_settings',
              id: '1',
              arguments: { action: 'update', checksEnabled: false, ...extra },
            }
          : { type: 'text', text: '我没执行' },
      ],
    })
  assert.equal(
    (await evaluateBot(botCases[0], respond({ briefEnabled: true }))).issue,
    'wrong tool or arguments',
  )
  assert.equal((await evaluateBot(botCases[0], respond({}))).issue, 'reply')
})

test('queued reminders share one session turn at a time and cancellation settles pending runs', async (t) => {
  const { runtime, id } = await fixture(t)
  const entered = Promise.withResolvers()
  const pending = Promise.withResolvers()
  let count = 0
  runtime.promptFromChannel = () => {
    count++
    entered.resolve()
    return pending.promise
  }
  const task = { botId: id, id: 'test', botMessage: 'check' }
  const run = (index) =>
    runtime.executeBotSchedule(task, { id: 'r' + index, startedAt: new Date().toISOString() })
  const first = run(1)
  await entered.promise
  const queued = Promise.withResolvers()
  const queue = runtime.queueBotChannelTurn.bind(runtime)
  runtime.queueBotChannelTurn = (...args) => {
    const result = queue(...args)
    queued.resolve(result.status)
    return result
  }
  const second = run(2)
  assert.equal(await queued.promise, 'queued')
  runtime.sessionLifecycle = { abortSession: () => pending.resolve({}) }
  const results = Promise.allSettled([first, second])
  await runtime.abortSession('main')
  assert.deepEqual(
    (await results).map((item) => item.status),
    ['rejected', 'rejected'],
  )
  assert.equal(count, 1)
  assert.equal(runtime.botChannelTurns.size, 0)
})

test('scheduled check records skip, failure and the next eligible local time', async (t) => {
  const { runtime, id } = await fixture(t)
  const now = new Date(2026, 5, 2, 8).getTime()
  runtime.runBotProactiveCheck = () => null
  await runtime.botProactiveTick(now)
  const first = await runtime.botRunHistory(id)
  assert.equal(first.runs[0].status, 'skipped')
  assert.equal(new Date(first.next.check).getHours(), 14)
  await runtime.updateBot(id, { proactive: { brief: false } })
  runtime.runBotProactiveCheck = () => ({ id: 'worker' })
  await runtime.botProactiveTick(now + 6 * 3600000)
  await runtime.botAgentFinished({ id: 'worker', status: 'failed' })
  assert.equal((await runtime.botRunHistory(id)).runs[0].status, 'failed')
})
