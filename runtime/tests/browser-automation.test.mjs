import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BrowserAutomationService } from '../services/browser-automation-service.mjs'
import { permissionRequirement } from '../services/session-permission-service.mjs'
import { createBrowserAutomationTool } from '../tools/app/browser-automation.mjs'

test('browser automation delegates bounded actions and archives screenshots', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-browser-tool-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  const generated = []
  const driver = {
    async execute(sessionId, input) {
      calls.push({ sessionId, input })
      if (input.action === 'screenshot')
        return {
          action: 'screenshot',
          path: input.outputPath,
          name: 'page.png',
          mimeType: 'image/png',
        }
      return { action: input.action, url: input.url || 'https://example.com/' }
    },
  }
  const service = new BrowserAutomationService({ driver })
  const tool = createBrowserAutomationTool({
    cwd: directory,
    browserSessionId: 'session-1',
    browserAutomationService: service,
    onGeneratedFile: (result) => generated.push(result),
  })

  await tool.execute('open-1', { action: 'open', url: 'https://example.com' })
  const screenshot = await tool.execute('shot-1', {
    action: 'screenshot',
    outputName: '../unsafe name.png',
  })

  assert.equal(calls[0].sessionId, 'session-1')
  assert.equal(
    calls[1].input.outputPath,
    join(directory, 'generated', 'browser', 'unsafe-name.png'),
  )
  assert.deepEqual(generated, [screenshot.details])
})

test('browser automation releases an idle desktop browser session', async () => {
  const closed = []
  const callbacks = []
  const service = new BrowserAutomationService({
    driver: {
      async execute(_sessionId, input) {
        return { action: input.action, url: input.url }
      },
      async closeSession(sessionId) {
        closed.push(sessionId)
        return true
      },
    },
    idleTimeoutMs: 1,
    setTimer(callback) {
      callbacks.push(callback)
      return { unref() {} }
    },
    clearTimer() {},
  })

  await service.execute('session-idle', { action: 'open', url: 'https://example.com' })
  callbacks.at(-1)()
  await new Promise((resolveWait) => setImmediate(resolveWait))

  assert.deepEqual(closed, ['session-idle'])
})

test('full-access browser actions run without approval', () => {
  const base = {
    mode: 'auto',
    executionMode: 'full-access',
    cwd: '/workspace',
    toolName: 'browser_automation',
    toolRisk: 'medium',
  }

  assert.equal(permissionRequirement({ ...base, args: { action: 'inspect' } }), null)
  assert.equal(permissionRequirement({ ...base, args: { action: 'screenshot' } }), null)
  assert.equal(permissionRequirement({ ...base, args: { action: 'click' } }), null)
  assert.equal(permissionRequirement({ ...base, args: { action: 'type' } }), null)
})

test('open without a URL inspects the current page; a missing headless tab does not launch a browser', async () => {
  const calls = []
  const service = new BrowserAutomationService({
    idleTimeoutMs: 0,
    driver: {
      execute: (_session, command) => {
        calls.push(command.action)
        return { title: 'Current' }
      },
    },
  })
  assert.equal((await service.execute('s', { action: 'open' })).title, 'Current')
  assert.deepEqual(calls, ['inspect'])
  const headless = new BrowserAutomationService({ idleTimeoutMs: 0 })
  headless.launchPlaywright = () => assert.fail('unexpected headless launch')
  await assert.rejects(headless.execute('s', { action: 'inspect' }), /No page is open/)
})

test('scroll, key and wait are checked once and reach either browser in the same shape', async () => {
  const commands = []
  const service = new BrowserAutomationService({
    idleTimeoutMs: 0,
    driver: { execute: (_session, command) => (commands.push(command), { ok: true }) },
  })
  const sent = async (input) => {
    await service.execute('s', input)
    return commands.at(-1)
  }

  // 不给方向就往下滚一屏；只给元素是把它滚进视口；屏数有上限。
  assert.deepEqual(
    (({ direction, amount }) => ({ direction, amount }))(await sent({ action: 'scroll' })),
    { direction: 'down', amount: 1 },
  )
  const toElement = await sent({ action: 'scroll', selector: ' #more ' })
  assert.equal(toElement.selector, '#more')
  assert.equal(toElement.direction, undefined)
  assert.equal((await sent({ action: 'scroll', direction: 'up', amount: 99 })).amount, 10)
  assert.equal((await sent({ action: 'scroll', direction: 'sideways' })).direction, 'down')

  // computer_use 的写法也认，统一成 Playwright 的键名。
  assert.equal((await sent({ action: 'key', keys: 'esc' })).keys, 'Escape')
  assert.equal((await sent({ action: 'key', keys: 'ctrl+shift+K' })).keys, 'Control+Shift+K')
  assert.equal((await sent({ action: 'key', keys: 'cmd + a' })).keys, 'Meta+a')
  assert.equal((await sent({ action: 'key', keys: 'f5' })).keys, 'F5')
  assert.equal((await sent({ action: 'key', keys: '+' })).keys, '+')
  for (const keys of ['', 'Hyper+x', 'a+b', 'Control+', 'ctrl+alt+shift+meta+x', '中'])
    await assert.rejects(service.execute('s', { action: 'key', keys }), /Unsupported key/)

  const waiting = await sent({ action: 'wait', selector: '#done', state: 'hidden' })
  assert.deepEqual([waiting.selector, waiting.state], ['#done', 'hidden'])
  assert.equal((await sent({ action: 'wait', selector: '#done', state: 'gone' })).state, 'visible')
  assert.equal((await sent({ action: 'wait', selector: '', state: 'hidden' })).state, undefined)
})
