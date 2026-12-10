// 聊天页 OAuth 提前过期 / 失效提醒条：
// 1. 当当前会话（或默认模型）的 OAuth 授权剩余不足 48 小时或已失效时，在输入框上方主动弹出「重新登录」按钮；
// 2. 当最近一次对话报错匹配 OAuth 过期错误时，也立即给出原地重新登录入口，无需跳转设置页。
import { Suspense, lazy, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Clock, KeyRound, X } from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { invalidateStartupQuery, queryClient, startupQueryOptions } from '@/lib/startup-queries'
import { cn } from '@/lib/utils'
import {
  findOAuthAttentionTarget,
  formatOAuthRemaining,
  isOAuthExpiredErrorText,
} from './oauth-expiry'
import type { ConfigData } from './config-types'

// 仅在用户点击「重新登录」时按需加载 OAuth 登录弹窗，不增加会话首屏与入口静态包体积。
const LazyProviderOAuthDialog = lazy(() =>
  import('./ProviderOAuthDialog').then((module) => ({ default: module.ProviderOAuthDialog })),
)

const URGENT_REMAINING_MS = 4 * 60 * 60 * 1000

type OAuthExpiryBannerProps = {
  /** 当前会话正在使用的 providerId（可选，缺省时检查默认提供方）。 */
  activeProviderId?: string
  /** 当前会话最新请求错误文案，用于捕获运行时刚发生的 OAuth 过期错误。 */
  requestError?: string
  /** 重新登录完成后的回调（可用于通知父级或重试上一轮）。 */
  onReauthenticated?: (config: ConfigData, providerId: string) => void
  className?: string
}

export function OAuthExpiryBanner({
  activeProviderId,
  requestError,
  onReauthenticated,
  className,
}: OAuthExpiryBannerProps) {
  const { t } = useI18n()
  const { data: config } = useQuery<ConfigData>({
    ...(startupQueryOptions('config') as {
      queryKey: readonly unknown[]
      queryFn: () => Promise<ConfigData>
    }),
    staleTime: 60_000,
  })
  const [dismissedKey, setDismissedKey] = useState('')
  const [dialogProviderId, setDialogProviderId] = useState('')

  const attention = findOAuthAttentionTarget(config, activeProviderId)
  const errorTriggeredProvider =
    !attention && activeProviderId && isOAuthExpiredErrorText(requestError)
      ? config?.providers.find(
          (item) =>
            item.id === activeProviderId && (item.authMode === 'oauth' || item.supportsOAuth),
        ) || null
      : null

  const targetProvider = attention?.provider || errorTriggeredProvider
  const isExpired = Boolean(errorTriggeredProvider) || attention?.status.status === 'expired'
  const remainingMs = attention?.status.remainingMs
  const canDismiss = !isExpired && (remainingMs === undefined || remainingMs > URGENT_REMAINING_MS)
  const noticeKey = targetProvider
    ? `${targetProvider.id}:${isExpired ? 'expired' : Math.floor((remainingMs || 0) / 3_600_000)}`
    : ''

  const visible = Boolean(targetProvider && (!canDismiss || dismissedKey !== noticeKey))

  if (!visible && !dialogProviderId) return null

  return (
    <>
      {visible && targetProvider && (
        <Alert
          role="status"
          data-oauth-expiry-banner={targetProvider.id}
          className={cn(
            'min-w-0 rounded-md border-stroke bg-surface-subtle px-3 py-2 text-content-secondary',
            className,
          )}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
              <Clock
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0',
                  isExpired ? 'text-warning-strong' : 'text-content-muted',
                )}
              />
              <span className="min-w-0">
                {isExpired
                  ? t('config:oauth.bannerExpired', { name: targetProvider.name })
                  : t('config:oauth.bannerExpiringSoon', {
                      name: targetProvider.name,
                      remaining: formatOAuthRemaining(remainingMs, t),
                    })}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant={isExpired ? 'default' : 'secondary'}
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs max-[650px]:min-h-11 pointer-coarse:min-h-11"
                onClick={() => setDialogProviderId(targetProvider.id)}
              >
                <KeyRound aria-hidden="true" className="size-3.5" />
                {t('config:oauth.relogin')}
              </Button>
              {canDismiss && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 text-content-muted max-[650px]:size-11 pointer-coarse:size-11"
                  aria-label={t('config:oauth.remindLater')}
                  title={t('config:oauth.remindLater')}
                  onClick={() => setDismissedKey(noticeKey)}
                >
                  <X className="size-3.5" />
                </Button>
              )}
            </div>
          </div>
        </Alert>
      )}
      {dialogProviderId && (
        <Suspense fallback={null}>
          <LazyProviderOAuthDialog
            open={Boolean(dialogProviderId)}
            initialProviderId={dialogProviderId}
            onClose={() => setDialogProviderId('')}
            onConnected={(nextConfig, providerId) => {
              setDialogProviderId('')
              setDismissedKey('')
              queryClient.setQueryData(startupQueryOptions('config').queryKey, nextConfig)
              void invalidateStartupQuery('config')
              onReauthenticated?.(nextConfig, providerId)
            }}
          />
        </Suspense>
      )}
    </>
  )
}
