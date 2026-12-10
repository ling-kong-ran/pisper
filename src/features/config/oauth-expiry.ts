// OAuth 订阅过期与提前预警判定：供模型设置页和聊天页共用，统一倒计时文案与提醒条件。
import type { ConfigData, OAuthStatus, ProviderConfig, Translate } from './config-types'

const HOUR_MS = 60 * 60 * 1000

const OAUTH_EXPIRED_ERROR_PATTERN =
  /(?:invalid_grant|unauthorized_client|sign[- ]?in is no longer valid|run \/login to sign in again|oauth.*(?:expired|revoked|invalid)|refresh token.*(?:expired|revoked|invalid)|re-?authenticate)/i

export function isOAuthExpiredErrorText(message?: string | null) {
  return Boolean(message && OAUTH_EXPIRED_ERROR_PATTERN.test(message))
}

export function oauthNeedsAttention(status?: OAuthStatus | null) {
  return status?.status === 'expired' || status?.status === 'expiring_soon'
}

export function formatOAuthRemaining(remainingMs: number | undefined, t: Translate) {
  if (!Number.isFinite(remainingMs) || remainingMs === undefined || remainingMs <= 0) {
    return t('config:oauth.lessThanOneHour')
  }
  const totalHours = Math.ceil(remainingMs / HOUR_MS)
  if (totalHours < 1) return t('config:oauth.lessThanOneHour')
  if (totalHours < 24) return t('config:oauth.remainingHours', { hours: totalHours })
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  if (hours === 0) return t('config:oauth.remainingDays', { days })
  return t('config:oauth.remainingDaysHours', { days, hours })
}

export type OAuthAttentionTarget = {
  provider: ProviderConfig
  status: OAuthStatus
}

// 优先检查当前会话正在使用的提供方；若未传或无告警，再检查默认提供方。
export function findOAuthAttentionTarget(
  config: Pick<ConfigData, 'providers' | 'provider' | 'defaultProvider'> | null | undefined,
  activeProviderId?: string,
): OAuthAttentionTarget | null {
  if (!config?.providers?.length) return null
  const candidates = [activeProviderId, config.defaultProvider || config.provider].filter(
    (id): id is string => Boolean(id),
  )
  const seen = new Set<string>()
  for (const id of candidates) {
    if (seen.has(id)) continue
    seen.add(id)
    const provider = config.providers.find(
      (item) => item.id === id && item.configured && item.enabled,
    )
    if (provider?.oauthStatus && oauthNeedsAttention(provider.oauthStatus)) {
      return { provider, status: provider.oauthStatus }
    }
  }
  return null
}
