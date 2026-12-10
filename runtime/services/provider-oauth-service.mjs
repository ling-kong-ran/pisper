// Provider OAuth 订阅登录与过期预警服务：
// 1. 统一封装 Pi ModelRuntime 的交互式 OAuth 登录（浏览器回调 / 手动粘贴回调 / Device Code / 交互提示）；
// 2. 追踪短期授权（如 Google AI Ultra 的 7 天硬过期）并在到期前提前预警，方便界面尽早弹出重新登录按钮。
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { readJson, writeJsonAtomic } from '../storage/json-file.mjs'
import { pisperError } from '../../shared/errors.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const LOGIN_WAIT_INITIAL_EVENT_MS = 1_500
const COMPLETED_SESSION_TTL_MS = 5 * 60 * 1000
const MAX_PROMPT_VALUE_LENGTH = 8_192

// 官方订阅的优先展示顺序：Google AI Ultra 排首位，其余常见订阅紧随其后。
const SUBSCRIPTION_ORDER = [
  'google-ai-ultra',
  'openai-codex',
  'openai',
  'anthropic',
  'github-copilot',
  'kimi-coding',
  'xai',
  'meta',
  'openrouter',
]

// 已知存在固定授权过期周期的 OAuth 提供方（单位：毫秒）。
// Google AI Ultra 的 refresh grant 在 7 天后硬失效；提前 48 小时预警，让用户在失效前就能一键续期。
export const OAUTH_GRANT_POLICIES = Object.freeze({
  'google-ai-ultra': Object.freeze({
    grantTtlMs: 7 * DAY_MS,
    warnBeforeMs: 48 * 60 * 60 * 1000,
    fixedEndpoint: true,
    fixedModels: true,
    termsUrl: 'https://ai.google.dev/gemini-api/terms#unpaid-services',
  }),
})

// 默认临期预警窗口（对不可自动续期的 OAuth 令牌生效）。
const DEFAULT_WARN_BEFORE_MS = 48 * 60 * 60 * 1000

// 识别运行时错误是否为 OAuth 登录失效（7 天过期、refresh token 被吊销等）。
const OAUTH_EXPIRED_ERROR_PATTERN =
  /(?:invalid_grant|unauthorized_client|sign[- ]?in is no longer valid|run \/login to sign in again|oauth.*(?:expired|revoked|invalid)|refresh token.*(?:expired|revoked|invalid)|re-?authenticate)/i

export function isOAuthExpiredError(error) {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : String(error?.error || error?.message || '')
  return OAUTH_EXPIRED_ERROR_PATTERN.test(message)
}

function normalizeTimestamp(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0
}

/**
 * 计算某个 OAuth 凭据的健康状态与提前预警信息。
 * @param {string} providerId
 * @param {Record<string, unknown> | undefined} credential
 * @param {{ signedInAt?: number, grantExpiresAt?: number, invalidatedAt?: number, invalidatedReason?: string } | undefined} meta
 * @param {{ now?: number, fallbackSignedInAt?: number }} [options]
 */
export function computeOAuthStatus(providerId, credential, meta, options = {}) {
  if (!credential || typeof credential !== 'object' || credential.type !== 'oauth') return null
  const now = normalizeTimestamp(options.now) || Date.now()
  const policy = OAUTH_GRANT_POLICIES[providerId]
  const warnBeforeMs = policy?.warnBeforeMs ?? DEFAULT_WARN_BEFORE_MS
  const signedInAt =
    normalizeTimestamp(meta?.signedInAt) || normalizeTimestamp(options.fallbackSignedInAt)
  const estimated = !normalizeTimestamp(meta?.signedInAt) && Boolean(signedInAt)
  const invalidatedAt = normalizeTimestamp(meta?.invalidatedAt)
  const invalidatedReason =
    typeof meta?.invalidatedReason === 'string' ? meta.invalidatedReason.trim() : ''

  // 1. 若有固定 grant 周期（如 Google AI Ultra 7 天），以 grantExpiresAt 为准；
  // 2. 否则若凭据没有 refresh token（不可自动刷新），以 access token 的 expires 为准。
  let expiresAt = 0
  if (policy?.grantTtlMs) {
    expiresAt =
      normalizeTimestamp(meta?.grantExpiresAt) || (signedInAt ? signedInAt + policy.grantTtlMs : 0)
  } else if (!credential.refresh && normalizeTimestamp(credential.expires)) {
    expiresAt = normalizeTimestamp(credential.expires)
  }

  let status = 'valid'
  if (invalidatedAt > 0 || (expiresAt > 0 && now >= expiresAt)) {
    status = 'expired'
  } else if (expiresAt > 0 && expiresAt - now <= warnBeforeMs) {
    status = 'expiring_soon'
  }

  return {
    status,
    signedInAt: signedInAt || undefined,
    expiresAt: expiresAt || undefined,
    remainingMs: expiresAt > 0 ? Math.max(0, expiresAt - now) : undefined,
    warnBeforeMs,
    grantTtlMs: policy?.grantTtlMs,
    estimated: estimated || undefined,
    reason: status === 'expired' ? invalidatedReason || undefined : undefined,
  }
}

export async function readOAuthMeta(appConfigPath) {
  const appConfig = await readJson(appConfigPath, {})
  const raw = appConfig?.oauthSessions
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

export async function recordOAuthSignIn(appConfigPath, providerId, now = Date.now()) {
  const appConfig = await readJson(appConfigPath, {})
  const current =
    appConfig?.oauthSessions &&
    typeof appConfig.oauthSessions === 'object' &&
    !Array.isArray(appConfig.oauthSessions)
      ? appConfig.oauthSessions
      : {}
  const policy = OAUTH_GRANT_POLICIES[providerId]
  const entry = {
    signedInAt: now,
    ...(policy?.grantTtlMs ? { grantExpiresAt: now + policy.grantTtlMs } : {}),
  }
  await writeJsonAtomic(appConfigPath, {
    ...appConfig,
    oauthSessions: {
      ...current,
      [providerId]: entry,
    },
  })
  return entry
}

export async function clearOAuthSignIn(appConfigPath, providerId) {
  const appConfig = await readJson(appConfigPath, {})
  const current =
    appConfig?.oauthSessions &&
    typeof appConfig.oauthSessions === 'object' &&
    !Array.isArray(appConfig.oauthSessions)
      ? { ...appConfig.oauthSessions }
      : null
  if (!current || !Object.hasOwn(current, providerId)) return
  delete current[providerId]
  await writeJsonAtomic(appConfigPath, {
    ...appConfig,
    oauthSessions: current,
  })
}

export async function markOAuthExpired(appConfigPath, providerId, reason = '', now = Date.now()) {
  const appConfig = await readJson(appConfigPath, {})
  const current =
    appConfig?.oauthSessions &&
    typeof appConfig.oauthSessions === 'object' &&
    !Array.isArray(appConfig.oauthSessions)
      ? appConfig.oauthSessions
      : {}
  const previous =
    current[providerId] && typeof current[providerId] === 'object' ? current[providerId] : {}
  const nextEntry = {
    ...previous,
    invalidatedAt: now,
    invalidatedReason: String(reason || '')
      .trim()
      .slice(0, 300),
  }
  await writeJsonAtomic(appConfigPath, {
    ...appConfig,
    oauthSessions: {
      ...current,
      [providerId]: nextEntry,
    },
  })
  return nextEntry
}

export async function readAuthFileMtime(authPath) {
  if (!authPath) return 0
  try {
    const info = await stat(authPath)
    return Number.isFinite(info.mtimeMs) ? Math.floor(info.mtimeMs) : 0
  } catch {
    return 0
  }
}

function abortError() {
  const error = new Error('Login cancelled')
  error.name = 'AbortError'
  return error
}

function normalizeErrorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error || 'OAuth login failed')
  return raw.trim().slice(0, 500) || 'OAuth login failed'
}

function subscriptionSortRank(providerId) {
  const index = SUBSCRIPTION_ORDER.indexOf(providerId)
  return index === -1 ? 999 : index
}

export class ProviderOAuthService {
  /**
   * @param {{
   *   getModelRuntime: () => any,
   *   authPath?: string,
   *   appConfigPath: string,
   *   onLoginSucceeded?: (providerId: string, credential: any) => Promise<any>,
   *   onLogoutSucceeded?: (providerId: string) => Promise<any>,
   *   now?: () => number,
   * }} options
   */
  constructor({
    getModelRuntime,
    authPath,
    appConfigPath,
    onLoginSucceeded,
    onLogoutSucceeded,
    now = () => Date.now(),
  }) {
    this.getModelRuntime = getModelRuntime
    this.authPath = authPath
    this.appConfigPath = appConfigPath
    this.onLoginSucceeded = onLoginSucceeded
    this.onLogoutSucceeded = onLogoutSucceeded
    this.now = now
    /** @type {Map<string, any>} */
    this.sessions = new Map()
  }

  /** 列出当前 Pi ModelRuntime 支持账号 OAuth 登录的订阅提供方。 */
  async listProviders() {
    const modelRuntime = this.getModelRuntime()
    if (!modelRuntime) return []
    const [credentials, oauthMeta, authMtime] = await Promise.all([
      this.authPath ? readJson(this.authPath, {}) : Promise.resolve({}),
      readOAuthMeta(this.appConfigPath),
      readAuthFileMtime(this.authPath),
    ])
    const now = this.now()
    return modelRuntime
      .getProviders()
      .filter((provider) => {
        if (!provider?.auth?.oauth) return false
        // Radius 是 Pi 专属托管网关，不在通用第三方订阅目录里暴露。
        if (provider.id === 'radius') return false
        return Boolean(provider.auth.oauth.isSubscription || provider.id === 'openrouter')
      })
      .map((provider) => {
        const models = modelRuntime.getModels(provider.id) || []
        const credential = credentials[provider.id]
        const oauthStatus = computeOAuthStatus(provider.id, credential, oauthMeta[provider.id], {
          now,
          fallbackSignedInAt: authMtime,
        })
        const policy = OAUTH_GRANT_POLICIES[provider.id]
        return {
          id: provider.id,
          name: provider.name || provider.id,
          oauthName: provider.auth.oauth.name || provider.name || provider.id,
          loginLabel: provider.auth.oauth.loginLabel || '',
          signedInLabel: provider.auth.oauth.signedInLabel || '',
          isSubscription: Boolean(provider.auth.oauth.isSubscription),
          configured: Boolean(credential) || modelRuntime.hasConfiguredAuth(provider.id),
          usingOAuth: credential?.type === 'oauth',
          modelCount: models.length,
          sampleModels: models.slice(0, 4).map((model) => ({
            id: model.id,
            name: model.name || model.id,
          })),
          grantTtlDays: policy?.grantTtlMs ? Math.round(policy.grantTtlMs / DAY_MS) : undefined,
          termsUrl: policy?.termsUrl || undefined,
          oauthStatus,
        }
      })
      .sort(
        (left, right) =>
          subscriptionSortRank(left.id) - subscriptionSortRank(right.id) ||
          left.name.localeCompare(right.name),
      )
  }

  /** 启动指定提供方的 OAuth 登录流，返回可用于前端展示与轮询的脱敏快照。 */
  async startLogin(providerId) {
    const id = String(providerId || '').trim()
    if (!id) throw pisperError('invalid', 'provider', 'provider is required')
    const modelRuntime = this.getModelRuntime()
    const provider = modelRuntime?.getProvider?.(id)
    if (!provider || !provider.auth?.oauth) {
      throw pisperError('unsupported', 'provider', `${id} does not support OAuth sign-in`)
    }

    // 同一提供方同时只保留一个活跃登录流，避免重复占用本机 loopback 回调或状态错乱。
    for (const existing of this.sessions.values()) {
      if (existing.providerId === id && !existing.finished) {
        this.abortSession(existing, 'cancelled')
      }
    }

    const loginId = randomUUID()
    const controller = new AbortController()
    let notifyFirstReady = () => {}
    const firstReady = new Promise((resolve) => {
      notifyFirstReady = resolve
    })
    const initialTimer = setTimeout(notifyFirstReady, LOGIN_WAIT_INITIAL_EVENT_MS)
    initialTimer.unref?.()

    const session = {
      loginId,
      providerId: id,
      providerName: provider.name || id,
      oauthName: provider.auth.oauth.name || provider.name || id,
      status: 'starting',
      authUrl: '',
      instructions: '',
      deviceCode: null,
      infoMessages: [],
      progressMessage: '',
      prompt: null,
      pendingPrompt: null,
      error: '',
      config: null,
      finished: false,
      startedAt: this.now(),
      updatedAt: this.now(),
      controller,
      cleanupTimer: null,
    }
    this.sessions.set(loginId, session)

    const markUpdated = () => {
      session.updatedAt = this.now()
    }

    const interaction = {
      signal: controller.signal,
      notify: (event) => {
        if (!event || typeof event !== 'object' || session.finished) return
        if (event.type === 'auth_url') {
          session.authUrl = typeof event.url === 'string' ? event.url : ''
          session.instructions = typeof event.instructions === 'string' ? event.instructions : ''
          if (session.status === 'starting') session.status = 'waiting'
          markUpdated()
          notifyFirstReady()
          return
        }
        if (event.type === 'device_code') {
          session.deviceCode = {
            userCode: String(event.userCode || ''),
            verificationUri: String(event.verificationUri || ''),
            intervalSeconds: Number(event.intervalSeconds) || undefined,
            expiresInSeconds: Number(event.expiresInSeconds) || undefined,
          }
          if (session.status === 'starting') session.status = 'waiting'
          markUpdated()
          notifyFirstReady()
          return
        }
        if (event.type === 'info') {
          const message = String(event.message || '').trim()
          const links = Array.isArray(event.links)
            ? event.links
                .filter((link) => link && typeof link.url === 'string')
                .map((link) => ({
                  url: link.url,
                  label: typeof link.label === 'string' ? link.label : undefined,
                }))
            : []
          if (message) session.infoMessages.push({ message, links })
          markUpdated()
          return
        }
        if (event.type === 'progress') {
          const message = String(event.message || '').trim()
          session.progressMessage = message
          if (/finish|exchang|token|verif/i.test(message) && session.status !== 'succeeded') {
            session.status = 'exchanging'
          }
          markUpdated()
        }
      },
      prompt: (request) =>
        new Promise((resolve, reject) => {
          if (controller.signal.aborted || request?.signal?.aborted) {
            reject(abortError())
            return
          }
          const promptId = randomUUID()
          const descriptor = {
            promptId,
            type: request?.type || 'text',
            message: String(request?.message || ''),
            placeholder: typeof request?.placeholder === 'string' ? request.placeholder : undefined,
            options: Array.isArray(request?.options)
              ? request.options.map((option) => ({
                  id: String(option.id),
                  label: String(option.label),
                  description:
                    typeof option.description === 'string' ? option.description : undefined,
                }))
              : undefined,
          }
          const cleanup = () => {
            controller.signal.removeEventListener('abort', onAbort)
            request?.signal?.removeEventListener('abort', onAbort)
            if (session.pendingPrompt?.promptId === promptId) {
              session.pendingPrompt = null
              session.prompt = null
              markUpdated()
            }
          }
          const onAbort = () => {
            cleanup()
            reject(abortError())
          }
          controller.signal.addEventListener('abort', onAbort, { once: true })
          request?.signal?.addEventListener('abort', onAbort, { once: true })
          session.prompt = descriptor
          session.pendingPrompt = {
            promptId,
            resolve: (value) => {
              cleanup()
              resolve(value)
            },
            reject: (err) => {
              cleanup()
              reject(err)
            },
          }
          // manual_code 在有 authUrl 时属于可折叠兜底项，不覆盖 waiting 主状态；
          // select/text/secret 则需要用户明确输入后才能继续流程。
          if (descriptor.type !== 'manual_code' || !session.authUrl) {
            session.status = 'prompting'
          }
          markUpdated()
          notifyFirstReady()
        }),
    }

    // 后台执行 Pi 登录流，不阻塞 HTTP 启动响应。
    void (async () => {
      try {
        const credential = await modelRuntime.login(id, 'oauth', interaction)
        if (controller.signal.aborted) return
        await recordOAuthSignIn(this.appConfigPath, id, this.now())
        if (this.onLoginSucceeded) {
          session.config = await this.onLoginSucceeded(id, credential)
        }
        session.status = 'succeeded'
        session.prompt = null
        session.pendingPrompt = null
        session.finished = true
        markUpdated()
      } catch (error) {
        if (controller.signal.aborted || session.status === 'cancelled') {
          session.status = 'cancelled'
        } else {
          session.status = 'failed'
          session.error = normalizeErrorMessage(error)
        }
        session.prompt = null
        session.pendingPrompt = null
        session.finished = true
        markUpdated()
      } finally {
        clearTimeout(initialTimer)
        notifyFirstReady()
        this.scheduleCleanup(session)
      }
    })()

    await firstReady
    clearTimeout(initialTimer)
    return this.snapshot(session)
  }

  getLoginSession(loginId) {
    const id = String(loginId || '').trim()
    const session = this.sessions.get(id)
    if (!session) throw pisperError('not_found', 'oauth_session', 'OAuth login session not found')
    return this.snapshot(session)
  }

  submitPrompt(loginId, input = {}) {
    const id = String(loginId || '').trim()
    const session = this.sessions.get(id)
    if (!session) throw pisperError('not_found', 'oauth_session', 'OAuth login session not found')
    if (session.finished || !session.pendingPrompt) {
      throw pisperError('invalid', 'oauth_session', 'no pending prompt for this OAuth session')
    }
    const promptId = typeof input.promptId === 'string' ? input.promptId.trim() : ''
    if (promptId && promptId !== session.pendingPrompt.promptId) {
      throw pisperError('invalid', 'oauth_session', 'prompt is no longer active')
    }
    const rawValue = typeof input.value === 'string' ? input.value : ''
    if (rawValue.length > MAX_PROMPT_VALUE_LENGTH) {
      throw pisperError('too_large', 'oauth_session', 'input value is too long')
    }
    const value = rawValue.trim()
    if (session.prompt?.type === 'select') {
      const valid = session.prompt.options?.some((option) => option.id === value)
      if (!valid) throw pisperError('invalid', 'oauth_session', 'invalid option selected')
    }
    session.status = session.prompt?.type === 'manual_code' ? 'exchanging' : 'waiting'
    session.updatedAt = this.now()
    const pending = session.pendingPrompt
    pending.resolve(value)
    return this.snapshot(session)
  }

  cancelLogin(loginId) {
    const id = String(loginId || '').trim()
    const session = this.sessions.get(id)
    if (!session) throw pisperError('not_found', 'oauth_session', 'OAuth login session not found')
    this.abortSession(session, 'cancelled')
    return this.snapshot(session)
  }

  async logout(providerId) {
    const id = String(providerId || '').trim()
    if (!id) throw pisperError('invalid', 'provider', 'provider is required')
    const modelRuntime = this.getModelRuntime()
    if (!modelRuntime) throw pisperError('unavailable', 'provider', 'model runtime not ready')
    for (const existing of this.sessions.values()) {
      if (existing.providerId === id && !existing.finished) {
        this.abortSession(existing, 'cancelled')
      }
    }
    await modelRuntime.logout(id)
    await clearOAuthSignIn(this.appConfigPath, id)
    if (this.onLogoutSucceeded) {
      return this.onLogoutSucceeded(id)
    }
    return { loggedOut: true, providerId: id }
  }

  abortSession(session, status = 'cancelled') {
    if (session.finished) return
    session.status = status
    session.finished = true
    session.prompt = null
    session.updatedAt = this.now()
    try {
      session.controller.abort()
    } catch {
      // 忽略重复中止异常
    }
    this.scheduleCleanup(session)
  }

  scheduleCleanup(session) {
    if (session.cleanupTimer) clearTimeout(session.cleanupTimer)
    session.cleanupTimer = setTimeout(() => {
      this.sessions.delete(session.loginId)
    }, COMPLETED_SESSION_TTL_MS)
    session.cleanupTimer.unref?.()
  }

  dispose() {
    for (const session of this.sessions.values()) {
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer)
      if (!session.finished) this.abortSession(session, 'cancelled')
    }
    this.sessions.clear()
  }

  snapshot(session) {
    return {
      loginId: session.loginId,
      providerId: session.providerId,
      providerName: session.providerName,
      oauthName: session.oauthName,
      status: session.status,
      authUrl: session.authUrl || undefined,
      instructions: session.instructions || undefined,
      deviceCode: session.deviceCode || undefined,
      infoMessages: session.infoMessages,
      progressMessage: session.progressMessage || undefined,
      prompt: session.prompt || undefined,
      error: session.error || undefined,
      config: session.status === 'succeeded' ? session.config : undefined,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
    }
  }
}
