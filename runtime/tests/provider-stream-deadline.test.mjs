import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentRuntimeService } from '../runtime/agent-runtime.mjs'
import { streamWithProgressDeadline } from '../runtime/provider-stream-deadline.mjs'

test('a custom provider which sends headers but never sends a body ends with a model error', async (t) => {
  const received = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    res.once('close', disconnected.resolve)
    received.resolve()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const directory = await mkdtemp(join(tmpdir(), 'pisper-silent-provider-'))
  const runtime = new AgentRuntimeService({ cwd: directory, dataDir: directory })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await runtime.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.init()
  await runtime.createProvider({
    id: 'silent-gateway',
    name: 'Silent gateway',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    apiKey: 'fixture',
    model: 'fixture',
  })
  const model = runtime.modelRuntime.getModel('silent-gateway', 'fixture')
  const result = await runtime.modelRuntime.completeSimple(
    model,
    { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] },
    { timeoutMs: 1000, maxRetries: 0 },
  )
  assert.equal(result.stopReason, 'error')
  assert.match(result.errorMessage, /timed out waiting for progress/i)
  await received.promise
  await disconnected.promise
})

test('each model delta renews the deadline for a long healthy response', async () => {
  const result = { stopReason: 'stop', content: [] }
  const stream = streamWithProgressDeadline(
    { id: 'fixture' },
    () =>
      (async function* () {
        // 模拟每 100ms 产出一块、总时长超过 500ms 的正常模型流。
        for (let i = 0; i < 7; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          yield { type: 'text_delta', delta: 'ok' }
        }
        yield { type: 'done', message: result }
      })(),
    undefined,
    500,
  )
  assert.equal(await stream.result(), result)
})

test('a gateway with no headers respects the deadline and an explicit stop remains an abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stop of [false, true]) {
    const entered = Promise.withResolvers()
    const request = Promise.withResolvers()
    const parent = new AbortController()
    const stream = streamWithProgressDeadline(
      { provider: 'fixture', id: 'fixture', api: 'openai-completions' },
      (signal) =>
        (async function* () {
          entered.resolve(signal)
          await request.promise
          yield { type: 'start' }
        })(),
      parent.signal,
      100,
    )
    const signal = await entered.promise
    if (stop) parent.abort()
    else t.mock.timers.tick(100)
    const result = await stream.result()
    assert.equal(signal.aborted, true)
    assert.equal(result.stopReason, stop ? 'aborted' : 'error')
    if (!stop) assert.match(result.errorMessage, /timed out/)
    request.resolve()
  }
})
