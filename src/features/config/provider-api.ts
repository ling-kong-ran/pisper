// Provider 编辑页只通过领域接口提交草稿，凭据不写入浏览器存储。
import { apiJson } from '@/lib/api'
import type {
  ConfigData,
  OAuthLoginSession,
  OAuthSubscriptionProvider,
  ProviderModel,
} from './config-types'
export type ModelOptionsDraft = {
  modelId: string
  name: string
  capabilities: NonNullable<ProviderModel['capabilities']>
  input: string[]
  reasoning: boolean
  thinkingLevels?: string[]
  // 省略表示沿用元数据推断的上下文窗口
  contextWindow?: number
  maxTokens: number
}
export const providerApi = {
  // 备用模型按顺序保存为 "provider/modelId"；空数组表示不使用备用模型。
  saveFallbackModels(models: string[]) {
    return apiJson<ConfigData>('/api/config/fallback-models', {
      method: 'PUT',
      body: JSON.stringify({ models }),
    })
  },
  // 辅助模型保存为 "provider/modelId"；空字符串表示不设置。
  saveAuxiliaryModel(model: string) {
    return apiJson<ConfigData>('/api/config/auxiliary-model', {
      method: 'PUT',
      body: JSON.stringify({ model }),
    })
  },
  deleteModel(providerId: string, modelId: string) {
    return apiJson<ConfigData>('/api/providers/' + encodeURIComponent(providerId) + '/models', {
      method: 'DELETE',
      body: JSON.stringify({ modelId }),
    })
  },
  saveModel(providerId: string, draft: ModelOptionsDraft, create = false) {
    return apiJson<ConfigData>(
      '/api/providers/' + encodeURIComponent(providerId) + '/models' + (create ? '' : '/options'),
      {
        method: create ? 'POST' : 'PUT',
        body: JSON.stringify(
          create ? { ...draft, id: draft.modelId, kind: draft.capabilities[0] } : draft,
        ),
      },
    )
  },
  saveConnection(
    providerId: string,
    draft: { name: string; api: string; baseUrl: string; apiKey?: string },
  ) {
    return apiJson<ConfigData>('/api/providers/' + encodeURIComponent(providerId) + '/connection', {
      method: 'PUT',
      body: JSON.stringify(draft),
    })
  },
  listOAuthProviders() {
    return apiJson<{ providers: OAuthSubscriptionProvider[] }>('/api/providers/oauth/providers')
  },
  startOAuth(providerId: string) {
    return apiJson<OAuthLoginSession>(
      '/api/providers/' + encodeURIComponent(providerId) + '/oauth/start',
      { method: 'POST', body: '{}' },
    )
  },
  getOAuthSession(loginId: string) {
    return apiJson<OAuthLoginSession>(
      '/api/providers/oauth/sessions/' + encodeURIComponent(loginId),
    )
  },
  submitOAuthPrompt(loginId: string, payload: { promptId?: string; value: string }) {
    return apiJson<OAuthLoginSession>(
      '/api/providers/oauth/sessions/' + encodeURIComponent(loginId) + '/prompt',
      { method: 'POST', body: JSON.stringify(payload) },
    )
  },
  cancelOAuth(loginId: string) {
    return apiJson<OAuthLoginSession>(
      '/api/providers/oauth/sessions/' + encodeURIComponent(loginId) + '/cancel',
      { method: 'POST', body: '{}' },
    )
  },
  logoutOAuth(providerId: string) {
    return apiJson<ConfigData>('/api/providers/' + encodeURIComponent(providerId) + '/oauth', {
      method: 'DELETE',
    })
  },
}
