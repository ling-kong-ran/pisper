// 浏览器自动化服务：通过浏览器驱动执行打开页面/点击/输入/截图/提取文本等操作，
// 供 browser_automation 工具使用；所有输入（URL/选择器/尺寸）都经过安全校验。
import { access, mkdir } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { basename, join, resolve } from 'node:path'

// 整页文字交给 browser_automation：上下文里只放开头，其余存进会话存档。
const MAX_PAGE_TEXT_CHARS = 100_000
const MAX_ELEMENTS = 100
const DEFAULT_VIEWPORT = Object.freeze({ width: 1440, height: 900 })
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000

function safeDimension(value, fallback, minimum, maximum) {
  const parsed = Math.round(Number(value))
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback
}

// URL 安全校验：仅允许 http/https。
function safeUrl(value) {
  const url = new URL(String(value || '').trim())
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error('Browser automation only supports http and https URLs.')
  return url.href
}

// 选择器安全校验：非空且限长。
function safeSelector(value) {
  const selector = String(value || '').trim()
  if (!selector) throw new Error('A selector is required for this browser action.')
  if (selector.length > 500) throw new Error('Browser selector is limited to 500 characters.')
  return selector
}

function optionalSelector(value) {
  return value === undefined || value === '' ? undefined : safeSelector(value)
}

function boundedWait(value, fallback) {
  return Math.min(15_000, Math.max(0, Number(value) || fallback))
}

const SCROLL_DIRECTIONS = new Set(['up', 'down', 'left', 'right'])
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])
// 也收 computer_use 的写法（ctrl+s、esc），统一成 Playwright 的键名，桌面端按同一套名字发事件。
const KEY_NAMES = new Map(
  Object.entries({
    ctrl: 'Control',
    control: 'Control',
    shift: 'Shift',
    alt: 'Alt',
    option: 'Alt',
    meta: 'Meta',
    cmd: 'Meta',
    command: 'Meta',
    win: 'Meta',
    enter: 'Enter',
    return: 'Enter',
    tab: 'Tab',
    esc: 'Escape',
    escape: 'Escape',
    space: 'Space',
    backspace: 'Backspace',
    delete: 'Delete',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pagedown: 'PageDown',
    up: 'ArrowUp',
    down: 'ArrowDown',
    left: 'ArrowLeft',
    right: 'ArrowRight',
    arrowup: 'ArrowUp',
    arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft',
    arrowright: 'ArrowRight',
  }),
)

function keyName(part) {
  const known = KEY_NAMES.get(part.toLowerCase())
  if (known) return known
  if (/^f(?:[1-9]|1[0-2])$/i.test(part)) return part.toUpperCase()
  return /^[\x21-\x7e]$/.test(part) ? part : null
}

// 按键：一个键加最多三个修饰键，例如 Enter、Control+A。
function safeKeys(value) {
  const raw = String(value || '').trim()
  // 单独一个 "+" 也是键。
  const parts = raw === '+' ? ['+'] : raw.split('+').map((part) => part.trim())
  const names = parts.map((part) => (part ? keyName(part) : null))
  const key = names.at(-1)
  const modifiers = names.slice(0, -1)
  if (!key || names.length > 4 || modifiers.some((name) => !MODIFIER_KEYS.has(name)))
    throw new Error(
      `Unsupported key: ${raw.slice(0, 60) || '(empty)'}. Use a key name such as Enter, Escape, Tab, ArrowDown or Control+A.`,
    )
  return [...new Set(modifiers), key].join('+')
}

// 各动作的参数在这里统一校验，桌面端和无头浏览器拿到的是同一份。
function actionInput(action, input) {
  if (action === 'open') return { url: safeUrl(input.url) }
  if (action === 'click') return { selector: safeSelector(input.selector) }
  if (action === 'type')
    return {
      selector: safeSelector(input.selector),
      text: String(input.text || '').slice(0, 5_000),
    }
  if (action === 'scroll') {
    const selector = optionalSelector(input.selector)
    const direction = SCROLL_DIRECTIONS.has(input.direction)
      ? input.direction
      : selector
        ? undefined
        : 'down'
    return {
      selector,
      direction,
      amount: Math.min(10, Math.max(1, Math.round(Number(input.amount) || 1))),
    }
  }
  if (action === 'key')
    return { selector: optionalSelector(input.selector), keys: safeKeys(input.keys) }
  if (action === 'wait') {
    const selector = optionalSelector(input.selector)
    return selector
      ? { selector, state: input.state === 'hidden' ? 'hidden' : 'visible' }
      : { selector: undefined, state: undefined }
  }
  return {}
}

// 在网页里执行：沿着元素往上找能朝这个方向滚的容器，没给元素时先滚页面，页面不能滚再找视口中间的容器。
// 每次滚动一屏的八成，留一点上下文。桌面端的 scrollScript 是同一套算法。
function scrollInPage(element, { direction, amount, fromPage }) {
  const vertical = direction === 'up' || direction === 'down'
  const sign = direction === 'up' || direction === 'left' ? -1 : 1
  const root = document.scrollingElement || document.documentElement
  const canScroll = (node) => {
    const room = vertical
      ? node.scrollHeight - node.clientHeight
      : node.scrollWidth - node.clientWidth
    if (room <= 1) return false
    if (node === root) return true
    return /auto|scroll|overlay/.test(getComputedStyle(node)[vertical ? 'overflowY' : 'overflowX'])
  }
  const container = (node) => {
    for (; node && node.nodeType === 1; node = node.parentElement) if (canScroll(node)) return node
    return null
  }
  const target =
    (fromPage
      ? canScroll(root)
        ? root
        : container(document.elementFromPoint(innerWidth / 2, innerHeight / 2))
      : container(element)) || root
  const size = vertical ? target.clientHeight : target.clientWidth
  const before = vertical ? target.scrollTop : target.scrollLeft
  const step = Math.max(40, Math.round(size * 0.8))
  target.scrollBy({ [vertical ? 'top' : 'left']: sign * amount * step, behavior: 'instant' })
  const after = vertical ? target.scrollTop : target.scrollLeft
  const end = (vertical ? target.scrollHeight : target.scrollWidth) - size
  return { scrolled: Math.round(after - before), atEnd: sign > 0 ? after >= end - 2 : after <= 0 }
}

function outputName(value) {
  const requested = basename(String(value || '').trim()).replace(/[^a-zA-Z0-9._-]+/g, '-')
  const stem =
    requested.replace(/\.(?:png|jpe?g|webp)$/i, '').replace(/^-+|-+$/g, '') ||
    `browser-${Date.now()}`
  return `${stem.slice(0, 100)}.png`
}

async function executableExists(path) {
  if (!path) return false
  try {
    await access(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function pathExecutables() {
  const names =
    process.platform === 'win32'
      ? ['msedge.exe', 'chrome.exe', 'brave.exe']
      : [
          'google-chrome',
          'google-chrome-stable',
          'chromium',
          'chromium-browser',
          'microsoft-edge',
          'brave-browser',
        ]
  const directories = String(process.env.PATH || '')
    .split(process.platform === 'win32' ? ';' : ':')
    .filter(Boolean)
  return directories.flatMap((directory) => names.map((name) => join(directory, name)))
}

function browserCandidates() {
  if (process.platform === 'win32') {
    return [
      join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(
        process.env['PROGRAMFILES(X86)'] || '',
        'Microsoft',
        'Edge',
        'Application',
        'msedge.exe',
      ),
      join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...pathExecutables(),
    ]
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      ...pathExecutables(),
    ]
  }
  return pathExecutables()
}

async function inspectPage(page) {
  const snapshot = await page.evaluate(
    ({ maxElements, maxText }) => {
      const selectorFor = (element) => {
        if (element.id) return `#${CSS.escape(element.id)}`
        const name = element.getAttribute('name')
        if (name) return `${element.tagName.toLowerCase()}[name=${JSON.stringify(name)}]`
        const testId = element.getAttribute('data-testid')
        if (testId) return `[data-testid=${JSON.stringify(testId)}]`
        const aria = element.getAttribute('aria-label')
        if (aria) return `${element.tagName.toLowerCase()}[aria-label=${JSON.stringify(aria)}]`
        return element.tagName.toLowerCase()
      }
      const elements = [
        ...document.querySelectorAll(
          'a,button,input,textarea,select,[role="button"],[contenteditable="true"]',
        ),
      ]
        .filter((element) => {
          const style = getComputedStyle(element)
          const rect = element.getBoundingClientRect()
          return (
            style.visibility !== 'hidden' &&
            style.display !== 'none' &&
            rect.width > 0 &&
            rect.height > 0
          )
        })
        .slice(0, maxElements)
        .map((element) => ({
          selector: selectorFor(element),
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute('role') || '',
          text: String(
            element.innerText ||
              element.value ||
              element.getAttribute('aria-label') ||
              element.getAttribute('placeholder') ||
              '',
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 240),
          href: element.href || '',
          type: element.getAttribute('type') || '',
          disabled: Boolean(element.disabled),
        }))
      return {
        title: document.title,
        url: location.href,
        text: String(document.body?.innerText || '').slice(0, maxText),
        elements,
      }
    },
    { maxElements: MAX_ELEMENTS, maxText: MAX_PAGE_TEXT_CHARS },
  )
  return snapshot
}

// 结果里写明用户看不看得见：模型不能把后台无头浏览器里打开的页面说成“在右侧浏览器里打开了”。
const HEADLESS_VISIBILITY = Object.freeze({
  visibleToUser: false,
  note: 'This ran in a hidden background browser, not the browser panel: the user cannot see this page and it has none of their sign-ins. Do not tell the user it is open in their browser panel. If they need to see it or sign in, say so and give them the URL.',
})

export class BrowserAutomationService {
  constructor({
    driver,
    // 桌面端右侧浏览器（DesktopBrowserHostService）：连着时优先用，用户看得见 Agent 在操作。
    desktopHost,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {}) {
    this.driver = driver || null
    this.desktopHost = desktopHost || null
    this.desktopHostSessions = new Set()
    this.sessions = new Map()
    this.idleTimers = new Map()
    this.idleTimeoutMs = Math.max(0, Number(idleTimeoutMs) || 0)
    this.setTimer = setTimer
    this.clearTimer = clearTimer
  }

  clearIdleTimer(sessionId) {
    const id = String(sessionId || 'default')
    if (!this.idleTimers.has(id)) return
    const timer = this.idleTimers.get(id)
    this.idleTimers.delete(id)
    this.clearTimer(timer)
  }

  touchSession(sessionId) {
    const id = String(sessionId || 'default')
    this.clearIdleTimer(id)
    if (!this.idleTimeoutMs) return
    const timer = this.setTimer(() => {
      if (this.idleTimers.get(id) !== timer) return
      this.idleTimers.delete(id)
      void this.closeSession(id).catch(() => {})
    }, this.idleTimeoutMs)
    timer?.unref?.()
    this.idleTimers.set(id, timer)
  }

  // 已经开了无头浏览器的会话不中途换：模型手里的选择器和页面状态都在那边。
  activeDriver(id) {
    if (this.driver) return this.driver
    if (this.desktopHostSessions.has(id) && this.desktopHost?.available) return this.desktopHost
    if (this.desktopHost?.available && !this.sessions.has(id)) {
      this.desktopHostSessions.add(id)
      return this.desktopHost
    }
    return null
  }

  async launchPlaywright(viewport) {
    const { chromium } = await import('playwright-core')
    let lastError = null
    for (const executablePath of [...new Set(browserCandidates())]) {
      if (!(await executableExists(executablePath))) continue
      try {
        const browser = await chromium.launch({ executablePath, headless: true })
        const context = await browser.newContext({ viewport, acceptDownloads: false })
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        page.setDefaultNavigationTimeout(30_000)
        return { browser, context, page, executablePath }
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(
      `No controllable browser was found. Install Chrome, Edge, Chromium, or run Pisper Desktop.${lastError ? ` ${lastError.message}` : ''}`,
    )
  }

  async ensureSession(sessionId, viewport) {
    const id = String(sessionId || 'default')
    if (this.driver) return { id, driver: true }
    let current = this.sessions.get(id)
    if (!current) {
      current = await this.launchPlaywright(viewport)
      this.sessions.set(id, current)
    }
    return current
  }

  async execute(sessionId, input = {}, { cwd, signal, onProgress } = {}) {
    // open 不传地址与 inspect 等价，保持现有页签的 DOM、登录和表单状态。
    const inspectCurrent = input.action === 'open' && (input.url === undefined || input.url === '')
    const action = inspectCurrent ? 'inspect' : String(input.action || 'inspect')
    const id = String(sessionId || 'default')
    const viewport = {
      width: safeDimension(input.width, DEFAULT_VIEWPORT.width, 640, 2560),
      height: safeDimension(input.height, DEFAULT_VIEWPORT.height, 480, 1600),
    }
    signal?.throwIfAborted?.()
    const command = { ...input, ...actionInput(action, input) }
    if (action === 'close') this.clearIdleTimer(id)
    else this.touchSession(id)
    // 显式选取当前页签时，允许从旧的无头会话转到刚连上的桌面。接管成功后才释放旧页面。
    const selectPanel = inspectCurrent && !this.driver && this.desktopHost?.available
    const driver = selectPanel ? this.desktopHost : this.activeDriver(id)
    if (driver) {
      const outputPath =
        action === 'screenshot' ? await this.screenshotPath(cwd, input.outputName) : undefined
      if (action === 'close') this.desktopHostSessions.delete(id)
      const result = await driver.execute(
        id,
        { ...command, action, viewport, outputPath },
        { signal, onProgress },
      )
      if (selectPanel) {
        this.desktopHostSessions.add(id)
        await this.closeHeadless(id)
      }
      return driver === this.desktopHost ? { ...result, visibleToUser: true } : result
    }
    return {
      ...(await this.runHeadless(sessionId, action, command, viewport, { cwd, onProgress })),
      ...HEADLESS_VISIBILITY,
    }
  }

  // 无头浏览器：Web、Linux、远程窗口，或桌面程序没连上右侧浏览器（例如桌面壳版本太旧）时用。
  async runHeadless(sessionId, action, input, viewport, { cwd, onProgress } = {}) {
    if (action === 'close') {
      await this.closeSession(sessionId)
      return { action, closed: true }
    }
    if (action !== 'open' && !this.sessions.has(String(sessionId || 'default')))
      throw new Error(
        'No page is open in this background browser. Open an HTTP/HTTPS URL first. The desktop browser panel is unavailable.',
      )
    const url = action === 'open' ? safeUrl(input.url) : null
    const current = await this.ensureSession(sessionId, viewport)
    const { page } = current
    const settle = () =>
      input.waitMs ? page.waitForTimeout(boundedWait(input.waitMs, 0)) : Promise.resolve()
    if (url) {
      onProgress?.(`Opening ${url}`)
      await page.setViewportSize(viewport)
      await page.goto(url, { waitUntil: 'domcontentloaded' })
      await settle()
      return { action, url: page.url(), title: await page.title(), viewport }
    }
    if (action === 'inspect') return { action, ...(await inspectPage(page)) }
    if (action === 'click') {
      const selector = safeSelector(input.selector)
      onProgress?.(`Clicking ${selector}`)
      await page.locator(selector).first().click()
      await settle()
      return { action, selector, url: page.url(), title: await page.title() }
    }
    if (action === 'type') {
      const selector = safeSelector(input.selector)
      const text = String(input.text || '').slice(0, 5_000)
      const target = page.locator(selector).first()
      onProgress?.(`Typing into ${selector}`)
      // 原生下拉框 fill 不了，按选项的值或文字选中，和桌面端一致。
      const choosing = await target.evaluate((element) => element.tagName === 'SELECT')
      if (choosing) await target.selectOption(text)
      else {
        await target.fill(text)
        if (input.submit) await target.press('Enter')
      }
      await settle()
      return {
        action,
        selector,
        submitted: !choosing && Boolean(input.submit),
        url: page.url(),
        title: await page.title(),
      }
    }
    if (action === 'scroll') {
      const { selector, direction, amount } = input
      const target = selector ? page.locator(selector).first() : page.locator('html')
      onProgress?.(direction ? `Scrolling ${direction}` : `Scrolling to ${selector}`)
      const moved = direction
        ? await target.evaluate(scrollInPage, { direction, amount, fromPage: !selector })
        : await target.scrollIntoViewIfNeeded()
      await settle()
      return { action, selector, ...moved, url: page.url(), title: await page.title() }
    }
    if (action === 'key') {
      const { selector, keys } = input
      onProgress?.(`Pressing ${keys}`)
      if (selector) await page.locator(selector).first().press(keys)
      else await page.keyboard.press(keys)
      await settle()
      return { action, keys, selector, url: page.url(), title: await page.title() }
    }
    if (action === 'wait' && input.selector) {
      const { selector, state } = input
      const timeout = boundedWait(input.waitMs, 10_000)
      onProgress?.(`Waiting for ${selector}`)
      try {
        await page.locator(selector).first().waitFor({ state, timeout })
      } catch (error) {
        if (error?.name !== 'TimeoutError') throw error
        throw new Error(`Timed out after ${timeout} ms waiting for ${selector} to be ${state}.`)
      }
      return { action, selector, state, url: page.url(), title: await page.title() }
    }
    if (action === 'wait') {
      const waitMs = boundedWait(input.waitMs, 1_000)
      await page.waitForTimeout(waitMs)
      return { action, waitMs, url: page.url(), title: await page.title() }
    }
    if (action === 'screenshot') {
      const path = await this.screenshotPath(cwd, input.outputName)
      onProgress?.(`Capturing ${page.url()}`)
      await page.screenshot({ path, fullPage: input.fullPage !== false, type: 'png' })
      return {
        action,
        path,
        name: basename(path),
        mimeType: 'image/png',
        url: page.url(),
        title: await page.title(),
        fullPage: input.fullPage !== false,
        viewport,
      }
    }
    throw new Error(`Unsupported browser action: ${action}`)
  }

  async screenshotPath(cwd, name) {
    const directory = resolve(cwd || process.cwd(), 'generated', 'browser')
    await mkdir(directory, { recursive: true })
    return join(directory, outputName(name))
  }

  async closeSession(sessionId) {
    const id = String(sessionId || 'default')
    this.clearIdleTimer(id)
    if (this.driver) return this.driver.closeSession?.(id)
    if (this.desktopHostSessions.delete(id)) return this.desktopHost?.closeSession(id)
    return this.closeHeadless(id)
  }

  async closeHeadless(id) {
    const current = this.sessions.get(id)
    if (!current) return false
    this.sessions.delete(id)
    await current.context?.close().catch(() => {})
    await current.browser?.close().catch(() => {})
    return true
  }

  async dispose() {
    for (const id of [...this.idleTimers.keys()]) this.clearIdleTimer(id)
    if (this.driver) return this.driver.dispose?.()
    this.desktopHost?.dispose()
    await Promise.all([...this.sessions.keys()].map((id) => this.closeSession(id)))
  }
}
