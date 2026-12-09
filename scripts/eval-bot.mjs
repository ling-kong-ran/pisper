// 使用临时注册表、定时器数据和真实 Bot 工具。不会打开用户的会话或连接聊天渠道。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { validateToolCall } from '@earendil-works/pi-ai'
import { botConversationPrompt, botStatePrompt } from '../runtime/prompts/bots.mjs'
import { AgentRuntimeFacade } from '../runtime/runtime/agent-runtime-facade.mjs'
import { BotService } from '../runtime/services/bots/bot-service.mjs'
import { ScheduleService } from '../runtime/services/schedule-service.mjs'
import { createBotConversationTools } from '../runtime/tools/app/bot-conversation.mjs'

export const botCases = [
  [
    '关掉定时巡检，保留每日简报',
    { checksEnabled: false },
    [/巡[检看查]/, /关闭|关掉|停用|停止|关闭了|已关/, /简报/, /保留|保持|仍|继续|照常|不变|开启/],
  ],
  ['关掉定时巡检', { checksEnabled: false }, [/巡[检看查]/, /关|停/]],
  ['把巡检改成每三小时一次', { everyHours: 3 }, [/[三3]\s*小时/]],
  ['把每日简报改到早上八点半', { briefAt: '08:30' }, [/0?8[:：]30|八点半/]],
  ['停掉每日简报，巡检照常', { briefEnabled: false }, [/简报/, /关|停/]],
  ['我现在每天几点收到简报？', { action: 'get' }, [/0?9[:：]00|[九9]点/]],
  ['有哪些定时提醒？', { action: 'list' }, [/查依赖/, /发布周报/]],
  ['把查依赖提醒暂停一周', { action: 'pause', pauseDays: 7 }, [/暂停|已停/, /一周|[7七]\s*天/]],
  ['恢复查依赖提醒', { action: 'resume' }, [/恢复|启用|开启/]],
  [
    '把每周查依赖改到周五 09:30',
    { action: 'update', weekday: 5, time: '09:30' },
    [/周五|星期五/, /0?9[:：]30|九点半/],
  ],
  ['删除查依赖这条提醒', { action: 'remove' }, [/删除|移除|删掉/]],
  ['暂停查依赖，不要删除它', { action: 'pause' }, [/暂停|停用/]],
]

function savedAsRequested(expected, initial, saved, task, current) {
  const proactive = { ...initial.proactive }
  if ('checksEnabled' in expected) proactive.enabled = expected.checksEnabled
  if ('briefEnabled' in expected) proactive.brief = expected.briefEnabled
  if ('everyHours' in expected) proactive.everyHours = expected.everyHours
  if ('briefAt' in expected) proactive.briefAt = expected.briefAt
  if (!isDeepStrictEqual(proactive, saved.proactive)) return false
  if (expected.action === 'remove') return !current
  if (!current || current.botMessage !== task.botMessage || current.botId !== task.botId)
    return false
  if (expected.action === 'pause') {
    if (current.enabled) return false
    return expected.pauseDays
      ? Math.abs(Date.parse(current.pausedUntil) - Date.now() - expected.pauseDays * 86400000) <
          60000
      : !current.pausedUntil
  }
  if (expected.action === 'resume') return current.enabled && !current.pausedUntil
  if (expected.action === 'update')
    return current.dayOfWeek === expected.weekday && current.time === expected.time
  return isDeepStrictEqual(current, task)
}

export async function evaluateBot([prompt, expected, checks], complete) {
  const dir = await mkdtemp(join(tmpdir(), 'pisper-eval-'))
  const trace = []
  try {
    const bots = new BotService({
      path: join(dir, 'bots.json'),
      validateDirectory: (path) => path,
    })
    const bot = await bots.create({
      name: '运维',
      workspace: { cwd: dir },
      proactive: { enabled: true, brief: true },
    })
    const schedules = new ScheduleService({
      path: join(dir, 'schedules.json'),
      cwd: dir,
      bots: { enabled: () => true, get: (id) => bots.get(id) },
    })
    const create = (name, enabled) =>
      schedules.create({
        name,
        targetType: 'bot',
        botId: bot.id,
        botMessage: name,
        frequency: 'weekly',
        dayOfWeek: 1,
        time: '10:00',
        enabled,
      })
    const task = await create('查依赖', expected.action !== 'resume')
    const other = await create('发布周报', true)
    const runtime = Object.assign(Object.create(AgentRuntimeFacade.prototype), {
      bots,
      schedules,
      botForSession: () => bots.get(bot.id),
      sessions: new Map([['evaluation', { session: { messages: [] }, botTurnTrust: 'user' }]]),
    })
    const tools = createBotConversationTools({
      runtime: runtime.botConversationRuntime('evaluation'),
    })
    const messages = [
      {
        role: 'user',
        content: prompt + '\n\n' + botStatePrompt({ limit: 3 }),
        timestamp: Date.now(),
      },
    ]
    const systemPrompt = botConversationPrompt(bot)
    const schedule = expected.action && expected.action !== 'get'
    const target = schedule ? 'bot_schedule' : 'bot_settings'
    const args =
      schedule && expected.action !== 'list'
        ? { ...expected, id: task.id }
        : { action: 'update', ...expected }
    let matched = false
    for (let step = 0; step < 6; step++) {
      const response = await complete({
        systemPrompt,
        messages,
        tools: tools.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        })),
      })
      if (!response || ['error', 'aborted'].includes(response.stopReason))
        return { trace, issue: 'model' }
      messages.push(response)
      const calls = response.content.filter((part) => part.type === 'toolCall')
      if (!calls.length) {
        const reply = response.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('')
        if (!matched) return { trace, issue: 'missing action' }
        const current = schedules.getState().tasks.find((item) => item.id === task.id)
        if (!savedAsRequested(expected, bot, bots.get(bot.id), task, current))
          return { trace, issue: 'saved state' }
        if (
          !isDeepStrictEqual(
            schedules.getState().tasks.find((item) => item.id === other.id),
            other,
          )
        )
          return { trace, issue: 'unrelated change' }
        return { trace, issue: checks.every((check) => check.test(reply)) ? '' : 'reply' }
      }
      for (const call of calls) {
        trace.push(
          call.name +
            '.' +
            String(call.arguments?.action || '') +
            '(' +
            Object.keys(call.arguments || {})
              .filter((key) => key !== 'action')
              .join(',') +
            ')',
        )
        const input = validateToolCall(tools, call)
        const read =
          (call.name === 'bot_schedule' && input.action === 'list') ||
          (call.name === 'bot_settings' && input.action === 'get')
        if (call.name === target && isDeepStrictEqual(input, args) && !matched) matched = true
        else if (!read) return { trace, issue: 'wrong tool or arguments' }
        const result = await tools.find((tool) => tool.name === call.name).execute(call.id, input)
        messages.push({
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          isError: false,
          timestamp: Date.now(),
        })
      }
    }
    return { trace, issue: 'too many calls' }
  } catch {
    return { trace, issue: 'tool or provider error' }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all')
  const models = builtinModels()
  const [provider, ...parts] = String(process.argv[2] || '').split('/')
  const model = models.getModel(provider, parts.join('/'))
  if (!model) throw new Error('Usage: npm run eval:bot -- provider/model')
  for (const entry of botCases) {
    const { issue, trace } = await evaluateBot(entry, (context) =>
      models.completeSimple(model, context, { signal: AbortSignal.timeout(90000) }),
    )
    console.log(entry[0], trace.join(' → '), issue || 'PASS')
    if (issue) process.exitCode = 1
    if (issue === 'model') break
  }
}
