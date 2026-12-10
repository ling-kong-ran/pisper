import './provider-messages'
// 设置 › 模型的“提供方”分区（方向 A，效果图 desktop-settings-light.png、样稿 settings.html）：
// 每个提供方一行（字母标记 · 名称 · 密钥与模型数 · 右侧“已连接 / 未连接”），与功能页同一个 FeatureRow；
// 展开一行在原位编辑：启用开关与操作菜单 → 标签在左的连接表单 → 模型细线表 → 保存。同一时刻只展开一行。
// 原先左“连接”导航卡 + 右详情卡、灰底分区头、卡片套卡片的两栏工作台随之删除。视觉模型不再要求独立连接。
import { useId, useState, type ReactNode } from 'react'
import {
  Brain,
  Check,
  Clock,
  Copy,
  Image,
  KeyRound,
  LogOut,
  MessageSquare,
  MoreHorizontal,
  Plus,
  SlidersHorizontal,
  Star,
  Trash2,
  Video,
} from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { FeatureList, FeatureRow, FeatureSection } from '@/components/app/FeaturePage'
import { StarOrbit } from '@/components/StarOrbit'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges'
import { cn } from '@/lib/utils'
import { providerApiOptions } from './provider-constants'
import { formatOAuthRemaining, oauthNeedsAttention } from './oauth-expiry'
import {
  ProviderConnectionEditor,
  isProviderConnectionDirty,
  type ProviderConnectionDraft,
} from './ProviderConnectionEditor'
import { ProviderModelEditor } from './ProviderModelEditor'
import { getProviderWorkbenchState } from './provider-workbench-state'
import { SettingsField, SettingsSwitch } from './settings-primitives'
import type { ConfigData, ProviderConfig, ProviderModel } from './config-types'
type Props = {
  config: ConfigData
  selectedProviderId: string
  onSelectProvider: (id: string) => void
  toggling: string
  settingDefault: string
  settingModel: string
  deletingModel: string
  loggingOut?: string
  onSave: (config: ConfigData) => void
  onClone: (provider: ProviderConfig) => void
  onDelete: (provider: ProviderConfig) => void | Promise<void>
  onDeleteModel: (provider: ProviderConfig, model: ProviderModel) => void | Promise<void>
  onToggle: (provider: ProviderConfig, enabled: boolean) => void | Promise<void>
  onSetDefault: (provider: ProviderConfig) => void | Promise<void>
  onSetDefaultModel: (provider: ProviderConfig, model: string) => void | Promise<void>
  // 列表顶部/底部的「添加提供方（API 密钥）」入口；未提供时（如独立夹具）不渲染。
  onAddConnection?: () => void
  // 官方账号订阅 OAuth 登录 / 续期入口。
  onOpenOAuth?: (providerId?: string) => void
  onLogoutOAuth?: (provider: ProviderConfig) => void | Promise<void>
  // 分区标题右侧的读数（本地配置自动接入的计数）。
  meta?: ReactNode
}

// 字母标记：多词名称取前两个词首字母（OpenAI Codex → OA），单词取前两个字符（Anthropic → An）。
// 用 Array.from 按码点切分，避免把代理对或 CJK 字符截成半个。
function providerMark(name: string) {
  const words = name
    .trim()
    .split(/[\s_\-/.]+/)
    .filter(Boolean)
  if (words.length > 1) return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase()
  const chars = Array.from(words[0] || '?')
  return chars[0].toUpperCase() + (chars[1] || '')
}

// 上下文窗口用紧凑读数（1.05M / 200K），配合等宽数字右对齐成列。
function formatContextWindow(tokens?: number) {
  if (!tokens) return '—'
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(tokens)
}

// 窗口读数：只是默认估算时加“≈”并给出原因，提醒用户点开模型填写实际大小。
function ContextWindowValue({ model }: { model: ProviderModel }) {
  const { t } = useI18n()
  if (model.contextWindowSource !== 'estimated')
    return <>{formatContextWindow(model.contextWindow)}</>
  const hint = t('providers:modelEditor.contextWindowEstimatedShort')
  return (
    <span className="text-warning-strong" title={hint} data-context-window-estimated>
      ≈{formatContextWindow(model.contextWindow)}
      <span className="sr-only"> {hint}</span>
    </span>
  )
}

function providerApiLabel(api: string) {
  return providerApiOptions(api).find(([value]) => value === api)?.[1] || api
}

// 模型行列宽：ID / 名称 / 上下文 / 能力 / 操作；详情窄时（手机）只保留 ID 列与操作列，其余读数折到 ID 下方。
const MODEL_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 @min-[560px]/card:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_64px_76px_minmax(88px,auto)]'

export function ProviderWorkbench(props: Props) {
  const { t } = useI18n()
  const draftsId = useId()
  const { providers, defaultId } = getProviderWorkbenchState(props.config, props.selectedProviderId)
  // 展开的行就是正在编辑的提供方；'' 表示全部收起（进入页面时的默认）。
  const expanded = providers.find((provider) => provider.id === props.selectedProviderId)
  // 草稿仅在本次页面驻留期间存活，收起或换展开另一行都不丢编辑，也不落盘密钥。
  const [drafts, setDrafts] = useState<Record<string, ProviderConnectionDraft | undefined>>({})
  const [connectionSaving, setConnectionSaving] = useState(false)
  const [editing, setEditing] = useState<{
    provider: ProviderConfig
    model?: ProviderModel
  } | null>(null)
  const busy = Boolean(
    connectionSaving ||
    props.settingDefault ||
    props.settingModel ||
    props.toggling ||
    props.deletingModel ||
    props.loggingOut,
  )
  useUnsavedChanges({
    id: `provider-drafts-${draftsId}`,
    dirty: providers.some((provider) =>
      Boolean(drafts[provider.id] && isProviderConnectionDirty(provider, drafts[provider.id]!)),
    ),
    saving: busy,
    discard: () => setDrafts({}),
  })
  const capabilityLabels = {
    chat: t('providers:modelEditor.chat'),
    image: t('providers:modelEditor.image'),
    video: t('providers:modelEditor.video'),
    reasoning: t('providers:modelEditor.reasoning'),
  }
  const capabilityIcons = (model: ProviderModel) => {
    const capabilities = model.capabilities || [model.kind]
    const items = (
      [
        ['chat', MessageSquare, capabilities.includes('chat')],
        ['image', Image, capabilities.includes('image')],
        ['video', Video, capabilities.includes('video')],
        ['reasoning', Brain, Boolean(model.reasoning) && capabilities.includes('chat')],
      ] as const
    ).filter(([, , shown]) => shown)
    return items.map(([key, Icon]) => (
      <span key={key} title={capabilityLabels[key]} className="inline-flex">
        <Icon size={13} aria-hidden="true" />
        <span className="sr-only">{capabilityLabels[key]}</span>
      </span>
    ))
  }
  // 行里第二行的读数：密钥状态 · 模型数 · 协议。
  const keyState = (provider: ProviderConfig) =>
    provider.configured
      ? t('config:providerWorkbench.keyConfigured')
      : provider.id === 'openai-codex'
        ? t('config:configPage.codexCLILoginRequired')
        : t('config:configPage.apiKeyRequired')
  // 右侧状态：已连接带 ✓；OAuth 临期或已过期时提前在收起行直接弹出「重新登录」按钮。
  const connectionState = (provider: ProviderConfig) => {
    const oauthStatus = provider.oauthStatus
    if (!provider.configured) return t('config:providerWorkbench.notConnected')
    if (!provider.enabled) return t('config:configPage.disabled2')
    if (oauthStatus && oauthNeedsAttention(oauthStatus)) {
      const expired = oauthStatus.status === 'expired'
      return (
        <span className="inline-flex items-center gap-2">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-warning-strong">
            <Clock className="size-3.5" aria-hidden="true" />
            {expired
              ? t('providers:oauth.expiredBadge')
              : t('providers:oauth.expiringBadge', {
                  remaining: formatOAuthRemaining(oauthStatus.remainingMs, t),
                })}
          </span>
          {props.onOpenOAuth && (
            <Button
              type="button"
              variant={expired ? 'default' : 'secondary'}
              size="sm"
              className="h-7 gap-1 px-2 text-xs max-[650px]:min-h-11 pointer-coarse:min-h-11"
              onClick={(event) => {
                event.stopPropagation()
                props.onOpenOAuth?.(provider.id)
              }}
            >
              <KeyRound className="size-3" aria-hidden="true" />
              {t('config:oauth.relogin')}
            </Button>
          )}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 text-content-secondary">
        <Check className="size-3.5" aria-hidden="true" />
        {t('config:providerWorkbench.connected')}
      </span>
    )
  }

  const renderModelList = (selected: ProviderConfig) => (
    <>
      <div className="mt-2 flex min-h-10 items-center gap-2 border-t border-stroke-soft pt-2">
        <h3 className="text-[13px] font-medium text-content-muted">
          {t('config:providerWorkbench.models')}
          <span className="tabular-nums"> · {selected.models.length}</span>
        </h3>
        {!selected.fixedModels && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="ml-auto pointer-coarse:h-11 max-[650px]:h-11"
            disabled={busy}
            onClick={() => setEditing({ provider: selected })}
          >
            <Plus size={14} />
            {t('providers:modelEditor.add')}
          </Button>
        )}
      </div>
      {selected.models.length > 0 && (
        <div
          className={cn(
            MODEL_GRID,
            'hidden h-8 text-xs font-medium text-content-muted @min-[560px]/card:grid',
          )}
        >
          <span>{t('providers:modelEditor.id')}</span>
          <span>{t('config:configPage.displayName')}</span>
          <span className="text-right">{t('config:providerWorkbench.contextColumn')}</span>
          <span>{t('providers:modelEditor.capabilities')}</span>
          <span aria-hidden="true" />
        </div>
      )}
      {selected.models.map((model) => {
        const isDefaultModel = selected.defaultModel === model.id
        return (
          <div
            key={model.id}
            data-provider-model={model.id}
            className={cn(
              MODEL_GRID,
              'min-h-11.5 border-t border-stroke-soft py-px text-sm text-content-secondary',
            )}
          >
            <button
              type="button"
              onClick={() => setEditing({ provider: selected, model })}
              disabled={busy}
              className="flex min-h-11 min-w-0 flex-col justify-center rounded-xs py-1 text-left"
              aria-label={t('providers:modelEditor.editNamed', {
                name: model.name || model.id,
              })}
            >
              <span className="block truncate font-mono text-[12.5px] text-content">
                {model.id}
              </span>
              {/* 窄详情：名称、上下文与能力折叠为 ID 下的一行读数。 */}
              <span className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-content-muted @min-[560px]/card:hidden">
                <span className="min-w-0 truncate">{model.name || model.id}</span>
                <span className="tabular-nums">
                  <ContextWindowValue model={model} />
                </span>
                {capabilityIcons(model)}
              </span>
            </button>
            <span className="hidden min-w-0 truncate text-content @min-[560px]/card:block">
              {model.name || model.id}
            </span>
            <span className="hidden text-right tabular-nums @min-[560px]/card:block">
              <ContextWindowValue model={model} />
            </span>
            <span className="hidden items-center gap-2 text-content-muted @min-[560px]/card:flex">
              {capabilityIcons(model)}
            </span>
            <div className="flex items-center justify-end gap-0.5">
              {model.kind === 'chat' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className={cn(
                    'pointer-coarse:size-11 max-[650px]:size-11',
                    // 默认模型的实心星是状态读数而非禁用控件，保持满不透明度。
                    isDefaultModel && 'text-star disabled:opacity-100 aria-disabled:opacity-100',
                  )}
                  aria-label={t('config:configPage.providerDefaultModel') + ': ' + model.id}
                  title={t('config:configPage.providerDefaultModel')}
                  aria-pressed={isDefaultModel}
                  disabled={busy || !selected.configured || isDefaultModel}
                  onClick={() => void props.onSetDefaultModel(selected, model.id)}
                >
                  <Star size={15} className={cn(isDefaultModel && 'fill-current')} />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="pointer-coarse:size-11 max-[650px]:size-11"
                aria-label={t('providers:modelEditor.optionsNamed', { name: model.id })}
                disabled={busy}
                onClick={() => setEditing({ provider: selected, model })}
              >
                <SlidersHorizontal size={14} />
              </Button>
              {!selected.fixedModels && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="hover:bg-danger-soft hover:text-danger pointer-coarse:size-11 max-[650px]:size-11"
                  disabled={busy}
                  aria-label={t('providers:modelEditor.deleteNamed', {
                    name: model.name || model.id,
                  })}
                  title={t('providers:modelEditor.delete')}
                  onClick={() => void props.onDeleteModel(selected, model)}
                >
                  <Trash2 size={14} />
                </Button>
              )}
            </div>
          </div>
        )
      })}
    </>
  )

  const detail = (selected: ProviderConfig) => {
    const isOAuth = selected.authMode === 'oauth'
    const oauthStatus = selected.oauthStatus
    const oauthNeedsRenewal = oauthNeedsAttention(oauthStatus)
    return (
      <div className="@container/card min-w-0" data-provider-detail={selected.id}>
        {/* 详情第一行：等宽 id、启用开关与操作菜单（设为默认、复制、删除）。 */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-stroke-soft py-2">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-content-muted">
            {selected.id}
          </span>
          <span className="flex items-center gap-2 text-sm text-content-secondary">
            <span aria-hidden="true">{t('config:configPage.enabled')}</span>
            <SettingsSwitch
              value={selected.configured && selected.enabled}
              disabled={!selected.configured || busy}
              onChange={() => void props.onToggle(selected, !selected.enabled)}
              ariaLabel={t('config:configPage.providerEnabled', { name: selected.name })}
            />
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="pointer-coarse:size-11 max-[650px]:size-11"
                aria-label={t('config:providerWorkbench.actions')}
              >
                <MoreHorizontal size={16} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={
                  selected.id === defaultId ||
                  !selected.configured ||
                  !selected.enabled ||
                  !selected.defaultModel ||
                  busy
                }
                onSelect={() => void props.onSetDefault(selected)}
              >
                <Star size={14} />
                {t('config:configPage.setAsDefaultProvider')}
              </DropdownMenuItem>
              {!isOAuth && (
                <DropdownMenuItem disabled={busy} onSelect={() => props.onClone(selected)}>
                  <Copy size={14} />
                  {t('config:configPage.cloneProvider')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                className="text-destructive"
                disabled={busy}
                onSelect={() => void props.onDelete(selected)}
              >
                <Trash2 size={14} />
                {t('config:configPage.deleteProvider')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* OAuth 订阅型提供方：展示账号登录状态、提前续期按钮与只读官方端点，不显示 API Key 框。 */}
        {isOAuth ? (
          <div className="min-w-0">
            <div className="divide-y divide-stroke-soft">
              <SettingsField
                label={t('providers:oauth.accountSubscription')}
                help={
                  oauthStatus?.status === 'expired'
                    ? t('providers:oauth.detailExpiredHint')
                    : oauthStatus?.status === 'expiring_soon'
                      ? t('providers:oauth.detailExpiringHint', {
                          remaining: formatOAuthRemaining(oauthStatus.remainingMs, t),
                        })
                      : oauthStatus?.expiresAt
                        ? t('providers:oauth.detailValidUntilHint', {
                            remaining: formatOAuthRemaining(oauthStatus.remainingMs, t),
                          })
                        : t('providers:oauth.detailConnectedHint')
                }
              >
                <div className="flex flex-wrap items-center gap-2">
                  {props.onOpenOAuth && (
                    <Button
                      type="button"
                      variant={oauthNeedsRenewal ? 'default' : 'secondary'}
                      size="sm"
                      className="max-[650px]:h-11"
                      disabled={busy}
                      onClick={() => props.onOpenOAuth?.(selected.id)}
                    >
                      <KeyRound size={14} />
                      {selected.configured
                        ? t('config:oauth.relogin')
                        : t('providers:oauth.signIn')}
                    </Button>
                  )}
                  {selected.configured && props.onLogoutOAuth && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-content-muted hover:text-danger max-[650px]:h-11"
                      disabled={busy}
                      loading={props.loggingOut === selected.id}
                      onClick={() => void props.onLogoutOAuth?.(selected)}
                    >
                      <LogOut size={14} />
                      {t('providers:oauth.logout')}
                    </Button>
                  )}
                </div>
              </SettingsField>
              <SettingsField
                label={t('config:configPage.apiProtocol')}
                help={<span className="font-mono">{selected.api}</span>}
              >
                <div className="min-w-0 space-y-0.5 text-sm text-content-secondary">
                  <div>{providerApiLabel(selected.api)}</div>
                  {selected.baseUrl && (
                    <div className="truncate font-mono text-xs text-content-muted">
                      {selected.baseUrl}
                    </div>
                  )}
                </div>
              </SettingsField>
            </div>
            {renderModelList(selected)}
          </div>
        ) : (
          <ProviderConnectionEditor
            key={selected.id}
            provider={selected}
            draft={
              drafts[selected.id] ?? {
                name: selected.name,
                api: selected.api,
                baseUrl: selected.baseUrl || '',
                apiKey: '',
              }
            }
            onDraftChange={(draft) =>
              setDrafts((current) => ({ ...current, [selected.id]: draft }))
            }
            onSavingChange={setConnectionSaving}
            onSave={props.onSave}
          >
            {renderModelList(selected)}
          </ProviderConnectionEditor>
        )}
      </div>
    )
  }

  return (
    <FeatureSection
      data-config-card="models-connections"
      data-model-provider-list
      title={t('config:providerWorkbench.providers')}
      count={providers.length}
      meta={props.meta}
      actions={
        (props.onOpenOAuth || props.onAddConnection) && (
          <>
            {props.onOpenOAuth && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-connect-subscription
                disabled={busy}
                onClick={() => props.onOpenOAuth?.()}
              >
                <KeyRound size={14} />
                {t('providers:oauth.connectSubscription')}
              </Button>
            )}
            {props.onAddConnection && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={props.onAddConnection}
              >
                <Plus size={14} />
                {t('providers:oauth.addApiKey')}
              </Button>
            )}
          </>
        )
      }
    >
      {providers.length > 0 ? (
        <FeatureList>
          {providers.map((provider) => {
            const isDefault = provider.id === defaultId
            const open = expanded?.id === provider.id
            return (
              <FeatureRow
                key={provider.id}
                data-provider-row={provider.id}
                icon={
                  <span className="text-[13px] font-semibold text-content-secondary">
                    {providerMark(provider.name)}
                  </span>
                }
                name={provider.name}
                // 已连接时右边已经写明状态；订阅连接简明标出“账号订阅”。
                description={[
                  ...(provider.configured
                    ? provider.authMode === 'oauth'
                      ? [t('providers:oauth.accountSubscription')]
                      : []
                    : [keyState(provider)]),
                  t('config:configPage.countModels', { count: provider.models.length }),
                  providerApiLabel(provider.api),
                ].join(' · ')}
                status={
                  <>
                    {isDefault && (
                      <Badge variant="outline" data-provider-default className="mr-2">
                        {t('config:providerWorkbench.default')}
                      </Badge>
                    )}
                    {connectionState(provider)}
                  </>
                }
                expanded={open}
                onExpandedChange={(next) => props.onSelectProvider(next ? provider.id : '')}
                toggleLabel={t('config:providerWorkbench.toggleProvider', { name: provider.name })}
                // 收起时传 null（不是 undefined）：FeatureRow 据此认出这是可展开的行。
                detail={open ? detail(provider) : null}
              />
            )
          })}
        </FeatureList>
      ) : (
        <div className="grid min-h-48 place-content-center justify-items-center gap-2 border-y border-stroke px-6 py-8 text-center">
          <StarOrbit size={40} className="mb-1" />
          <p className="text-sm font-medium text-content">
            {t('config:providerWorkbench.noConnections')}
          </p>
          <p className="max-w-sm text-xs text-content-muted">
            {t('config:providerWorkbench.addConnectionHint')}
          </p>
          {props.onOpenOAuth && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2 max-[650px]:h-11"
              onClick={() => props.onOpenOAuth?.()}
            >
              <KeyRound size={14} />
              {t('providers:oauth.connectSubscription')}
            </Button>
          )}
        </div>
      )}
      {props.onAddConnection && (
        <button
          type="button"
          data-add-provider
          disabled={busy}
          onClick={props.onAddConnection}
          className="flex min-h-[52px] w-full min-w-0 items-center gap-2.5 border-b border-stroke text-left text-sm text-content-secondary transition-colors duration-(--d-fast) hover:text-content focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50"
        >
          <Plus size={16} aria-hidden="true" className="flex-none text-content-muted" />
          <span className="flex-none">{t('config:providerWorkbench.addProvider')}</span>
          <span className="min-w-0 truncate text-xs text-content-muted">
            {t('config:providerWorkbench.addProviderHint')}
          </span>
        </button>
      )}
      {editing && (
        <ProviderModelEditor
          provider={editing.provider}
          model={editing.model}
          onSave={props.onSave}
          onClose={() => setEditing(null)}
        />
      )}
    </FeatureSection>
  )
}
