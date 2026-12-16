import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BrowserAutomationService } from '../services/browser-automation-service.mjs'
import { DesktopBrowserHostService } from '../services/desktop-browser-host-service.mjs'

function connectedHost(options) {
  const host = new DesktopBrowserHostService(options)
  const sent = []
  const detach = host.attach((event, data) => sent.push({ event, data }))
  return {
    host,
    sent,
    detach,
    lastCommand: () => sent.filter((s) => s.event === 'command').at(-1).data,
  }
}

test('inspect uses the selected live WebView in this chat and release leaves the user tab intact', async (t) => {
  const { createAgentBrowserHost } = await import('../../src/features/chat/agent-browser-host.ts')
  const { attachedNativeBrowsers } = await import('../../src/features/chat/useNativeBrowser.ts')
  const { useContextPagesStore } =
    await import('../../src/features/chat/session-context-pages-store.ts')
  const store = useContextPagesStore.getState()
  const url = 'https://example.com/form'
  for (const sessionId of ['a', 'b']) {
    store.update(sessionId, 'browser', { type: 'browser', id: 'page-1', url })
    attachedNativeBrowsers.set('view-' + sessionId, { sessionId, pageId: 'page-1', noteUrl() {} })
  }
  store.update('a', 'browser', { type: 'add', kind: 'browser' })
  store.update('a', 'browser', { type: 'browser', id: 'page-2', url })
  attachedNativeBrowsers.set('selected', { sessionId: 'a', pageId: 'page-2', noteUrl() {} })
  const calls = []
  let reported
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    reported = JSON.parse(options.body)
    return new Response()
  })
  const host = createAgentBrowserHost(
    {
      evaluate: async (id) => {
        calls.push(id)
        return JSON.stringify({ ok: true, url, title: 'Live form' })
      },
      close: () => assert.fail('closed a user tab'),
      navigate: () => assert.fail('navigated a user tab'),
      open: () => assert.fail('created another tab'),
    },
    () => 'Agent',
  )
  try {
    await host.enqueue({ sessionId: 'a', requestId: 'i', action: 'inspect' })
    assert.equal(reported.result.title, 'Live form')
    assert.ok(calls.length > 0 && calls.every((id) => id === 'selected'))
    store.update('a', 'browser', { type: 'browser-tab', id: 'page-1' })
    await host.enqueue({ sessionId: 'a', requestId: 'c', action: 'click', selector: '#submit' })
    assert.equal(reported.ok, false)
    await host.enqueue({ sessionId: 'a', requestId: 'j', action: 'inspect' })
    assert.equal(reported.ok, true)
    assert.equal(calls.at(-1), 'view-a')
    await host.enqueue({ sessionId: 'a', requestId: 'end', action: 'close' })
    assert.equal(useContextPagesStore.getState().sessions.a.pages.length, 2)
  } finally {
    host.dispose()
    attachedNativeBrowsers.clear()
    store.forget('a')
    store.forget('b')
  }
})

test('commands go to the connected desktop front end and results come back trimmed', async () => {
  const { host, lastCommand } = connectedHost()
  const opening = host.execute('session-1', { action: 'open', url: 'https://example.com/' })
  const command = lastCommand()
  assert.equal(command.sessionId, 'session-1')
  assert.equal(command.action, 'open')
  assert.equal(command.url, 'https://example.com/')
  host.settle(command.requestId, {
    ok: true,
    result: { url: 'https://example.com/', title: 'x'.repeat(900), secret: 'dropped' },
  })
  const result = await opening
  assert.equal(result.action, 'open')
  assert.equal(result.title.length, 500)
  assert.equal('secret' in result, false)

  // 网页给的内容不可信：字段类型、数量和长度都收口。
  const inspecting = host.execute('session-1', { action: 'inspect' })
  host.settle(lastCommand().requestId, {
    ok: true,
    result: {
      url: 42,
      text: 'y'.repeat(120_000),
      elements: [...Array(150)].map((_, index) => ({ selector: `#a${index}`, disabled: 'yes' })),
    },
  })
  const snapshot = await inspecting
  assert.equal(snapshot.url, '')
  assert.equal(snapshot.text.length, 100_000)
  assert.equal(snapshot.elements.length, 100)
  assert.equal(snapshot.elements[0].disabled, false)
})

test('scroll, key and wait results from the desktop are trimmed to known fields', async () => {
  const { host, lastCommand } = connectedHost()
  const scrolling = host.execute('s', { action: 'scroll', direction: 'down', amount: 2 })
  assert.deepEqual(
    (({ action, direction, amount }) => ({ action, direction, amount }))(lastCommand()),
    { action: 'scroll', direction: 'down', amount: 2 },
  )
  host.settle(lastCommand().requestId, {
    ok: true,
    result: { url: 'https://a.example/', scrolled: '480.4', atEnd: 'yes', extra: 1 },
  })
  const scrolled = await scrolling
  assert.equal(scrolled.scrolled, 480)
  assert.equal(scrolled.atEnd, false)
  assert.equal('extra' in scrolled, false)

  // 只是把元素滚进视口时没有滚动距离可报。
  const intoView = host.execute('s', { action: 'scroll', selector: '#more' })
  host.settle(lastCommand().requestId, { ok: true, result: { scrolled: 10 } })
  assert.equal('scrolled' in (await intoView), false)

  const pressing = host.execute('s', { action: 'key', keys: 'Escape' })
  assert.equal(lastCommand().keys, 'Escape')
  host.settle(lastCommand().requestId, { ok: true, result: {} })
  assert.equal((await pressing).keys, 'Escape')

  const waiting = host.execute('s', { action: 'wait', selector: '#done', state: 'hidden' })
  assert.equal(lastCommand().state, 'hidden')
  host.settle(lastCommand().requestId, { ok: true, result: { waitMs: 99 } })
  assert.deepEqual(
    (({ selector, state, waitMs }) => ({ selector, state, waitMs }))(await waiting),
    { selector: '#done', state: 'hidden', waitMs: undefined },
  )
})

test('every page script the desktop runs is valid JavaScript, whatever the arguments', async () => {
  const scripts = await import('../../src/features/chat/agent-browser-scripts.ts')
  const tricky = 'a\'b"c`d\n${x}</script>'
  const built = [
    scripts.loadStateScript(),
    scripts.inspectScript({ maxElements: 1, maxText: 1 }),
    scripts.locateScript(tricky),
    scripts.clickScript(tricky),
    scripts.typeScript(tricky, tricky, true),
    scripts.scrollScript(tricky, 'down', 2),
    scripts.keyScript(tricky, 'Control+Shift+K'),
    scripts.presenceScript(tricky),
    scripts.ensureOverlayScript({ x: 1, y: 2, label: tricky }),
    scripts.moveCursorScript(1, 2, 3),
    scripts.clickEffectScript(1, 2),
    scripts.overlayVisibleScript(false),
    scripts.removeOverlayScript(),
  ]
  for (const script of built) assert.doesNotThrow(() => new Function(`return ${script}`), script)
})

test('the desktop front end scrolls, presses keys and waits for elements on the agent tab', async (t) => {
  const { createAgentBrowserHost } = await import('../../src/features/chat/agent-browser-host.ts')
  const { attachedNativeBrowsers } = await import('../../src/features/chat/useNativeBrowser.ts')
  const { useContextPagesStore } =
    await import('../../src/features/chat/session-context-pages-store.ts')
  const store = useContextPagesStore.getState()
  const url = 'https://example.com/list'
  store.update('w', 'browser', { type: 'browser', id: 'page-1', url })
  attachedNativeBrowsers.set('view-w', { sessionId: 'w', pageId: 'page-1', noteUrl() {} })
  const scripts = []
  let visibleAfter = 2
  let reported
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    reported = JSON.parse(options.body)
    return new Response()
  })
  const host = createAgentBrowserHost(
    {
      evaluate: async (_id, script) => {
        scripts.push(script)
        if (script.includes('const element = find(args.selector);\nreturn done({ visible'))
          return JSON.stringify({ ok: true, visible: --visibleAfter <= 0 })
        if (script.includes('scrollBy'))
          return JSON.stringify({ ok: true, url, scrolled: 480, atEnd: false })
        return JSON.stringify({ ok: true, ready: true, found: true, x: 1, y: 1, url, title: 'L' })
      },
      close: async () => {},
    },
    () => 'Agent',
  )
  try {
    await host.enqueue({ sessionId: 'w', requestId: 'i', action: 'inspect' })
    await host.enqueue({
      sessionId: 'w',
      requestId: 's',
      action: 'scroll',
      direction: 'down',
      amount: 2,
    })
    assert.equal(reported.ok, true)
    assert.deepEqual([reported.result.scrolled, reported.result.atEnd], [480, false])
    assert.ok(scripts.some((script) => script.includes('"direction":"down","amount":2')))

    await host.enqueue({ sessionId: 'w', requestId: 'k', action: 'key', keys: 'Escape' })
    assert.equal(reported.ok, true)
    assert.ok(scripts.some((script) => script.includes('"keys":"Escape"')))

    await host.enqueue({ sessionId: 'w', requestId: 'v', action: 'wait', selector: '#later' })
    assert.equal(reported.ok, true)
    assert.equal(visibleAfter, 0)

    // 一直没出现：按给的时间放弃，报清楚在等什么。
    await host.enqueue({
      sessionId: 'w',
      requestId: 'h',
      action: 'wait',
      selector: '#later',
      state: 'hidden',
      waitMs: 300,
    })
    assert.equal(reported.ok, false)
    assert.match(reported.error, /Timed out after 300 ms waiting for #later to be hidden/)
  } finally {
    host.dispose()
    attachedNativeBrowsers.clear()
    store.forget('w')
  }
})

test('a failed, unknown or late result cannot confuse a request', async () => {
  const { host, lastCommand } = connectedHost()
  const clicking = host.execute('s', { action: 'click', selector: '#go' })
  assert.equal(host.settle('someone-else', { ok: true, result: {} }), false)
  const { requestId } = lastCommand()
  assert.equal(host.settle(requestId, { ok: false, error: 'No visible element matches #go' }), true)
  await assert.rejects(clicking, /No visible element matches #go/)
  assert.equal(host.settle(requestId, { ok: true, result: {} }), false)
})

test('disconnecting fails what is pending, and a newer connection replaces the old one', async () => {
  const { host, detach } = connectedHost()
  const pending = host.execute('s', { action: 'wait' })
  const newerSent = []
  const detachNewer = host.attach((event, data) => newerSent.push({ event, data }))
  await assert.rejects(pending, /reconnected/)
  // 旧连接晚到的断开不能把新连接踢掉。
  detach()
  assert.equal(host.available, true)
  const next = host.execute('s', { action: 'wait' })
  assert.equal(newerSent.length, 1)
  detachNewer()
  assert.equal(host.available, false)
  await assert.rejects(next, /disconnected/)
})

test('a stuck front end times out and stopping the run cancels the action', async () => {
  const timers = []
  const { host, sent } = connectedHost({
    setTimer: (callback) => (timers.push(callback), timers.length),
    clearTimer: () => {},
  })
  const stuck = host.execute('s', { action: 'inspect' })
  timers[0]()
  await assert.rejects(stuck, /timed out/)

  const controller = new AbortController()
  const running = host.execute('s', { action: 'wait' }, { signal: controller.signal })
  controller.abort(new Error('stopped by user'))
  await assert.rejects(running, /stopped by user/)
  assert.deepEqual(sent.at(-1), { event: 'cancel', data: { sessionId: 's' } })
})

test('a screenshot is written to the path the service chose, only if it really is a PNG', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-host-'))
  try {
    const { host, lastCommand } = connectedHost()
    const outputPath = join(directory, 'shot.png')
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const capturing = host.execute('s', { action: 'screenshot', outputPath })
    // 路径不发给前端，前端也改不了它。
    assert.equal('outputPath' in lastCommand(), false)
    host.settle(lastCommand().requestId, {
      ok: true,
      result: { imageBase64: png.toString('base64'), url: 'https://a.example/', path: '/etc/evil' },
    })
    const result = await capturing
    assert.equal(result.path, outputPath)
    assert.equal(result.fullPage, false)
    assert.deepEqual(await readFile(outputPath), png)

    const rejected = host.execute('s', { action: 'screenshot', outputPath })
    host.settle(lastCommand().requestId, {
      ok: true,
      result: { imageBase64: Buffer.from('<html>').toString('base64') },
    })
    await assert.rejects(rejected, /PNG/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('browser automation prefers the visible browser and only falls back when nobody is connected', async () => {
  const host = new DesktopBrowserHostService()
  const service = new BrowserAutomationService({ desktopHost: host, idleTimeoutMs: 0 })
  const launched = []
  service.launchPlaywright = async () => {
    launched.push(true)
    return {
      page: {
        setViewportSize: async () => {},
        goto: async () => {},
        url: () => 'https://headless.example/',
        title: async () => 'headless',
      },
    }
  }
  // 没连：无头浏览器。这个会话之后也不中途换，模型手里的页面状态在那边。
  const headless = await service.execute('old', { action: 'open', url: 'https://a.example/' })
  assert.equal(headless.title, 'headless')
  // 结果写明用户看不见：模型不能把后台打开的页面说成在右侧浏览器里（桌面壳太旧时就是这样）。
  assert.equal(headless.visibleToUser, false)
  assert.match(headless.note, /cannot see this page[\s\S]*Do not tell the user it is open/)

  const sent = []
  host.attach((event, data) => sent.push({ event, data }))
  await service.execute('old', { action: 'open', url: 'https://a.example/' })
  assert.equal(sent.length, 0)
  assert.equal(launched.length, 1)

  // 连着：新会话走右侧浏览器，同样校验地址，不开无头浏览器。
  await assert.rejects(
    service.execute('new', { action: 'open', url: 'file:///etc/passwd' }),
    /http and https/,
  )
  const opening = service.execute('new', { action: 'open', url: 'https://b.example/' })
  await new Promise((resolve) => setImmediate(resolve))
  const command = sent.at(-1).data
  assert.equal(command.url, 'https://b.example/')
  host.settle(command.requestId, { ok: true, result: { url: command.url, title: 'visible' } })
  const visible = await opening
  assert.equal(visible.title, 'visible')
  assert.equal(visible.visibleToUser, true)
  assert.equal(visible.note, undefined)
  assert.equal(launched.length, 1)

  // 空闲超时把页面还给用户。
  await service.closeSession('new')
  assert.deepEqual(sent.at(-1), { event: 'release', data: { sessionId: 'new' } })
  // 用户显式选取右侧页签后，旧会话也能接到已有网页，后续动作留在同一侧。
  const selected = service.execute('old', { action: 'open' })
  const selecting = sent.at(-1).data
  assert.equal(selecting.action, 'inspect')
  assert.equal(selecting.url, undefined)
  host.settle(selecting.requestId, { ok: true, result: { title: 'Already open' } })
  assert.equal((await selected).visibleToUser, true)
  const following = service.execute('old', { action: 'inspect' })
  host.settle(sent.at(-1).data.requestId, { ok: true, result: { title: 'Already open' } })
  assert.equal((await following).title, 'Already open')
})

test('the host route streams commands over real HTTP and takes results back', async () => {
  const { createServer } = await import('node:http')
  const { createApiHandler } = await import('../http/api-handler.mjs')
  const host = new DesktopBrowserHostService()
  const handler = createApiHandler({ desktopBrowserHost: host })
  const server = createServer(
    (req, res) => void handler(req, res, new URL(req.url, 'http://127.0.0.1')),
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const controller = new AbortController()
  try {
    const response = await fetch(`${base}/api/desktop-browser/host`, { signal: controller.signal })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    let buffer = ''
    const readUntil = async (pattern) => {
      while (!pattern.test(buffer)) {
        const { value, done } = await reader.read()
        if (done) throw new Error(`stream ended before ${pattern}`)
        buffer += Buffer.from(value).toString('utf8')
      }
    }
    await readUntil(/event: ready/)
    assert.equal(host.available, true)
    const opening = host.execute('s', { action: 'open', url: 'https://a.example/' })
    await readUntil(/event: command[\s\S]*\n\n/)
    const { requestId } = JSON.parse(buffer.match(/event: command\n(?:id: .*\n)?data: (.*)/)[1])
    const posted = await fetch(`${base}/api/desktop-browser/host/${requestId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true, result: { url: 'https://a.example/', title: 'A' } }),
    })
    assert.deepEqual(await posted.json(), { accepted: true })
    assert.equal((await opening).title, 'A')
    // 断开后 Runtime 知道宿主不在了，退回无头浏览器。
    controller.abort()
    for (let waited = 0; host.available && waited < 2_000; waited += 20)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(host.available, false)
  } finally {
    controller.abort()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the host route is closed to remote clients and the host only connects where it can work', async () => {
  const { desktopRoutes } = await import('../http/routes/desktop.mjs')
  for (const route of desktopRoutes.filter((entry) =>
    entry.path.startsWith('/api/desktop-browser/'),
  )) {
    let status = 0
    await route.handler({
      req: { pisperRemote: true },
      json: (code) => {
        status = code
      },
    })
    assert.equal(status, 403, route.path)
  }
  const host = await readFile('src/features/chat/agent-browser-host.ts', 'utf8')
  assert.match(host, /platform !== 'darwin' && platform !== 'win32'/)
  // 指针和光效要进得了 CSP 严格的页面：不用 <style>，也不用 innerHTML。
  const scripts = await readFile('src/features/chat/agent-browser-scripts.ts', 'utf8')
  assert.doesNotMatch(scripts, /\.innerHTML|createElement\('style'\)|setAttribute\('style'/)
})

test('computer use goes to the desktop app, returns a screenshot and hands the screen back', async () => {
  const { DesktopComputerService } = await import('../services/desktop-computer-service.mjs')
  const service = new DesktopComputerService()
  await assert.rejects(service.execute('s', { action: 'screenshot' }), /desktop app/)
  const sent = []
  service.attach((event, data) => sent.push({ event, data }))
  const clicking = service.execute('s', { action: 'click', x: 10, y: 20 })
  const command = sent.at(-1).data
  assert.deepEqual(
    { action: command.action, x: command.x, y: command.y, sessionId: command.sessionId },
    { action: 'click', x: 10, y: 20, sessionId: 's' },
  )
  service.settle(command.requestId, {
    ok: true,
    result: { imageBase64: 'abc', width: 1440, height: 900, extra: 'dropped' },
  })
  assert.deepEqual(await clicking, {
    action: 'click',
    imageBase64: 'abc',
    width: 1440,
    height: 900,
  })
  // 动作成功了但没拿到截图，模型就是在盲操作：算失败。
  const blind = service.execute('s', { action: 'screenshot' })
  service.settle(sent.at(-1).data.requestId, { ok: true, result: {} })
  await assert.rejects(blind, /usable screenshot/)
  // 被用户按 Esc 停掉时，原生层的说明要传给模型。
  const stopped = service.execute('s', { action: 'type', text: 'x' })
  service.settle(sent.at(-1).data.requestId, { ok: false, error: 'The user stopped computer use.' })
  await assert.rejects(stopped, /user stopped/)
  service.release('s')
  assert.deepEqual(sent.at(-1), { event: 'release', data: { sessionId: 's' } })
})

test('computer use asks once per session, even in auto mode, and hands the screen back to ask', async () => {
  const { SessionPermissionService } = await import('../services/session-permission-service.mjs')
  const requested = []
  const released = []
  const service = new SessionPermissionService({
    getMode: () => 'auto',
    getExecutionMode: () => 'auto',
    getToolRisk: () => 'high',
    isThirdPartyTool: () => false,
    isToolBlocked: () => false,
    onApprovalRequested: (sessionId) => released.push(sessionId),
    emit: () => {},
  })
  service.requestApproval = (input) => {
    requested.push(input.toolName)
    service.onApprovalRequested?.(input.sessionId)
    return Promise.resolve({ approved: true })
  }
  const call = (sessionId, args) =>
    service.authorize({
      sessionId,
      cwd: '/tmp',
      toolName: 'computer_use',
      toolCallId: 't',
      args,
    })
  assert.equal(await call('a', { action: 'click', x: 1, y: 1 }), undefined)
  assert.equal(await call('a', { action: 'type', text: 'x' }), undefined)
  assert.deepEqual(requested, ['computer_use'])
  assert.deepEqual(released, ['a'])
  // 换一个会话要重新问。
  await call('b', { action: 'screenshot' })
  assert.deepEqual(requested, ['computer_use', 'computer_use'])
})

test('computer use stays with the primary agent and bot conversations, and is desktop only', async () => {
  const [multiAgent, capabilities, browserHost, bridge, cargo] = await Promise.all([
    readFile('runtime/services/multi-agent-service.mjs', 'utf8'),
    readFile('runtime/runtime-capabilities.mjs', 'utf8'),
    readFile('src-tauri/src/desktop_shell/computer_control.rs', 'utf8'),
    readFile('src-tauri/capabilities/desktop-computer.json', 'utf8'),
    readFile('src-tauri/Cargo.toml', 'utf8'),
  ])
  assert.match(multiAgent, /PARENT_ONLY_TOOL_NAMES = new Set\(\[[\s\S]*?'computer_use'/)
  assert.match(capabilities, /if \(features\.computerUse\) tools\.add\('computer_use'\)/)
  assert.deepEqual(JSON.parse(bridge).windows, ['main'])
  // 原生层拒绝操作 Pisper 自己：不能靠模型遵守提示词，否则它能点自己的“批准”。
  assert.match(browserHost, /point_hits_own_window\(x, y\)/)
  assert.match(browserHost, /foreground_is_own\(\)/)
  // Agent 自己发的 Esc 不能把自己停掉。
  assert.match(browserHost, /LLKHF_INJECTED/)
  // 遮罩不能挡输入，也不能抢焦点。
  assert.match(browserHost, /set_ignore_cursor_events\(true\)/)
  assert.match(browserHost, /focusable\(false\)/)
  // 指示窗口是 data: 页面，Tauri 没开 webview-data-url 时建窗口直接报错，整个 Computer Use 都用不了。
  if (browserHost.includes('data:text/html')) {
    assert.match(cargo, /^tauri = \{[^\n]*"webview-data-url"/m)
  }
})

test('computer use can run several steps in one call and only looks at the screen at the end', async () => {
  const { runComputerCommand } = await import('../../src/features/chat/agent-computer-host.ts')
  const calls = []
  const computer = {
    screenshot: async (settleMs) => {
      calls.push(['screenshot', settleMs])
      return { imageBase64: 'img', width: 1440, height: 900 }
    },
    act: async (action) => {
      calls.push(['act', action.type])
      if (action.type === 'key' && action.keys === 'boom') throw new Error('Unknown key: boom')
    },
  }
  const screen = { seen: false }
  const notStopped = () => false
  // 还没截过图就要点：什么都不做，先截一张交回。
  assert.deepEqual(
    await runComputerCommand(computer, { action: 'click', x: 1, y: 2 }, screen, notStopped),
    { imageBase64: 'img', width: 1440, height: 900, skipped: 'no_screenshot' },
  )
  assert.deepEqual(calls, [['screenshot', 0]])
  assert.equal(screen.seen, true)
  // 不指着屏幕的动作（打字、按键）不需要先截图。
  assert.equal(
    (await runComputerCommand(computer, { action: 'type', text: 'x' }, { seen: false }, notStopped))
      .skipped,
    undefined,
  )

  // 点搜索框 → 打字 → 回车：中间只按原生层计时等一下，最后截一张。
  calls.length = 0
  const steps = [
    { action: 'click', x: 10, y: 890 },
    { action: 'type', text: '我是pisper' },
    { action: 'key', keys: 'Enter' },
  ]
  const done = await runComputerCommand(computer, { action: 'batch', steps }, screen, notStopped)
  assert.equal(done.failedStep, undefined)
  assert.deepEqual(calls, [
    ['act', 'click'],
    ['screenshot', 200],
    ['act', 'type'],
    ['screenshot', 200],
    ['act', 'key'],
    ['screenshot', 450],
  ])

  // 中途一步失败：停在这一步，后面的不做，交回现在的屏幕和原因。
  calls.length = 0
  const failed = await runComputerCommand(
    computer,
    {
      action: 'batch',
      steps: [
        { action: 'click', x: 1, y: 1 },
        { action: 'key', keys: 'boom' },
        { action: 'type', text: 'never' },
      ],
    },
    screen,
    notStopped,
  )
  assert.deepEqual(failed.failedStep, { index: 1, action: 'key', error: 'Unknown key: boom' })
  assert.ok(!calls.some(([kind, type]) => kind === 'act' && type === 'type'))
  // 单个动作失败照旧报错。
  await assert.rejects(
    runComputerCommand(computer, { action: 'key', keys: 'boom' }, screen, notStopped),
    /Unknown key/,
  )
  // 用户按了停止：剩下的步骤一步也不做。
  calls.length = 0
  await assert.rejects(
    runComputerCommand(computer, { action: 'batch', steps }, screen, () => true),
    /user stopped/,
  )
  assert.deepEqual(calls, [])
})

test('the computer use tool checks batches and tells the model what happened', async () => {
  const { createComputerUseTool } = await import('../tools/app/computer-use.mjs')
  const { DesktopComputerService } = await import('../services/desktop-computer-service.mjs')
  const replies = []
  const service = {
    execute: async (_session, params) => {
      replies.push(params)
      return replies.reply
    },
  }
  const tool = createComputerUseTool({ browserSessionId: 's', desktopComputerService: service })
  const run = (params) => tool.execute('t', params)
  await assert.rejects(run({ action: 'batch' }), /needs steps/)
  await assert.rejects(
    run({
      action: 'batch',
      steps: [
        { action: 'type', text: 'x'.repeat(3_000) },
        { action: 'type', text: 'x'.repeat(3_000) },
      ],
    }),
    /under 5000/,
  )
  await assert.rejects(
    run({
      action: 'batch',
      steps: [
        { action: 'wait', waitMs: 10_000 },
        { action: 'wait', waitMs: 10_000 },
      ],
    }),
    /under 15000 ms/,
  )
  // 点击、拖动、滚动之后只能等，不能接着打字、按键或再点：点没点对要先看截图。
  const calls = replies.length
  for (const after of [
    { action: 'type', text: 'hi' },
    { action: 'key', keys: 'Enter' },
    { action: 'click', x: 2, y: 2 },
  ])
    await assert.rejects(
      run({
        action: 'batch',
        steps: [{ action: 'click', x: 1, y: 1 }, { action: 'wait', waitMs: 300 }, after],
      }),
      /Step 3 \(\w+\) comes after a click, drag or scroll[\s\S]*Nothing was done/,
    )
  await assert.rejects(
    run({
      action: 'batch',
      steps: [
        { action: 'scroll', x: 1, y: 1 },
        { action: 'type', text: 'x' },
      ],
    }),
    /after a click, drag or scroll/,
  )
  assert.equal(replies.length, calls)
  // 键盘动作在前、点击收尾，或点击后只等一等：可以。
  const image = { action: 'batch', imageBase64: 'img', width: 1440, height: 900 }
  replies.reply = image
  await run({
    action: 'batch',
    steps: [
      { action: 'click', x: 1, y: 1 },
      { action: 'wait', waitMs: 500 },
    ],
  })
  const steps = [
    { action: 'type', text: 'hi' },
    { action: 'key', keys: 'Enter' },
  ]
  assert.match((await run({ action: 'batch', steps })).content[0].text, /All 2 steps done/)
  replies.reply = { ...image, failedStep: { index: 1, action: 'type', error: 'Nope.' } }
  assert.match(
    (await run({ action: 'batch', steps })).content[0].text,
    /Step 2 of 2 \(type\) failed: Nope\./,
  )
  replies.reply = { ...image, action: 'click', skipped: 'no_screenshot' }
  const blind = await run({ action: 'click', x: 1, y: 1 })
  assert.match(blind.content[0].text, /nothing was done/)
  assert.equal(blind.content[1].data, 'img')

  // 服务把这两个字段原样带回，别的丢掉。
  const real = new DesktopComputerService()
  const sent = []
  real.attach((event, data) => sent.push({ event, data }))
  const pending = real.execute('s', { action: 'batch', steps })
  assert.deepEqual(sent.at(-1).data.steps, steps)
  real.settle(sent.at(-1).data.requestId, {
    ok: true,
    result: {
      imageBase64: 'img',
      width: 1,
      height: 1,
      failedStep: { index: 0, action: 'click', error: 'x'.repeat(900), extra: 1 },
    },
  })
  const result = await pending
  assert.equal(result.failedStep.error.length, 500)
  assert.equal(result.failedStep.extra, undefined)
})
