// Provider 偏好与配置管理：负责模型运行时装配、Provider 配置（连接/密钥/模型）读写、
// 模型发现与目录同步、默认模型对账、会话模型/思考等级切换，以及配置迁移与安全校验。
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  configuredContextWindow,
  modelCapabilities,
  updateModelOptions,
} from '../services/provider-model-options.mjs'
import { readJson, writeJsonAtomic } from '../storage/json-file.mjs'
import { pisperError } from '../../shared/errors.mjs'
import { ModelRuntime } from './pi-coding-agent.mjs'
import { inferModelKind } from '../services/visual-generation/index.mjs'
import { redactSecretText } from '../security/secret-redaction.mjs'
import { applyPisperSystemPrompt } from '../prompts/pisper-system-prompt.mjs'
import { MAX_FALLBACK_MODELS, normalizeFallbackModels } from './model-fallback.mjs'
import { SUBAGENT_MODEL_TIERS, normalizeSubagentModelTiers } from '../services/agent-profiles.mjs'
import { normalizeAuxiliaryModelRef } from './auxiliary-model.mjs'
import { normalizeToolMode } from '../tools/builtin-catalog.mjs'
import { createOpenAIRequestFetch, usesOpenAISdk } from '../services/openai-request-transport.mjs'
import { streamWithProgressDeadline } from './provider-stream-deadline.mjs'
import { withAnthropicStreamCompatibility } from '../services/anthropic-stream-compat.mjs'

// 官方 Provider 的 OAuth 凭据只发往官方端点：中转站要用独立 Provider ID 和 API Key，避免登录凭据外发。
const OFFICIAL_OAUTH_ONLY =
  'OAuth sign-in only reaches the official endpoint; use a separate provider ID and API key for relays'

// 内置 Provider 标识与展示名；其余自定义 Provider 由用户配置。
const KNOWN_PROVIDERS = [
  'openai',
  'openai-codex',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'openrouter',
  'kimi-coding',
  'zai-coding-cn',
]
const PROVIDER_LABELS = {
  openai: 'OpenAI',
  'openai-codex': 'OpenAI Codex',
  anthropic: 'Anthropic',
  google: 'Google',
  deepseek: 'DeepSeek',
  xai: 'xAI',
  openrouter: 'OpenRouter',
  'kimi-coding': 'Kimi Code',
  'zai-coding-cn': 'GLM',
}
// 官方 OAuth Provider 的合法主机：检测自定义端点时以此为准。
const OFFICIAL_OAUTH_HOSTS = {
  'openai-codex': 'chatgpt.com',
  anthropic: 'api.anthropic.com',
}

// 检测 Provider 是否配置了非官方端点：官方 OAuth Provider 若被指向自定义 Base URL，
// 登录凭据可能被外发到第三方中转站，导入配置前必须拦截。
function hasNonOfficialOAuthEndpoint(providerId, overlay) {
  const expectedHost = OFFICIAL_OAUTH_HOSTS[providerId]
  if (!expectedHost) return true
  const values = [
    overlay?.baseUrl,
    ...(Array.isArray(overlay?.models) ? overlay.models.map((model) => model?.baseUrl) : []),
  ].filter(Boolean)
  return values.some((value) => {
    try {
      const url = new URL(value)
      return url.protocol !== 'https:' || url.hostname !== expectedHost || Boolean(url.port)
    } catch {
      return true
    }
  })
}

// 支持的 API 协议与各 Provider 默认端点。
const PROVIDER_API_IDS = new Set([
  'openai-responses',
  'openai-completions',
  'anthropic-messages',
  'google-generative-ai',
])
const PROVIDER_DEFAULT_BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  'openai-codex': 'https://chatgpt.com/backend-api',
  // anthropic-messages 协议的 baseUrl 不带 /v1：SDK 会自己拼 /v1/messages，
  // 带 /v1 会出现 /v1/v1/messages（404/403）。
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  deepseek: 'https://api.deepseek.com',
  xai: 'https://api.x.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  'kimi-coding': 'https://api.kimi.com/coding/v1',
  'zai-coding-cn': 'https://open.bigmodel.cn/api/paas/v4',
}

// 持久化前归一化 anthropic-messages 协议的 Base URL：剥掉用户误填的尾部 /v1，
// 避免 SDK 再拼一次 /v1 形成 /v1/v1/messages（实测 Kimi 返回 404、官方返回 403）。
function normalizeProtocolBaseUrl(baseUrl, api) {
  const value = String(baseUrl || '').trim()
  if (!value || api !== 'anthropic-messages') return value
  return value.replace(/\/v1\/?$/i, '') || value
}

// 模型排序权重：用于在 Provider 内优先推荐新模型（无启发式时按 reasoning 区分）。
function modelRank(provider, model) {
  const id = model.id.toLowerCase()
  if ((provider === 'openai' || provider === 'openai-codex') && id.startsWith('gpt-5')) return 100
  if (provider === 'anthropic' && /claude-(opus|sonnet)-4/.test(id)) return 100
  if (provider === 'google' && /gemini-(3|2\.5)/.test(id)) return 100
  if (provider === 'deepseek' && /reasoner|chat/.test(id)) return 90
  if (provider === 'kimi-coding') {
    if (id === 'k3') return 120
    if (id === 'kimi-for-coding-highspeed') return 115
    if (id === 'kimi-for-coding' || id === 'k2p7') return 110
    if (id.includes('k2-thinking')) return 100
  }
  if (provider === 'zai-coding-cn') {
    if (id === 'glm-5.2') return 120
    if (id === 'glm-5.1') return 110
    if (id.includes('glm-5-turbo')) return 105
    if (id === 'glm-4.7') return 100
    if (id.includes('glm-4.7-flash')) return 90
  }
  return model.reasoning ? 50 : 10
}

// 自定义 Provider ID 规范化：小写、去非法字符、限长。
function providerProfileId(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

// 从 API Key 凭据对象/字符串中提取密钥明文；OAuth token 只能交给官方 Provider 适配器。
function credentialSecret(credential) {
  if (typeof credential === 'string') return credential.trim()
  if (!credential || typeof credential !== 'object' || credential.type === 'oauth') return ''
  return String(credential.key || credential.apiKey || credential.token || '').trim()
}

function isOAuthCredential(credential) {
  return Boolean(credential && typeof credential === 'object' && credential.type === 'oauth')
}

// 解析已配置密钥：显式凭据优先；其次支持 $ENV 环境变量引用。
function configuredProviderSecret(credential, providerConfig) {
  const stored = credentialSecret(credential)
  if (stored) return stored
  const reference = String(providerConfig?.apiKey || '').trim()
  if (reference.startsWith('$')) return String(process.env[reference.slice(1)] || '').trim()
  return reference
}

// 旧客户端的单元素数组仍可读取，多 Key 写入必须显式拒绝。
function inputApiKeys(input = {}) {
  const values = Array.isArray(input.apiKeys) ? input.apiKeys : [input.apiKey]
  const seen = new Set()
  const keys = []
  for (const value of values) {
    const key = String(value || '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    if (key.length > 16_384) throw pisperError('too_large', 'api_key', undefined, { status: 400 })
    keys.push(key)
  }
  if (keys.length > 1)
    throw pisperError('limit', 'api_key', 'one key per provider; create another provider')
  return keys
}

// Base URL 归一化（去尾部斜杠、小写），用于端点比较。
function normalizedProviderBaseUrl(value) {
  return String(value || '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase()
}

function sameBaseUrl(left, right) {
  return normalizedProviderBaseUrl(left) === normalizedProviderBaseUrl(right)
}

function hasHeader(headers, expectedName) {
  const expected = String(expectedName || '').toLowerCase()
  return Object.keys(headers || {}).some((name) => name.toLowerCase() === expected)
}

function usesCustomProviderEndpoint(providerId, providerConfig) {
  const baseUrl = String(providerConfig?.baseUrl || '').trim()
  if (!baseUrl) return false
  const officialBaseUrl = PROVIDER_DEFAULT_BASE_URLS[providerId]
  return !officialBaseUrl || !sameBaseUrl(baseUrl, officialBaseUrl)
}

// 自定义 Provider 端点（与官方默认不同）时附加 Pisper 的 User-Agent。
function providerHeaders(providerId, providerConfig, userAgent, modelHeaders = {}) {
  const headers = { ...(providerConfig?.headers || {}), ...(modelHeaders || {}) }
  if (usesCustomProviderEndpoint(providerId, providerConfig) && !hasHeader(headers, 'user-agent'))
    headers['User-Agent'] = userAgent
  return headers
}

// 由配置推断 Provider 类型：模型全为视觉模型则视为 visual，否则 chat。
function inferredProviderType(providerConfig) {
  const models = Array.isArray(providerConfig?.models) ? providerConfig.models : []
  if (!models.length) return 'chat'
  return models.every((model) => inferModelKind(model.id, model.kind) !== 'chat')
    ? 'visual'
    : 'chat'
}

// 扩展思考等级表（按强度升序），用于把请求等级收敛到模型可用等级。
const EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// 把请求的思考等级收敛到模型支持列表：先向上找再向下找，找不到回退到第一个。
export function clampThinkingLevelToAvailable(availableLevels, requested) {
  const levels = Array.isArray(availableLevels) ? availableLevels : []
  const current = String(requested || '')
  if (!levels.length) return current || 'off'
  if (levels.includes(current)) return current
  const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(current)
  if (requestedIndex === -1) return levels[0]
  for (let index = requestedIndex; index < EXTENDED_THINKING_LEVELS.length; index += 1) {
    const candidate = EXTENDED_THINKING_LEVELS[index]
    if (levels.includes(candidate)) return candidate
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const candidate = EXTENDED_THINKING_LEVELS[index]
    if (levels.includes(candidate)) return candidate
  }
  return levels[0]
}

// 计算模型实际可用的思考等级（与 Composer 下拉一致）：
// 未声明 reasoning 时仅 off；xhigh/max 必须显式声明，其余等级未被显式置 null 即可用。
export function availableThinkingLevelsForModel(model) {
  if (!model?.reasoning) return ['off']
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

// 由「勾选的可用等级」生成完整的思考等级映射：
// 勾选的等级按原值透传，未勾选的等级显式置 null（在 Composer 下拉中隐藏）。
// 本地模型的模板各自支持的档位不同（如 llama.cpp 的 Qwen3.8 仅 low/medium/high/xhigh），
// 静态默认无法穷举，改为由用户在 UI 勾选后完整落盘，覆盖默认映射。
export function thinkingLevelMapFromSelection(selectedLevels) {
  const selected = new Set(
    Array.isArray(selectedLevels)
      ? selectedLevels.filter((level) => EXTENDED_THINKING_LEVELS.includes(level))
      : [],
  )
  const map = {}
  for (const level of EXTENDED_THINKING_LEVELS) {
    // off 恒可用：误配后仍应能关闭思考。
    map[level] = level === 'off' ? 'off' : selected.has(level) ? level : null
  }
  return map
}

// 未创建 AgentSession 时直接从模型元数据推导可用思考等级，避免为配置查询装配完整会话。
export function modelThinkingState(model, requested) {
  const availableLevels = availableThinkingLevelsForModel(model)
  const thinkingLevel = clampThinkingLevelToAvailable(availableLevels, requested)
  return {
    thinkingLevel,
    availableLevels,
    status: availableLevels.length ? 'supported' : 'unsupported',
    message: availableLevels.length
      ? ''
      : 'The current model does not expose configurable thinking levels.',
    model: model ? `${model.provider}/${model.id}` : '',
  }
}

// 对齐会话思考等级：当前等级不在可用列表时收敛并写回会话。
export function reconcileSessionThinkingLevel(session) {
  const availableLevels = session.getAvailableThinkingLevels()
  const current = String(session.thinkingLevel || '')
  if (!availableLevels.length || availableLevels.includes(current)) {
    return { availableLevels, thinkingLevel: current, changed: false }
  }
  const thinkingLevel = clampThinkingLevelToAvailable(availableLevels, current)
  if (typeof session.setThinkingLevel === 'function') session.setThinkingLevel(thinkingLevel)
  return { availableLevels, thinkingLevel, changed: thinkingLevel !== current }
}

// 会话思考状态（含可用等级与支持性说明），供前端展示。
function sessionThinkingState(session) {
  const availableLevels = session.getAvailableThinkingLevels()
  const supported = availableLevels.length > 0
  const thinkingLevel = clampThinkingLevelToAvailable(availableLevels, session.thinkingLevel)
  return {
    thinkingLevel,
    availableLevels,
    status: supported ? 'supported' : 'unsupported',
    message: supported ? '' : 'The current model does not expose configurable thinking levels.',
    model: session.model ? `${session.model.provider}/${session.model.id}` : '',
  }
}

// ProviderPreferences：模型运行时/Provider 配置的读写中枢，所有配置变更后
// 都会重载模型运行时并使会话运行时失效（下次会话按新配置重建）。
export class ProviderPreferences {
  constructor({
    authPath,
    modelsPath,
    appConfigPath,
    providerUserAgent,
    providerDiscovery,
    providerModelDiscovery,
    providerModelCatalog,
    providerKeyring,
    modelMetadata,
    getModelRuntime,
    setModelRuntime,
    getSettingsManager,
    getSession,
    isSessionRunActive,
    contextUsage,
    invalidateProjection,
    invalidateSessionRuntimes,
    reloadModelRuntime,
    getConfig,
    getProviderDiscovery,
    discoverProviderModels,
    reconcileDefaultModel,
    providerState,
  }) {
    this.authPath = authPath
    this.modelsPath = modelsPath
    this.appConfigPath = appConfigPath
    this.providerUserAgent = providerUserAgent
    this.providerDiscovery = providerDiscovery
    this.providerModelDiscovery = providerModelDiscovery
    this.providerModelCatalog = providerModelCatalog
    this.providerKeyring = providerKeyring
    this.modelMetadata = modelMetadata
    this.getModelRuntime = getModelRuntime
    this.setModelRuntime = setModelRuntime
    this.getSettingsManager = getSettingsManager
    this.getSession = getSession
    this.isSessionRunActive =
      isSessionRunActive || ((_id, value) => Boolean(value?.session?.isStreaming))
    this.contextUsage = contextUsage
    this.invalidateProjection = invalidateProjection
    this.invalidateSessionRuntimes = invalidateSessionRuntimes
    this.reloadModelRuntime = reloadModelRuntime
    this.getConfigFacade = getConfig
    this.getProviderDiscoveryFacade = getProviderDiscovery
    this.discoverProviderModelsFacade = discoverProviderModels
    this.reconcileDefaultModelFacade = reconcileDefaultModel
    this.providerState = providerState
    this.providerCreationQueue = Promise.resolve()
    this.disabledProviderIds = new Set()
    this.configurationWriteQueue = Promise.resolve()
    this.configurationWriteContext = new AsyncLocalStorage()
  }

  // All facade configuration writes share one instance queue. Nested facade calls
  // participate in the same operation, but detached work cannot retain a finished lock.
  withConfigurationWrite(operation) {
    if (this.configurationWriteContext.getStore()?.active) return operation()
    const pending = this.configurationWriteQueue.then(() => {
      const context = { active: true }
      return this.configurationWriteContext.run(context, async () => {
        try {
          return await operation()
        } finally {
          context.active = false
        }
      })
    })
    // A rejected save must not poison subsequent writes.
    this.configurationWriteQueue = pending.catch(() => {})
    return pending
  }

  // 凭据文件始终以私有权限原子写入；避免 rename 覆盖后退回到进程 umask。
  async writeAuth(credentials) {
    await writeJsonAtomic(this.authPath, credentials, { mode: 0o600 })
  }

  async providerKeyRecords(provider, credentials, overlay) {
    const primary = configuredProviderSecret(credentials[provider], overlay)
    return primary ? [{ id: this.providerKeyring.id(primary), key: primary }] : []
  }

  // 模型发现仅使用该 Provider 当前的单个凭据，显式输入覆盖已保存凭据。
  async discoverWithKeys({
    provider,
    credentials,
    overlay,
    api,
    baseUrl,
    organization,
    headers,
    input,
  }) {
    const explicitKeys = inputApiKeys(input)
    const records = explicitKeys.length
      ? explicitKeys.map((key) => ({ id: this.providerKeyring.id(key), key }))
      : await this.providerKeyRecords(provider, credentials, overlay)
    const attempts = records.length ? records : [{ id: '', key: '' }]
    const models = new Map()
    const modelKeyIds = {}
    const failures = []
    for (const record of attempts) {
      try {
        const discovered = await this.providerModelDiscovery.discover({
          api,
          baseUrl,
          apiKey: record.key,
          organization,
          headers,
        })
        for (const model of discovered.models || []) {
          const id = String(model?.id || '').trim()
          if (!id) continue
          if (!models.has(id)) models.set(id, model)
          if (record.id) {
            const ids = modelKeyIds[id] || []
            if (!ids.includes(record.id)) ids.push(record.id)
            modelKeyIds[id] = ids
          }
        }
      } catch (error) {
        failures.push(error)
      }
    }
    if (!models.size) {
      const first = failures[0]
      throw first || pisperError('not_found', 'model', 'provider returned no usable models')
    }
    return { models: [...models.values()], modelKeyIds }
  }

  // 重载模型运行时：读取 models.json 的覆盖配置（Base URL/Header/上下文窗口等）
  // 装饰进引擎运行时，然后重建 ModelRuntime。
  async reload() {
    const [modelsJson, credentials, appConfig] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
      readJson(this.appConfigPath, { providerTypes: {} }),
    ])
    const modelRuntime = await ModelRuntime.create({
      authPath: this.authPath,
      modelsPath: this.modelsPath,
      allowModelNetwork: false,
    })
    const configuredBaseUrls = {}
    const configuredApis = {}
    const configuredHeaders = {}
    const configuredContextWindows = {}
    const configuredInputs = {}
    const configuredReasoning = {}
    const configuredApiKeys = {}
    const configuredProviderTypes = {}
    const configuredModelOptions = {}
    for (const provider of modelRuntime.getProviders()) {
      const overlay = modelsJson.providers?.[provider.id] || {}
      configuredProviderTypes[provider.id] =
        appConfig.providerTypes?.[provider.id] ||
        (KNOWN_PROVIDERS.includes(provider.id) ? 'chat' : inferredProviderType(overlay))
      if (PROVIDER_API_IDS.has(overlay.api)) configuredApis[provider.id] = overlay.api
      configuredBaseUrls[provider.id] =
        overlay.baseUrl ||
        PROVIDER_DEFAULT_BASE_URLS[provider.id] ||
        modelRuntime.getModels(provider.id)[0]?.baseUrl ||
        ''
      if (usesCustomProviderEndpoint(provider.id, overlay)) {
        configuredHeaders[provider.id] = providerHeaders(
          provider.id,
          overlay,
          this.providerUserAgent,
        )
      }
      const keys = await this.providerKeyRecords(provider.id, credentials, overlay)
      if (keys.length) {
        configuredApiKeys[provider.id] = Object.fromEntries(
          keys.map((record) => [record.id, record.key]),
        )
      }
      for (const model of overlay.models || []) {
        configuredModelOptions[`${provider.id}:${model.id}`] = model
        const contextWindow = configuredContextWindow(model)
        if (contextWindow) configuredContextWindows[`${provider.id}:${model.id}`] = contextWindow
        if (Array.isArray(model?.input)) {
          configuredInputs[`${provider.id}:${model.id}`] = model.input
        }
        const configuredModel = overlay.models?.find((entry) => entry?.id === model.id)
        if (configuredModel) {
          configuredReasoning[`${provider.id}:${model.id}`] =
            typeof configuredModel.reasoning === 'boolean' ? configuredModel.reasoning : null
        }
      }
    }
    this.providerModelCatalog.decorateRuntime(
      modelRuntime,
      configuredBaseUrls,
      configuredHeaders,
      configuredContextWindows,
      configuredInputs,
      configuredReasoning,
      configuredApis,
      configuredApiKeys,
      configuredProviderTypes,
      configuredModelOptions,
      Object.fromEntries(
        Object.entries(modelsJson.providers || {}).map(([id, overlay]) => [
          id,
          Array.isArray(overlay.excludedModels)
            ? overlay.excludedModels.filter((modelId) => typeof modelId === 'string')
            : [],
        ]),
      ),
    )
    // complete/completeSimple/fetchDeferred 委托对应 stream，统一覆盖会话、压缩和直接调用。
    for (const method of ['stream', 'streamSimple', 'streamDeferred', 'cancelDeferred']) {
      const original = modelRuntime[method].bind(modelRuntime)
      modelRuntime[method] = (model, input, options) => {
        const prepared = usesOpenAISdk(model)
          ? {
              ...options,
              fetch: createOpenAIRequestFetch(options?.fetch, {
                normalizeResponses:
                  model.api === 'openai-responses' || model.api === 'azure-openai-responses',
              }),
            }
          : model.api === 'anthropic-messages'
            ? withAnthropicStreamCompatibility(options)
            : options
        const overlay = modelsJson.providers?.[model.provider]
        if (
          (method === 'stream' || method === 'streamSimple') &&
          overlay &&
          usesCustomProviderEndpoint(model.provider, { baseUrl: model.baseUrl || overlay.baseUrl })
        ) {
          return streamWithProgressDeadline(
            model,
            (signal) => original(model, input, { ...prepared, signal }),
            options?.signal,
            options?.timeoutMs,
          )
        }
        return original(model, input, prepared)
      }
    }
    // Pi 给没绑定模型的新会话兜底时，从“可用模型”里挑第一个有凭据的；停用的 Provider 凭据还在，
    // 不从这里拿掉就会被挑中，跑到发送时才报停用（或者去刷一个早已失效的登录）。
    this.disabledProviderIds = new Set(appConfig.disabledProviders || [])
    const getAvailable = modelRuntime.getAvailable.bind(modelRuntime)
    const getAvailableSnapshot = modelRuntime.getAvailableSnapshot.bind(modelRuntime)
    const enabled = (models) =>
      models.filter((model) => !this.disabledProviderIds.has(model.provider))
    modelRuntime.getAvailable = async (...args) => enabled(await getAvailable(...args))
    modelRuntime.getAvailableSnapshot = (...args) => enabled(getAvailableSnapshot(...args))
    this.setModelRuntime(modelRuntime)
    this.invalidateProjection('', { allUsage: true })
  }

  // 解析并校验会话模型；调用方可在不创建 AgentSession 的情况下复用这条轻量路径。
  async resolveSessionModel(provider, modelId, { requireEnabled = true } = {}) {
    if (requireEnabled) {
      const appConfig = await readJson(this.appConfigPath, {
        toolMode: 'full',
        disabledProviders: [],
      })
      if ((appConfig.disabledProviders || []).includes(String(provider || ''))) {
        throw pisperError('unavailable', 'provider', 'disabled')
      }
    }
    // 内网模型的选择不依赖公网模型目录，后台结果供后续展示使用。
    void this.modelMetadata.ensure(modelId).catch(() => {})
    const model = this.getModelRuntime().getModel(String(provider || ''), String(modelId || ''))
    if (!model) throw pisperError('not_found', 'model')
    if (inferModelKind(model.id, model.pisperKind) !== 'chat')
      throw pisperError('invalid', 'model', 'not a chat model')
    return model
  }

  // 切换会话模型：校验运行状态/停用 Provider，切换后重对齐思考等级与系统提示。
  async setSessionModel(id, provider, modelId) {
    const value = await this.getSession(id)
    if (this.isSessionRunActive?.(id, value) ?? value.session.isStreaming) {
      throw pisperError('busy', 'session')
    }
    const model = await this.resolveSessionModel(provider, modelId)
    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    const defaultProvider = settings.defaultProvider
    const defaultModel = settings.defaultModel
    const defaultThinkingLevel = settings.defaultThinkingLevel
    try {
      await value.session.setModel(model)
      applyPisperSystemPrompt(value.session, model)
      reconcileSessionThinkingLevel(value.session)
    } finally {
      if (defaultProvider && defaultModel) {
        settingsManager.setDefaultModelAndProvider(defaultProvider, defaultModel)
      }
      if (defaultThinkingLevel) settingsManager.setDefaultThinkingLevel(defaultThinkingLevel)
    }
    value.modified = new Date().toISOString()
    this.invalidateProjection(id)
    const thinking = sessionThinkingState(value.session)
    return {
      id: value.session.sessionId,
      model: `${model.provider}/${model.id}`,
      provider: model.provider,
      modelId: model.id,
      thinkingLevel: thinking.thinkingLevel,
      availableThinkingLevels: thinking.availableLevels,
      thinkingStatus: thinking.status,
      thinkingMessage: thinking.message,
      contextUsage: this.contextUsage(value.session),
    }
  }

  async getSessionThinkingState(id) {
    const value = await this.getSession(id)
    return { id: value.session.sessionId, ...sessionThinkingState(value.session) }
  }

  async setSessionThinkingLevel(id, level) {
    const value = await this.getSession(id)
    if (this.isSessionRunActive?.(id, value) ?? value.session.isStreaming) {
      throw pisperError('busy', 'session')
    }
    const requested = String(level || '')
    const availableLevels = value.session.getAvailableThinkingLevels()
    if (!availableLevels.includes(requested)) {
      throw pisperError('unsupported', 'model', 'thinking level')
    }
    const settingsManager = this.getSettingsManager()
    const defaultThinkingLevel =
      settingsManager.getGlobalSettings().defaultThinkingLevel || 'medium'
    try {
      value.session.setThinkingLevel(requested)
    } finally {
      settingsManager.setDefaultThinkingLevel(defaultThinkingLevel)
    }
    value.modified = new Date().toISOString()
    this.invalidateProjection(id, { transcript: false, activity: true, usage: true })
    return { id: value.session.sessionId, ...sessionThinkingState(value.session) }
  }

  // 默认模型解析：从全局设置取默认 Provider/模型。
  resolveDefaultModel() {
    const settings = this.getSettingsManager()?.getGlobalSettings?.() || {}
    const provider = settings.defaultProvider
    const modelId = settings.defaultModel
    const modelRuntime = this.getModelRuntime()
    if (!provider || !modelId || !modelRuntime?.getModel) return null
    const model = modelRuntime.getModel(String(provider), String(modelId))
    return model && inferModelKind(model.id, model.pisperKind) === 'chat' ? model : null
  }

  // Provider 的默认对话模型（与 getConfig 视图一致）：已保存的内部默认优先
  //（须仍在模型目录中，且当前全局默认属于该 Provider 时才回退用全局默认模型），
  // 否则按 modelRank 选排名最高的对话模型。
  // 停用/删除当前默认 Provider 触发的自动切换必须走这里，
  // 否则 settings.defaultModel 会写成目录里的第一个模型，与配置页显示的内部默认错位。
  providerChatDefaultModel(providerId, { appConfig = {}, settings = {} } = {}) {
    const modelRuntime = this.getModelRuntime()
    const chatModels = (modelRuntime?.getModels?.(providerId) || [])
      .filter((model) => inferModelKind(model.id, model.pisperKind) === 'chat')
      .sort(
        (left, right) =>
          modelRank(providerId, right) - modelRank(providerId, left) ||
          String(left.name || left.id).localeCompare(String(right.name || right.id)),
      )
    const preferred =
      appConfig.providerDefaultModels?.[providerId] ||
      (settings.defaultProvider === providerId ? settings.defaultModel : '')
    if (preferred && chatModels.some((model) => model.id === preferred)) return preferred
    return chatModels[0]?.id || ''
  }

  // 发现外部 Provider 配置（CLI 登录/文件导入等），标注已导入/冲突状态。
  async getProviderDiscovery() {
    const modelRuntime = this.getModelRuntime()
    const [discovery, credentials, modelsJson, appConfig] = await Promise.all([
      this.providerDiscovery.discover(),
      readJson(this.authPath, {}),
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.appConfigPath, { providerImports: {} }),
    ])
    return {
      ...discovery,
      providers: discovery.providers.map((provider) => {
        const importedFingerprint = appConfig.providerImports?.[provider.id]?.fingerprint
        const imported =
          importedFingerprint === provider.fingerprint &&
          (provider.kind === 'authentication'
            ? Boolean(credentials[provider.providerId])
            : Boolean(modelsJson.providers?.[provider.providerId]))
        const conflict =
          provider.kind === 'authentication'
            ? Boolean(credentials[provider.providerId]) && !imported
            : Boolean(modelsJson.providers?.[provider.providerId]) && !imported
        return {
          ...provider,
          configured:
            Boolean(credentials[provider.providerId]) ||
            modelRuntime.hasConfiguredAuth(provider.providerId),
          imported,
          conflict,
        }
      }),
    }
  }

  // 自动接入仅补齐尚未导入且无冲突的本地 CLI 配置；绝不覆盖用户已有凭据。
  async importLocalProviders() {
    if (this.localImportPromise) return this.localImportPromise
    this.localImportPromise = this.withConfigurationWrite(async () => {
      let discovery = await this.getProviderDiscovery()
      const imported = []
      const skipped = []
      for (const candidate of discovery.providers) {
        if (candidate.imported || !candidate.importable) continue
        if (candidate.conflict || (!candidate.credentialPresent && !candidate.configured)) {
          skipped.push({
            id: candidate.id,
            source: candidate.source,
            reason: candidate.conflict ? 'conflict' : 'authentication_required',
          })
          continue
        }
        try {
          const result = await this.importDiscoveredProvider(candidate.id)
          imported.push({
            id: candidate.id,
            providerId: result.providerId,
            source: candidate.source,
          })
        } catch {
          // 文件可能在扫描后被 CLI 更新；失败仅暴露状态，不把原始凭据/解析内容带到浏览器。
          skipped.push({ id: candidate.id, source: candidate.source, reason: 'import_failed' })
        }
      }
      discovery = await this.getProviderDiscovery()
      return { imported, skipped, discovery, config: await this.getConfigFacade() }
    })
    try {
      return await this.localImportPromise
    } finally {
      this.localImportPromise = null
    }
  }

  // 导入发现的 Provider：官方 OAuth Provider 带自定义端点时拒绝导入（防凭据外发）。
  async importDiscoveredProvider(discoveryId) {
    const loaded = await this.providerDiscovery.loadConfiguration(String(discoveryId || '').trim())
    const [credentials, modelsJson, appConfig] = await Promise.all([
      readJson(this.authPath, {}),
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.appConfigPath, {
        toolMode: 'full',
        disabledProviders: [],
        providerImports: {},
      }),
    ])
    modelsJson.providers ||= {}
    const existingProvider = modelsJson.providers[loaded.providerId]
    if (
      loaded.kind === 'authentication' &&
      hasNonOfficialOAuthEndpoint(loaded.providerId, existingProvider)
    )
      throw pisperError(
        'forbidden',
        'login',
        'this official provider has a custom Base URL; use a separate provider ID for relays',
      )
    if (
      loaded.kind !== 'authentication' &&
      existingProvider &&
      JSON.stringify(existingProvider) !== JSON.stringify(loaded.providerConfig)
    )
      throw pisperError('exists', 'provider', 'model config; not overwritten', { status: 400 })
    if (
      loaded.credential &&
      credentials[loaded.providerId] &&
      JSON.stringify(credentials[loaded.providerId]) !== JSON.stringify(loaded.credential)
    )
      throw pisperError('exists', 'provider', 'credentials; not overwritten', { status: 400 })

    if (loaded.kind !== 'authentication') {
      // 导入的本地配置同样按协议归一化 Base URL（防 anthropic 端点 /v1/v1）。
      const providerConfig = { ...(loaded.providerConfig || {}) }
      if (providerConfig.baseUrl) {
        providerConfig.baseUrl = normalizeProtocolBaseUrl(
          providerConfig.baseUrl,
          providerConfig.api,
        )
      }
      modelsJson.providers[loaded.providerId] = providerConfig
      await writeJsonAtomic(this.modelsPath, modelsJson)
    }
    if (loaded.credential && !credentials[loaded.providerId]) {
      credentials[loaded.providerId] = loaded.credential
      await writeJsonAtomic(this.authPath, credentials, { mode: 0o600 })
    }

    const disabledProviders = new Set(appConfig.disabledProviders || [])
    disabledProviders.delete(loaded.providerId)
    const providerImports = { ...(appConfig.providerImports || {}) }
    providerImports[String(discoveryId)] = {
      providerId: loaded.providerId,
      fingerprint: loaded.fingerprint,
      source: loaded.source,
    }
    await writeJsonAtomic(this.appConfigPath, {
      ...appConfig,
      disabledProviders: [...disabledProviders],
      providerImports,
    })

    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    // 首次安装兜底：全局默认模型仍为空时，用刚导入的 Provider 补齐默认，
    // 否则新会话会回退到内置兜底模型（可能与账号权限不符，表现为 404）。
    await this.bootstrapDefaultModel(loaded.providerId, loaded.selectedModel)
    return {
      kind: loaded.kind,
      providerId: loaded.providerId,
      selectedModel: loaded.selectedModel,
      config: await this.getConfigFacade(),
      discovery: await this.getProviderDiscoveryFacade(),
    }
  }

  // 首次安装兜底：当前默认模型不可用时（出厂默认 openai 无鉴权/模型已不存在），
  // 把刚配置好的 Provider/模型设为默认；默认可用时不动，尊重用户显式选择。
  async bootstrapDefaultModel(providerId, preferredModelId = '') {
    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    const modelRuntime = this.getModelRuntime()
    const currentDefault =
      settings.defaultProvider && settings.defaultModel
        ? modelRuntime.getModel(settings.defaultProvider, settings.defaultModel)
        : null
    const currentUsable = Boolean(
      currentDefault &&
      inferModelKind(currentDefault.id, currentDefault.pisperKind) === 'chat' &&
      modelRuntime.hasConfiguredAuth(currentDefault.provider),
    )
    if (currentUsable) return false
    // 候选按 modelRank 降序（与配置视图/推荐逻辑一致），避免选到旧型号
    //（如 kimi-coding 注册顺序第一个是 k2p7，而账号可能只有 k3）。
    const chatModels = (modelRuntime.getModels(providerId) || [])
      .filter((model) => inferModelKind(model.id, model.pisperKind) === 'chat')
      .sort(
        (left, right) =>
          modelRank(providerId, right) - modelRank(providerId, left) ||
          left.id.localeCompare(right.id),
      )
    const modelId =
      chatModels.find((model) => model.id === preferredModelId)?.id || chatModels[0]?.id || ''
    if (!modelId) return false
    settingsManager.setDefaultModelAndProvider(providerId, modelId)
    await settingsManager.flush()
    return true
  }

  // 向已配对设备导出模型连接配置；该接口只允许通过已有设备令牌访问。
  // 凭据随配对链路传输，避免用户在手机上再次手工输入，但不进入普通配置视图。
  async exportProviderConfig() {
    const settings = this.getSettingsManager().getGlobalSettings()
    const [modelsJson, credentials, appConfig, keyrings] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
      readJson(this.appConfigPath, { toolMode: 'full', disabledProviders: [] }),
      this.providerKeyring.readAll(),
    ])
    return {
      version: 1,
      provider: settings.defaultProvider || '',
      model: settings.defaultModel || '',
      thinkingLevel: settings.defaultThinkingLevel || 'medium',
      toolMode: normalizeToolMode(appConfig.toolMode),
      disabledProviders: Array.isArray(appConfig.disabledProviders)
        ? appConfig.disabledProviders
        : [],
      providers:
        modelsJson.providers && typeof modelsJson.providers === 'object'
          ? modelsJson.providers
          : {},
      credentials: credentials && typeof credentials === 'object' ? credentials : {},
      // 仅经已配对设备令牌的加密传输导出，普通 /api/config 永不包含此字段。
      providerKeyrings: keyrings,
    }
  }

  // 合并桌面端配置到本机：桌面端覆盖同名 Provider，手机独有 Provider 保留。
  async importProviderConfig(input = {}) {
    if (input?.version !== 1 || !input.providers || typeof input.providers !== 'object') {
      throw pisperError('invalid', 'config', 'desktop model config')
    }
    const [modelsJson, credentials, appConfig] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
      readJson(this.appConfigPath, { toolMode: 'full', disabledProviders: [] }),
    ])
    modelsJson.providers = { ...(modelsJson.providers || {}), ...input.providers }
    if (input.credentials && typeof input.credentials === 'object') {
      Object.assign(credentials, input.credentials)
    }
    await writeJsonAtomic(this.modelsPath, modelsJson)
    await this.writeAuth(credentials)
    if (input.providerKeyrings && typeof input.providerKeyrings === 'object') {
      // 桌面配置仅覆盖同名 Provider，手机独有连接的额外 Key 必须保留。
      await this.providerKeyring.mergeSelected(input.providerKeyrings, Object.keys(input.providers))
    }
    const nextAppConfig = {
      ...appConfig,
      toolMode:
        typeof input.toolMode === 'string'
          ? normalizeToolMode(input.toolMode)
          : normalizeToolMode(appConfig.toolMode),
      ...(Array.isArray(input.disabledProviders)
        ? { disabledProviders: input.disabledProviders }
        : {}),
    }
    await writeJsonAtomic(this.appConfigPath, nextAppConfig)
    const provider = String(input.provider || '').trim()
    const model = String(input.model || '').trim()
    const settingsManager = this.getSettingsManager()
    if (provider && model) settingsManager.setDefaultModelAndProvider(provider, model)
    if (typeof input.thinkingLevel === 'string' && input.thinkingLevel.trim()) {
      settingsManager.setDefaultThinkingLevel(input.thinkingLevel)
    }
    await settingsManager.flush()
    const settingsErrors = settingsManager.drainErrors()
    if (settingsErrors.length) throw settingsErrors[0].error
    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    return { imported: Object.keys(input.providers), config: await this.getConfigFacade() }
  }

  // 完整配置视图：Provider 列表（含默认选中项）、工具模式、API Key 是否已配置。
  async getConfig() {
    const settings = this.getSettingsManager().getGlobalSettings()
    const modelRuntime = this.getModelRuntime()
    const appConfig = await readJson(this.appConfigPath, { toolMode: 'full' })
    const modelsJson = await readJson(this.modelsPath, { providers: {} })
    const credentials = await readJson(this.authPath, {})
    const runtimeProviders = modelRuntime.getProviders()
    const providerIds = [
      ...new Set([...KNOWN_PROVIDERS, ...Object.keys(modelsJson.providers || {})]),
    ]
    const disabledProviders = new Set(appConfig.disabledProviders || [])
    const keySummaries = Object.fromEntries(
      await Promise.all(
        providerIds.map(async (id) => [
          id,
          (await this.providerKeyRecords(id, credentials, modelsJson.providers?.[id])).map(
            ({ id: keyId, key }) => ({
              id: keyId,
              hint: key.length <= 8 ? '********' : `${key.slice(0, 3)}...${key.slice(-4)}`,
            }),
          ),
        ]),
      ),
    )
    const providers = providerIds
      .map((id) => {
        const runtimeProvider = runtimeProviders.find((item) => item.id === id)
        const overlay = modelsJson.providers?.[id] || {}
        const overlayModels = Array.isArray(overlay.models) ? overlay.models : []
        // 内置 Provider 均为对话型：只有被显式标记为 visual 才按视觉连接展示，
        // 避免覆盖配置中遗留的视觉模型（如手动挂到 openai 下的 sora-2）把内置
        // 对话 Provider 推断成视觉供应商，混进「视觉连接」列表。
        const explicitType = appConfig.providerTypes?.[id]
        const type =
          explicitType || (KNOWN_PROVIDERS.includes(id) ? 'chat' : inferredProviderType(overlay))
        const models = modelRuntime
          .getModels(id)
          .map((model) => {
            const definition = overlayModels.find((item) => item.id === model.id)
            const resolvedKind = inferModelKind(model.id, definition?.kind || model.pisperKind)
            return {
              id: model.id,
              name: model.name || model.id,
              kind: resolvedKind,
              capabilities: modelCapabilities({ kind: resolvedKind, ...definition }),
              input: model.input || ['text'],
              maxTokens: model.maxTokens || null,
              reasoning: Boolean(model.reasoning),
              // 回显有效思考等级，供模型编辑弹窗预填（与 Composer 下拉一致）。
              thinkingLevels: resolvedKind === 'chat' ? availableThinkingLevelsForModel(model) : [],
              contextWindow: model.contextWindow || null,
              // 窗口从哪来：configured / provider / metadata / builtin / estimated（只是默认估算）。
              contextWindowSource: model.pisperContextWindowSource || null,
              baseUrl: model.baseUrl || '',
              baseUrlOverride: definition?.baseUrl || '',
            }
          })
          .filter((model) => {
            if (type === 'visual') return model.kind !== 'chat'
            return true
          })
          .sort(
            (left, right) =>
              modelRank(id, right) - modelRank(id, left) || left.name.localeCompare(right.name),
          )
        const chatModels = models.filter((model) => model.kind === 'chat')
        const preferredModel =
          appConfig.providerDefaultModels?.[id] ||
          (settings.defaultProvider === id ? settings.defaultModel : '')
        const defaultModel = chatModels.some((model) => model.id === preferredModel)
          ? preferredModel
          : chatModels[0]?.id || ''
        return {
          id,
          name: overlay.name || PROVIDER_LABELS[id] || runtimeProvider?.name || id,
          type,
          configured: Boolean(credentials[id]) || modelRuntime.hasConfiguredAuth(id),
          enabled: !disabledProviders.has(id),
          custom: !KNOWN_PROVIDERS.includes(id),
          api: overlay.api || modelRuntime.getModels(id)[0]?.api || 'openai-responses',
          baseUrl: overlay.baseUrl || PROVIDER_DEFAULT_BASE_URLS[id] || '',
          organization: overlay.headers?.['OpenAI-Organization'] || '',
          apiKeys: keySummaries[id] || [],
          defaultModel,
          models,
        }
      })
      // 删除最后一个模型后仍保留连接，用户可以继续添加模型或编辑凭据。
      .filter(
        (provider) =>
          provider.models.length > 0 ||
          KNOWN_PROVIDERS.includes(provider.id) ||
          Object.hasOwn(modelsJson.providers || {}, provider.id),
      )

    const hasChatModel = (provider) =>
      provider.type !== 'visual' && provider.models.some((model) => model.kind === 'chat')
    const selectedProviderEntry =
      providers.find(
        (item) =>
          item.id === settings.defaultProvider &&
          item.enabled &&
          item.configured &&
          hasChatModel(item),
      ) ||
      providers.find((item) => item.enabled && item.configured && hasChatModel(item)) ||
      providers.find((item) => item.enabled && hasChatModel(item)) ||
      providers[0]
    const selectedProvider = selectedProviderEntry?.id || 'openai'
    const selectedModel = selectedProviderEntry?.defaultModel || ''
    return {
      provider: selectedProvider,
      model: selectedModel,
      defaultProvider: settings.defaultProvider || '',
      defaultModel: settings.defaultModel || '',
      thinkingLevel: settings.defaultThinkingLevel || 'medium',
      toolMode: normalizeToolMode(appConfig.toolMode),
      fallbackModels: normalizeFallbackModels(appConfig.fallbackModels),
      subagentModelTiers: normalizeSubagentModelTiers(appConfig.subagentModelTiers),
      auxiliaryModel: normalizeAuxiliaryModelRef(appConfig.auxiliaryModel),
      providers,
      apiKeyConfigured: Boolean(credentials[selectedProvider]),
    }
  }

  // 备用模型设置：按顺序保存 "provider/modelId"，保存前逐个确认是已启用的对话模型。
  async setFallbackModels(input) {
    const requested = Array.isArray(input?.models) ? input.models : null
    if (!requested) throw pisperError('invalid', 'model', 'fallback model list')
    if (requested.length > MAX_FALLBACK_MODELS)
      throw pisperError('limit', 'model', `max ${MAX_FALLBACK_MODELS} fallback models`)
    const models = normalizeFallbackModels(requested)
    if (models.length !== requested.length)
      throw pisperError('invalid', 'model', 'fallback models must be unique and non-empty')
    for (const ref of models) {
      const slash = ref.indexOf('/')
      await this.resolveSessionModel(ref.slice(0, slash), ref.slice(slash + 1))
    }
    const appConfig = await readJson(this.appConfigPath, {})
    await writeJsonAtomic(this.appConfigPath, { ...appConfig, fallbackModels: models })
    return this.getConfig()
  }

  // 子代理模型档位：fast / standard / strong 各映射一个 "provider/modelId"，空值表示该档位跟随父会话。
  async setSubagentModelTiers(input) {
    const requested = input?.tiers
    if (!requested || typeof requested !== 'object' || Array.isArray(requested))
      throw pisperError('invalid', 'model', 'subagent model tiers')
    const unknown = Object.keys(requested).filter((key) => !SUBAGENT_MODEL_TIERS.includes(key))
    if (unknown.length)
      throw pisperError('invalid', 'model', `unknown subagent tiers: ${unknown.join(', ')}`)
    const tiers = normalizeSubagentModelTiers(requested)
    for (const tier of SUBAGENT_MODEL_TIERS) {
      if (requested[tier] && !tiers[tier])
        throw pisperError('invalid', 'model', 'use provider/modelId')
      if (!tiers[tier]) continue
      const slash = tiers[tier].indexOf('/')
      await this.resolveSessionModel(tiers[tier].slice(0, slash), tiers[tier].slice(slash + 1))
    }
    const appConfig = await readJson(this.appConfigPath, {})
    await writeJsonAtomic(this.appConfigPath, { ...appConfig, subagentModelTiers: tiers })
    return this.getConfig()
  }

  // 辅助模型：一个 "provider/modelId"，空字符串表示不设置（后台杂活跟随各自原来的模型）。
  async setAuxiliaryModel(input) {
    const requested = input?.model
    if (typeof requested !== 'string') throw pisperError('invalid', 'model', 'auxiliary model')
    const ref = normalizeAuxiliaryModelRef(requested)
    if (requested.trim() && !ref) throw pisperError('invalid', 'model', 'use provider/modelId')
    if (ref) {
      const slash = ref.indexOf('/')
      await this.resolveSessionModel(ref.slice(0, slash), ref.slice(slash + 1))
    }
    const appConfig = await readJson(this.appConfigPath, {})
    await writeJsonAtomic(this.appConfigPath, { ...appConfig, auxiliaryModel: ref })
    return this.getConfig()
  }

  // 运行时取辅助模型：设置之后被停用、删除、改成非对话模型或缺少认证时返回 null，调用方退回原来的模型。
  async resolveAuxiliaryModel() {
    const appConfig = await readJson(this.appConfigPath, { disabledProviders: [] })
    const ref = normalizeAuxiliaryModelRef(appConfig.auxiliaryModel)
    if (!ref) return null
    const slash = ref.indexOf('/')
    const provider = ref.slice(0, slash)
    if ((appConfig.disabledProviders || []).includes(provider)) return null
    const modelRuntime = this.getModelRuntime()
    const model = modelRuntime?.getModel?.(provider, ref.slice(slash + 1))
    if (!model || inferModelKind(model.id, model.pisperKind) !== 'chat') return null
    if (modelRuntime.hasConfiguredAuth && !modelRuntime.hasConfiguredAuth(model.provider))
      return null
    return model
  }

  // 按定义挑子代理模型：具体模型 → 档位映射 → 父会话模型（model 为 null）。
  // 每一步用不了都记下原因代码，交给工具结果和界面说明为什么没用上定义里的模型。
  async resolveSubagentModel({ modelRef = '', tier = '' } = {}) {
    const appConfig = await readJson(this.appConfigPath, { disabledProviders: [] })
    const disabled = new Set(appConfig.disabledProviders || [])
    const modelRuntime = this.getModelRuntime()
    const usable = (ref) => {
      const slash = ref.indexOf('/')
      const provider = ref.slice(0, slash)
      if (disabled.has(provider)) return null
      const model = modelRuntime.getModel(provider, ref.slice(slash + 1))
      if (!model || inferModelKind(model.id, model.pisperKind) !== 'chat') return null
      if (modelRuntime.hasConfiguredAuth && !modelRuntime.hasConfiguredAuth(model.provider))
        return null
      return model
    }
    const fallbackReasons = []
    if (modelRef) {
      const model = usable(modelRef)
      if (model) return { model, source: 'definition', fallbackReasons }
      fallbackReasons.push('model-unavailable')
    }
    if (tier) {
      const ref = normalizeSubagentModelTiers(appConfig.subagentModelTiers)[tier]
      const model = ref ? usable(ref) : null
      if (model) return { model, source: 'tier', fallbackReasons }
      fallbackReasons.push(ref ? 'tier-unavailable' : 'tier-unset')
    }
    return { model: null, source: 'parent', fallbackReasons }
  }

  // 现在能用的对话模型（provider/model）：Bot 派活时按活挑选。停用的服务商、非对话模型不列。
  async availableChatModelRefs() {
    const appConfig = await readJson(this.appConfigPath, { disabledProviders: [] })
    const disabled = new Set(appConfig.disabledProviders || [])
    const models = this.getModelRuntime().getAvailableSnapshot?.() || []
    return [
      ...new Set(
        models
          .filter(
            (model) =>
              !disabled.has(model.provider) &&
              inferModelKind(model.id, model.pisperKind) === 'chat',
          )
          .map((model) => `${model.provider}/${model.id}`),
      ),
    ].slice(0, 40)
  }

  // 运行时的备用候选：设置之后被停用、删除或改成非对话的模型直接跳过，不在运行中报错。
  async resolveFallbackModels() {
    const appConfig = await readJson(this.appConfigPath, { disabledProviders: [] })
    const disabled = new Set(appConfig.disabledProviders || [])
    const modelRuntime = this.getModelRuntime()
    return normalizeFallbackModels(appConfig.fallbackModels).flatMap((ref) => {
      const slash = ref.indexOf('/')
      const provider = ref.slice(0, slash)
      if (disabled.has(provider)) return []
      const model = modelRuntime.getModel(provider, ref.slice(slash + 1))
      return model && inferModelKind(model.id, model.pisperKind) === 'chat' ? [model] : []
    })
  }

  // 运行中切到备用模型：与手动切换同样保护全局默认模型和思考等级不被会话切换改写。
  async switchSessionModelForFallback(session, model) {
    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    const { defaultProvider, defaultModel, defaultThinkingLevel } = settings
    try {
      await session.setModel(model)
      applyPisperSystemPrompt(session, model)
      reconcileSessionThinkingLevel(session)
    } finally {
      if (defaultProvider && defaultModel) {
        settingsManager.setDefaultModelAndProvider(defaultProvider, defaultModel)
      }
      if (defaultThinkingLevel) settingsManager.setDefaultThinkingLevel(defaultThinkingLevel)
    }
  }

  // 保存配置：连接信息/模型定义/默认模型/工具模式一次性写入三个配置文件。
  async saveConfig(input, toolsFromConfig, toolPresets) {
    const provider = String(input.provider || '').trim()
    const model = String(input.model || '').trim()
    if (!provider) throw pisperError('invalid', 'provider', 'provider is required')
    if (
      model &&
      input.setAsDefault === false &&
      Object.keys(input).every((key) => ['provider', 'model', 'setAsDefault'].includes(key))
    ) {
      const config = await this.getConfigFacade()
      const target = config.providers.find((entry) => entry.id === provider)
      if (!target || !target.models.some((entry) => entry.id === model && entry.kind === 'chat'))
        throw pisperError('invalid', 'model', 'not from this provider')
      const appConfig = await readJson(this.appConfigPath, {})
      await writeJsonAtomic(this.appConfigPath, {
        ...appConfig,
        providerDefaultModels: { ...appConfig.providerDefaultModels, [provider]: model },
      })
      const settingsManager = this.getSettingsManager()
      if (settingsManager.getGlobalSettings().defaultProvider === provider) {
        settingsManager.setDefaultModelAndProvider(provider, model)
        await settingsManager.flush()
        const errors = settingsManager.drainErrors()
        if (errors.length) throw errors[0].error
      }
      return this.getConfigFacade()
    }
    if (input.setAsDefault === true && !model) {
      const config = await this.getConfigFacade()
      const target = config.providers.find((entry) => entry.id === provider)
      if (!target?.configured || !target.enabled || target.type !== 'chat' || !target.defaultModel)
        throw pisperError(
          'invalid',
          'provider',
          'pick a configured, enabled provider with a default chat model',
        )
      const settingsManager = this.getSettingsManager()
      settingsManager.setDefaultModelAndProvider(provider, target.defaultModel)
      await settingsManager.flush()
      const errors = settingsManager.drainErrors()
      if (errors.length) throw errors[0].error
      return this.getConfigFacade()
    }
    if (this.providerState.refreshPromise) {
      await this.providerState.refreshPromise.catch(() => {})
    }
    const currentAppConfig = await readJson(this.appConfigPath, {
      toolMode: 'full',
      disabledProviders: [],
    })
    const existingOverlay = await readJson(this.modelsPath, { providers: {} })
    const providerType =
      input.providerType === 'visual' || input.providerType === 'chat'
        ? input.providerType
        : currentAppConfig.providerTypes?.[provider] ||
          inferredProviderType(existingOverlay.providers?.[provider] || {})
    const disabledProviders = new Set(currentAppConfig.disabledProviders || [])
    if (input.enabled === true) disabledProviders.delete(provider)
    if (disabledProviders.has(provider) && input.setAsDefault !== false) {
      throw pisperError('unavailable', 'provider', 'enable it before making it the default')
    }

    const providerOverlay = { ...(existingOverlay.providers?.[provider] || {}) }
    const providerName = String(input.providerName || '').trim()
    if (providerName) providerOverlay.name = providerName
    const requestedApi = PROVIDER_API_IDS.has(input.api) ? input.api : ''
    const effectiveApi = requestedApi || String(providerOverlay.api || '')
    // 持久化前按协议归一化 Base URL：anthropic-messages 剥掉尾部 /v1（防 /v1/v1）。
    const baseUrl = normalizeProtocolBaseUrl(input.baseUrl, effectiveApi)
    const modelBaseUrl = normalizeProtocolBaseUrl(input.modelBaseUrl, effectiveApi)
    const organization = String(input.organization || '').trim()
    if (!baseUrl && !PROVIDER_DEFAULT_BASE_URLS[provider]) {
      throw pisperError('invalid', 'provider', 'Base URL is required')
    }
    if (providerType !== 'visual' && !model) {
      throw pisperError('invalid', 'model', 'pick a chat model')
    }
    if (model) {
      const modelKind = inferModelKind(model, input.modelKind)
      if (providerType === 'visual' && modelKind !== 'image' && modelKind !== 'video') {
        throw pisperError('invalid', 'model', 'visual providers take image or video models only')
      }
      if (providerType === 'chat' && modelKind !== 'chat') {
        throw pisperError('invalid', 'model', 'chat providers take chat models only')
      }
    }

    const modelRuntime = this.getModelRuntime()
    const credentials = await readJson(this.authPath, {})
    let apiKeyUpdated = false
    const apiKeys = inputApiKeys(input)
    if (input.clearApiKey) {
      delete credentials[provider]
      await this.providerKeyring.remove(provider)
      apiKeyUpdated = true
    } else if (Array.isArray(input.apiKeys) && apiKeys.length) {
      const records = await this.providerKeyring.replace(provider, apiKeys)
      credentials[provider] = { type: 'api_key', key: records[0].key }
      apiKeyUpdated = true
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      const records = await this.providerKeyring.replace(provider, [input.apiKey])
      credentials[provider] = { type: 'api_key', key: records[0].key }
      apiKeyUpdated = true
    }
    const oauthOverlay = { ...providerOverlay }
    if (baseUrl) oauthOverlay.baseUrl = baseUrl
    else if (!oauthOverlay.baseUrl)
      oauthOverlay.baseUrl = PROVIDER_DEFAULT_BASE_URLS[provider] || ''
    if (modelBaseUrl)
      oauthOverlay.models = [
        ...(Array.isArray(oauthOverlay.models) ? oauthOverlay.models : []),
        { baseUrl: modelBaseUrl },
      ]
    if (isOAuthCredential(credentials[provider]) && !credentialSecret(credentials[provider])) {
      if (hasNonOfficialOAuthEndpoint(provider, oauthOverlay))
        throw pisperError('forbidden', 'login', OFFICIAL_OAUTH_ONLY)
    }
    const hasAuthentication =
      Boolean(configuredProviderSecret(credentials[provider], providerOverlay)) ||
      modelRuntime.hasConfiguredAuth(provider)
    if (!hasAuthentication) {
      throw pisperError('invalid', 'api_key', 'enter an API key or load provider credentials')
    }
    if (apiKeyUpdated) await this.writeAuth(credentials)

    const modelsJson = existingOverlay
    modelsJson.providers ||= {}
    if (requestedApi) {
      providerOverlay.api = requestedApi
      if (Array.isArray(providerOverlay.models)) {
        providerOverlay.models = providerOverlay.models.map((item) => ({
          ...item,
          api: requestedApi,
        }))
      }
    }
    const runtimeModel = model ? modelRuntime.getModel(provider, model) : null
    if (model && !runtimeModel) {
      // 旧版配置接口也允许手动添加模型，与新版批量添加共用“显式恢复”语义。
      if (Array.isArray(providerOverlay.excludedModels)) {
        providerOverlay.excludedModels = providerOverlay.excludedModels.filter((id) => id !== model)
      }
      providerOverlay.name ||= String(input.providerName || provider)
      providerOverlay.api ||= String(input.api || 'openai-responses')
      providerOverlay.models = Array.isArray(providerOverlay.models)
        ? [...providerOverlay.models]
        : []
      if (!providerOverlay.models.some((item) => item.id === model)) {
        const newModel = {
          id: model,
          name: String(input.modelName || model),
          api: String(input.api || 'openai-responses'),
          kind: inferModelKind(model, input.modelKind),
          reasoning: input.reasoning !== false,
          input: ['text', 'image'],
          contextWindow: Number(input.contextWindow) || 200_000,
          contextWindowConfigured: Number(input.contextWindow) > 0,
          maxTokens: Number(input.maxTokens) || 128_000,
        }
        // 思考等级：仅对话模型、且用户显式给出勾选列表时才落盘，避免臆造。
        if (newModel.kind === 'chat' && Array.isArray(input.thinkingLevels)) {
          newModel.thinkingLevelMap = thinkingLevelMapFromSelection(input.thinkingLevels)
        }
        providerOverlay.models.push(newModel)
      }
    }
    const modelDefinitions = Array.isArray(providerOverlay.models)
      ? [...providerOverlay.models]
      : []
    const definitionIndex = model ? modelDefinitions.findIndex((item) => item.id === model) : -1
    if (model && (modelBaseUrl || definitionIndex >= 0)) {
      const definition =
        definitionIndex >= 0
          ? { ...modelDefinitions[definitionIndex] }
          : {
              id: model,
              name: runtimeModel?.name || String(input.modelName || model),
              api:
                requestedApi ||
                runtimeModel?.api ||
                String(input.api || providerOverlay.api || 'openai-responses'),
              kind: inferModelKind(model, input.modelKind),
              reasoning: runtimeModel?.reasoning ?? input.reasoning !== false,
              input: runtimeModel?.input || ['text', 'image'],
              contextWindow: runtimeModel?.contextWindow || Number(input.contextWindow) || 200_000,
              contextWindowConfigured: !runtimeModel && Number(input.contextWindow) > 0,
              maxTokens: runtimeModel?.maxTokens || Number(input.maxTokens) || 128_000,
            }
      if (modelBaseUrl) definition.baseUrl = modelBaseUrl
      else delete definition.baseUrl
      definition.kind = inferModelKind(model, input.modelKind || definition.kind)
      // 思考等级：用户显式选择时覆盖，未提供时保留已有映射（不臆造、不清空）。
      if (definition.kind === 'chat' && Array.isArray(input.thinkingLevels)) {
        definition.thinkingLevelMap = thinkingLevelMapFromSelection(input.thinkingLevels)
      }
      if (definitionIndex >= 0) modelDefinitions[definitionIndex] = definition
      else modelDefinitions.push(definition)
      providerOverlay.models = modelDefinitions
    }
    if (baseUrl) providerOverlay.baseUrl = baseUrl
    else delete providerOverlay.baseUrl
    if (organization) {
      providerOverlay.headers = {
        ...(providerOverlay.headers || {}),
        'OpenAI-Organization': organization,
      }
    } else if (providerOverlay.headers) {
      delete providerOverlay.headers['OpenAI-Organization']
      if (Object.keys(providerOverlay.headers).length === 0) delete providerOverlay.headers
    }
    if (Object.keys(providerOverlay).length) modelsJson.providers[provider] = providerOverlay
    else delete modelsJson.providers[provider]
    await writeJsonAtomic(this.modelsPath, modelsJson)

    const settingsManager = this.getSettingsManager()
    const setAsDefault = input.setAsDefault !== false
    const defaultUpdated =
      (setAsDefault || settingsManager.getGlobalSettings().defaultProvider === provider) &&
      providerType !== 'visual' &&
      Boolean(model)
    if (defaultUpdated) settingsManager.setDefaultModelAndProvider(provider, model)
    settingsManager.setDefaultThinkingLevel(input.thinkingLevel || 'medium')
    await settingsManager.flush()
    const errors = settingsManager.drainErrors()
    if (errors.length) throw errors[0].error

    const requestedToolMode = normalizeToolMode(input.toolMode)
    await writeJsonAtomic(this.appConfigPath, {
      ...currentAppConfig,
      toolMode: requestedToolMode,
      enabledTools:
        requestedToolMode === 'custom'
          ? toolsFromConfig(currentAppConfig)
          : toolPresets[requestedToolMode],
      disabledProviders: [...disabledProviders],
      providerTypes: {
        ...(currentAppConfig.providerTypes || {}),
        [provider]: providerType,
      },
      providerDefaultModels:
        providerType === 'visual' || !model
          ? { ...(currentAppConfig.providerDefaultModels || {}) }
          : { ...(currentAppConfig.providerDefaultModels || {}), [provider]: model },
    })
    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    return { ...(await this.getConfigFacade()), apiKeyUpdated, defaultUpdated }
  }

  // 设置 Provider 连接（API 协议 + Base URL + 可选密钥）。
  async setProviderConnection(id, input = {}) {
    const provider = String(id || '').trim()
    const api = String(input.api || '').trim()
    const baseUrl = normalizeProtocolBaseUrl(input.baseUrl, api)
    const apiKeys = inputApiKeys(input)
    const apiKey = apiKeys[0] || ''
    if (!provider) throw pisperError('invalid', 'provider', 'provider is required')
    if (!PROVIDER_API_IDS.has(api)) throw pisperError('unsupported', 'provider', 'API protocol')
    if (!baseUrl) throw pisperError('invalid', 'provider', 'Base URL is required')
    if (baseUrl.length > 4_096) throw pisperError('invalid', 'provider', 'Base URL is too long')
    try {
      const parsed = new URL(baseUrl)
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.hash
      ) {
        throw new Error()
      }
    } catch {
      throw pisperError('invalid', 'url', 'Base URL must be http or https')
    }
    if (apiKeys.some((key) => key.length > 16_384))
      throw pisperError('too_large', 'api_key', undefined, { status: 400 })

    const config = await this.getConfigFacade()
    if (!config.providers.some((item) => item.id === provider)) {
      throw pisperError('not_found', 'provider', undefined, { status: 400 })
    }

    const [modelsJson, credentials] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
    ])
    const existingOverlay = modelsJson.providers?.[provider] || {}
    if (
      isOAuthCredential(credentials[provider]) &&
      !apiKey &&
      hasNonOfficialOAuthEndpoint(provider, { ...existingOverlay, baseUrl })
    )
      throw pisperError('forbidden', 'login', OFFICIAL_OAUTH_ONLY)
    modelsJson.providers ||= {}
    const providerOverlay = { ...existingOverlay, api }
    if (Object.hasOwn(input, 'name')) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name || name.length > 240) throw pisperError('invalid', 'provider', 'name')
      providerOverlay.name = name
    }
    if (Array.isArray(providerOverlay.models)) {
      providerOverlay.models = providerOverlay.models.map((model) => ({ ...model, api }))
    }
    const officialBaseUrl = PROVIDER_DEFAULT_BASE_URLS[provider]
    if (officialBaseUrl && sameBaseUrl(baseUrl, officialBaseUrl)) {
      delete providerOverlay.baseUrl
    } else {
      providerOverlay.baseUrl = baseUrl
    }
    modelsJson.providers[provider] = providerOverlay
    await writeJsonAtomic(this.modelsPath, modelsJson)

    let apiKeyUpdated = false
    if (apiKeys.length) {
      const credentials = await readJson(this.authPath, {})
      const records = await this.providerKeyring.replace(provider, apiKeys)
      credentials[provider] = { type: 'api_key', key: records[0].key }
      await this.writeAuth(credentials)
      apiKeyUpdated = true
    }

    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    return {
      ...(await this.getConfigFacade()),
      connectionUpdated: true,
      apiKeyUpdated,
      updatedProviderId: provider,
    }
  }

  // 仅更新 API Key。
  async setProviderApiKey(id, input = {}) {
    const provider = String(id || '').trim()
    const apiKeys = inputApiKeys(input)
    if (!provider) throw pisperError('invalid', 'provider', 'provider is required')
    if (!apiKeys.length) throw pisperError('invalid', 'api_key', 'API key is required')

    const config = await this.getConfigFacade()
    if (!config.providers.some((item) => item.id === provider)) {
      throw pisperError('not_found', 'provider', undefined, { status: 400 })
    }
    const credentials = await readJson(this.authPath, {})
    const records = await this.providerKeyring.replace(provider, apiKeys)
    credentials[provider] = { type: 'api_key', key: records[0].key }
    await this.writeAuth(credentials)
    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    return {
      ...(await this.getConfigFacade()),
      apiKeyUpdated: true,
      updatedProviderId: provider,
    }
  }

  // 启用/停用 Provider：停用默认 Provider 时自动切换到其他已配置的 chat Provider。
  async setProviderEnabled(id, enabled) {
    const provider = String(id || '').trim()
    const modelRuntime = this.getModelRuntime()
    if (
      !modelRuntime.getProviders().some((item) => item.id === provider) &&
      !KNOWN_PROVIDERS.includes(provider)
    )
      throw pisperError('not_found', 'provider', undefined, { status: 400 })
    const appConfig = await readJson(this.appConfigPath, {
      toolMode: 'full',
      disabledProviders: [],
    })
    const disabled = new Set(appConfig.disabledProviders || [])
    if (enabled) disabled.delete(provider)
    else disabled.add(provider)

    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    if (!enabled && settings.defaultProvider === provider) {
      const credentials = await readJson(this.authPath, {})
      const providerTypes = appConfig.providerTypes || {}
      const modelsJson = await readJson(this.modelsPath, { providers: {} })
      const alternative = modelRuntime.getProviders().find((item) => {
        const type =
          providerTypes[item.id] || inferredProviderType(modelsJson.providers?.[item.id] || {})
        return (
          item.id !== provider &&
          type !== 'visual' &&
          !disabled.has(item.id) &&
          credentials[item.id] &&
          modelRuntime
            .getModels(item.id)
            .some((model) => inferModelKind(model.id, model.pisperKind) === 'chat')
        )
      })
      if (!alternative)
        throw pisperError('invalid', 'provider', 'keep at least one configured, enabled provider')
      const alternativeModel = this.providerChatDefaultModel(alternative.id, {
        appConfig,
        settings,
      })
      settingsManager.setDefaultModelAndProvider(alternative.id, alternativeModel)
      await settingsManager.flush()
    }
    await writeJsonAtomic(this.appConfigPath, {
      ...appConfig,
      disabledProviders: [...disabled],
    })
    // 启停不重建模型运行时，可用模型的过滤直接读这份名单。
    this.disabledProviderIds = disabled
    this.invalidateSessionRuntimes()
    return this.getConfigFacade()
  }

  async cloneProvider(sourceId, input = {}) {
    const config = await this.getConfigFacade()
    const source = config.providers.find((entry) => entry.id === sourceId)
    if (!source) throw pisperError('not_found', 'provider', undefined, { status: 400 })
    const [modelsJson, credentials] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
    ])
    const overlay = modelsJson.providers?.[sourceId] || {}
    const suppliedKeys = inputApiKeys(input)
    const apiKey = suppliedKeys[0] || configuredProviderSecret(credentials[sourceId], overlay)
    if (!apiKey)
      throw pisperError('invalid', 'api_key', 'nothing to copy; enter an API key for the clone')
    const models = this.getModelRuntime()
      .getModels(sourceId)
      .map((model) => ({
        id: model.id,
        name: model.name,
        api: model.api,
        kind: inferModelKind(model.id, model.pisperKind),
        reasoning: model.reasoning,
        input: model.input,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        ...(overlay.models?.find((entry) => entry.id === model.id) || {}),
      }))
    const model = source.defaultModel || models[0]?.id
    return this.createProvider(
      {
        ...input,
        id: input.id || `${sourceId.slice(0, 40)}-copy-${randomUUID().slice(0, 8)}`,
        name: String(input.name || `${source.name} (copy)`),
        api: input.api || source.api,
        baseUrl: input.baseUrl || source.baseUrl,
        organization: input.organization ?? source.organization,
        providerType: source.type,
        model: input.model || model,
        modelKind: models.find((entry) => entry.id === (input.model || model))?.kind,
        apiKey,
        apiKeys: undefined,
        enabled: source.enabled,
      },
      { models, overlay, skipBootstrap: true },
    )
  }

  // 新建自定义 Provider（含初始模型与密钥）。
  async createProvider(input, clone = null) {
    const task = this.providerCreationQueue.then(async () => {
      const id = providerProfileId(input.id || input.name)
      if (
        this.getModelRuntime()
          .getProviders()
          .some((entry) => entry.id === id) ||
        KNOWN_PROVIDERS.includes(id)
      )
        throw pisperError('exists', 'provider', 'use a different provider ID', { status: 400 })
      try {
        return await this.createProviderRecord(input, clone)
      } catch (error) {
        if (clone) {
          // 只清理本次新建 ID，保留其他连接在此期间的修改。
          const models = await readJson(this.modelsPath, { providers: {} })
          delete models.providers?.[id]
          await writeJsonAtomic(this.modelsPath, models)
          const credentials = await readJson(this.authPath, {})
          delete credentials[id]
          await this.writeAuth(credentials)
          await this.providerKeyring.remove(id)
          await this.providerModelCatalog.remove(id)
          const appConfig = await readJson(this.appConfigPath, {})
          delete appConfig.providerTypes?.[id]
          delete appConfig.providerDefaultModels?.[id]
          if (Array.isArray(appConfig.disabledProviders))
            appConfig.disabledProviders = appConfig.disabledProviders.filter(
              (value) => value !== id,
            )
          await writeJsonAtomic(this.appConfigPath, appConfig)
          await this.reloadModelRuntime()
        }
        throw error
      }
    })
    this.providerCreationQueue = task.catch(() => {})
    return task
  }

  async createProviderRecord(input, clone = null) {
    const id = providerProfileId(input.id || input.name)
    const name = String(input.name || '').trim()
    const api = String(input.api || 'openai-responses').trim()
    const baseUrl = normalizeProtocolBaseUrl(input.baseUrl, api)
    const modelId = String(input.model || '').trim()
    const initialApiKeys = inputApiKeys(input)
    if (initialApiKeys.some((key) => key.length > 16_384))
      throw pisperError('too_large', 'api_key', undefined, { status: 400 })
    const providerType =
      input.providerType === 'visual' || inferModelKind(modelId, input.modelKind) !== 'chat'
        ? 'visual'
        : 'chat'
    if (!id || !name || !baseUrl || !modelId) {
      throw pisperError(
        'invalid',
        'provider',
        'name, provider ID, Base URL and initial model are required',
      )
    }
    if (providerType === 'visual' && inferModelKind(modelId, input.modelKind) === 'chat') {
      throw pisperError('invalid', 'model', 'visual providers take image or video models only')
    }
    const modelRuntime = this.getModelRuntime()
    if (modelRuntime.getProviders().some((item) => item.id === id) || KNOWN_PROVIDERS.includes(id))
      throw pisperError('exists', 'provider', 'use a different provider ID', { status: 400 })

    const modelsJson = await readJson(this.modelsPath, { providers: {} })
    modelsJson.providers ||= {}
    const initialModel = {
      id: modelId,
      name: String(input.modelName || modelId).trim() || modelId,
      api,
      kind: inferModelKind(modelId, input.modelKind),
      reasoning: input.reasoning !== false,
      input: ['text', 'image'],
      contextWindow: Number(input.contextWindow) || 200_000,
      contextWindowConfigured: Number(input.contextWindow) > 0,
      maxTokens: Number(input.maxTokens) || 128_000,
    }
    // 思考等级：仅对话模型、且用户显式给出勾选列表时才落盘。
    if (initialModel.kind === 'chat' && Array.isArray(input.thinkingLevels)) {
      initialModel.thinkingLevelMap = thinkingLevelMapFromSelection(input.thinkingLevels)
    }
    modelsJson.providers[id] = {
      ...(clone?.overlay || {}),
      name,
      api,
      baseUrl,
      ...(String(input.organization || '').trim()
        ? {
            headers: {
              ...(clone?.overlay?.headers || {}),
              'OpenAI-Organization': String(input.organization).trim(),
            },
          }
        : {}),
      models: clone?.models || [initialModel],
    }
    delete modelsJson.providers[id].apiKey
    await writeJsonAtomic(this.modelsPath, modelsJson)

    let keyRecords = []
    if (initialApiKeys.length) {
      const credentials = await readJson(this.authPath, {})
      keyRecords = await this.providerKeyring.replace(id, initialApiKeys)
      credentials[id] = { type: 'api_key', key: keyRecords[0].key }
      await this.writeAuth(credentials)
    }
    // 每个连接独立维护目录，同 URL 不共享模型权限。
    await this.providerModelCatalog.sync(id, {
      baseUrl,
      api,
      models: clone?.models || [initialModel],
      modelKeyIds: keyRecords[0] ? { [modelId]: [keyRecords[0].id] } : {},
    })
    const appConfig = await readJson(this.appConfigPath, {
      toolMode: 'full',
      disabledProviders: [],
    })
    const disabled = new Set(appConfig.disabledProviders || [])
    if (input.enabled === false) disabled.add(id)
    else disabled.delete(id)
    await writeJsonAtomic(this.appConfigPath, {
      ...appConfig,
      disabledProviders: [...disabled],
      providerTypes: { ...(appConfig.providerTypes || {}), [id]: providerType },
      providerDefaultModels:
        providerType === 'visual'
          ? { ...(appConfig.providerDefaultModels || {}) }
          : { ...(appConfig.providerDefaultModels || {}), [id]: modelId },
    })
    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    // 首次安装兜底：新建连接后若还没有可用默认模型，用新连接补齐。
    // 创建时即停用的连接不参与兜底（无法服务请求）。
    if (!clone?.skipBootstrap && providerType === 'chat' && input.enabled !== false)
      await this.bootstrapDefaultModel(id, modelId)
    return { ...(await this.getConfigFacade()), createdProviderId: id }
  }

  // 默认模型对账：把配置视图选中的默认模型写回全局设置。
  async reconcileDefaultModel() {
    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    const config = await this.getConfigFacade()
    const selected = config.providers.find((provider) => provider.id === config.provider)
    if (
      selected?.configured &&
      selected.enabled &&
      config.provider &&
      config.model &&
      (settings.defaultProvider !== config.provider || settings.defaultModel !== config.model)
    ) {
      settingsManager.setDefaultModelAndProvider(config.provider, config.model)
      await settingsManager.flush()
    }
    return config
  }

  // 后台刷新各 Provider 的模型目录：跳过未配置密钥/未显式连接的 Provider，
  // 并发执行并去重（refreshPromise 保证同一时间只有一次刷新）。
  refreshProviderModels() {
    // Coalesce before queuing, including startup refresh callers. Only publish
    // refreshPromise once the operation owns the lock, so saves cannot deadlock
    // waiting for a refresh that is queued behind themselves.
    if (this.queuedRefreshPromise) return this.queuedRefreshPromise
    const pending = this.withConfigurationWrite(() => this.refreshProviderModelsInWrite()).finally(
      () => {
        if (this.queuedRefreshPromise === pending) this.queuedRefreshPromise = null
      },
    )
    this.queuedRefreshPromise = pending
    return pending
  }

  async refreshProviderModelsInWrite() {
    if (this.providerState.refreshPromise) return this.providerState.refreshPromise
    const refresh = async () => {
      const modelRuntime = this.getModelRuntime()
      const [modelsJson, credentials, appConfig] = await Promise.all([
        readJson(this.modelsPath, { providers: {} }),
        readJson(this.authPath, {}),
        readJson(this.appConfigPath, { disabledProviders: [] }),
      ])
      const disabled = new Set(appConfig.disabledProviders || [])
      const providerIds = new Set([...KNOWN_PROVIDERS, ...Object.keys(modelsJson.providers || {})])
      const jobs = []
      for (const provider of providerIds) {
        if (disabled.has(provider) || provider === 'openai-codex') continue
        const overlay = modelsJson.providers?.[provider] || {}
        const baseUrl = String(overlay.baseUrl || PROVIDER_DEFAULT_BASE_URLS[provider] || '').trim()
        if (!baseUrl) continue
        const hasAuthentication =
          Boolean(configuredProviderSecret(credentials[provider], overlay)) ||
          modelRuntime.hasConfiguredAuth(provider)
        const isExplicitConnection = Boolean(overlay.baseUrl)
        if (!hasAuthentication && !isExplicitConnection) continue
        jobs.push(
          (async () => {
            try {
              const result = await this.discoverProviderModelsFacade(provider, {
                reconcile: false,
                includeConfig: false,
              })
              return {
                provider,
                ok: true,
                count: result.count,
                added: result.addedModelIds.length,
                removed: result.removedModelIds.length,
              }
            } catch (error) {
              return {
                provider,
                ok: false,
                error: redactSecretText(error instanceof Error ? error.message : String(error)),
              }
            }
          })(),
        )
      }
      const results = await Promise.all(jobs)
      return { results, config: await this.reconcileDefaultModelFacade() }
    }
    const pending = refresh().finally(() => {
      if (this.providerState.refreshPromise === pending) {
        this.providerState.refreshPromise = null
      }
    })
    this.providerState.refreshPromise = pending
    return pending
  }

  // 按向导中的临时连接参数获取模型列表，不写入目录，避免获取列表前创建半成品 Provider。
  async discoverConnectionModels(input = {}) {
    const providerId = String(input.providerId || '').trim()
    const [modelsJson, credentials] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
    ])
    const overlay = providerId ? modelsJson.providers?.[providerId] || {} : {}
    const api = String(input.api || overlay.api || 'openai-responses').trim()
    const baseUrl = normalizeProtocolBaseUrl(input.baseUrl || overlay.baseUrl, api)
    if (!baseUrl) throw pisperError('invalid', 'provider', 'Base URL is required')
    const explicitApiKeys = inputApiKeys(input)
    if (
      isOAuthCredential(credentials[providerId]) &&
      !explicitApiKeys.length &&
      hasNonOfficialOAuthEndpoint(providerId, { ...overlay, baseUrl })
    )
      throw pisperError('forbidden', 'login', OFFICIAL_OAUTH_ONLY)
    const discovered = await this.discoverWithKeys({
      provider: providerId,
      credentials,
      overlay,
      api,
      baseUrl,
      organization: String(
        input.organization || overlay.headers?.['OpenAI-Organization'] || '',
      ).trim(),
      headers: providerId
        ? providerHeaders(providerId, overlay, this.providerUserAgent)
        : { 'User-Agent': this.providerUserAgent },
      input,
    })
    const providerType = String(input.providerType || '').trim()
    if (providerType !== 'chat' && providerType !== 'visual') {
      throw pisperError('invalid', 'provider', 'type must be chat or visual')
    }
    const scope = providerType
    const models =
      scope === 'visual'
        ? discovered.models.filter((model) => model.kind === 'image' || model.kind === 'video')
        : discovered.models.filter((model) => model.kind === 'chat')
    if (!models.length) {
      throw pisperError(
        'not_found',
        'model',
        scope === 'visual'
          ? 'provider returned no image or video models'
          : 'provider returned no chat models',
        { status: 400 },
      )
    }
    // keyIds 只用于内部目录同步，普通发现响应不暴露任何 Key 关联信息。
    return { count: models.length, models, scope }
  }

  // 单 Provider 模型发现：拉取远程模型列表，与当前目录同步（新增/移除），
  // 仅在 Base URL 与已配置一致时才自动同步。
  async discoverProviderModels(providerId, input = {}) {
    const provider = String(providerId || '').trim()
    const modelRuntime = this.getModelRuntime()
    if (
      !modelRuntime.getProviders().some((item) => item.id === provider) &&
      !KNOWN_PROVIDERS.includes(provider)
    )
      throw pisperError('not_found', 'provider', undefined, { status: 400 })
    const [modelsJson, credentials, appConfig] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.authPath, {}),
      readJson(this.appConfigPath, { providerTypes: {} }),
    ])
    const overlay = modelsJson.providers?.[provider] || {}
    const runtimeModel = modelRuntime.getModels(provider)[0]
    const api = String(input.api || overlay.api || runtimeModel?.api || 'openai-responses').trim()
    const configuredBaseUrl = String(
      overlay.baseUrl || PROVIDER_DEFAULT_BASE_URLS[provider] || '',
    ).trim()
    const baseUrl = String(input.baseUrl || configuredBaseUrl || '').trim()
    if (!baseUrl) throw pisperError('invalid', 'provider', 'Base URL is required')
    const explicitApiKeys = inputApiKeys(input)
    if (
      isOAuthCredential(credentials[provider]) &&
      !explicitApiKeys.length &&
      hasNonOfficialOAuthEndpoint(provider, { ...overlay, baseUrl })
    )
      throw pisperError('forbidden', 'login', OFFICIAL_OAUTH_ONLY)
    const discovered = await this.discoverWithKeys({
      provider,
      credentials,
      overlay,
      api,
      baseUrl,
      organization: String(
        input.organization || overlay.headers?.['OpenAI-Organization'] || '',
      ).trim(),
      headers: providerHeaders(provider, overlay, this.providerUserAgent),
      input,
    })
    const scope =
      input.providerType === 'visual' || input.providerType === 'chat'
        ? input.providerType
        : appConfig.providerTypes?.[provider] || inferredProviderType(overlay)
    const models = discovered.models
    if (!models.length)
      throw pisperError('not_found', 'model', 'provider returned no usable models')
    const result = { ...discovered, count: models.length, models, scope }
    const previousModelIds = new Set(modelRuntime.getModels(provider).map((model) => model.id))
    let sync = { addedModelIds: [], removedModelIds: [] }
    const synchronized = sameBaseUrl(baseUrl, configuredBaseUrl)
    if (synchronized) {
      await this.providerModelCatalog.sync(provider, {
        baseUrl,
        api,
        models: result.models,
        modelKeyIds: discovered.modelKeyIds,
      })
      const nextModelIds = new Set(result.models.map((model) => model.id))
      sync = {
        addedModelIds: [...nextModelIds].filter((id) => !previousModelIds.has(id)),
        removedModelIds: [...previousModelIds].filter((id) => !nextModelIds.has(id)),
      }
      if (input.reconcile !== false) await this.reconcileDefaultModelFacade()
    }
    const existing = new Set(modelRuntime.getModels(provider).map((model) => model.id))
    return {
      ...result,
      models: result.models.map((model) => ({ ...model, added: existing.has(model.id) })),
      synchronized,
      addedModelIds: sync.addedModelIds,
      removedModelIds: sync.removedModelIds,
      config: synchronized && input.includeConfig !== false ? await this.getConfigFacade() : null,
    }
  }

  // 模型元数据使用独立写入入口，不能通过保存全局配置意外切换默认模型/工具模式。
  async setProviderModelOptions(providerId, input) {
    const operation = async () => {
      if (this.providerState.refreshPromise) await this.providerState.refreshPromise.catch(() => {})
      const provider = String(providerId || '').trim()
      const modelId = String(input?.modelId || '').trim()
      const runtimeModel = this.getModelRuntime().getModel(provider, modelId)
      if (!runtimeModel) throw pisperError('not_found', 'model', undefined, { status: 400 })
      const modelsJson = await readJson(this.modelsPath, { providers: {} })
      const overlay = { ...(modelsJson.providers?.[provider] || {}) }
      const models = [...(overlay.models || [])]
      const index = models.findIndex((model) => model.id === modelId)
      const existing =
        index < 0
          ? {
              id: modelId,
              name: runtimeModel.name || modelId,
              api: runtimeModel.api,
              kind: inferModelKind(modelId, runtimeModel.pisperKind),
              input: runtimeModel.input || ['text'],
              reasoning: Boolean(runtimeModel.reasoning),
              contextWindow: runtimeModel.contextWindow,
              contextWindowConfigured: false,
              maxTokens: runtimeModel.maxTokens,
              ...(runtimeModel.thinkingLevelMap
                ? { thinkingLevelMap: runtimeModel.thinkingLevelMap }
                : {}),
            }
          : models[index]
      const updated = { ...updateModelOptions(existing, input), userConfigured: true }
      // 旧客户端保存时总会带上当前显示的上下文窗口；与有效值相同且原本未覆盖时，
      // 不能因此把元数据推断值（或 200k 回退值）钉成用户配置。
      if (
        Object.hasOwn(input || {}, 'contextWindow') &&
        input.contextWindow === runtimeModel.contextWindow &&
        !configuredContextWindow(existing)
      )
        updated.contextWindowConfigured = false
      if (index < 0) models.push(updated)
      else models[index] = updated
      modelsJson.providers ||= {}
      modelsJson.providers[provider] = { ...overlay, models }
      await writeJsonAtomic(this.modelsPath, modelsJson)
      if (modelCapabilities(updated).includes('chat')) {
        const appConfig = await readJson(this.appConfigPath, {})
        if (appConfig.providerTypes?.[provider] === 'visual') {
          appConfig.providerTypes[provider] = 'chat'
          await writeJsonAtomic(this.appConfigPath, appConfig)
        }
      }
      await this.reloadModelRuntime()
      this.invalidateSessionRuntimes()
      // 当前默认变成仅生图时，选择仍具备对话能力的模型；不得把图像模型用于聊天。
      const config = await this.getConfigFacade()
      const fallback = config.providers.find(
        (item) => item.enabled && item.configured && item.defaultModel,
      )
      if (fallback) await this.bootstrapDefaultModel(fallback.id, fallback.defaultModel)
      return this.getConfigFacade()
    }
    // 两个能力编辑保存不能互相覆盖同一配置文件。
    const pending = (this.modelOptionsWrite || Promise.resolve()).catch(() => {}).then(operation)
    this.modelOptionsWrite = pending
    return pending
  }

  // 手动添加模型（批量）：跳过已存在项，同一连接可配置对话和视觉能力。
  async addProviderModels(providerId, inputs, { skipExisting = true } = {}) {
    const provider = String(providerId || '').trim()
    const modelRuntime = this.getModelRuntime()
    if (
      !modelRuntime.getProviders().some((item) => item.id === provider) &&
      !KNOWN_PROVIDERS.includes(provider)
    )
      throw pisperError('not_found', 'provider', undefined, { status: 400 })
    const models = Array.isArray(inputs) ? inputs : []
    if (!models.length) throw pisperError('invalid', 'model', 'pick at least one model')
    if (models.length > 250) throw pisperError('limit', 'model', 'max 250 per request')
    const [modelsJson, appConfig] = await Promise.all([
      readJson(this.modelsPath, { providers: {} }),
      readJson(this.appConfigPath, { providerTypes: {} }),
    ])
    modelsJson.providers ||= {}
    const overlay = { ...(modelsJson.providers[provider] || {}) }
    const providerType = appConfig.providerTypes?.[provider] || inferredProviderType(overlay)
    overlay.models = Array.isArray(overlay.models) ? [...overlay.models] : []
    const existing = new Set([
      ...overlay.models.map((item) => item.id),
      ...modelRuntime.getModels(provider).map((item) => item.id),
    ])
    const addedModelIds = []
    for (const input of models) {
      const modelId = String(input?.id || '').trim()
      if (!modelId) throw pisperError('invalid', 'model', 'model ID is required')
      if (modelId.length > 240) throw pisperError('invalid', 'model', 'model ID is too long')
      const modelKind = inferModelKind(modelId, input.kind)

      if (existing.has(modelId)) {
        if (!skipExisting) throw pisperError('exists', 'model', undefined, { status: 400 })
        continue
      }
      overlay.models.push(
        updateModelOptions(
          {
            id: modelId,
            name: String(input.name || modelId).trim() || modelId,
            api: String(input.api || overlay.api || 'openai-responses'),
            kind: modelKind,
            userConfigured: true,
            ...(String(input.baseUrl || '').trim()
              ? { baseUrl: String(input.baseUrl).trim() }
              : {}),
            reasoning: input.reasoning !== false,
            input: ['text', 'image'],
            contextWindow: Number(input.contextWindow) || 200_000,
            contextWindowConfigured: false,
            maxTokens: Number(input.maxTokens) || 128_000,
          },
          input,
        ),
      )
      existing.add(modelId)
      addedModelIds.push(modelId)
    }
    if (!addedModelIds.length)
      throw pisperError('exists', 'model', 'all selected models were already added', {
        status: 400,
      })
    // 显式重新添加恢复用户删掉的型号；远程目录刷新不能清除此排除记录。
    if (Array.isArray(overlay.excludedModels)) {
      overlay.excludedModels = overlay.excludedModels.filter((id) => !addedModelIds.includes(id))
    }
    modelsJson.providers[provider] = overlay
    await writeJsonAtomic(this.modelsPath, modelsJson)
    if (providerType === 'visual' && overlay.models.some((item) => item.kind === 'chat')) {
      appConfig.providerTypes ||= {}
      appConfig.providerTypes[provider] = 'chat'
      await writeJsonAtomic(this.appConfigPath, appConfig)
    }
    const catalog = this.providerModelCatalog.get(provider)
    const providerBaseUrl = overlay.baseUrl || PROVIDER_DEFAULT_BASE_URLS[provider] || ''
    if (catalog && sameBaseUrl(catalog.baseUrl, providerBaseUrl)) {
      const added = models.filter((model) => addedModelIds.includes(String(model.id)))
      await this.providerModelCatalog.sync(provider, {
        baseUrl: catalog.baseUrl,
        api: catalog.api,
        models: [...catalog.models, ...added],
      })
    }
    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    const updated = await this.getConfigFacade()
    const candidate = updated.providers.find((entry) => entry.id === provider)
    if (candidate?.configured && candidate.enabled && candidate.type === 'chat') {
      await this.bootstrapDefaultModel(provider, candidate.defaultModel)
    }
    return { ...(await this.getConfigFacade()), addedModelIds }
  }

  // 删除模型保留供应商凭据；排除记录覆盖内置和远程目录，避免刷新后又出现。
  async deleteProviderModel(providerId, modelId) {
    if (
      typeof providerId !== 'string' ||
      !providerId.trim() ||
      typeof modelId !== 'string' ||
      !modelId.trim() ||
      modelId.trim().length > 240
    ) {
      throw Object.assign(new Error('Invalid provider or model ID.'), {
        code: 'INVALID_PROVIDER_MODEL',
        statusCode: 400,
      })
    }
    const provider = providerId.trim()
    const id = modelId.trim()
    const config = await this.getConfigFacade()
    const target = config.providers.find((entry) => entry.id === provider)
    if (!target) {
      throw Object.assign(new Error('Provider not found.'), {
        code: 'PROVIDER_NOT_FOUND',
        statusCode: 404,
      })
    }
    const modelsJson = await readJson(this.modelsPath, { providers: {} })
    const overlay = { ...(modelsJson.providers?.[provider] || {}) }
    const excluded = new Set(Array.isArray(overlay.excludedModels) ? overlay.excludedModels : [])
    if (!target.models.some((model) => model.id === id)) {
      if (excluded.has(id)) return config
      throw Object.assign(new Error('Model not found.'), {
        code: 'PROVIDER_MODEL_NOT_FOUND',
        statusCode: 404,
      })
    }
    excluded.add(id)
    overlay.excludedModels = [...excluded]
    overlay.models = (overlay.models || []).filter((model) => model.id !== id)
    // Pi 不认识 Pisper 的排除字段；空 headers 保证仅排除内置模型时仍是合法且无副作用的覆盖项。
    overlay.headers ||= {}
    modelsJson.providers ||= {}
    modelsJson.providers[provider] = overlay
    const appConfig = await readJson(this.appConfigPath, {})
    if (appConfig.providerDefaultModels?.[provider] === id)
      delete appConfig.providerDefaultModels[provider]
    for (const [kind, reference] of Object.entries(appConfig.visualDefaultModels || {})) {
      if (reference === `${provider}/${id}`) delete appConfig.visualDefaultModels[kind]
    }
    await writeJsonAtomic(this.modelsPath, modelsJson)
    await writeJsonAtomic(this.appConfigPath, appConfig)
    await this.reloadModelRuntime()
    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    if (settings.defaultProvider === provider && settings.defaultModel === id) {
      // 仅调整新会话的默认值，既有会话继续保留原绑定并按已有机制提示模型不可用。
      const current = await this.getConfigFacade()
      const candidates = current.providers.filter(
        (entry) => entry.configured && entry.enabled && entry.type === 'chat' && entry.defaultModel,
      )
      const next = candidates.find((entry) => entry.id === provider) || candidates[0]
      settingsManager.setDefaultModelAndProvider(next?.id || '', next?.defaultModel || '')
      await settingsManager.flush()
      const errors = settingsManager.drainErrors()
      if (errors.length) throw errors[0].error
    }
    this.invalidateSessionRuntimes()
    return this.getConfigFacade()
  }

  // 删除自定义 Provider：内置 Provider 不可删，同时清理密钥/配置/目录/默认设置。
  async deleteProvider(id) {
    const provider = String(id || '').trim()
    if (KNOWN_PROVIDERS.includes(provider)) {
      throw pisperError(
        'forbidden',
        'provider',
        'built-in providers can be disabled, not deleted',
        { status: 400 },
      )
    }
    const modelsJson = await readJson(this.modelsPath, { providers: {} })
    if (!modelsJson.providers?.[provider]) return null
    delete modelsJson.providers[provider]
    await writeJsonAtomic(this.modelsPath, modelsJson)
    const credentials = await readJson(this.authPath, {})
    delete credentials[provider]
    await this.writeAuth(credentials)
    await this.providerKeyring.remove(provider)
    const appConfig = await readJson(this.appConfigPath, {
      toolMode: 'full',
      disabledProviders: [],
    })
    appConfig.disabledProviders = (appConfig.disabledProviders || []).filter(
      (item) => item !== provider,
    )
    if (appConfig.providerTypes) delete appConfig.providerTypes[provider]
    if (appConfig.providerDefaultModels) delete appConfig.providerDefaultModels[provider]
    if (appConfig.visualDefaultModels) {
      for (const [kind, reference] of Object.entries(appConfig.visualDefaultModels)) {
        if (String(reference).toLowerCase().startsWith(`${provider.toLowerCase()}/`))
          delete appConfig.visualDefaultModels[kind]
      }
    }
    await writeJsonAtomic(this.appConfigPath, appConfig)
    await this.providerModelCatalog.remove(provider)
    const settingsManager = this.getSettingsManager()
    const settings = settingsManager.getGlobalSettings()
    const modelRuntime = this.getModelRuntime()
    if (settings.defaultProvider === provider) {
      const providerTypes = appConfig.providerTypes || {}
      const disabledProviders = new Set(appConfig.disabledProviders || [])
      const alternative = modelRuntime.getProviders().find((item) => {
        const type =
          providerTypes[item.id] || inferredProviderType(modelsJson.providers?.[item.id] || {})
        return (
          item.id !== provider &&
          type !== 'visual' &&
          !disabledProviders.has(item.id) &&
          credentials[item.id] &&
          modelRuntime
            .getModels(item.id)
            .some((model) => inferModelKind(model.id, model.pisperKind) === 'chat')
        )
      })
      if (alternative) {
        const alternativeModel = this.providerChatDefaultModel(alternative.id, {
          appConfig,
          settings,
        })
        settingsManager.setDefaultModelAndProvider(alternative.id, alternativeModel)
        await settingsManager.flush()
      }
    }
    await this.reloadModelRuntime()
    this.invalidateSessionRuntimes()
    return this.getConfigFacade()
  }
}
