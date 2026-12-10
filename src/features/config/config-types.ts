// 配置类型：运行时配置（Provider/模型/端口等）与草稿/发现的类型定义。
import type { I18nValues } from '@/app/i18n'
import type { EntityRecord } from '@/types/chat'

export const SUBAGENT_MODEL_TIERS = ['fast', 'standard', 'strong'] as const
export type SubagentModelTier = (typeof SUBAGENT_MODEL_TIERS)[number]

export type Translate = (message: string, values?: I18nValues) => string
export type ProviderType = 'chat' | 'visual'

export type ProviderModel = EntityRecord & {
  id: string
  name: string
  kind: string
  capabilities?: Array<'chat' | 'image' | 'video'>
  input?: string[]
  maxTokens?: number
  api?: string
  reasoning?: boolean
  // 该模型当前有效的思考等级（与对话输入框思考下拉一致），供编辑弹窗预填。
  thinkingLevels?: string[]
  contextWindow?: number
  // 窗口来源：estimated 表示哪里都没查到，只是默认估算，界面提示用户填写。
  contextWindowSource?: 'configured' | 'provider' | 'metadata' | 'builtin' | 'estimated' | null
  baseUrlOverride?: string
  added?: boolean
}

export type OAuthStatus = {
  status: 'valid' | 'expiring_soon' | 'expired'
  signedInAt?: number
  expiresAt?: number
  remainingMs?: number
  warnBeforeMs?: number
  grantTtlMs?: number
  estimated?: boolean
  reason?: string
}

export type OAuthSubscriptionProvider = {
  id: string
  name: string
  oauthName: string
  loginLabel?: string
  signedInLabel?: string
  isSubscription: boolean
  configured: boolean
  usingOAuth: boolean
  modelCount: number
  sampleModels: Array<{ id: string; name: string }>
  grantTtlDays?: number
  termsUrl?: string
  oauthStatus?: OAuthStatus | null
}

export type OAuthLoginPrompt = {
  promptId: string
  type: 'text' | 'secret' | 'select' | 'manual_code'
  message: string
  placeholder?: string
  options?: Array<{ id: string; label: string; description?: string }>
}

export type OAuthLoginSession = {
  loginId: string
  providerId: string
  providerName: string
  oauthName: string
  status: 'starting' | 'waiting' | 'prompting' | 'exchanging' | 'succeeded' | 'failed' | 'cancelled'
  authUrl?: string
  instructions?: string
  deviceCode?: {
    userCode: string
    verificationUri: string
    intervalSeconds?: number
    expiresInSeconds?: number
  }
  infoMessages?: Array<{ message: string; links?: Array<{ url: string; label?: string }> }>
  progressMessage?: string
  prompt?: OAuthLoginPrompt
  error?: string
  config?: ConfigData
  startedAt: number
  updatedAt: number
}

export type ProviderConfig = EntityRecord & {
  id: string
  name: string
  type: ProviderType
  api: string
  models: ProviderModel[]
  defaultModel?: string
  baseUrl?: string
  organization?: string
  enabled: boolean
  configured: boolean
  custom?: boolean
  authMode?: 'api_key' | 'oauth'
  supportsOAuth?: boolean
  fixedEndpoint?: boolean
  fixedModels?: boolean
  oauthStatus?: OAuthStatus
}

export type ConfigData = EntityRecord & {
  providers: ProviderConfig[]
  provider: string
  model: string
  defaultProvider?: string
  defaultModel?: string
  thinkingLevel: string
  toolMode: string
  fallbackModels?: string[]
  // 子代理模型档位 → "provider/modelId"；缺省的档位跟随当前会话模型。
  subagentModelTiers?: Partial<Record<SubagentModelTier, string>>
  // 辅助模型 "provider/modelId"：起标题、压缩上下文、整理记忆用它；空字符串表示跟随原来的模型。
  auxiliaryModel?: string
  createdProviderId?: string
  addedModelIds?: string[]
  apiKeyUpdated?: boolean
  defaultUpdated?: boolean
}

export type ConfigDraft = {
  provider: string
  providerType: ProviderType
  api: string
  model: string
  apiKey: string
  baseUrl: string
  modelBaseUrl: string
  organization: string
  thinkingLevel: string
  toolMode: string
}

export type ProviderConnectionDraft = {
  providerType: ProviderType
  api: string
  baseUrl: string
  apiKey: string
  organization: string
}

export type ModelDiscoveryResult = {
  models?: ProviderModel[]
  config?: ConfigData
  scope?: 'chat' | 'visual'
}

// 视觉生成状态：运行时自动选中的图像/视频模型（与 generate_visual 的选择一致）。
export type VisualCandidate = {
  id: string
  name: string
  providerId: string
  providerName: string
  kind: string
  baseUrl: string
}

export type VisualModelStatus = {
  image: VisualCandidate | null
  video: VisualCandidate | null
  imageModels: VisualCandidate[]
  videoModels: VisualCandidate[]
  imageSelection: string
  videoSelection: string
}

// 视觉生成冒烟测试结果：产物路径 + 使用的模型 + base64 预览（可能为空）。
export type VisualTestResult = {
  path: string
  providerName: string
  modelName: string
  mimeType: string
  previewDataUrl: string
}
