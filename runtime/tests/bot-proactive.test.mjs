import { BotService } from '../services/bots/bot-service.mjs'
import { createBotConversationTools } from '../tools/app/bot-conversation.mjs'
import { searchOptionalTools } from '../tools/app/tool-discovery.mjs'
// Bot 主动（C6，默认关）：空闲时只读巡看、每日简报。巡看子 agent 只有读文件、搜索、列目录的工具，
// 写操作根本不在它手上；巡看结果与简报那一轮不开活（只能记、忘）；关掉后不再巡看，正在跑的巡看也停下。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AgentRuntimeFacade } from '../runtime/agent-runtime-facade.mjs'
import { botTurnTrigger } from '../runtime/bot-decisions.mjs'
import { isInternalParentMessage } from '../runtime/stream-projection.mjs'
import { normalizeBotInput } from '../services/bots/bot-model.mjs'
import {
  BotProactiveStore,
  botBriefPrompt,
  botProactiveDue,
  botProactiveTools,
} from '../services/bots/bot-proactive.mjs'
import { agentCompletionPrompt } from '../services/multi-agent-service.mjs'

const HOUR = 60 * 60 * 1000

test('proactive is off by default; settings merge and fall back to safe values', () => {
  const bot = normalizeBotInput({ name: '巡检', workspace: { cwd: '/tmp' } })
  assert.deepEqual(bot.proactive, { enabled: false, everyHours: 6, brief: false, briefAt: '09:00' })
  assert.equal(bot.maxParallelAgents, 3)
  const changed = normalizeBotInput({ proactive: { enabled: true }, maxParallelAgents: 5 }, bot)
  assert.deepEqual(changed.proactive, {
    enabled: true,
    everyHours: 6,
    brief: false,
    briefAt: '09:00',
  })
  assert.equal(changed.maxParallelAgents, 5)
  const odd = normalizeBotInput(
    { proactive: { everyHours: 7, briefAt: '25:00', brief: 'yes' }, maxParallelAgents: 99 },
    changed,
  )
  assert.deepEqual(odd.proactive, { enabled: true, everyHours: 6, brief: false, briefAt: '09:00' })
  assert.equal(odd.maxParallelAgents, 3)
})

test('checks are due every few hours, briefs once a day after their time', () => {
  const bot = { proactive: { enabled: true, everyHours: 3, brief: true, briefAt: '09:00' } }
  const morning = new Date(2026, 10, 4, 9, 30).getTime()
  assert.equal(botProactiveDue(bot, {}, morning).check, true)
  assert.equal(
    botProactiveDue(bot, { lastCheckAt: new Date(morning - 2 * HOUR).toISOString() }, morning)
      .check,
    false,
  )
  assert.equal(
    botProactiveDue(bot, { lastCheckAt: new Date(morning - 3 * HOUR).toISOString() }, morning)
      .check,
    true,
  )
  const due = botProactiveDue(bot, {}, morning)
  assert.equal(due.brief, true)
  assert.equal(botProactiveDue(bot, { lastBriefDay: due.day }, morning).brief, false)
  assert.equal(botProactiveDue(bot, {}, new Date(2026, 10, 4, 8, 59).getTime()).brief, false)
  assert.deepEqual(botProactiveDue({ proactive: { enabled: false } }, {}, morning), {
    check: false,
    brief: false,
    day: due.day,
  })
})

test('the check only ever gets read-only tools', () => {
  assert.deepEqual(botProactiveTools({ tools: null }), ['read', 'grep', 'find', 'ls'])
  assert.deepEqual(botProactiveTools({ tools: ['read', 'bash', 'edit', 'write'] }), ['read'])
  assert.deepEqual(botProactiveTools({ tools: ['bash'] }), [])
})

test('the brief is a hidden message and its turn, like a check’s result, starts no work', () => {
  const brief = botBriefPrompt({
    bot: { name: '巡检' },
    jobs: [{ title: '依赖巡检', status: 'completed' }],
    schedules: ['09:00 看一遍 CI'],
  })
  assert.equal(isInternalParentMessage(brief), true)
  const reply = { role: 'assistant', content: [{ type: 'text', text: '今天的简报：…' }] }
  assert.equal(
    botTurnTrigger([{ role: 'user', content: [{ type: 'text', text: brief }] }, reply]).brief,
    true,
  )
})

const BOT = {
  id: 'bot_aaaaaaaaaaaa',
  name: '巡检',
  enabled: true,
  instructions: '看依赖与 CI',
  tools: null,
  threadSessionId: 'conv',
  workspace: { environmentId: 'local', cwd: '/tmp' },
  maxParallelAgents: 3,
  proactive: { enabled: true, everyHours: 6, brief: false, briefAt: '09:00' },
}

async function proactiveRuntime(dataDir, { busy = false, flag = true } = {}) {
  const spawned = []
  const calls = []
  const agents = []
  const runtime = Object.create(AgentRuntimeFacade.prototype)
  const value = {
    conversationOnly: true,
    baseToolNames: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
    session: { model: { provider: 'luna', id: 'm' }, messages: [], systemPrompt: '' },
    multiAgentRuntime: {
      spawn: async (input) => {
        spawned.push(input)
        const agent = {
          id: '11111111-2222-3333-4444-55555555555' + spawned.length,
          status: 'running',
          title: input.title,
        }
        agents.push(agent)
        return agent
      },
    },
  }
  Object.assign(runtime, {
    spawned,
    calls,
    agents,
    value,
    capabilities: { features: { bots: true } },
    isBetaFeatureEnabled: () => flag,
    bots: { list: () => [BOT], get: () => BOT },
    botForSession: () => BOT,
    botProactive: new BotProactiveStore({ dataDir }),
    botMemory: { list: async () => [], agentContext: async () => '' },
    sessions: new Map([['conv', value]]),
    startingRuns: new Set(),
    sessionRunIsActive: () => busy,
    getOrCreateSession: async () => value,
    permissions: { getPending: () => [] },
    multiAgents: {
      list: () => agents,
      hasActive: () => agents.some((agent) => agent.status === 'running'),
      interrupt: (parent, id) => calls.push(['interrupt', parent, id]),
      followup: async () => {},
    },
    providerPreferences: {
      availableChatModelRefs: async () => [],
      resolveSubagentModel: async () => ({ model: null }),
    },
    recordUsage: async () => {},
    executeBotDecision: async (_session, _value, _bot, decision) => {
      calls.push(['decision', decision.type])
      return { ...decision, id: '12345678-job' }
    },
  })
  return runtime
}

async function withDir(run) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pisper-bot-proactive-'))
  try {
    await run(dataDir)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
}

test('an idle bot with checks on gets a read-only check, then waits for the next interval', async () => {
  await withDir(async (dataDir) => {
    const runtime = await proactiveRuntime(dataDir)
    const now = Date.now()
    const started = await runtime.botProactiveTick(now)
    assert.equal(started[0].kind, 'check')
    assert.deepEqual(runtime.spawned[0].toolNames, ['read', 'grep', 'find', 'ls'])
    // 不写标题：界面按任务 id 显示本地化的“只读巡看”。
    assert.equal(runtime.spawned[0].title, undefined)
    assert.equal(runtime.spawned[0].taskName, 'proactive_check')
    assert.match(runtime.spawned[0].message, /read-only/)
    assert.match(
      runtime.botCompletionPromptFor({ ...runtime.agents[0], output: '没什么问题' }),
      /read-only check; nobody asked/,
    )
    // 手上有活（巡看还在跑）、或者刚巡看过：都不再开。
    runtime.agents[0].status = 'completed'
    assert.deepEqual(await runtime.botProactiveTick(now + HOUR), [])
    assert.equal(runtime.spawned.length, 1)
    assert.equal((await runtime.botProactiveTick(now + 6 * HOUR))[0].kind, 'check')
  })
})

test('busy bots, bots with checks off and the bots flag off are never checked', async () => {
  await withDir(async (dataDir) => {
    assert.deepEqual(await (await proactiveRuntime(dataDir, { busy: true })).botProactiveTick(), [])
    assert.deepEqual(
      await (await proactiveRuntime(dataDir, { flag: false })).botProactiveTick(),
      [],
    )
    const off = await proactiveRuntime(dataDir)
    off.bots = { list: () => [{ ...BOT, proactive: { ...BOT.proactive, enabled: false } }] }
    assert.deepEqual(await off.botProactiveTick(), [])
    assert.equal(off.spawned.length, 0)
  })
})

test('a check’s result turn may only remember: no work starts until the user says so', async () => {
  await withDir(async (dataDir) => {
    const runtime = await proactiveRuntime(dataDir)
    await runtime.botProactiveTick()
    const agent = runtime.agents[0]
    agent.status = 'completed'
    runtime.value.session.messages = [
      {
        role: 'user',
        content: [{ type: 'text', text: runtime.botCompletionPromptFor(agent) }],
      },
    ]
    const tools = runtime.botConversationRuntime('conv')
    await assert.rejects(
      tools.startJob({ title: '升级 undici', task: '升级 undici 并跑测试' }),
      /read-only check/,
    )
    await assert.rejects(tools.message({ bot: '测试', text: '帮我跑测试' }), /read-only check/)
    assert.equal(
      (await tools.remember({ text: 'undici 6.21.1 有中危更新', source: 'proactive' })).type,
      'remember',
    )
    // 这一轮收尾后标记清掉：之后用户说“做吧”的那一轮照常能派活。
    runtime.value.session.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: '巡看发现 undici 有安全更新，要升级吗？' }],
    })
    runtime.forwardBotReplies = async () => []
    await runtime.afterBotTurn('conv')
    runtime.value.session.messages.push({ role: 'user', content: [{ type: 'text', text: '做吧' }] })
    assert.equal(
      (await tools.startJob({ title: '升级 undici', task: '升级 undici 并跑测试' })).type,
      'spawn',
    )
  })
})

test('turning checks off stops a running check', async () => {
  await withDir(async (dataDir) => {
    const runtime = await proactiveRuntime(dataDir)
    await runtime.botProactiveTick()
    const off = { ...BOT, proactive: { ...BOT.proactive, enabled: false } }
    runtime.bots = {
      get: () => BOT,
      update: async () => off,
      list: () => [off],
    }
    runtime.applyBotSettings = async () => {}
    await runtime.updateBot(BOT.id, { proactive: { enabled: false } })
    assert.deepEqual(runtime.calls, [['interrupt', 'conv', runtime.agents[0].id]])
    assert.deepEqual(await runtime.botProactiveTick(Date.now() + 7 * HOUR), [])
  })
})

test('the completion prompt for ordinary jobs is unchanged', () => {
  const runtime = Object.create(AgentRuntimeFacade.prototype)
  assert.equal(runtime.botCompletionPromptFor({ id: 'x' }), null)
  assert.match(agentCompletionPrompt({ id: 'x', taskName: 't', status: 'completed' }), /completed/)
})

test('the bot finds and operates its own inspection settings without changing its brief or reminders', async () => {
  await withDir(async (dataDir) => {
    const runtime = await proactiveRuntime(dataDir)
    const registry = () =>
      new BotService({ path: join(dataDir, 'bots.json'), validateDirectory: async (cwd) => cwd })
    runtime.bots = registry()
    const original = await runtime.bots.create({
      ...BOT,
      workspace: { cwd: dataDir },
      proactive: { ...BOT.proactive, brief: true, briefAt: '21:00' },
    })
    await runtime.bots.setThread(original.id, 'conv')
    runtime.botForSession = (id) => runtime.bots.forSession(id)
    runtime.value.botTurnTrust = 'user'
    const tools = createBotConversationTools({ runtime: runtime.botConversationRuntime('conv') })
    const settings = tools.find((tool) => tool.name === 'bot_settings')
    for (const query of ['把查依赖提醒暂停一周', '恢复提醒', '修改时间']) {
      assert.equal(searchOptionalTools(tools, query)[0]?.name, 'bot_schedule')
    }
    for (const query of [
      '关掉定时巡检',
      'Pisper bot settings update proactive scheduled inspection disable',
    ]) {
      assert.equal(searchOptionalTools(tools, query)[0]?.name, 'bot_settings')
    }
    const call = (input) => settings.execute('test', input)
    assert.equal((await call({ action: 'get' })).details.settings.checksEnabled, true)
    for (const input of [
      { action: 'update' },
      { action: 'update', checksEnabled: 'false' },
      { action: 'update', everyHours: 9 },
      { action: 'update', briefAt: '25:00' },
      { action: 'update', executionMode: 'full-access' },
      { action: 'update', id: 'another', checksEnabled: false },
    ]) {
      await assert.rejects(call(input), { code: 'invalid' })
    }
    for (const trust of ['agent', 'external', undefined]) {
      runtime.value.botTurnTrust = trust
      await assert.rejects(call({ action: 'update', checksEnabled: false }), /direct request/)
    }
    runtime.value.botTurnTrust = 'user'
    runtime.value.unattendedRun = true
    await assert.rejects(call({ action: 'update', checksEnabled: false }), /direct request/)
    runtime.value.unattendedRun = false
    const now = new Date(2026, 5, 2, 9, 0).getTime()
    await runtime.botProactiveTick(now)
    assert.equal(runtime.spawned.length, 1)
    const result = await call({ action: 'update', checksEnabled: false })
    assert.equal(JSON.parse(result.content[0].text).checksEnabled, false)
    assert.equal(result.details.settings.briefEnabled, true)
    assert.deepEqual(runtime.calls, [['interrupt', 'conv', runtime.agents[0].id]])
    runtime.agents[0].status = 'completed'
    assert.deepEqual(await runtime.botProactiveTick(now + 7 * HOUR), [])
    const reopened = registry()
    await reopened.init()
    assert.deepEqual(reopened.get(original.id).proactive, { ...original.proactive, enabled: false })
  })
})

test('disabling a check while its worker is starting interrupts that worker', async () => {
  await withDir(async (dataDir) => {
    const runtime = await proactiveRuntime(dataDir)
    let current = BOT
    runtime.bots.get = () => current
    runtime.bots.update = async (_id, { proactive }) => {
      current = { ...current, proactive: { ...current.proactive, ...proactive } }
      return current
    }
    const spawn = runtime.value.multiAgentRuntime.spawn
    runtime.value.multiAgentRuntime.spawn = async (input) => {
      await runtime.updateBot(BOT.id, { proactive: { enabled: false } })
      return spawn(input)
    }
    assert.deepEqual(await runtime.botProactiveTick(), [])
    assert.deepEqual(runtime.calls, [['interrupt', 'conv', runtime.agents[0].id]])
  })
})
