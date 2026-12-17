// 工具输出存档：大块结果整份存进会话目录、上下文里只留预览和编号，saved_output 按关键词搜或按行读，
// 压缩后摘要末尾带上存档清单，网页文字只放开头。
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pisperCompactionExtension } from '../runtime/compaction-policy.mjs'
import {
  TOOL_OUTPUT_LIMITS,
  ToolOutputStore,
  chunkOutput,
  savedOutputIdIn,
} from '../services/tool-output-store.mjs'
import { createBrowserAutomationTool } from '../tools/app/browser-automation.mjs'
import { createSavedOutputTool, savedOutputText } from '../tools/app/saved-output.mjs'
import { pisperToolOutputBudgetExtension } from '../tools/tool-output-budget.mjs'

async function tempStore(t, limits) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pisper-tool-outputs-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  return new ToolOutputStore({ dataDir, ...(limits ? { limits } : {}) })
}

const numbered = (from, to, word = 'line') =>
  Array.from({ length: to - from + 1 }, (_, index) => `${word} ${from + index}`)

test('outputs are cut into small chunks that keep their headings and line numbers', () => {
  const text = [
    '# Install',
    ...numbered(1, 300),
    '## Errors',
    'ERR one',
    'x'.repeat(10_000),
    'after',
  ].join('\n')
  const chunks = chunkOutput(text, 4096)
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.text) <= 4096))
  assert.equal(chunks[0].start, 1)
  assert.equal(chunks[0].heading, 'Install')
  const errors = chunks.find((chunk) => chunk.text.startsWith('## Errors'))
  assert.equal(errors.heading, 'Errors')
  assert.equal(errors.start, 302)
  // 超长的一行切成几块，行号都记那一行。
  const long = chunks.filter((chunk) => chunk.text.startsWith('xxx'))
  assert.ok(long.length >= 2 && long.every((chunk) => chunk.start === 304))
  assert.equal(chunks.at(-1).end, 305)
})

test('saved outputs can be listed, read by line and searched, also after a restart', async (t) => {
  const store = await tempStore(t)
  const log = [
    ...numbered(1, 2000),
    'FAIL src/session.test.ts: timeout while waiting for the stream',
    ...numbered(2002, 3000),
  ].join('\n')
  const first = await store.save('s', { tool: 'bash', label: 'npm test', text: log })
  assert.deepEqual(first, {
    id: 'o1',
    bytes: Buffer.byteLength(log),
    lines: 3000,
    truncated: false,
  })
  await store.save('s', {
    tool: 'web_fetch',
    label: 'docs',
    text: '# 配置\n上下文窗口的压缩阈值默认是百分之九十。\n# Other\nnothing here',
  })

  // 重启后编号接着往下排，存档还在。
  const reopened = new ToolOutputStore({ dataDir: join(store.root, '..') })
  assert.equal((await reopened.save('s', { tool: 'x', text: 'third' })).id, 'o3')
  assert.deepEqual(
    (await reopened.list('s')).map((entry) => entry.id),
    ['o1', 'o2', 'o3'],
  )

  const read = await reopened.read('s', 'o1', { offset: 2000, limit: 3 })
  assert.equal(read.start, 2000)
  assert.equal(read.end, 2002)
  assert.equal(
    read.text.split('\n')[1],
    'FAIL src/session.test.ts: timeout while waiting for the stream',
  )
  assert.equal(await reopened.read('s', 'o9'), null)

  const [english, chinese] = await reopened.search('s', {
    queries: ['stream timeout', '压缩阈值'],
  })
  assert.equal(english.hits[0].id, 'o1')
  assert.ok(english.hits[0].start <= 2001 && english.hits[0].end >= 2001)
  assert.match(english.hits[0].text, /FAIL src\/session\.test\.ts/)
  assert.ok(Buffer.byteLength(english.hits[0].text) <= TOOL_OUTPUT_LIMITS.snippetBytes)
  assert.equal(chinese.hits[0].id, 'o2')
  assert.equal(chinese.hits[0].heading, '配置')
  const [scoped] = await reopened.search('s', { queries: ['stream'], source: 'o2' })
  assert.equal(scoped.hits.length, 0)

  // 会话之间互不相见；删会话时整个目录删掉。
  assert.deepEqual(await reopened.list('other'), [])
  await reopened.clear('s')
  assert.deepEqual(await reopened.list('s'), [])
  await assert.rejects(access(reopened.sessionDir('s')))
})

test('a session keeps its saved outputs within the total, dropping the oldest first', async (t) => {
  const store = await tempStore(t, { ...TOOL_OUTPUT_LIMITS, outputBytes: 3000, sessionBytes: 5000 })
  const saved = await store.save('s', { tool: 'a', text: 'a'.repeat(4000) })
  assert.equal(saved.truncated, true)
  assert.equal(saved.bytes, 3000)
  await store.save('s', { tool: 'b', text: 'b'.repeat(2500) })
  await store.save('s', { tool: 'c', text: 'c'.repeat(100) })
  assert.deepEqual(
    (await store.list('s')).map((entry) => entry.id),
    ['o2', 'o3'],
  )
  assert.deepEqual((await readdir(store.sessionDir('s'))).sort(), [
    'index.json',
    'o2.txt',
    'o3.txt',
  ])
})

test('saved_output lists, reads and searches, and says how to go on', async (t) => {
  const store = await tempStore(t)
  const tool = createSavedOutputTool({ store, sessionId: 's' })
  const run = async (params) => (await tool.execute('call', params)).content[0].text
  assert.equal(await run({}), 'No tool output has been saved in this chat yet.')

  await store.save('s', { tool: 'bash', label: 'npm   test', text: numbered(1, 1000).join('\n') })
  assert.match(
    await run({}),
    /^Saved tool outputs in this chat, oldest first:\no1 bash: npm test \(1000 lines, \d+KB\)$/,
  )

  const page = await run({ source: 'o1', offset: 10, limit: 5 })
  assert.equal(
    page,
    `o1 lines 10-14 of 1000 (bash: npm test)\n${numbered(10, 14).join('\n')}\n\n[Use offset=15 to continue.]`,
  )

  const found = await run({ queries: ['line 777', 'nothing-like-this'] })
  assert.match(
    found,
    /^Query "line 777": \d+ of \d+ matching parts\n\n--- o1 lines \d+-\d+ \(bash: npm test\)\n/,
  )
  assert.match(found, /line 777/)
  assert.match(found, /No part matches "nothing-like-this"\.$/)

  await assert.rejects(run({ source: 'o7' }), /No saved output o7 in this chat/)
  await assert.rejects(run({ offset: 3 }), /Give source together with offset/)
  // 回复有上限，放不下的说明怎么缩小。
  const many = await savedOutputText(store, 's', { queries: ['line'], limit: 10 })
  assert.ok(Buffer.byteLength(many) <= TOOL_OUTPUT_LIMITS.replyBytes + 200)
})

function hookWith(options) {
  let handler
  pisperToolOutputBudgetExtension(
    {
      on(event, callback) {
        assert.equal(event, 'tool_result')
        handler = callback
      },
    },
    options,
  )
  const context = (id = 's') => ({ sessionManager: { getSessionId: () => id } })
  return (event, id) =>
    handler({ input: {}, details: { kept: true }, isError: false, ...event }, context(id))
}

test('large results of other tools are saved whole and only a preview stays in context', async (t) => {
  const store = await tempStore(t)
  const hook = hookWith({ store, isRemoteSession: (id) => id === 'remote' })
  const records = Array.from({ length: 800 }, (_, index) => ({ id: index, name: `item ${index}` }))
  const json = JSON.stringify({ records })
  const result = await hook({
    toolName: 'call_tool',
    input: { name: 'mcp__crm__list', arguments: { all: true } },
    content: [{ type: 'text', text: json }],
  })
  const text = result.content[0].text
  assert.ok(Buffer.byteLength(text) < 5 * 1024, `preview is ${Buffer.byteLength(text)} bytes`)
  assert.match(text, /\[[^\]]*lines omitted \(lines \d+-\d+, \d+KB in all\)\.\]/)
  assert.match(
    text,
    /\[Full output saved as o1 \(\d+ lines, \d+KB\)\. Do not re-run the command — call saved_output \{"source":"o1","queries":\["\.\.\."\]\} to search or \{"source":"o1","offset":\d+\} to read lines\.\]$/,
  )
  assert.deepEqual(result.details, { kept: true })
  const [entry] = await store.list('s')
  assert.equal(entry.tool, 'mcp__crm__list')
  assert.equal(entry.label, '{"all":true}')
  // 一行的 JSON 排版后再存，按行读和搜索才有用。
  assert.deepEqual(JSON.parse(await store.text('s', 'o1')), { records })
  assert.ok(entry.lines > 800)

  // 小结果、自带预算的工具、嵌套调用和没有存档时都不动。
  const small = { toolName: 'call_tool', content: [{ type: 'text', text: 'ok' }] }
  assert.equal(await hook(small), undefined)
  const big = (toolName, extra = {}) => ({
    toolName,
    content: [{ type: 'text', text: 'y\n'.repeat(20_000) }],
    ...extra,
  })
  assert.equal(await hook(big('saved_output')), undefined)
  assert.equal(await hook(big('call_tool', { input: { name: 'saved_output' } })), undefined)
  assert.equal(await hook(big('browser_automation')), undefined)
  assert.equal(await hook(big('wait_agent', { parentToolCallId: 'script' })), undefined)
  assert.equal(await hookWith({})(big('wait_agent')), undefined)
  // 远程会话：bash 不动（Pi 的完整输出在远端），其他工具照常存档。
  assert.equal(await hook(big('bash'), 'remote'), undefined)
  assert.match((await hook(big('wait_agent'), 'remote')).content[0].text, /saved as o1/)
})

test('long bash output goes to the session store instead of a temp file', async (t) => {
  const store = await tempStore(t)
  const hook = hookWith({
    store,
    writeOutputFile: async () => assert.fail('the store has the full output'),
  })
  const full = numbered(1, 1000).join('\n')
  const result = await hook({
    toolName: 'bash',
    input: { command: 'seq 1 1000' },
    content: [{ type: 'text', text: `${full}\n\nCommand exited with code 1` }],
  })
  const [head, marker, , status, footer] = result.content[0].text.split('\n\n')
  assert.equal(head.split('\n').length, 30)
  assert.equal(marker, '[890 lines omitted (lines 31-920 of 1000).]')
  assert.equal(status, 'Command exited with code 1')
  assert.equal(
    footer,
    '[Full output saved as o1 (1000 lines). Do not re-run the command — call saved_output {"source":"o1","queries":["..."]} to search or {"source":"o1","offset":31} to read lines.]',
  )
  assert.equal(await store.text('s', 'o1'), full)
  assert.equal((await store.list('s'))[0].label, 'seq 1 1000')

  // grep 超过预算时也整份存档，列表与检索都能命中完整结果。
  const grepLines = Array.from(
    { length: 200 },
    (_, index) => `src/f-${index}.ts:1: ${'k'.repeat(50)}`,
  )
  const grepResult = await hook({
    toolName: 'grep',
    input: { pattern: 'kkk', path: 'src' },
    content: [{ type: 'text', text: grepLines.join('\n') }],
  })
  assert.match(
    grepResult.content[0].text,
    /Full output saved as o2: Do not re-run — call saved_output/,
  )
  assert.equal((await store.list('s'))[1].tool, 'grep')
  assert.equal((await store.list('s'))[1].label, 'kkk src')
})

test('the compaction summary ends with the saved outputs, rebuilt rather than copied', async () => {
  let handler
  let preparationSeen
  pisperCompactionExtension(
    {
      on(type, callback) {
        if (type === 'session_before_compact') handler = callback
      },
    },
    {
      compactSession: async (preparation) => {
        preparationSeen = preparation
        return { summary: 'Goal: fix the tests.', firstKeptEntryId: 'e2', tokensBefore: 1 }
      },
      savedOutputs: async (sessionId) => {
        assert.equal(sessionId, 's')
        return { lines: ['o2 bash: npm test (900 lines)', 'o1 call_tool (40 lines)'], total: 2 }
      },
    },
  )
  const context = {
    model: { provider: 'p', id: 'm', contextWindow: 200_000 },
    sessionManager: { getSessionId: () => 's' },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'k' }) },
  }
  const { compaction } = await handler(
    {
      preparation: {
        settings: { reserveTokens: 16_384 },
        previousSummary:
          'Earlier work.\n\nLarge tool outputs from earlier in this chat are saved and can still be searched...\no1 old',
        messagesToSummarize: [{}],
      },
    },
    context,
  )
  assert.equal(preparationSeen.previousSummary, 'Earlier work.')
  assert.equal(
    compaction.summary,
    'Goal: fix the tests.\n\nLarge tool outputs from earlier in this chat are saved and can still be searched or read with saved_output. Newest first:\no2 bash: npm test (900 lines)\no1 call_tool (40 lines)',
  )
})

test('browser inspect keeps the start of long page text and saves the whole page', async () => {
  const saved = []
  const text = 'word '.repeat(5_000)
  const tool = createBrowserAutomationTool({
    cwd: tmpdir(),
    browserSessionId: 's',
    browserAutomationService: {
      execute: async () => ({
        action: 'inspect',
        url: 'https://example.com/',
        title: 'Example',
        text,
        elements: [{ selector: '#go', tag: 'button', text: 'Go' }],
      }),
    },
    saveToolOutput: async (input) => (saved.push(input), { id: 'o4' }),
  })
  const result = await tool.execute('call', { action: 'inspect' })
  const shown = JSON.parse(result.content[0].text)
  assert.equal(shown.text.length, 8_000)
  assert.match(shown.textNote, /first 8000 of 25000 characters\. The full page is saved as o4/)
  assert.equal(saved[0].tool, 'browser_automation')
  assert.match(saved[0].text, /^# Example\nhttps:\/\/example\.com\/\n\nword /)
  assert.match(saved[0].text, /## Elements\n#go\tbutton\tGo$/)
  assert.equal(result.details.text.length, 8_000)
})

test('reading saved outputs never asks for approval, also through call_tool', async () => {
  const { permissionRequirement } = await import('../services/session-permission-service.mjs')
  const base = { mode: 'ask', executionMode: 'approval-required', cwd: '/workspace', args: {} }
  assert.equal(permissionRequirement({ ...base, toolName: 'saved_output' }), null)
  assert.equal(
    permissionRequirement({ ...base, toolName: 'call_tool', args: { name: 'saved_output' } }),
    null,
  )
  // 经 call_tool 调别的工具照旧要批准。
  assert.ok(permissionRequirement({ ...base, toolName: 'call_tool', args: { name: 'web_search' } }))
})

test('a sub-agent saves into its parent session and reads back what it saved', async (t) => {
  const store = await tempStore(t)
  store.link('child', 'parent')
  await store.save('parent', { tool: 'bash', label: 'parent log', text: 'parent output' })
  const childSaved = await store.save('child', {
    tool: 'bash',
    label: 'child log',
    text: 'child output',
  })
  // 编号在父会话里连续，父会话查得到子代理存的，删父会话时一起删。
  assert.equal(childSaved.id, 'o2')
  assert.equal(store.sessionDir('child'), store.sessionDir('parent'))
  assert.deepEqual(
    (await store.list('parent')).map((entry) => [entry.id, entry.by]),
    [
      ['o1', 'parent'],
      ['o2', 'child'],
    ],
  )
  // 压缩后的清单只列自己存的。
  assert.deepEqual((await store.note('child')).lines, ['o2 bash: child log (1 lines)'])
  assert.deepEqual((await store.note('parent')).lines, ['o1 bash: parent log (1 lines)'])

  // 同一个工具对象按实际调用它的会话读存档。
  const tool = createSavedOutputTool({ store, sessionId: 'parent' })
  const childContext = { sessionManager: { getSessionId: () => 'child' } }
  const read = await tool.execute('call', { source: 'o2' }, undefined, undefined, childContext)
  assert.match(read.content[0].text, /^o2 lines 1-1 of 1 \(bash: child log\)\nchild output$/)

  await store.clear('parent')
  await assert.rejects(access(store.sessionDir('child')))
})

test('the multi-agent service reports each sub-agent session it creates, with its parent', async (t) => {
  const { MultiAgentService } = await import('../services/multi-agent-service.mjs')
  const directory = await mkdtemp(join(tmpdir(), 'pisper-child-sessions-'))
  let service
  // 服务还会在后台写登记表：先关掉再删目录。
  t.after(async () => {
    await service?.dispose().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  const linked = []
  const session = {
    sessionId: 'child-session',
    agent: { state: { systemPrompt: 'Base' } },
    messages: [],
    subscribe: () => () => {},
    async prompt() {},
    async abort() {},
    dispose() {},
  }
  service = new MultiAgentService({
    path: join(directory, 'pisper-agents.json'),
    getModelRuntime: () => ({}),
    getSettingsManager: () => ({}),
    createResourceLoader: async () => ({}),
    createSessionManager: () => ({}),
    createSession: async () => ({ session }),
    onChildSession: (child, parent) => linked.push([child, parent]),
  })
  await service.spawn({
    parentSessionId: 'parent-session',
    cwd: directory,
    model: { provider: 'p', id: 'm', contextWindow: 100_000, maxTokens: 8_000 },
    taskName: 'look',
    message: 'look around',
    allowedTools: ['read'],
  })
  for (let attempt = 0; attempt < 400 && !linked.length; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 25))
  assert.deepEqual(linked, [['child-session', 'parent-session']])
})

test('saved outputs older than seven days are swept, and their ids are never reused', async (t) => {
  let now = Date.parse('2026-12-01T00:00:00Z')
  const dataDir = await mkdtemp(join(tmpdir(), 'pisper-tool-output-sweep-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const store = new ToolOutputStore({ dataDir, now: () => now })
  await store.save('s', { tool: 'bash', text: 'old one' })
  await store.save('gone', { tool: 'bash', text: 'old too' })
  now += 6 * 24 * 60 * 60 * 1000
  await store.save('s', { tool: 'bash', text: 'recent' })
  // 读不到索引的目录按修改时间算；这里是新建的，留着。
  await mkdir(join(store.root, 'f'.repeat(32)))
  now += 2 * 24 * 60 * 60 * 1000

  assert.equal(await store.sweep(), 2)
  assert.deepEqual(
    (await store.list('s')).map((entry) => entry.id),
    ['o2'],
  )
  assert.deepEqual(await readdir(store.sessionDir('s')), ['index.json', 'o2.txt'].sort())
  // 全过期的会话只剩编号计数：旧预览里的 o1 不会指到新存档。
  assert.deepEqual(await readdir(store.sessionDir('gone')), ['index.json'])
  assert.equal((await store.save('gone', { tool: 'bash', text: 'new' })).id, 'o2')
  await access(join(store.root, 'f'.repeat(32)))
  await assert.rejects(
    savedOutputText(store, 's', { source: 'o1' }),
    /No saved output o1 in this chat \(saved outputs are deleted after 7 days\)/,
  )

  // 定时器：启动后稍等再扫，之后每天一次，停掉就不再排。
  const timers = []
  const timed = new ToolOutputStore({
    dataDir,
    setTimer: (callback, delay) => (timers.push({ callback, delay }), { unref() {} }),
    clearTimer: () => timers.splice(0),
  })
  timed.startSweeping()
  timed.startSweeping()
  assert.deepEqual(
    timers.map((timer) => timer.delay),
    [30_000],
  )
  timers[0].callback()
  for (let attempt = 0; attempt < 50 && timers.length < 2; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(timers[1].delay, 24 * 60 * 60 * 1000)
  timed.stopSweeping()
  assert.equal(timers.length, 0)
})

test('tool activities carry the saved output id, and the route serves it to the owner only', async (t) => {
  const { serializeTranscriptMessages } = await import('../runtime/stream-projection.mjs')
  const { createApiHandler } = await import('../http/api-handler.mjs')
  assert.equal(savedOutputIdIn('[... Full output saved as o12: search it ...]'), 'o12')
  assert.equal(savedOutputIdIn('nothing saved'), '')
  const [reply] = serializeTranscriptMessages([
    { role: 'user', content: 'go', timestamp: 1 },
    {
      role: 'assistant',
      timestamp: 2,
      content: [{ type: 'toolCall', id: 'c1', name: 'call_tool', arguments: { name: 'x' } }],
    },
    {
      role: 'toolResult',
      toolCallId: 'c1',
      timestamp: 3,
      content: [
        {
          type: 'text',
          text: 'head\n\n[2 of 9 lines omitted. The full output is saved as o3: ...]',
        },
      ],
    },
    { role: 'assistant', timestamp: 4, content: [{ type: 'text', text: 'done' }] },
  ]).filter((message) => message.runActivity)
  assert.equal(reply.runActivity.tools[0].savedOutput, 'o3')

  const store = await tempStore(t)
  await store.save('s1', { tool: 'bash', label: 'seq', text: 'x'.repeat(3000) })
  const { AgentRuntimeFacade } = await import('../runtime/agent-runtime-facade.mjs')
  const runtime = Object.assign(Object.create(AgentRuntimeFacade.prototype), {
    capabilities: { features: {} },
    toolOutputs: store,
  })
  const handler = createApiHandler(runtime)
  const get = async (path) => {
    const response = {
      status: 0,
      headers: {},
      body: '',
      writeHead(status, headers = {}) {
        this.status = status
        Object.assign(this.headers, headers)
      },
      setHeader(name, value) {
        this.headers[name] = value
      },
      end(body) {
        this.body = String(body ?? '')
      },
    }
    const request = { method: 'GET', headers: {}, async *[Symbol.asyncIterator]() {} }
    await handler(request, response, new URL(`http://localhost${path}`))
    return response
  }
  const shown = await get('/api/sessions/s1/tool-outputs/o1')
  assert.equal(shown.status, 200)
  const body = JSON.parse(shown.body)
  assert.deepEqual(
    [body.id, body.tool, body.label, body.lines, body.partial],
    ['o1', 'bash', 'seq', 1, false],
  )
  assert.equal(body.text.length, 3000)
  const downloaded = await get('/api/sessions/s1/tool-outputs/o1?download=1')
  assert.equal(downloaded.headers['Content-Disposition'], 'attachment; filename="o1.txt"')
  assert.equal(downloaded.body.length, 3000)
  // 别的会话、不存在的编号、乱写的编号都是 404。
  for (const path of [
    '/api/sessions/s2/tool-outputs/o1',
    '/api/sessions/s1/tool-outputs/o9',
    '/api/sessions/s1/tool-outputs/..%2Findex.json',
  ])
    assert.equal((await get(path)).status, 404, path)
  const partial = await runtime.getSavedToolOutput('s1', 'o1', { maxBytes: 100 })
  assert.equal(partial.partial, true)
  assert.equal(partial.text.length, 100)
})
