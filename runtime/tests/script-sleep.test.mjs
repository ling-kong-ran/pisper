// codemode 脚本里的等待：真实 Pi 会话 + 真实沙箱，只替代模型输出。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createAgentSession,
  createCodemodeExtension,
  SessionManager,
  SettingsManager,
} from '../runtime/pi-coding-agent.mjs'
import { SCRIPT_SLEEP_LIMITS, createScriptSleepTool } from '../tools/app/script-sleep.mjs'

const packageUrl = import.meta.resolve('@earendil-works/pi-coding-agent')
const { createExtensionRuntime, loadExtensionFromFactory } = await import(
  new URL('./core/extensions/loader.js', packageUrl).href
)
const { createEventBus } = await import(new URL('./core/event-bus.js', packageUrl).href)

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

// 跑一段脚本，返回交回模型的文字、耗时，以及声明给模型的工具。
async function runScript(t, code, { limits, abortAfterMs } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-script-sleep-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const model = {
    id: 'sleep-fixture',
    provider: 'fixture',
    api: 'openai-completions',
    name: 'Sleep fixture',
    input: ['text'],
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 4096,
  }
  const runtime = createExtensionRuntime()
  const codemode = await loadExtensionFromFactory(
    createCodemodeExtension(),
    directory,
    createEventBus(),
    runtime,
    '<codemode>',
  )
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: join(directory, '.agent'),
    model,
    modelRuntime: {},
    tools: ['codemode', 'sleep'],
    customTools: [createScriptSleepTool(limits ? { limits } : {})],
    sessionManager: SessionManager.inMemory(directory),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
    resourceLoader: {
      getExtensions: () => ({ extensions: [codemode], errors: [], runtime }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => 'Sleep test',
      getAppendSystemPrompt: () => [],
      extendResources() {},
      async reload() {},
    },
  })
  t.after(() => session.dispose())
  let calls = 0
  session.agent.getApiKey = () => 'fixture'
  session.agent.streamFunction = () => {
    const first = calls++ === 0
    const message = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      usage,
      content: first
        ? [{ type: 'toolCall', id: 'script-1', name: 'codemode', arguments: { code } }]
        : [{ type: 'text', text: 'done' }],
      stopReason: first ? 'toolUse' : 'stop',
    }
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: message.stopReason, message }
      },
      result: async () => message,
    }
  }
  const startedAt = performance.now()
  if (abortAfterMs) setTimeout(() => void session.agent.abort(), abortAfterMs).unref()
  await session.agent.prompt('Run the script')
  const elapsedMs = performance.now() - startedAt
  const result = session.agent.state.messages.findLast((message) => message.role === 'toolResult')
  const output = (result?.content || []).map((item) => item.text || '').join('\n')
  return { output, elapsedMs, declared: session.getActiveToolNames() }
}

test('a script can wait, and the model is not offered sleep as a tool of its own', async (t) => {
  const { output, elapsedMs, declared } = await runScript(
    t,
    "await tools.sleep({ ms: 300 }); text('woke up')",
  )
  assert.match(output, /woke up/)
  assert.ok(elapsedMs >= 300, `finished after ${elapsedMs} ms`)
  assert.deepEqual(declared, ['codemode'])
})

test('timeout_ms counts the wait and ends the script during it', async (t) => {
  const { output, elapsedMs } = await runScript(
    t,
    '// @options: {"timeout_ms": 1000}\nawait tools.sleep({ ms: 15000 }); text(\'too late\')',
  )
  assert.match(output, /timed out/i)
  assert.doesNotMatch(output, /too late/)
  assert.ok(elapsedMs < 10_000, `stopped after ${elapsedMs} ms`)
})

test('stopping the session ends a script that is waiting', async (t) => {
  const { elapsedMs } = await runScript(t, 'await tools.sleep({ ms: 15000 })', {
    abortAfterMs: 500,
  })
  assert.ok(elapsedMs < 10_000, `stopped after ${elapsedMs} ms`)
})

test('a polling loop runs out of sleep instead of holding a shared worker', async (t) => {
  const { output } = await runScript(
    t,
    'let n = 0; try { while (true) { await tools.sleep({ ms: 100 }); n += 1 } } catch (error) { text(`${n}: ${error.message}`) }',
    { limits: { callMs: 200, scriptMs: 300 } },
  )
  assert.match(output, /3: .*300 ms in total.*0 ms left/)
})

test('calls over the per-call limit are rejected before waiting', async (t) => {
  const { output, elapsedMs } = await runScript(
    t,
    "try { await tools.sleep({ ms: 15001 }) } catch (error) { text('rejected') }",
  )
  assert.match(output, /rejected/)
  assert.ok(elapsedMs < 10_000)
})

test('the total is kept per script, counts parallel waits, and leaves no listener behind', async () => {
  const tool = createScriptSleepTool({ limits: { callMs: 20, scriptMs: 30 } })
  const signal = new AbortController().signal
  await tool.execute('one/1', { ms: 10 }, signal)
  await assert.rejects(
    Promise.all([
      tool.execute('one/2', { ms: 10 }, signal),
      tool.execute('one/3', { ms: 20 }, signal),
    ]),
    /10 ms left/,
  )
  await tool.execute('two/1', { ms: 20 }, signal)
  const stopped = AbortSignal.abort()
  await assert.rejects(tool.execute('three/1', { ms: 20 }, stopped), /stopped/)
  // 排队等 worker 的脚本 60 秒就失败，睡眠总量必须明显更短。
  assert.ok(SCRIPT_SLEEP_LIMITS.scriptMs <= 30_000)
  assert.ok(SCRIPT_SLEEP_LIMITS.callMs <= SCRIPT_SLEEP_LIMITS.scriptMs)
})
