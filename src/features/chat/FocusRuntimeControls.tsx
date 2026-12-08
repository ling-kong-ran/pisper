// 输入框的模型芯片（模型 · 思考强度）与弹层里的上下文用量、详细统计。
import { useId, useRef, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, ChevronsUpDown } from 'lucide-react'
import type { I18nValues } from '@/app/i18n'
import { useI18n } from '@/app/use-i18n'
import { LevelSlider } from '@/components/app/LevelSlider'
import { PopoverSheet } from '@/components/app/PopoverSheet'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Slider } from '@/components/ui/slider'
import { formatTokenCount } from '@/lib/format'
import { compactModelName } from '@/lib/model-display'
import { cn } from '@/lib/utils'
import type { EntityRecord, ModelOption } from '@/types/chat'
import { chatApi } from './chat-api'
import {
  compactionThresholdClamped,
  compactionTriggerTokens,
  type CompactionPreference,
  type CompactionPreferenceInput,
  type CompactionThresholdMode,
} from './compaction-threshold'
import { ContextBreakdownMeter, ContextCapacityBar } from './ContextBreakdownMeter'
import { COMPOSER_PHONE_TARGET_CLASSES } from './focus-session-composer-bits'
import { formatRunDuration } from './run-activity'

type Translate = (message: string, values?: I18nValues) => string

// 由模型 key 解析展示名（Provider · 模型），未收录时退化为 key 末段。
// 模型芯片只需要这三项：会话页的 ModelOption 与新任务的 LaunchModelOption 都满足。
type ModelChoice = Pick<ModelOption, 'key' | 'label' | 'providerName'>

function resolveModelLabel(model: string, models: ModelChoice[]) {
  const current = models.find((item) => item.key === model)
  return current ? `${current.providerName} · ${current.label}` : model.split('/').at(-1) || model
}

// 一个数字一块卡片：标题在上、数字在下，比一长串“标题 …… 数字”好扫。
function StatTile({
  label,
  value,
  wide = false,
  usageKey,
  title,
}: {
  label: string
  value: string
  wide?: boolean
  usageKey?: string
  title?: string
}) {
  return (
    <div
      className={cn(
        'grid min-w-0 gap-0.5 rounded-[var(--r-md)] bg-surface-subtle px-2 py-1.5 dark:bg-surface-active',
        wide && 'col-span-2',
      )}
      data-usage-row={usageKey}
      title={title}
    >
      <span className="truncate text-[11px] leading-4 text-content-muted">{label}</span>
      <strong className="truncate text-[13px] leading-4 font-medium text-content">{value}</strong>
    </div>
  )
}

// 详细数据统计面板：在上下文用量弹窗中展示当前模型、token 用量与请求时序
// （首字平均耗时/平均响应时长）。timing 由 runtime 随 sessionUsage 上报并持久化。
export function SessionStatsPanel({
  model,
  availableModels,
  sessionUsage,
}: {
  model?: string
  availableModels?: ModelOption[]
  sessionUsage?: EntityRecord | null
}) {
  const { t, language } = useI18n()
  const timing =
    sessionUsage?.timing && typeof sessionUsage.timing === 'object' ? sessionUsage.timing : null
  const firstTokenSamples = Math.max(0, Number(timing?.firstTokenSamples) || 0)
  const recordedRequests = Math.max(0, Number(timing?.requests) || 0)
  const avgFirstToken =
    firstTokenSamples > 0 ? Number(timing?.firstTokenTotalMs) / firstTokenSamples : null
  const avgDuration =
    recordedRequests > 0 ? Number(timing?.durationTotalMs) / recordedRequests : null
  // 缓存统计与状态栏同语义：上游从未回传过非零缓存用量时不可知，
  // 显示「—」而不是把缺失当成 0（见 stream-projection 的 cacheReported）。
  const cacheKnown = Boolean(sessionUsage?.cacheReported)
  const rows: Array<[string, string]> = [
    [
      t('chat:focusSession.statCurrentModel'),
      model ? resolveModelLabel(model, availableModels || []) : '—',
    ],
    [t('chat:focusSession.statInputTokens'), formatTokenCount(sessionUsage?.input)],
    [t('chat:focusSession.statOutputTokens'), formatTokenCount(sessionUsage?.output)],
    [
      t('chat:focusSession.statCacheReadTokens'),
      cacheKnown ? formatTokenCount(sessionUsage?.cacheRead) : '—',
    ],
    [
      t('chat:focusSession.statCacheWriteTokens'),
      cacheKnown ? formatTokenCount(sessionUsage?.cacheWrite) : '—',
    ],
    [t('chat:focusSession.statReasoningTokens'), formatTokenCount(sessionUsage?.reasoning)],
    [t('chat:focusSession.statRequests'), String(Math.max(0, Number(sessionUsage?.requests) || 0))],
    [
      t('chat:focusSession.statAvgFirstToken'),
      avgFirstToken == null ? '—' : formatRunDuration(avgFirstToken, language),
    ],
    [
      t('chat:focusSession.statAvgDuration'),
      avgDuration == null ? '—' : formatRunDuration(avgDuration, language),
    ],
  ]
  return (
    <div
      className="session-stats-panel grid grid-cols-2 gap-1"
      aria-label={t('chat:focusSession.sessionStats')}
    >
      {/* 标题由外层的展开开关“详细统计”给出，这里不再重复一遍。 */}
      {rows.map(([label, value], index) => (
        <StatTile key={label} label={label} value={value} wide={index === 0} />
      ))}
      <small className="col-span-2 text-[11px] leading-4 text-content-muted">
        {t('chat:focusSession.sessionStatsHint')}
      </small>
    </div>
  )
}

// 模型芯片弹层底部的用量段（规格 v2 第 2.5 / 4.3 节）：上下文用量、本会话 tok、缓存命中，
// 以及自动压缩阈值与详细统计。原来页头的上下文环与“+ › 详情”里的读数都收到这里。
// 只写真实拿到的数：上下文窗口未知时整段不显示，缓存命中未上报时写“—”并说明原因。
export function ContextUsageSection({
  sessionId,
  usage,
  sessionUsage,
  model,
  availableModels,
  onThresholdChange,
}: {
  sessionId?: string
  usage?: EntityRecord | null
  sessionUsage?: EntityRecord | null
  model?: string
  availableModels?: ModelOption[]
  onThresholdChange?: (
    input: CompactionPreferenceInput | number,
  ) => Promise<CompactionPreference | void> | void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const contextWindow = Number(usage?.contextWindow) || 0
  const compactAtPercent = usage?.compactAtPercent == null ? 80 : Number(usage.compactAtPercent)
  const currentThreshold = Number.isFinite(compactAtPercent) ? Math.round(compactAtPercent) : 80
  const preferenceQuery = useQuery({
    queryKey: ['settings', 'compaction'],
    queryFn: () => chatApi.getCompactionPreference(),
    staleTime: 30_000,
  })
  const preference = preferenceQuery.data
  const preferenceMode: CompactionThresholdMode =
    preference?.mode === 'tokens' ? 'tokens' : 'percent'
  const preferencePercent = preference?.percent ?? currentThreshold
  const preferenceTokens = preference?.tokens ?? 250_000
  const [draft, setDraft] = useState<{
    mode: CompactionThresholdMode
    percent: number
    tokens: string
  } | null>(null)
  const fields = draft ?? {
    mode: preferenceMode,
    percent: preferencePercent,
    tokens: String(preferenceTokens),
  }
  const [savingThreshold, setSavingThreshold] = useState(false)
  const pendingSave = useRef(false)
  const [thresholdError, setThresholdError] = useState('')
  const hintId = useId()

  // 弹层打开时才挂载，这里才去算。用量变了重算；旧 Runtime 没有这个接口时退回只有总量的条。
  const breakdownQuery = useQuery({
    queryKey: ['context-breakdown', sessionId, usage?.tokens ?? null, contextWindow],
    queryFn: ({ signal }) => chatApi.getContextBreakdown(String(sessionId), signal),
    enabled: Boolean(sessionId) && contextWindow > 0,
    retry: false,
    staleTime: 5_000,
    placeholderData: keepPreviousData,
  })
  const breakdown = breakdownQuery.data

  const known = usage?.percent != null && Number.isFinite(Number(usage.percent))
  const percent = known ? Math.max(0, Number(usage?.percent)) : null
  const processedTokens = Math.max(0, Number(sessionUsage?.processedTokens) || 0)
  const cacheHitRate = Number(sessionUsage?.cacheHitRate)
  const cacheRateKnown = sessionUsage?.cacheHitRate != null && Number.isFinite(cacheHitRate)
  // 刚压缩过模型还没返回用量时，总量写估算值（带 ≈），不写“—”。
  const usedText =
    usage?.tokens != null
      ? formatTokenCount(usage.tokens)
      : breakdown
        ? `≈${formatTokenCount(breakdown.usedTokens)}`
        : '—'
  const contextText = contextWindow
    ? `${usedText} / ${formatTokenCount(contextWindow)}${percent == null ? '' : ` · ${Math.round(percent)}%`}`
    : ''
  const compactionCapacityText =
    usage?.autoCompactEnabled && usage.compactionCapacityPercent != null
      ? t('chat:focusSession.contextUsageToCompactionTokensPercent', {
          percent: Math.round(Number(usage.compactionCapacityPercent)),
          tokens: formatTokenCount(usage.remainingBeforeCompaction),
        })
      : ''

  const min = preference?.minTokens ?? 16_000
  const max = preference?.maxTokens ?? 10_000_000
  const tokens = Number(fields.tokens)
  const validTokens =
    /^\d+$/.test(fields.tokens) && Number.isSafeInteger(tokens) && tokens >= min && tokens <= max
  const invalidTokens = fields.mode === 'tokens' && !validTokens && fields.tokens !== ''
  const dirty =
    fields.mode !== preferenceMode ||
    (fields.mode === 'tokens'
      ? validTokens && tokens !== preferenceTokens
      : fields.percent !== preferencePercent)
  const disabled = !preference || savingThreshold || !onThresholdChange
  const triggerInput = {
    ...fields,
    tokens: validTokens ? tokens : preferenceTokens,
    contextWindow,
    summaryReserveTokens: preference?.summaryReserveTokens ?? 16_384,
  }
  const trigger = compactionTriggerTokens(triggerInput)
  const tokensClamped = validTokens && compactionThresholdClamped(triggerInput)
  const discard = () => {
    setDraft(null)
    setThresholdError('')
  }
  const saveThreshold = async () => {
    if (
      pendingSave.current ||
      disabled ||
      !onThresholdChange ||
      !dirty ||
      (fields.mode === 'tokens' && !validTokens)
    )
      return
    pendingSave.current = true
    setSavingThreshold(true)
    setThresholdError('')
    try {
      const saved = await onThresholdChange(
        fields.mode === 'tokens'
          ? { mode: 'tokens', tokens }
          : { mode: 'percent', percent: fields.percent, thresholdPercent: fields.percent },
      )
      if (saved) queryClient.setQueryData(['settings', 'compaction'], saved)
      else await preferenceQuery.refetch()
      setDraft(null)
    } catch (error) {
      setDraft(null)
      setThresholdError(error instanceof Error ? error.message : String(error))
    } finally {
      pendingSave.current = false
      setSavingThreshold(false)
    }
  }
  const row = (label: string, value: string, key: string, title?: string) => (
    <div
      className="flex items-baseline justify-between gap-3 text-xs"
      data-usage-row={key}
      title={title}
    >
      <span className="shrink-0 text-content-muted">{label}</span>
      <strong className="min-w-0 truncate text-right font-medium text-content tabular-nums">
        {value}
      </strong>
    </div>
  )

  return (
    <div
      className="context-usage-section grid gap-1.5 border-t border-stroke-soft px-2 pt-2 pb-1.5"
      data-context-usage
    >
      {contextText && (
        <div className="grid gap-1.5">
          {row(t('board:composer.contextUsage'), contextText, 'context')}
          {breakdown ? (
            <ContextBreakdownMeter breakdown={breakdown} />
          ) : (
            <ContextCapacityBar
              percent={percent ?? 0}
              compactAtPercent={usage?.autoCompactEnabled ? compactAtPercent : null}
            />
          )}
        </div>
      )}
      <div className="grid grid-cols-2 gap-1">
        <StatTile
          label={t('board:composer.sessionTokens')}
          value={
            processedTokens > 0
              ? t('board:composer.tokens', { tokens: formatTokenCount(processedTokens) })
              : '—'
          }
          usageKey="tokens"
        />
        <StatTile
          label={t('board:composer.cacheHitLabel')}
          value={cacheRateKnown ? `${Math.round(Math.max(0, cacheHitRate))}%` : '—'}
          usageKey="cache"
          title={cacheRateKnown ? undefined : t('chat:focusSession.cacheHitRateUnavailable')}
        />
      </div>
      {contextWindow > 0 && (
        <details
          className="group/usage min-w-0 text-xs"
          // 弹层按可用高度滚动：展开后把统计内容滚进可视区，否则点了展开看不出变化。
          onToggle={(event) => {
            const details = event.currentTarget
            if (details.open)
              requestAnimationFrame(() => details.scrollIntoView({ block: 'nearest' }))
          }}
        >
          <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1 rounded-sm text-content-secondary hover:text-content focus-visible:outline-2 focus-visible:outline-focus max-[650px]:min-h-11 [&::-webkit-details-marker]:hidden">
            <ChevronRight
              size={13}
              aria-hidden="true"
              className="transition-transform duration-(--d-fast) group-open/usage:rotate-90"
            />
            {t('chat:focusSession.sessionStats')}
          </summary>
          <div className="grid gap-2 pt-1.5">
            <SessionStatsPanel
              model={model}
              availableModels={availableModels}
              sessionUsage={sessionUsage}
            />
            {compactionCapacityText && (
              <small className="text-content-muted">{compactionCapacityText}</small>
            )}
            <div className="flex items-center justify-between gap-2 font-medium text-content">
              <span>{t('chat:focusSession.autoCompactionThreshold')}</span>
              <output className="tabular-nums">
                {invalidTokens || !fields.tokens
                  ? '—'
                  : fields.mode === 'tokens'
                    ? formatTokenCount(trigger)
                    : t('chat:focusSession.compactionThresholdApprox', {
                        percent: fields.percent,
                        tokens: formatTokenCount(trigger),
                      })}
              </output>
            </div>
            <SegmentedControl
              size="sm"
              value={fields.mode}
              aria-label={t('chat:focusSession.compactionThresholdMode')}
              disabled={disabled}
              onValueChange={(mode: CompactionThresholdMode) => {
                setDraft({ ...fields, mode, tokens: String(preferenceTokens) })
                setThresholdError('')
              }}
              options={[
                { value: 'percent', label: t('chat:focusSession.compactionModePercent') },
                { value: 'tokens', label: t('chat:focusSession.compactionModeTokens') },
              ]}
            />
            {fields.mode === 'tokens' ? (
              <Input
                type="text"
                inputMode="numeric"
                value={fields.tokens}
                aria-label={t('chat:focusSession.compactionThresholdTokens')}
                aria-describedby={hintId}
                aria-invalid={invalidTokens}
                disabled={disabled}
                onChange={(event) => {
                  setDraft({ ...fields, tokens: event.target.value })
                  setThresholdError('')
                }}
                onBlur={() => {
                  if (!fields.tokens) setDraft({ ...fields, tokens: String(preferenceTokens) })
                  else if (validTokens) setDraft({ ...fields, tokens: String(tokens) })
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== 'Escape') return
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.key === 'Escape') discard()
                  else void saveThreshold()
                }}
              />
            ) : (
              <Slider
                min={10}
                max={95}
                step={1}
                value={[fields.percent]}
                className="h-5 w-full"
                aria-label={t('chat:focusSession.autoCompactionThreshold')}
                valueText={fields.percent + '%'}
                disabled={disabled}
                onValueChange={([percent]) => {
                  setDraft({ ...fields, percent })
                  setThresholdError('')
                }}
              />
            )}
            <div className="flex items-center justify-between gap-2">
              <small
                id={hintId}
                aria-live="polite"
                className={invalidTokens || thresholdError ? 'text-danger' : 'text-content-muted'}
              >
                {thresholdError ||
                  (invalidTokens
                    ? t('chat:focusSession.compactionTokenRange', { min, max })
                    : preferenceQuery.isLoading
                      ? t('common:pageTemplate.loading')
                      : preferenceQuery.isError
                        ? t('common:ui.actionFailed')
                        : savingThreshold
                          ? t('chat:focusSession.savingCompactionThreshold')
                          : tokensClamped
                            ? t('chat:focusSession.compactionThresholdClamped', {
                                tokens: formatTokenCount(trigger),
                              })
                            : '')}
              </small>
              {preferenceQuery.isError && !preference ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void preferenceQuery.refetch()}
                >
                  {t('common:pageTemplate.retry')}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled || !dirty || (fields.mode === 'tokens' && !validTokens)}
                  onClick={() => void saveThreshold()}
                >
                  {t('common:useAppDialog.save')}
                </Button>
              )}
            </div>
          </div>
        </details>
      )}
    </div>
  )
}

export function thinkingLevelLabel(t: Translate, level: string) {
  const thinkingLabels: Record<string, string> = {
    off: t('chat:focusSession.thinkingLabel.off'),
    minimal: t('chat:focusSession.thinkingLabel.minimal'),
    low: t('chat:focusSession.thinkingLabel.low'),
    medium: t('chat:focusSession.thinkingLabel.medium'),
    high: t('chat:focusSession.thinkingLabel.high'),
    xhigh: t('chat:focusSession.thinkingLabel.xhigh'),
    max: t('chat:focusSession.thinkingLabel.max'),
  }
  return thinkingLabels[level] || level
}

// 输入框右侧的模型芯片（规格 v2：模型 · 思考强度，弹层里选）：会话页与新任务共用这一个，
// 新任务另外传 thinkingIsDefault / onThinkingReset 表示“沿用模型默认档位”。
// 滑条只列当前后端/模型声明支持的档位。
export function ModelThinkingControl({
  model,
  models,
  onModelChange,
  thinkingLevel,
  levels,
  status,
  message,
  onThinkingChange,
  modelDisabled,
  thinkingDisabled,
  deferred = false,
  pendingModel = false,
  usage,
  sheet = false,
  side = 'top',
  thinkingIsDefault = false,
  onThinkingReset,
  triggerClassName,
}: {
  // 手机会话页：弹层换成底部表单（规格 7.2）。
  sheet?: boolean
  side?: 'top' | 'bottom'
  // 新任务：当前档位只是模型默认（没有显式选过）；onThinkingReset 让显式选择回到默认。
  thinkingIsDefault?: boolean
  onThinkingReset?: () => void
  triggerClassName?: string
  model: string
  models: ModelChoice[]
  onModelChange: (model: string) => void
  thinkingLevel: string
  levels: string[]
  status?: string
  message?: string
  onThinkingChange: (level: string) => Promise<void> | void
  modelDisabled?: boolean
  thinkingDisabled?: boolean
  deferred?: boolean
  pendingModel?: boolean
  // 弹层底部的用量段（ContextUsageSection）：上下文环从页头移到这里（规格 v2 第 2.5 节）。
  usage?: React.ReactNode
}) {
  const { t } = useI18n()
  // 切换思考等级期间锁住模型选择，避免两个请求交错。
  const [saving, setSaving] = useState(false)
  const currentModel = models.find((item) => item.key === model)
  // 芯片与列表都用精简名：带路径前缀的模型 ID 只显示最后一段，完整名称放在悬停提示与列表第二行。
  const modelLabels = models.map((item) => item.label)
  const fullModelLabel = currentModel?.label || model.split('/').at(-1) || ''
  const shortModelLabel = fullModelLabel
    ? compactModelName(fullModelLabel, modelLabels)
    : t('chat:focusSession.toolbarModel')
  const modelLabel =
    currentModel && models.some((item) => item.key !== model && item.label === fullModelLabel)
      ? `${model.split('/')[0]}/${shortModelLabel}`
      : shortModelLabel
  const providerGroups = [
    ...models.reduce((groups, item) => {
      const group = groups.get(item.providerName) || []
      group.push(item)
      return groups.set(item.providerName, group)
    }, new Map<string, ModelChoice[]>()),
  ]
  const supported = status !== 'unsupported' && levels.length > 0
  const effortLabel = supported ? thinkingLevelLabel(t, thinkingLevel || levels[0]) : '—'
  const effortHint = pendingModel
    ? t('chat:focusSession.thinkingAfterModelSwitch')
    : supported
      ? effortLabel
      : message ||
        (status === 'unsupported'
          ? t('chat:focusSession.thinkingLevelUnsupported')
          : t('chat:focusSession.loadingThinkingLevels'))
  const disabled = thinkingDisabled || saving || !supported || levels.length < 2
  const label = `${t('chat:focusSession.modelAndThinking')} · ${resolveModelLabel(model, models)} · ${effortHint}`
  const commit = async (level: string) => {
    setSaving(true)
    try {
      await onThinkingChange(level)
    } finally {
      setSaving(false)
    }
  }
  return (
    <PopoverSheet
      sheet={sheet}
      title={t('chat:focusSession.modelAndThinking')}
      align="end"
      side={side}
      sideOffset={8}
      className="model-effort-popover w-[272px] max-w-[calc(100vw_-_24px)] gap-0 p-1"
      trigger={
        <button
          type="button"
          className={cn(
            'model-effort-pill inline-flex h-[30px] min-w-0 max-w-[260px] cursor-pointer items-center gap-1.5 rounded-sm border border-transparent pr-1.5 pl-2.5 text-[13px] text-content transition-colors hover:bg-surface-hover disabled:cursor-default disabled:opacity-60 aria-expanded:bg-surface-hover max-[650px]:h-9 max-[650px]:gap-1 max-[650px]:rounded-full max-[650px]:bg-surface-muted max-[650px]:dark:bg-surface-active max-[650px]:px-3 max-[650px]:text-sm min-[651px]:pointer-coarse:h-11',
            COMPOSER_PHONE_TARGET_CLASSES,
            triggerClassName,
          )}
          aria-label={label}
          title={label}
        >
          <span className="min-w-0 truncate font-medium max-[650px]:hidden">{modelLabel}</span>
          {/* 手机胶囊照参考稿只写“模型”：具体模型与思考强度在点开的底部表单里看和改，
              无障碍标签与悬停提示里仍有完整的“模型 · 思考强度”。 */}
          <span className="hidden font-medium whitespace-nowrap max-[650px]:inline">
            {t('chat:focusSession.modelChipShort')}
          </span>
          <span aria-hidden="true" className="text-content-faint max-[650px]:hidden">
            ·
          </span>
          <span className="shrink-0 text-content-muted max-[650px]:hidden">
            {supported ? thinkingLevelLabel(t, thinkingLevel || levels[0]) : '—'}
          </span>
          <ChevronsUpDown
            size={14}
            className="shrink-0 text-content-muted max-[650px]:hidden"
            aria-hidden="true"
          />
        </button>
      }
    >
      {/* 上段选模型、下段调思考等级；分区标题让两个控件的作用一眼可辨。
            模型行带 1px 描边，而透明选择器只铺满内边距盒；行高取 52px，
            保证有无服务商副标题时可点区域都不低于 48px。 */}
      <div className="model-effort-model flex flex-col gap-1 p-1.5 pb-2">
        <span className="px-0.5 text-xs font-medium text-content-muted">
          {t('chat:focusSession.toolbarModel')}
        </span>
        {/* 模型直接列在弹层里（shadcn Command）：按服务商分组、超过 6 个时可搜索、当前模型打勾；
            不再套第二层下拉，长列表只在这一段里滚动，手机上滑动列表也不会误选。 */}
        <Command
          defaultValue={model}
          // 按子串匹配模型名与服务商：cmdk 默认的模糊匹配会把“sol”匹配到 Sonnet。
          filter={(value, search, keywords) =>
            [value, ...(keywords || [])]
              .join(' ')
              .toLowerCase()
              .includes(search.trim().toLowerCase())
              ? 1
              : 0
          }
          className="rounded-sm! border border-stroke-soft bg-transparent p-0"
          aria-label={t('chat:focusSession.currentChatModel')}
        >
          {models.length > 6 && <CommandInput placeholder={t('chat:focusSession.searchModels')} />}
          <CommandList className="max-h-56">
            <CommandEmpty className="py-4 text-xs text-content-muted">
              {models.length
                ? t('chat:focusSession.noMatchingModels')
                : t('chat:focusSession.noModelsAvailable')}
            </CommandEmpty>
            {!currentModel && model && (
              <CommandGroup>
                <CommandItem value={model} data-checked disabled>
                  <span className="min-w-0 truncate">{modelLabel}</span>
                </CommandItem>
              </CommandGroup>
            )}
            {providerGroups.map(([provider, items]) => (
              <CommandGroup key={provider} heading={provider}>
                {items.map((item) => {
                  const shortLabel = compactModelName(item.label, modelLabels)
                  return (
                    <CommandItem
                      key={item.key}
                      value={item.key}
                      keywords={[item.label, item.providerName]}
                      data-checked={item.key === model}
                      disabled={modelDisabled || saving}
                      onSelect={() => {
                        if (item.key !== model) onModelChange(item.key)
                      }}
                    >
                      {/* 列表里模型名换行而不截断：长 ID 截断后几个模型只剩相同的开头，分不出来。完整 ID 那行只作参考，可以截断。 */}
                      <span className="flex min-w-0 flex-col" title={item.label}>
                        <span className="wrap-anywhere">{shortLabel}</span>
                        {shortLabel !== item.label && (
                          <span className="truncate text-xs text-content-muted">{item.label}</span>
                        )}
                      </span>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </div>
      {supported && (
        <LevelSlider
          className="border-t border-stroke-soft p-1.5 pt-2"
          title={t('chat:focusSession.thinkingLevelTitle')}
          levels={levels}
          value={thinkingLevel}
          labelFor={(level) => thinkingLevelLabel(t, level)}
          onCommit={commit}
          disabled={disabled}
          ariaLabel={t('chat:focusSession.currentThinkingLevel')}
          trailing={
            thinkingIsDefault ? (
              <span className="shrink-0 text-xs text-content-faint">
                {t('chat:focusSession.thinkingModelDefault')}
              </span>
            ) : onThinkingReset ? (
              <button
                type="button"
                className="shrink-0 cursor-pointer rounded-sm text-xs text-content-muted underline-offset-2 hover:text-content hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                onClick={onThinkingReset}
              >
                {t('chat:focusSession.thinkingReset')}
              </button>
            ) : undefined
          }
        />
      )}
      {deferred && (
        <p className="px-2 pt-1 pb-2 text-xs leading-4 text-content-muted" role="status">
          {t('chat:focusSession.runtimeSelectionDeferred')}
        </p>
      )}
      {(!supported || levels.length === 1) && (
        <p
          className="border-t border-stroke-soft px-2 pt-2 pb-1.5 text-xs leading-relaxed text-content-muted"
          role="status"
        >
          {supported
            ? t('chat:focusSession.thinkingLevelFixed', { level: effortLabel })
            : effortHint}
        </p>
      )}
      {usage}
    </PopoverSheet>
  )
}
