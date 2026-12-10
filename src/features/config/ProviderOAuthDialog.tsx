import './provider-messages'
// 通用账号订阅 OAuth 登录对话框：覆盖 Pi 内置的 Google AI Ultra、OpenAI Codex / ChatGPT、
// GitHub Copilot、Kimi Code、xAI、Meta 等订阅登录（同时支持浏览器回调、手动粘贴回调 URL、
// Device Code 与交互式提问）。
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
} from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { FeatureAlert } from '@/components/app/FeaturePage'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { OrbitSpinner } from '@/components/ui/spinner'
import { formatOAuthRemaining } from './oauth-expiry'
import { providerApi } from './provider-api'
import type { ConfigData, OAuthLoginSession, OAuthSubscriptionProvider } from './config-types'

const POLL_INTERVAL_MS = 1_200

type ProviderOAuthDialogProps = {
  open: boolean
  /** 传入则直接进入该提供方的登录/续期；留空则先选择官方订阅。 */
  initialProviderId?: string
  onClose: () => void
  onConnected: (config: ConfigData, providerId: string) => void
}

function openExternalAuthUrl(url: string) {
  if (!url) return
  window.open(url, '_blank', 'noopener,noreferrer')
}

export function ProviderOAuthDialog({
  open,
  initialProviderId = '',
  onClose,
  onConnected,
}: ProviderOAuthDialogProps) {
  const { t } = useI18n()
  const [providers, setProviders] = useState<OAuthSubscriptionProvider[]>([])
  const [loadingProviders, setLoadingProviders] = useState(false)
  const [listError, setListError] = useState('')
  const [selectedId, setSelectedId] = useState(initialProviderId)
  const [session, setSession] = useState<OAuthLoginSession | null>(null)
  const [starting, setStarting] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [promptValue, setPromptValue] = useState('')
  const [manualValue, setManualValue] = useState('')
  const [manualOpen, setManualOpen] = useState(false)
  const [error, setError] = useState('')
  const [copiedKey, setCopiedKey] = useState('')

  const activeLoginIdRef = useRef('')
  const openedUrlRef = useRef('')
  const completedRef = useRef(false)
  const onConnectedRef = useRef(onConnected)
  onConnectedRef.current = onConnected

  const cancelActiveLogin = useCallback(() => {
    const loginId = activeLoginIdRef.current
    if (!loginId) return
    activeLoginIdRef.current = ''
    void providerApi.cancelOAuth(loginId).catch(() => {})
  }, [])

  const resetFlow = useCallback(() => {
    cancelActiveLogin()
    openedUrlRef.current = ''
    completedRef.current = false
    setSession(null)
    setStarting(false)
    setSubmitting(false)
    setPromptValue('')
    setManualValue('')
    setManualOpen(false)
    setError('')
  }, [cancelActiveLogin])

  const loadProviders = useCallback(async () => {
    setLoadingProviders(true)
    setListError('')
    try {
      const result = await providerApi.listOAuthProviders()
      setProviders(result.providers || [])
    } catch (caught) {
      setListError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoadingProviders(false)
    }
  }, [])

  useEffect(() => {
    if (!open) {
      resetFlow()
      return
    }
    setSelectedId(initialProviderId)
    void loadProviders()
  }, [open, initialProviderId, loadProviders, resetFlow])

  useEffect(() => () => cancelActiveLogin(), [cancelActiveLogin])

  const beginLogin = useCallback(
    async (providerId: string) => {
      resetFlow()
      setSelectedId(providerId)
      setStarting(true)
      setError('')
      try {
        const started = await providerApi.startOAuth(providerId)
        activeLoginIdRef.current = started.loginId
        setSession(started)
        if (started.authUrl && openedUrlRef.current !== started.authUrl) {
          openedUrlRef.current = started.authUrl
          openExternalAuthUrl(started.authUrl)
        }
        if (started.status === 'succeeded' && started.config) {
          completedRef.current = true
          activeLoginIdRef.current = ''
          onConnectedRef.current(started.config, started.providerId)
        } else if (started.status === 'failed') {
          activeLoginIdRef.current = ''
          setError(started.error || t('providers:oauth.loginFailed'))
        }
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught))
      } finally {
        setStarting(false)
      }
    },
    [resetFlow, t],
  )

  // 非 Google AI Ultra 的快捷续期（未带前置条款确认）选定后可直接启动；
  // Google AI Ultra 保留清晰的一步条款与 7 天有效期确认，让用户在打开浏览器前明确知情。
  const selectedProvider = providers.find((item) => item.id === selectedId) || null
  const needsPreNotice = selectedId === 'google-ai-ultra'

  useEffect(() => {
    if (!open || !selectedId || needsPreNotice || session || starting || error) return
    if (loadingProviders) return
    void beginLogin(selectedId)
  }, [open, selectedId, needsPreNotice, session, starting, error, loadingProviders, beginLogin])

  // 轮询进行中的 OAuth 会话状态，直到成功、失败或取消。
  useEffect(() => {
    if (!open || !session) return
    if (['succeeded', 'failed', 'cancelled'].includes(session.status)) return
    let active = true
    const timer = window.setInterval(() => {
      void providerApi
        .getOAuthSession(session.loginId)
        .then((next) => {
          if (!active) return
          setSession(next)
          if (next.authUrl && openedUrlRef.current !== next.authUrl) {
            openedUrlRef.current = next.authUrl
            openExternalAuthUrl(next.authUrl)
          }
          if (next.status === 'succeeded' && next.config && !completedRef.current) {
            completedRef.current = true
            activeLoginIdRef.current = ''
            onConnectedRef.current(next.config, next.providerId)
          } else if (next.status === 'failed') {
            activeLoginIdRef.current = ''
            setError(next.error || t('providers:oauth.loginFailed'))
          }
        })
        .catch(() => {
          // 网络抖动时保留下一次轮询，不中断正在进行的授权流。
        })
    }, POLL_INTERVAL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [open, session, t])

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((current) => (current === key ? '' : current)), 1800)
    } catch {
      // 忽略剪贴板受限环境
    }
  }

  const submitPrompt = async (value: string, promptId?: string) => {
    if (!session || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const updated = await providerApi.submitOAuthPrompt(session.loginId, { promptId, value })
      setSession(updated)
      setPromptValue('')
      setManualValue('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSubmitting(false)
    }
  }

  const handleClose = () => {
    resetFlow()
    onClose()
  }

  const backToList = () => {
    resetFlow()
    setSelectedId('')
  }

  const activePrompt = session?.prompt
  const isManualFallbackPrompt = activePrompt?.type === 'manual_code' && Boolean(session?.authUrl)
  const isBlockingPrompt = Boolean(activePrompt && !isManualFallbackPrompt)

  const title = !selectedId
    ? t('providers:oauth.dialogTitle')
    : t('providers:oauth.connectNamed', {
        name: selectedProvider?.name || session?.providerName || selectedId,
      })

  const description = !selectedId
    ? t('providers:oauth.dialogDescription')
    : selectedId === 'google-ai-ultra'
      ? t('providers:oauth.googleUltraDescription')
      : t('providers:oauth.connectDescription')

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {selectedId && !initialProviderId && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="-ml-1.5"
                aria-label={t('providers:oauth.backToList')}
                onClick={backToList}
              >
                <ArrowLeft className="size-4" />
              </Button>
            )}
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {/* 步骤 1：选择官方订阅 */}
        {!selectedId && (
          <div className="min-w-0">
            {loadingProviders ? (
              <div
                role="status"
                className="flex min-h-32 items-center justify-center gap-2 text-xs text-content-muted"
              >
                <OrbitSpinner className="size-4" />
                {t('providers:oauth.loadingProviders')}
              </div>
            ) : listError ? (
              <div className="space-y-3">
                <FeatureAlert className="mt-0">{listError}</FeatureAlert>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void loadProviders()}
                >
                  <RefreshCw className="size-3.5" />
                  {t('common:pageTemplate.retry')}
                </Button>
              </div>
            ) : (
              <div className="divide-y divide-stroke-soft border-y border-stroke-soft">
                {providers.map((item) => {
                  const status = item.oauthStatus?.status
                  const expiring = status === 'expiring_soon'
                  const expired = status === 'expired'
                  const sampleText = item.sampleModels
                    .slice(0, 3)
                    .map((model) => model.name)
                    .join(' · ')
                  return (
                    <div
                      key={item.id}
                      data-oauth-provider-option={item.id}
                      className="flex min-w-0 items-center gap-3 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-content">{item.name}</span>
                          {item.id === 'google-ai-ultra' && (
                            <Badge variant="outline">
                              {t('providers:oauth.officialSubscription')}
                            </Badge>
                          )}
                          {item.usingOAuth && !expired && !expiring && (
                            <span className="inline-flex items-center gap-1 text-xs text-content-muted">
                              <Check className="size-3" aria-hidden="true" />
                              {t('config:providerWorkbench.connected')}
                            </span>
                          )}
                          {expiring && (
                            <span className="text-xs font-medium text-warning-strong">
                              {t('providers:oauth.expiringBadge', {
                                remaining: formatOAuthRemaining(item.oauthStatus?.remainingMs, t),
                              })}
                            </span>
                          )}
                          {expired && (
                            <span className="text-xs font-medium text-warning-strong">
                              {t('providers:oauth.expiredBadge')}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-xs text-content-muted">
                          {t('config:configPage.countModels', { count: item.modelCount })}
                          {sampleText ? ` · ${sampleText}` : ''}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant={item.usingOAuth && !expired && !expiring ? 'secondary' : 'default'}
                        size="sm"
                        className="shrink-0 max-[650px]:h-11"
                        onClick={() => {
                          setSelectedId(item.id)
                          if (item.id !== 'google-ai-ultra') void beginLogin(item.id)
                        }}
                      >
                        {item.usingOAuth ? t('config:oauth.relogin') : t('providers:oauth.signIn')}
                      </Button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* 步骤 2A：Google AI Ultra 授权前须知（7 天过期 / 配额 / 条款） */}
        {selectedId && needsPreNotice && !session && !starting && (
          <div className="space-y-4">
            <ul className="m-0 list-none divide-y divide-stroke-soft border-y border-stroke-soft p-0 text-xs leading-relaxed text-content-secondary">
              <li className="py-2.5">{t('providers:oauth.googleUltraNoteQuota')}</li>
              <li className="py-2.5">{t('providers:oauth.googleUltraNoteExpiry')}</li>
              <li className="py-2.5">
                {t('providers:oauth.googleUltraNoteTerms')}{' '}
                <a
                  href="https://ai.google.dev/gemini-api/terms#unpaid-services"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-web-preview="off"
                  className="inline-flex items-center gap-0.5 text-content underline underline-offset-2"
                >
                  {t('providers:oauth.unpaidTermsLink')}
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </li>
            </ul>
            {error && <FeatureAlert className="mt-0">{error}</FeatureAlert>}
          </div>
        )}

        {/* 步骤 2B：正在启动或等待浏览器 / 设备码 / 交互输入 */}
        {selectedId && (starting || session) && (
          <div className="space-y-4">
            {/* 状态行 */}
            <div
              role="status"
              className="flex items-center gap-2.5 rounded-md border border-stroke-soft bg-surface-subtle px-3 py-2.5 text-sm text-content-secondary"
            >
              {session?.status !== 'failed' && session?.status !== 'cancelled' && (
                <OrbitSpinner className="size-4 shrink-0" />
              )}
              <span className="min-w-0 flex-1">
                {starting
                  ? t('providers:oauth.startingLogin')
                  : session?.progressMessage ||
                    (session?.status === 'exchanging'
                      ? t('providers:oauth.finishingLogin')
                      : session?.deviceCode
                        ? t('providers:oauth.waitingDeviceCode')
                        : isBlockingPrompt
                          ? t('providers:oauth.waitingInput')
                          : t('providers:oauth.waitingBrowser'))}
              </span>
            </div>

            {/* Device Code 流程（GitHub Copilot / Kimi Code / xAI / Meta 等） */}
            {session?.deviceCode && (
              <div className="space-y-3 rounded-md border border-stroke p-3.5">
                <p className="text-xs text-content-muted">
                  {t('providers:oauth.deviceCodeInstructions')}
                </p>
                <div className="flex items-center justify-between gap-2 rounded-sm bg-surface-subtle px-3 py-2.5">
                  <code className="font-mono text-lg font-semibold tracking-widest text-content select-all">
                    {session.deviceCode.userCode}
                  </code>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void copyText('code', session.deviceCode!.userCode)}
                  >
                    {copiedKey === 'code' ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                    {copiedKey === 'code'
                      ? t('providers:oauth.copied')
                      : t('providers:oauth.copyCode')}
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" asChild>
                    <a
                      href={session.deviceCode.verificationUri}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-web-preview="off"
                    >
                      <ExternalLink className="size-3.5" />
                      {t('providers:oauth.openVerificationPage')}
                    </a>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void copyText('verifyUrl', session.deviceCode!.verificationUri)}
                  >
                    {copiedKey === 'verifyUrl' ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                    {copiedKey === 'verifyUrl'
                      ? t('providers:oauth.copied')
                      : t('providers:oauth.copyLink')}
                  </Button>
                </div>
              </div>
            )}

            {/* 浏览器 OAuth 链接（Google AI Ultra / OpenAI Codex / ChatGPT / OpenRouter 等） */}
            {session?.authUrl && (
              <div className="space-y-3">
                {session.instructions && (
                  <p className="text-xs leading-relaxed text-content-muted">
                    {session.instructions}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => openExternalAuthUrl(session.authUrl!)}
                  >
                    <ExternalLink className="size-3.5" />
                    {t('providers:oauth.reopenBrowser')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void copyText('authUrl', session.authUrl!)}
                  >
                    {copiedKey === 'authUrl' ? (
                      <Check className="size-3.5" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                    {copiedKey === 'authUrl'
                      ? t('providers:oauth.copied')
                      : t('providers:oauth.copyLink')}
                  </Button>
                </div>

                {/* 远程访问 / 手机访问兜底：手动粘贴浏览器重定向 URL */}
                {isManualFallbackPrompt && activePrompt && (
                  <Collapsible open={manualOpen} onOpenChange={setManualOpen}>
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="group flex w-full items-center gap-1.5 py-1 text-left text-xs text-content-muted hover:text-content"
                      >
                        <ChevronDown
                          className="size-3.5 transition-transform group-data-[state=open]:rotate-180"
                          aria-hidden="true"
                        />
                        <span>{t('providers:oauth.manualCallbackToggle')}</span>
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <form
                        className="mt-2 flex flex-col gap-2 rounded-md border border-stroke-soft bg-surface-subtle p-3"
                        onSubmit={(event: FormEvent) => {
                          event.preventDefault()
                          if (manualValue.trim()) {
                            void submitPrompt(manualValue.trim(), activePrompt.promptId)
                          }
                        }}
                      >
                        <p className="text-xs text-content-muted">
                          {t('providers:oauth.manualCallbackHint')}
                        </p>
                        <div className="flex items-center gap-2">
                          <Input
                            value={manualValue}
                            disabled={submitting}
                            className="min-w-0 flex-1 font-mono text-xs"
                            placeholder={
                              activePrompt.placeholder ||
                              'http://127.0.0.1:.../oauth2callback?code=...'
                            }
                            onChange={(event) => setManualValue(event.target.value)}
                          />
                          <Button
                            type="submit"
                            size="sm"
                            disabled={submitting || !manualValue.trim()}
                            loading={submitting}
                          >
                            {t('providers:oauth.submitCallback')}
                          </Button>
                        </div>
                      </form>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
            )}

            {/* 阻塞式交互提问（如选择登录方式、输入 GitHub Enterprise 域名或手动授权码） */}
            {isBlockingPrompt && activePrompt && (
              <div className="space-y-2.5 rounded-md border border-stroke p-3.5">
                <p className="text-xs font-medium text-content">{activePrompt.message}</p>
                {activePrompt.type === 'select' && activePrompt.options ? (
                  <div className="flex flex-col gap-1.5">
                    {activePrompt.options.map((option) => (
                      <Button
                        key={option.id}
                        type="button"
                        variant="secondary"
                        className="h-auto justify-start py-2 text-left"
                        disabled={submitting}
                        onClick={() => void submitPrompt(option.id, activePrompt.promptId)}
                      >
                        <span className="flex flex-col items-start gap-0.5">
                          <span className="text-sm font-medium">{option.label}</span>
                          {option.description && (
                            <span className="text-xs font-normal text-content-muted">
                              {option.description}
                            </span>
                          )}
                        </span>
                      </Button>
                    ))}
                  </div>
                ) : (
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(event: FormEvent) => {
                      event.preventDefault()
                      void submitPrompt(promptValue, activePrompt.promptId)
                    }}
                  >
                    <Input
                      type={activePrompt.type === 'secret' ? 'password' : 'text'}
                      value={promptValue}
                      disabled={submitting}
                      placeholder={activePrompt.placeholder || ''}
                      className="min-w-0 flex-1 font-mono text-xs"
                      onChange={(event) => setPromptValue(event.target.value)}
                    />
                    <Button type="submit" size="sm" disabled={submitting} loading={submitting}>
                      {t('providers:oauth.continue')}
                    </Button>
                  </form>
                )}
              </div>
            )}

            {/* 补充说明 */}
            {session?.infoMessages?.length ? (
              <div className="space-y-1 text-xs text-content-muted">
                {session.infoMessages.map((info, index) => (
                  <p key={index} className="leading-relaxed">
                    {info.message}
                    {info.links?.map((link) => (
                      <a
                        key={link.url}
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-web-preview="off"
                        className="ml-1.5 text-content underline underline-offset-2"
                      >
                        {link.label || link.url}
                      </a>
                    ))}
                  </p>
                ))}
              </div>
            ) : null}

            {error && <FeatureAlert className="mt-0">{error}</FeatureAlert>}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" className="max-[650px]:h-11" onClick={handleClose}>
            {t('common:ui.cancel')}
          </Button>
          {selectedId && needsPreNotice && !session && !starting && (
            <Button
              type="button"
              className="max-[650px]:h-11"
              onClick={() => void beginLogin(selectedId)}
            >
              <KeyRound className="size-3.5" />
              {t('providers:oauth.continueInBrowser')}
            </Button>
          )}
          {selectedId && session?.status === 'failed' && (
            <Button
              type="button"
              className="max-[650px]:h-11"
              onClick={() => void beginLogin(selectedId)}
            >
              <RefreshCw className="size-3.5" />
              {t('common:pageTemplate.retry')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
