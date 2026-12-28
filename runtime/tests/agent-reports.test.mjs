// 子代理的长结果：整份写成报告文件，完成通知只带开头和路径；父会话读它不用批准；
// 文件跟着子代理记录与父会话一起删除，写不出来时退回截断，不丢结果。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  AGENT_COMPLETION_OUTPUT_CHARS,
  MULTI_AGENT_SYSTEM_PROMPT,
  MultiAgentService,
  agentCompletionPrompt,
} from '../services/multi-agent-service.mjs'
import { SessionPermissionService } from '../services/session-permission-service.mjs'
import { createMultiAgentTools } from '../tools/registry.mjs'

const services = new Map()

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-agent-reports-'))
  // 先等服务收尾再删目录：运行结束后它还会存一次登记表。
  t.after(async () => {
    for (const service of services.get(directory) || []) {
      await Promise.all([...service.records.values()].map((record) => record.runningPromise))
      await service.dispose()
    }
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`Timed out waiting for ${message}.`)
}

// 每次 prompt 依次回复 replies 里的下一段。
function createService(directory, replies, overrides = {}) {
  const queue = [...replies]
  const session = {
    agent: { state: { systemPrompt: 'Base' } },
    messages: [],
    subscribe: () => () => {},
    async prompt() {
      session.messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: queue.shift() ?? 'Done.' }],
      })
    },
    async abort() {},
    dispose() {},
  }
  const service = new MultiAgentService({
    path: join(directory, 'agents.json'),
    reportDir: join(directory, 'reports'),
    getModelRuntime: () => ({}),
    getSettingsManager: () => ({}),
    createResourceLoader: async () => ({}),
    createSessionManager: () => ({}),
    createSession: async () => ({ session }),
    ...overrides,
  })
  services.set(directory, [...(services.get(directory) || []), service])
  const notices = []
  service.setCompletionNotifier((agent) => notices.push(agent))
  return { service, notices }
}

const input = (overrides = {}) => ({
  parentSessionId: 'parent-1',
  cwd: process.cwd(),
  model: { provider: 'openai', id: 'gpt-5', contextWindow: 200_000, maxTokens: 128_000 },
  taskName: 'review',
  message: 'Review the module.',
  allowedTools: ['read'],
  ...overrides,
})

const longText = (label) => `${label} 结论在前。\n${'细节 '.repeat(2_000)}\n${label} END`

test('a long result is saved whole and the notice carries its start and the path', async (t) => {
  const directory = await tempDir(t)
  const text = longText('first')
  const { service, notices } = createService(directory, [text])
  const started = await service.spawn(input())
  const [agent] = await waitFor(() => notices.length && notices, 'completion')

  assert.equal(agent.outputFile, join(directory, 'reports', 'parent-1', `${started.id}-r1.md`))
  assert.equal(await readFile(agent.outputFile, 'utf8'), text)
  if (process.platform !== 'win32') assert.equal((await stat(agent.outputFile)).mode & 0o777, 0o600)

  const notice = agentCompletionPrompt(agent)
  assert.match(notice, /first 结论在前/)
  assert.doesNotMatch(notice, /first END/)
  assert.ok(notice.includes(`Full output: ${agent.outputFile}`))
  assert.ok(notice.length < AGENT_COMPLETION_OUTPUT_CHARS + 1_000)
  // 界面用的摘要不带本机路径。
  assert.equal(Object.hasOwn(service.summaries('parent-1')[0], 'outputFile'), false)
})

test('short results stay inline and write no file', async (t) => {
  const directory = await tempDir(t)
  const { service, notices } = createService(directory, ['x'.repeat(AGENT_COMPLETION_OUTPUT_CHARS)])
  await service.spawn(input())
  const [agent] = await waitFor(() => notices.length && notices, 'completion')
  assert.equal(agent.outputFile, undefined)
  assert.equal(existsSync(join(directory, 'reports')), false)
  assert.doesNotMatch(agentCompletionPrompt(agent), /Output cut|Full output/)
})

test('the notice only points at what the parent can actually use', () => {
  const agent = {
    id: 'a1',
    taskName: 'review',
    status: 'completed',
    // 第 2000 个字符正好落在 emoji 中间：不能留下半个。
    output: `${'x'.repeat(AGENT_COMPLETION_OUTPUT_CHARS - 1)}😀${'y'.repeat(50)}`,
    outputFile: '/data/reports/a1-r1.md',
  }
  assert.equal(agentCompletionPrompt(agent).isWellFormed(), true)
  // 远程会话的 read 在另一台电脑上：不给它一个打不开的路径。
  const remote = agentCompletionPrompt(agent, { canReadFile: false })
  assert.doesNotMatch(remote, /a1-r1\.md/)
  assert.match(remote, /Output cut.*wait_agent with target a1/)
  // Bot 的对话没有 wait_agent。
  const bot = agentCompletionPrompt(agent, { canReadFile: false, canWait: false })
  assert.match(bot, /Output cut/)
  assert.doesNotMatch(bot, /wait_agent/)
})

test('a result is not lost when the report cannot be written', async (t) => {
  const directory = await tempDir(t)
  // 报告目录的位置被一个普通文件占着。
  await writeFile(join(directory, 'reports'), 'not a directory')
  const warn = t.mock.method(console, 'warn', () => {})
  const { service, notices } = createService(directory, [longText('blocked')])
  await service.spawn(input())
  const [agent] = await waitFor(() => notices.length && notices, 'completion')
  assert.equal(agent.status, 'completed')
  assert.equal(agent.outputFile, undefined)
  assert.match(agentCompletionPrompt(agent), /blocked 结论在前[\s\S]*Output cut/)
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(String(warn.mock.calls[0].arguments[0]), /reports|blocked/)
})

test('a follow-up run writes its own report and both go away with the record', async (t) => {
  const directory = await tempDir(t)
  const { service, notices } = createService(directory, [longText('one'), longText('two')])
  const started = await service.spawn(input())
  await waitFor(() => notices.length === 1, 'first run')
  await service.followup('parent-1', started.id, 'Go deeper.')
  await waitFor(() => notices.length === 2, 'second run')
  const [first, second] = notices.map((agent) => agent.outputFile)
  assert.notEqual(first, second)
  assert.match(await readFile(first, 'utf8'), /one END/)
  assert.match(await readFile(second, 'utf8'), /two END/)

  service.removeRecord(service.records.get(started.id))
  await waitFor(() => !existsSync(first) && !existsSync(second), 'report removal')
})

test('reports survive a restart, orphans are swept, and deleting the parent removes them', async (t) => {
  const directory = await tempDir(t)
  const { service, notices } = createService(directory, [longText('kept')])
  await service.spawn(input())
  await waitFor(() => notices.length === 1, 'completion')
  await service.dispose()

  const reports = join(directory, 'reports')
  await mkdir(join(reports, 'gone'), { recursive: true })
  await writeFile(join(reports, 'gone', 'old-r1.md'), 'old')
  await writeFile(join(reports, 'parent-1', 'stray-r1.md'), 'stray')

  const { service: restarted } = createService(directory, [])
  await restarted.init()
  const [agent] = restarted.list('parent-1')
  assert.match(await readFile(agent.outputFile, 'utf8'), /kept END/)
  await waitFor(() => !existsSync(join(reports, 'gone')), 'orphan directory')
  await waitFor(() => !existsSync(join(reports, 'parent-1', 'stray-r1.md')), 'stray file')
  assert.equal((await readdir(join(reports, 'parent-1'))).length, 1)

  await restarted.removeParent('parent-1')
  assert.equal(existsSync(join(reports, 'parent-1')), false)
})

test('a report written while the startup sweep is running is kept', async (t) => {
  const directory = await tempDir(t)
  const { service } = createService(directory, [])
  const reports = join(directory, 'reports', 'parent-1')
  await mkdir(reports, { recursive: true })
  await writeFile(join(reports, 'stray-r1.md'), 'stray')
  const sweep = service.sweepReports()
  // 清理开始之后才登记的子代理。
  service.records.set('new', {
    id: 'new',
    parentSessionId: 'parent-1',
    status: 'completed',
    runningPromise: Promise.resolve(),
  })
  await writeFile(join(reports, 'new-r1.md'), 'fresh')
  await sweep
  assert.deepEqual(await readdir(reports), ['new-r1.md'])
})

test('deleting the parent while a report is being written leaves nothing behind', async (t) => {
  const directory = await tempDir(t)
  const { service } = createService(directory, [])
  const record = { id: 'a1', parentSessionId: 'parent-1', runNumber: 1 }
  // 记录已经不在登记表里：相当于写的过程中父会话被删了。
  assert.equal(await service.writeReport(record, longText('late')), '')
  assert.deepEqual(await readdir(join(directory, 'reports', 'parent-1')), [])
})

test('the parent reads its own agents reports without approval, and nothing else', async (t) => {
  const directory = await tempDir(t)
  const workspace = join(directory, 'workspace')
  await mkdir(workspace)
  const { service, notices } = createService(directory, [longText('report')])
  await service.spawn(input())
  const [{ outputFile }] = await waitFor(() => notices.length && notices, 'completion')

  for (const mode of ['ask', 'auto']) {
    const asked = []
    const permissions = new SessionPermissionService({
      getMode: () => mode,
      isAgentReport: (sessionId, path) => service.isReportFile(sessionId, path),
      timeoutMs: 1_000,
    })
    permissions.requestApproval = async (request) => {
      asked.push(`${request.sessionId}:${request.toolName}`)
      return { approved: false }
    }
    const authorize = (sessionId, toolName, path) =>
      permissions.authorize({
        sessionId,
        cwd: workspace,
        toolName,
        toolCallId: 'c',
        args: { path },
      })

    assert.equal(await authorize('parent-1', 'read', outputFile), undefined)
    assert.deepEqual(asked, [])

    // 别的会话、写操作、数据目录里的其他文件都不放行（要么要批准，要么直接退回）。
    for (const [sessionId, toolName, path] of [
      ['parent-2', 'read', outputFile],
      ['parent-1', 'write', outputFile],
      ['parent-1', 'grep', outputFile],
      ['parent-1', 'read', join(directory, 'agents.json')],
      ['parent-1', 'read', `${outputFile}/../../../agents.json`],
    ]) {
      const decision = await authorize(sessionId, toolName, path)
      assert.equal(decision?.block, true, `${mode} ${sessionId} ${toolName} ${path}`)
    }
    assert.equal(asked.filter((entry) => entry.endsWith(':read')).length, 3)
  }
})

test('wait_agent names the report before output that is itself cut', async () => {
  const agent = {
    id: 'a1',
    canonicalName: '/root/review_1',
    status: 'completed',
    output: 'x'.repeat(60_000),
    outputTruncated: true,
    outputFile: '/data/reports/a1-r1.md',
  }
  const wait = createMultiAgentTools({
    multiAgentRuntime: { wait: async () => ({ timedOut: false, agents: [agent], agent }) },
  }).find((tool) => tool.name === 'wait_agent')
  const result = await wait.execute('call', { target: 'a1' })
  assert.match(result.content[0].text, /Full output: \/data\/reports\/a1-r1\.md/)
})

test('sub-agents are told how much of the reply the parent sees', () => {
  assert.ok(MULTI_AGENT_SYSTEM_PROMPT.includes(`first ${AGENT_COMPLETION_OUTPUT_CHARS} characters`))
})
