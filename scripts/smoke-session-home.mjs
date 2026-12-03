// 会话做主页的冒烟（第 4 期）：真实生产构建（dist）+ 进程内隔离 Runtime，数据目录全新（没有任何会话），
// 会话目录全部来自真实 Runtime，所以“落地主页不建会话”可以直接数 GET /api/sessions。
// 两个本地测试提供方走真实配置和切换接口；仅拦截首条消息的流，不连接模型。
// 覆盖：全新数据目录打开 / → 新任务草稿 '/board/new' 且会话数不变；发出第一条消息才建会话并以 replace 换成 /board/:id；
// 重新载入 / → 回到上次停留的会话；侧栏“全部代理”入口与 ⌘1、侧栏会话行回到会话；未知路径与 /chat 回主页；
// 归档该会话后 / → 草稿；侧栏入口顺序与点亮（规格 v2 第 2.1 节，标题栏标签已退役）；会话目录加载中 / 失败时的主页状态。
// 快捷键 v2（规格 2.8）：⌘1 全部代理（看板）、⌘2 功能（更多），会话主页默认未绑定、⇧⌘B 归会话树，⌘[ 已退役；
// 这里把“会话主页”改绑到 ⌘9，验证它可改绑并保留回主页的竞态修复。新任务一律进入新任务草稿 '/board/new'
// （会话页的样子，第一条消息发出时才建会话）：草稿上的 ⌘N 与侧栏“新任务”只把焦点交回草稿输入框，
// 真实会话页与主页错误态的 ⌘N 进入草稿；派发浮层已退役。
// 竞态：⌘1 / ⌘2 还没提交就按回主页键，按路由器的最新去向回到主页并停在那里（路由懒加载中与已加载两种）。
// 手机主页（草稿、返回根、标签栏、更多里的组件磁贴）在 smoke-mobile-shell 里覆盖。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { SMOKE_BROWSER } from './fixtures/smoke-browser.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = await mkdtemp(join(tmpdir(), 'pisper-session-home-'))
const dataDir = join(output, 'agent')
const workspace = join(output, 'workspace')
const fixtureHome = join(output, 'home')
await mkdir(workspace)
await mkdir(fixtureHome)
process.env.HOME = fixtureHome
process.env.USERPROFILE = fixtureHome
process.env.CODEX_HOME = join(fixtureHome, '.codex')
process.env.CLAUDE_CONFIG_DIR = join(fixtureHome, '.claude')
process.env.PI_SKIP_VERSION_CHECK = '1'
process.env.PI_TELEMETRY = '0'
process.env.PISPER_AGENT_DIR = dataDir
process.env.PISPER_WORKSPACE_DIR = workspace
const { createPisperRuntime } = await import('../runtime/app-runtime.mjs')
const app = await createPisperRuntime({
  root,
  frontendRoot: join(root, 'dist'),
  runtimeCwd: workspace,
  dataDir,
  production: true,
  port: 0,
  host: '127.0.0.1',
  remote: { enabled: false },
})
await app.initialized
const base = app.url
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
// 会话主页在 v2 默认未绑定；冒烟把它改绑到 ⌘9（完整的合法绑定表，避免依赖迁移）。
const { DEFAULT_SHORTCUTS } = await import('../shared/shortcuts.mjs')
const SHORTCUTS = JSON.stringify({ ...DEFAULT_SHORTCUTS, openSession: 'Mod+Digit9' })
const report = { status: 'running', checks: [], pageErrors: [] }
let browser
let failurePage

async function sessionCount() {
  const list = await fetch(`${base}/api/sessions`).then((response) => response.json())
  return (list.sessions || []).length
}

async function installTestModels() {
  for (const id of ['home-default', 'home-alternate']) {
    const response = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        id,
        name: id,
        providerType: 'chat',
        api: 'openai-completions',
        baseUrl: `${base}/fixture/${id}/v1`,
        apiKey: 'fixture-only',
        model: 'home-model',
        modelKind: 'chat',
        enabled: true,
      }),
    })
    assert.ok(response.ok, `install ${id}: ${response.status}`)
  }
  const response = await fetch(`${base}/api/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ provider: 'home-default', setAsDefault: true }),
  })
  assert.ok(response.ok)
}

async function newContext(options) {
  const context = await browser.newContext({ locale: 'zh-CN', ...options })
  await context.addInitScript((shortcuts) => {
    try {
      localStorage.setItem(
        'pisper-launch-defaults',
        JSON.stringify({ version: 1, state: { model: 'home-alternate/home-model' } }),
      )
      localStorage.setItem('pisper-language', 'zh-CN')
      localStorage.setItem('pisper-model-onboarding-v1-dismissed', '1')
      localStorage.setItem('pisper-shortcuts', shortcuts)
    } catch {}
  }, SHORTCUTS)
  await context.route('**/api/app-update*', (route) =>
    route.fulfill({ json: { state: 'current', checkedAt: Date.now() } }),
  )
  // 第一条消息：记录请求体，用最小的 run 头帧应答（不连接模型）。
  const chats = []
  await context.route(/\/api\/chat(\?.*)?$/, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}')
    chats.push(body)
    const header = { runId: 'run-home', kind: 'chat', sessionId: body.sessionId, cursor: 0 }
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: `event: run\ndata: ${JSON.stringify(header)}\n\nevent: done\ndata: {}\n\n`,
    })
  })
  // 建会话的请求：主页落地与导航都不得产生 POST /api/sessions。
  const creates = []
  context.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() === 'POST' && url.pathname === '/api/sessions') creates.push(url.pathname)
  })
  return { context, chats, creates }
}

async function openPage(context, label, hash) {
  const page = await context.newPage()
  failurePage = page
  page.setDefaultTimeout(15000)
  page.on('pageerror', (error) => report.pageErrors.push(`${label}: ${error.message}`))
  await page.goto(`${base}/${hash}`)
  return page
}

const hashOf = (page) => new URL(page.url()).hash
// 侧栏里点亮的入口（全部代理 / 功能 / 设置）；主页与会话页不点亮任何入口，当前会话由会话行标出。
const activeTabs = (page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll(
        '[data-shell-sidebar] [data-sidebar-entry][aria-current="page"]',
      ),
    ].map((entry) => entry.dataset.sidebarEntry),
  )
const sessionRoute = /^#\/board\/(?!new$)[^/]+$/

try {
  await installTestModels()
  browser = await chromium.launch({
    headless: true,
    ...(SMOKE_BROWSER
      ? { executablePath: SMOKE_BROWSER }
      : process.platform === 'win32'
        ? { channel: 'msedge' }
        : {}),
  })
  assert.equal(await sessionCount(), 0, 'the data directory starts without sessions')

  // 1. 全新数据目录打开 / ：新任务草稿，不建会话；侧栏展开，入口顺序 新任务 / 搜索 / 全部代理 / 功能 / 设置。
  const { context, chats, creates } = await newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
  })
  const page = await openPage(context, 'desktop home', '#/')
  await page.locator('[data-new-task-draft]').first().waitFor({ timeout: 60000 })
  // 主页没有上次的会话：以 replace 落到新任务草稿（会话页的样子）。
  await page.waitForURL((url) => url.hash === '#/board/new')
  assert.deepEqual(
    await page
      .locator('[data-shell-sidebar="expanded"] [data-sidebar-entry]')
      .evaluateAll((entries) => entries.map((entry) => entry.dataset.sidebarEntry)),
    ['newTask', 'search', 'board', 'features', 'settings'],
  )
  assert.deepEqual(await activeTabs(page), [])
  assert.equal(await page.locator('[data-app-titlebar], [data-board-entry]').count(), 0)
  await page.waitForFunction(
    () =>
      document.activeElement?.closest('[data-new-task-draft]') !== null &&
      document.activeElement?.tagName === 'TEXTAREA',
  )
  await page.waitForTimeout(1500)
  assert.equal(await sessionCount(), 0, 'landing on the home creates no session')
  assert.deepEqual(creates, [])
  await page.screenshot({ path: join(output, 'home-draft.png') })
  // 侧栏“全部代理”点亮自己；改绑的会话主页键（⌘9）回到主页（仍是草稿）。
  await page.locator('[data-shell-sidebar] [data-sidebar-entry="board"]').click()
  await page.waitForURL((url) => url.hash === '#/board')
  await page.locator('[data-board-root]').waitFor()
  assert.deepEqual(await activeTabs(page), ['board'])
  await page.keyboard.press(`${mod}+Digit9`)
  await page.waitForURL((url) => url.hash === '#/board/new')
  await page.locator('[data-new-task-draft]').first().waitFor()
  assert.deepEqual(await activeTabs(page), [])
  assert.equal(await sessionCount(), 0)
  assert.deepEqual(creates, [])
  report.checks.push(
    'Fresh data directory: / lands on the new-task draft /board/new (sidebar expanded with 新任务 / 搜索 / 全部代理 / 功能 / 设置 and no entry lit, no title bar or strip entry, composer focused) and GET /api/sessions stays at 0 with no POST; the sidebar 全部代理 entry lights itself and the rebound session-home key returns to the draft',
  )

  // 1b. 草稿上的 ⌘N（primaryAction）、侧栏“新任务”与 ⌘K 的“新任务”都聚焦草稿输入框、光标到末尾，不弹出任何浮层。
  const draftInput = page.locator('[data-new-task-draft] textarea').first()
  const draftFocusedAtEnd = () =>
    page.waitForFunction(() => {
      const input = document.activeElement
      return (
        input instanceof HTMLTextAreaElement &&
        input.closest('[data-new-task-draft]') !== null &&
        input.value.length > 0 &&
        input.selectionStart === input.value.length &&
        input.selectionEnd === input.value.length
      )
    })
  const blurDraftAtStart = async () => {
    await page.evaluate(() => {
      const input = document.querySelector('[data-new-task-draft] textarea')
      input?.setSelectionRange(0, 0)
      input?.blur()
    })
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA')
  }
  const noOverlay = async (label) => {
    await page.waitForTimeout(400)
    assert.equal(await page.getByRole('dialog').count(), 0, label)
    assert.equal(hashOf(page), '#/board/new', label)
  }
  await draftInput.fill('草稿里已经写了一半')
  await blurDraftAtStart()
  await page.keyboard.press(`${mod}+KeyN`)
  await draftFocusedAtEnd()
  await noOverlay('⌘N on the draft')
  await blurDraftAtStart()
  await page.locator('[data-shell-sidebar] [data-sidebar-entry="newTask"]').click()
  await draftFocusedAtEnd()
  await noOverlay('the sidebar 新任务 on the draft')
  assert.equal(await draftInput.inputValue(), '草稿里已经写了一半')
  // 命令面板的“新任务”（旧名“新会话”仍能搜到）同样回到这份草稿，不叠第二个输入框。
  const paletteInput = page.locator('input[role="combobox"]')
  await page.keyboard.press(`${mod}+KeyK`)
  await paletteInput.waitFor()
  await paletteInput.fill('新会话')
  await page
    .getByRole('option', { name: /新任务/ })
    .first()
    .click()
  await draftFocusedAtEnd()
  await noOverlay('⌘K 新任务 on the draft')
  assert.equal(await draftInput.inputValue(), '草稿里已经写了一半')
  assert.deepEqual(creates, [])
  // 长草稿超过输入框高度上限：Chromium 设置选区不滚动，⌘N 要把末尾滚进可见区，失焦与已聚焦都要看得到光标。
  await draftInput.fill(Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 行`).join('\n'))
  const caretAndViewAtTop = () =>
    page.evaluate(() => {
      const input = document.querySelector('[data-new-task-draft] textarea')
      input.setSelectionRange(0, 0)
      input.scrollTop = 0
      return { scrollTop: input.scrollTop, overflow: input.scrollHeight - input.clientHeight }
    })
  const draftScrolledToEnd = () =>
    page.waitForFunction(() => {
      const input = document.activeElement
      return (
        input instanceof HTMLTextAreaElement &&
        input.closest('[data-new-task-draft]') !== null &&
        input.selectionStart === input.value.length &&
        input.scrollTop >= input.scrollHeight - input.clientHeight - 2
      )
    })
  await blurDraftAtStart()
  const blurredStart = await caretAndViewAtTop()
  assert.equal(blurredStart.scrollTop, 0)
  assert.ok(blurredStart.overflow > 100, 'the long draft overflows the composer height cap')
  await page.keyboard.press(`${mod}+KeyN`)
  await draftScrolledToEnd()
  await noOverlay('⌘N on an overflowing draft')
  await draftInput.focus()
  const focusedStart = await caretAndViewAtTop()
  assert.equal(focusedStart.scrollTop, 0)
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest('[data-new-task-draft]') !== null),
    true,
  )
  await page.keyboard.press(`${mod}+KeyN`)
  await draftScrolledToEnd()
  await noOverlay('⌘N inside an overflowing draft')
  assert.deepEqual(creates, [])
  report.checks.push(
    'On the new-task draft ⌘N and the sidebar 新任务 focus the draft textarea with the caret at the end and open nothing else (⌘K 新任务 too); on a 40-line draft that overflows the height cap ⌘N also scrolls the textarea to the bottom, both when blurred and when already focused',
  )

  // 1c. 快捷键 v2：⌘1 看板（全部代理）、改绑后的 ⌘9 会话主页（主页逻辑，不建会话）；⌘[ 不再导航。
  // 侧栏入口标出当前绑定：全部代理 ⌘1、功能 ⌘2（按键提示 + aria-keyshortcuts）。
  const boardEntry = page.locator('[data-shell-sidebar] [data-sidebar-entry="board"]')
  assert.match(await boardEntry.locator('kbd').innerText(), /^(Ctrl|Cmd|⌘) ?\+? ?1$/)
  assert.equal(await boardEntry.getAttribute('aria-keyshortcuts'), `${mod}+1`)
  assert.equal(
    await page
      .locator('[data-shell-sidebar] [data-sidebar-entry="features"]')
      .getAttribute('aria-keyshortcuts'),
    `${mod}+2`,
  )
  await page.keyboard.press(`${mod}+Digit1`)
  await page.waitForURL((url) => url.hash === '#/board')
  await page.locator('[data-board-root]').waitFor()
  assert.deepEqual(await activeTabs(page), ['board'])
  await page.keyboard.press(`${mod}+BracketLeft`)
  await page.waitForTimeout(400)
  assert.equal(hashOf(page), '#/board', '⌘[ no longer navigates')
  await page.keyboard.press(`${mod}+Digit9`)
  await page.waitForURL((url) => url.hash === '#/board/new')
  await page.locator('[data-new-task-draft]').first().waitFor()
  assert.deepEqual(await activeTabs(page), [])
  assert.equal(await sessionCount(), 0)
  assert.deepEqual(creates, [])
  report.checks.push(
    'Shortcut v2: the sidebar entries show 全部代理 ⌘1 and 功能 ⌘2 (key hint + aria-keyshortcuts); ⌘1 opens the board, ⌘[ no longer navigates, the rebound session-home key (⌘9) returns to the home draft without creating a session',
  )

  // 1d. 竞态：离开主页的 ⌘1 / ⌘2 还没提交（React 在 transition 里提交路由，渲染的 page 仍是 session），
  // 紧接着按回主页键（改绑的 ⌘9）也必须回到主页并停在那里。两个窗口都覆盖：
  // - 路由还在加载：重新载入后第一次去看板，扣住看板页面块，⌘1 落在“导航进行中、还没写入历史”时，
  //   原地撤销那次导航（历史不变），放行页面块后也不会再落到看板；
  // - 路由已加载：⌘1 / ⌘2 同步写入历史，只剩 React 提交前的窗口，历史是“看板（或功能）+ 主页”两条。
  // 任何情况下都不会在主页上叠一条重复的主页。
  const manifest = JSON.parse(await readFile(join(root, 'dist/.vite/manifest.json'), 'utf8'))
  const boardChunk = manifest['src/features/board/BoardPage.tsx'].file
  let boardChunkGate = null
  await context.route(`**/${boardChunk}`, async (route) => {
    await boardChunkGate
    await route.continue()
  })
  const raceToHome = async (first, { holdBoardRoute = false } = {}) => {
    const before = await page.evaluate(() => window.history.state?.idx)
    let release = () => {}
    if (holdBoardRoute) boardChunkGate = new Promise((done) => (release = done))
    // 请求与响应的等待都在按键之前登记，不会因为事件已经发生而错过。
    const boardRequested = holdBoardRoute
      ? page.waitForRequest((request) => request.url().endsWith(boardChunk))
      : null
    const boardResponded = holdBoardRoute
      ? page.waitForResponse((response) => response.url().endsWith(boardChunk))
      : null
    await page.keyboard.press(`${mod}+${first}`)
    await boardRequested
    await page.keyboard.press(`${mod}+Digit9`)
    boardChunkGate = null
    release()
    await page.waitForURL((url) => url.hash === '#/board/new')
    await page.locator('[data-new-task-draft]').first().waitFor()
    await boardResponded
    await page.waitForTimeout(800)
    assert.equal(hashOf(page), '#/board/new', `${first} then ⌘9 stays on the home`)
    assert.deepEqual(await activeTabs(page), [])
    const after = await page.evaluate(() => window.history.state?.idx)
    assert.equal(
      after,
      holdBoardRoute ? before : before + 2,
      `${first} then ⌘9: history ${before} → ${after}`,
    )
    return after === before ? 'undone in place' : 'board + home'
  }
  await page.reload()
  await page.locator('[data-new-task-draft]').first().waitFor({ timeout: 30000 })
  const raceOutcomes = [await raceToHome('Digit1', { holdBoardRoute: true })]
  await page.keyboard.press(`${mod}+Digit1`)
  await page.locator('[data-board-root]').waitFor()
  await page.keyboard.press(`${mod}+Digit9`)
  await page.locator('[data-new-task-draft]').first().waitFor()
  // 功能页（⌘2）也先加载一次，下面两次都落在“路由已加载”的窗口。
  await page.keyboard.press(`${mod}+Digit2`)
  await page.locator('[data-more-tile]').first().waitFor()
  await page.keyboard.press(`${mod}+Digit9`)
  await page.locator('[data-new-task-draft]').first().waitFor()
  raceOutcomes.push(await raceToHome('Digit1'), await raceToHome('Digit2'))
  assert.equal(await sessionCount(), 0)
  assert.deepEqual(creates, [])
  report.checks.push(
    `Race: ⌘1 or ⌘2 immediately followed by the session-home key lands on and stays on the home draft — while the board route is still loading (${raceOutcomes[0]}, the held board navigation never lands afterwards) and once it is loaded (⌘1: ${raceOutcomes[1]}, ⌘2: ${raceOutcomes[2]}); no duplicate home entry, no session created`,
  )

  // 2. 发出第一条消息才建会话，以 replace 换成 /board/:id（标为主页落地），浏览器后退不回到草稿。
  const draftModel = page.locator('[data-new-task-draft] .model-effort-pill').first()
  assert.match(await draftModel.innerText(), /home-default\/home-model/)
  await draftModel.click()
  await page.locator('[role="option"][data-value="home-alternate/home-model"]').click()
  await page.keyboard.press('Escape')
  assert.match(await draftModel.innerText(), /home-alternate\/home-model/)
  const modelTrace = await page.evaluateHandle(() => {
    const seen = []
    const record = () => {
      const pill = document.querySelector('.focus-composer .model-effort-pill')
      if (!pill) return
      const entry = [pill.closest('[data-new-task-draft]') ? 'draft' : 'session', pill.innerText]
      if (String(entry) !== String(seen.at(-1))) seen.push(entry)
    }
    const observer = new MutationObserver(record)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    record()
    return { seen, observer }
  })
  await page.locator('[data-new-task-draft] textarea').first().fill('只是测试：列出当前目录')
  await page.keyboard.press('Enter')
  await page.waitForURL((url) => sessionRoute.test(url.hash), { timeout: 30000 })
  const id = decodeURIComponent(hashOf(page).split('/').pop())
  await page
    .locator('[data-session-header]:not([data-session-header="draft"])')
    .first()
    .waitFor({ timeout: 30000 })
  assert.equal(creates.length, 1, 'the first message creates exactly one session')
  assert.equal(await sessionCount(), 1)
  assert.equal(chats.length, 1)
  assert.equal(chats[0].sessionId, id)
  const live = await fetch(`${base}/api/sessions/${encodeURIComponent(id)}/live`).then((response) =>
    response.json(),
  )
  assert.equal(live.model, 'home-alternate/home-model')
  const displayedModels = await modelTrace.evaluate(({ seen, observer }) => {
    observer.disconnect()
    return seen
  })
  assert.ok(
    displayedModels.some(([view]) => view === 'session'),
    JSON.stringify(displayedModels),
  )
  assert.ok(
    displayedModels.every(([, label]) => label.includes('home-alternate/home-model')),
    JSON.stringify(displayedModels),
  )
  assert.match(
    await page.locator('.focus-composer .model-effort-pill').first().innerText(),
    /home-alternate\/home-model/,
  )
  assert.match(chats[0].message, /列出当前目录/)
  assert.equal(await page.evaluate(() => window.history.state?.usr?.navOrigin), 'home')
  assert.deepEqual(await activeTabs(page), [])
  await page.waitForFunction(
    (expected) => localStorage.getItem('pisper-last-session') === expected,
    id,
  )
  // 上一步竞态最后一次是 ⌘2（功能页）+ 主页：被 replace 掉的草稿之前就是功能页。
  await page.goBack()
  await page.waitForURL((url) => url.hash === '#/more')
  await page.goForward()
  await page.waitForURL((url) => url.hash === `#/board/${id}`)
  report.checks.push(
    'The first message from the draft creates exactly one session, sends to it, replaces / with /board/:id marked as a home landing and records it as the last session; browser back skips the replaced draft',
  )

  // 3. 重新载入 / → 回到上次停留的会话。
  await page.goto(`${base}/#/`)
  await page.reload()
  await page.waitForURL((url) => url.hash === `#/board/${id}`, { timeout: 30000 })
  await page.locator('[data-session-header]').first().waitFor({ timeout: 30000 })
  assert.equal(await page.evaluate(() => window.history.state?.usr?.navOrigin), 'home')
  assert.deepEqual(await activeTabs(page), [])
  assert.equal(creates.length, 1)
  // 侧栏里这个会话的行是当前项（aria-current，带 href 的链接）；“全部代理”入口 push 到看板，后退回会话。
  // 夹具仅返回 run 和 done 帧，尚无持久化消息的会话也出现在最近会话中。
  const pinned = await fetch(`${base}/api/sessions/${encodeURIComponent(id)}/organization`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  })
  assert.ok(pinned.ok, `pin the session: ${pinned.status}`)
  const sessionRow = page.locator(`[data-sidebar-group="projects"] [data-sidebar-row="${id}"]`)
  await sessionRow.waitFor({ timeout: 15000 })
  assert.equal(await sessionRow.getAttribute('aria-current'), 'page')
  assert.equal(await sessionRow.getAttribute('href'), `#/board/${encodeURIComponent(id)}`)
  await page.locator('[data-shell-sidebar] [data-sidebar-entry="board"]').click()
  await page.waitForURL((url) => url.hash === '#/board')
  await page.goBack()
  await page.waitForURL((url) => url.hash === `#/board/${id}`)
  await page.locator('[data-session-header]').first().waitFor()
  await page.locator('.focus-composer textarea').first().click()
  // 真实会话页：⌘[ 不再离开；⌘N 进入新任务草稿（push，后退回到会话），草稿输入框接住焦点、不建会话。
  await page.keyboard.press(`${mod}+BracketLeft`)
  await page.waitForTimeout(400)
  assert.equal(hashOf(page), `#/board/${id}`, '⌘[ no longer leaves the session page')
  await page.keyboard.press(`${mod}+KeyN`)
  await page.waitForURL((url) => url.hash === '#/board/new')
  await page.waitForFunction(
    () => document.activeElement?.closest('[data-new-task-draft]') !== null,
    undefined,
    { timeout: 5000 },
  )
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.match(await draftModel.innerText(), /home-default\/home-model/)
  await page.goBack()
  await page.waitForURL((url) => url.hash === `#/board/${id}`)
  await page.locator('[data-session-header]:not([data-session-header="draft"])').first().waitFor()
  // A6 评审返修：⌘K 没有 DialogTrigger，关闭后焦点要回到打开它的地方（Radix 默认落到 body）。
  // 键盘在侧栏“搜索”上按 Enter 打开、Esc 关闭，焦点回到同一个侧栏按钮。
  for (const [entry, opened] of [
    ['[data-shell-sidebar] [data-sidebar-entry="search"]', '[data-command-palette]'],
  ]) {
    await page.locator(entry).focus()
    await page.keyboard.press('Enter')
    await page.locator(opened).waitFor()
    await page.keyboard.press('Escape')
    await page.locator(opened).waitFor({ state: 'detached' })
    await page.waitForFunction(
      (selector) => document.activeElement === document.querySelector(selector),
      entry,
      { timeout: 3000 },
    )
  }
  // ⇧⌘B 归会话树（规格 v2 第 2.8 节），不再离开会话页：会话有对话（顶栏有 ⑂）时打开会话树，Esc 关掉；
  // ⌘1 从输入框里打开看板。
  await page.locator('.focus-composer textarea').first().click()
  const treeAvailable =
    (await page.locator('[data-session-header] [data-session-branches]').count()) > 0
  await page.keyboard.press(`${mod}+Shift+KeyB`)
  await page.waitForTimeout(400)
  assert.equal(hashOf(page), `#/board/${id}`, '⇧⌘B no longer opens the board')
  const treeDialog = page.getByRole('dialog', { name: '会话树', exact: true })
  assert.equal(await treeDialog.isVisible(), treeAvailable, '⇧⌘B opens the session tree')
  if (treeAvailable) {
    await page.keyboard.press('Escape')
    await treeDialog.waitFor({ state: 'detached' })
    await page.locator('.focus-composer textarea').first().click()
  }
  await page.keyboard.press(`${mod}+Digit1`)
  await page.waitForURL((url) => url.hash === '#/board')
  // 从全部代理点这个会话的行回到会话（push，后退回全部代理）；改绑的会话主页键同样回到上次的会话。
  // 侧栏在每个页面都一样，筛选在页内：先等页内筛选出现（看板数据到了），再点主区的行。
  await page.locator('[data-overview-filters]').waitFor({ timeout: 10000 })
  assert.equal(
    await page.locator('[data-shell-sidebar] [data-sidebar-filter]').count(),
    0,
    'the sidebar is the same on the all-agents page, no filter widgets',
  )
  await page.locator(`[data-board-card="${id}"]`).click()
  await page.waitForURL((url) => url.hash === `#/board/${id}`)
  await page.goBack()
  await page.waitForURL((url) => url.hash === '#/board')
  await page.keyboard.press(`${mod}+Digit9`)
  await page.waitForURL((url) => url.hash === `#/board/${id}`)
  // 未知路径与 /chat 兼容入口回落到主页（上次停留的会话）。
  for (const path of ['#/does-not-exist', '#/chat']) {
    await page.goto(`${base}/${path}`)
    await page.waitForURL((url) => url.hash === `#/board/${id}`, { timeout: 30000 })
  }
  assert.equal(creates.length, 1, 'navigation never creates sessions')
  report.checks.push(
    'Reloading / lands on the last session (its sidebar row is a link marked aria-current); the sidebar 全部代理 entry pushes /board and browser back returns; on the session page ⌘[ and ⇧⌘B stay put and ⌘N opens the new-task draft (back returns); ⌘1 opens the board from the composer; the sidebar session row pushes back to the session, and the session-home key, unknown paths and /chat all return to the last session',
  )

  // 4. 归档该会话后回到主页草稿；重新载入 / 仍是草稿。
  await page.locator('[data-session-header]').first().waitFor()
  await page.locator(`[id="task-${id}-more"]`).click()
  await page.getByRole('menuitem', { name: '归档', exact: true }).click()
  await page.waitForURL((url) => url.hash === '#/', { timeout: 15000 })
  await page.locator('[data-new-task-draft]').first().waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('pisper-last-session')), null)
  await page.reload()
  await page.locator('[data-new-task-draft]').first().waitFor({ timeout: 30000 })
  assert.equal(hashOf(page), '#/board/new')
  assert.equal(creates.length, 1)
  // 同一页面内从草稿去设置、保存后立即返回，以覆盖仍在 15 秒有效期内的 config 缓存。
  await draftModel.waitFor()
  assert.match(await draftModel.innerText(), /home-default\/home-model/)
  await page.evaluate(() => {
    location.hash = '/config/models'
  })
  const defaultPicker = page
    .locator('[data-config-card="models-current-model"]')
    .getByRole('combobox', { name: '默认模型', exact: true })
  await defaultPicker.click()
  const saved = page.waitForResponse(
    (res) =>
      res.request().method() === 'PUT' &&
      new URL(res.url()).pathname === '/api/config' &&
      res.request().postDataJSON()?.setAsDefault === true,
  )
  await page.getByRole('option', { name: 'home-model · home-alternate', exact: true }).click()
  assert.ok((await saved).ok())
  await page.evaluate(() => {
    location.hash = '/board/new'
  })
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-new-task-draft] .model-effort-pill')
        ?.textContent.includes('home-alternate/home-model'),
    undefined,
    { timeout: 5000 },
  )
  report.checks.push(
    'A draft ignores a legacy saved model, applies its selected provider to the new session, and immediately follows a changed settings default on the next draft',
  )
  await context.close()
  report.checks.push(
    'Archiving the current session returns to the home draft and forgets it; reloading / stays on the draft',
  )

  // 4b. 主页的页面 id 也是 session，但那里没有会话路由接收“打开 / 新建”请求：外壳必须自己导航。
  // 主页上的 ⌘N（进入草稿再发出第一条消息）与 ⌘K 选会话都要换成 /board/:id，且不留下过期的 pisper-session-open-request。
  {
    // “上次停留”经偏好镜像恢复（会覆盖页面里预先写入的值），因此直接写进镜像。
    const setLastSession = async (value) => {
      const response = await fetch(`${base}/api/local/browser-preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: { 'pisper-last-session': value },
          revisions: { 'pisper-last-session': Date.now() * 1000 + 999 },
        }),
      })
      assert.ok(response.ok, `set the last session: ${response.status}`)
    }
    const clearLastSession = () => setLastSession(null)
    const created = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '主页打开会话夹具' }),
    })
    assert.equal(created.status, 201)
    const target = (await created.json()).id
    assert.ok(target)
    const sessionHeader = '[data-session-header]:not([data-session-header="draft"])'

    // 主页的错误态（目录读取失败）上按 ⌘N：外壳自己导航到新任务草稿，发出第一条消息后换成新会话。
    // 主页只有记着上次会话时才等目录：先记一个，目录读取失败后停在错误态。
    await setLastSession(target)
    const dispatchRun = await newContext({ viewport: { width: 1440, height: 900 } })
    let catalogFails = true
    await dispatchRun.context.route(/\/api\/sessions(\?.*)?$/, (route) =>
      route.request().method() !== 'GET' || !catalogFails
        ? route.continue()
        : route.fulfill({ status: 500, json: { error: 'fixture failure' } }),
    )
    const dispatchPage = await openPage(dispatchRun.context, 'home dispatch', '#/')
    await dispatchPage.locator('[data-session-home="error"]').waitFor({ timeout: 60000 })
    catalogFails = false
    await dispatchPage.keyboard.press(`${mod}+KeyN`)
    await dispatchPage.waitForURL((url) => url.hash === '#/board/new', { timeout: 15000 })
    const draftInput = dispatchPage.locator('[data-new-task-draft] textarea').first()
    await draftInput.waitFor({ timeout: 15000 })
    await draftInput.fill('只是测试：从主页的错误态新建任务')
    await draftInput.press('Enter')
    await dispatchPage.waitForURL(
      (url) => sessionRoute.test(url.hash) && url.hash !== `#/board/${encodeURIComponent(target)}`,
      { timeout: 30000 },
    )
    // 懒加载的会话路由接手前，旧的主页还会短暂留在页面上：等它换成真正的会话页头。
    await dispatchPage.locator(sessionHeader).first().waitFor({ timeout: 30000 })
    assert.equal(dispatchRun.creates.length, 1, 'the draft creates exactly one session')
    assert.equal(await dispatchPage.locator('[data-new-task-draft]').count(), 0)
    await dispatchPage.waitForFunction(
      () => localStorage.getItem('pisper-session-open-request') === null,
    )
    await dispatchRun.context.close()

    // ⌘K 选中一个会话。
    await clearLastSession()
    const paletteRun = await newContext({ viewport: { width: 1440, height: 900 } })
    const palettePage = await openPage(paletteRun.context, 'home palette', '#/')
    await palettePage.locator('[data-new-task-draft]').waitFor({ timeout: 60000 })
    // 快捷键层随外壳同步加载：草稿一出现，按一次 ⌘K 就能打开命令面板，不用重试。
    const paletteInput = palettePage.locator('input[role="combobox"]')
    await palettePage.keyboard.press(`${mod}+KeyK`)
    await paletteInput.waitFor({ timeout: 5000 })
    await paletteInput.fill('主页打开会话夹具')
    const option = palettePage.getByRole('option', { name: /主页打开会话夹具/ }).first()
    await option.waitFor({ timeout: 15000 })
    await option.click()
    await palettePage.waitForURL((url) => url.hash === `#/board/${encodeURIComponent(target)}`, {
      timeout: 30000,
    })
    await palettePage.locator(sessionHeader).first().waitFor({ timeout: 30000 })
    assert.equal(await palettePage.locator('[data-new-task-draft]').count(), 0)
    await palettePage.waitForFunction(
      () => localStorage.getItem('pisper-session-open-request') === null,
    )
    assert.deepEqual(paletteRun.creates, [])
    await paletteRun.context.close()
  }
  report.checks.push(
    'On the home the shell navigates by itself: ⌘N on the home error state opens the new-task draft and its first message opens the new session and ⌘K → session opens /board/:id, leaving no stale pisper-session-open-request',
  )

  // 5. 记着上次的会话时，主页要先等会话目录核对它：加载中不闪草稿、不跳看板；记着的会话已归档 → 草稿；
  // 目录读取失败时给出错误态、重试与“开始新任务”。“上次停留”经偏好镜像按设备同步，这里直接写进镜像。
  {
    const response = await fetch(`${base}/api/local/browser-preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updates: { 'pisper-last-session': id },
        revisions: { 'pisper-last-session': Date.now() * 1000 + 999 },
      }),
    })
    assert.ok(response.ok, `seed the last session: ${response.status}`)
    const { context } = await newContext({ viewport: { width: 1440, height: 900 } })
    let release
    const gate = new Promise((done) => (release = done))
    let fail = false
    await context.route(/\/api\/sessions(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue()
      if (fail) return route.fulfill({ status: 500, json: { error: 'fixture failure' } })
      await gate
      return route.continue()
    })
    const loading = await openPage(context, 'home loading', '#/')
    await loading.locator('[data-session-home="loading"]').waitFor({ timeout: 60000 })
    await loading.waitForTimeout(500)
    assert.equal(await loading.locator('[data-new-task-draft]').count(), 0)
    assert.equal(hashOf(loading), '#/')
    release()
    await loading.locator('[data-new-task-draft]').waitFor({ timeout: 30000 })
    await loading.close()
    fail = true
    const failed = await openPage(context, 'home error', '#/')
    await failed.locator('[data-session-home="error"]').waitFor({ timeout: 60000 })
    // 主区的错误态有“重试”；侧栏的会话分组读同一份目录，同样如实显示加载失败与自己的重试。
    const homeMain = failed.locator('main')
    assert.equal(await homeMain.getByRole('button', { name: '重试', exact: true }).count(), 1)
    await failed
      .locator('[data-shell-sidebar]')
      .getByRole('button', { name: '重试', exact: true })
      .waitFor()
    await failed.screenshot({ path: join(output, 'home-error.png') })
    await homeMain.getByRole('button', { name: '开始新任务', exact: true }).click()
    await failed.locator('[data-new-task-draft]').waitFor()
    await context.close()
  }
  report.checks.push(
    'With a remembered session the home waits on the catalog (loading state, no draft flash, no jump to the board) and shows the draft once the remembered session turns out archived; a failed catalog shows an error with 重试 and an explicit 开始新任务',
  )

  assert.deepEqual(report.pageErrors, [])
  report.status = 'passed'
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  report.status = 'failed'
  report.failure = String(error?.stack || error)
  await failurePage?.screenshot({ path: join(output, 'failure.png') }).catch(() => {})
  throw error
} finally {
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2))
  await browser?.close()
  await app.close()
  for (const directory of [dataDir, workspace, fixtureHome]) {
    assert.equal(dirname(directory), output, 'Unsafe temporary cleanup path')
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  console.log(`Session home smoke report and screenshots: ${output}`)
}
