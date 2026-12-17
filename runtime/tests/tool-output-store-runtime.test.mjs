// 真实 Runtime：大块工具输出存进会话存档，模型下一次请求里只有预览；
// saved_output 经 call_tool 搜得到原文、不用批准；删会话时存档一起删。模型是按用户消息调工具的替身。
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const chunk = (delta, finish_reason = null) => ({
  id: 'test',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'fixture',
  choices: [{ index: 0, delta, finish_reason }],
})

function textOf(content) {
  return typeof content === 'string'
    ? content
    : (content || []).map((part) => part?.text || '').join('')
}

function toolCallFor(raw) {
  const text = raw.replace(/^<sent_at>[^<]*<\/sent_at>\n/, '')
  if (text.startsWith('BIG'))
    return { name: 'bash', arguments: { command: 'seq 1 5000 | sed "s/^/row /"' } }
  if (text.startsWith('SPAWN'))
    return { name: 'spawn_agent', arguments: { taskName: 'dig', message: 'CHILD-BIG' } }
  if (text.startsWith('FIND'))
    return {
      name: 'saved_output',
      arguments: { source: 'o1', queries: ['row 4321'] },
    }
  return null
}

test('a large tool output stays out of the next request and can be searched back', async (t) => {
  if (process.platform === 'win32') return t.skip('uses a POSIX shell')
  const { AgentRuntimeService } = await import('../runtime/agent-runtime.mjs')
  const directory = await mkdtemp(join(tmpdir(), 'pisper-saved-output-runtime-'))
  const workspace = join(directory, 'ws')
  await mkdir(workspace)
  const requestBytes = []
  const childSeen = {}
  let calls = 0
  const server = createServer(async (request, reply) => {
    if (request.method === 'GET' && request.url.endsWith('/models')) {
      reply.writeHead(200, { 'content-type': 'application/json' })
      reply.end(JSON.stringify({ data: [{ id: 'fixture' }] }))
      return
    }
    const parts = []
    for await (const part of request) parts.push(part)
    const raw = Buffer.concat(parts)
    requestBytes.push(raw.length)
    const body = JSON.parse(raw.toString('utf8'))
    const last = body.messages.at(-1)
    reply.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (value) => reply.write(`data: ${JSON.stringify(value)}\n\n`)
    // 主会话与子代理都直接声明了 saved_output；用子代理提示词区分双方。
    const child = JSON.stringify(body.messages[0]).includes('You are a Pisper subagent')
    let call = last.role === 'user' ? toolCallFor(textOf(last.content)) : null
    if (child) {
      const lastText = textOf(last.content)
      call = null
      if (last.role === 'user' && lastText.includes('CHILD-BIG'))
        call = { name: 'bash', arguments: { command: 'seq 1 5000 | sed "s/^/row /"' } }
      else if (last.role === 'tool' && /saved as (o\d+)/.test(lastText)) {
        childSeen.preview = lastText
        const [, source] = lastText.match(/saved as (o\d+)/)
        call = { name: 'saved_output', arguments: { source, queries: ['row 4321'] } }
      } else if (last.role === 'tool' && lastText.includes('row 4321')) childSeen.found = lastText
    }
    if (call) {
      calls += 1
      send(
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${calls}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            },
          ],
        }),
      )
      send(chunk({}, 'tool_calls'))
    } else {
      send(chunk({ role: 'assistant', content: 'ok' }))
      send(chunk({}, 'stop'))
    }
    reply.end('data: [DONE]\n\n')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  let runtime
  t.after(async () => {
    await runtime?.dispose()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  await writeFile(
    join(directory, 'models.json'),
    JSON.stringify({
      providers: {
        'test-saved-output': {
          api: 'openai-completions',
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          models: [
            {
              id: 'fixture',
              name: 'Fixture',
              reasoning: false,
              input: ['text'],
              contextWindow: 200000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  )
  await writeFile(
    join(directory, 'auth.json'),
    JSON.stringify({ 'test-saved-output': { type: 'api_key', key: 'test-only-saved-output-key' } }),
  )
  runtime = new AgentRuntimeService({ cwd: workspace, dataDir: directory })
  runtime.memorySummarizer = { summarize: async (entries) => entries.map(() => '') }
  await runtime.init()
  runtime.memory.setSemanticSummarizer(null)
  const created = await runtime.createSession('Saved output', workspace)
  const id = created.id
  await runtime.setSessionModel(id, 'test-saved-output', 'fixture')
  await runtime.setSessionExecutionMode(id, 'full-access')
  const prompt = (message) => runtime.streamPrompt({ sessionId: id, message, send: () => {} })
  const toolResults = async () =>
    (await runtime.getExistingSession(id)).session.messages
      .filter((message) => message.role === 'toolResult')
      .map((message) => ({ isError: message.isError, text: textOf(message.content) }))

  await prompt('BIG')
  const preview = (await toolResults()).at(-1).text
  assert.match(
    preview,
    /Full output saved as o1 \(\d+ lines\)\. Do not re-run the command — call saved_output/,
  )
  assert.doesNotMatch(preview, /row 4321/)
  // 5000 行约 45KB；带着工具结果的那次请求只多出预览。
  assert.ok(requestBytes.at(-1) - requestBytes.at(-2) < 20 * 1024)
  // 界面的工具行知道这份结果存了档，可以“查看完整输出”。
  const live = await runtime.getSessionLive(id)
  const tools = live.messages.flatMap((message) => message.runActivity?.tools || [])
  assert.equal(tools.find((tool) => tool.name === 'bash')?.savedOutput, 'o1')
  const full = await runtime.getSavedToolOutput(id, 'o1')
  assert.equal(full.lines, 5001)
  assert.match(full.text, /^row 1\n[\s\S]*\nrow 5000\n$/)

  // 存档只读，审批模式下也不弹批准。
  await runtime.setSessionExecutionMode(id, 'approval-required')
  await prompt('FIND')
  const found = (await toolResults()).at(-1)
  assert.equal(found.isError, false, found.text)
  // 片段以命中的那一行为中心。
  const [, from, to] = found.text.match(/--- o1 lines (\d+)-(\d+) \(bash: seq 1 5000/)
  assert.ok(Number(from) <= 4321 && Number(to) >= 4321)
  assert.match(found.text, /\nrow 4321\n/)

  // 子代理没有 call_tool：它直接拿到 saved_output，读的是自己存的那份。
  await runtime.setSessionExecutionMode(id, 'full-access')
  await prompt('SPAWN')
  for (let attempt = 0; attempt < 400 && !childSeen.found; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 50))
  assert.match(
    childSeen.preview,
    /Full output saved as o2 \(\d+ lines\)\. Do not re-run the command — call saved_output/,
  )
  assert.doesNotMatch(childSeen.preview, /row 4321/)
  assert.match(childSeen.found, /--- o2 lines \d+-\d+ \(bash: seq 1 5000/)
  assert.match(childSeen.found, /\nrow 4321\n/)

  // 子代理的存档在父会话的目录里，删父会话时一起删。
  const folder = runtime.toolOutputs.sessionDir(id)
  await access(folder)
  await runtime.deleteSession(id)
  await assert.rejects(access(folder))
})
