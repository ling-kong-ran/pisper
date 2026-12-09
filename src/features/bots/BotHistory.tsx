import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { platformLabel } from './bot-labels'
import { RefreshCw } from 'lucide-react'
import { useI18n } from '@/app/use-i18n'
import { InlineEmptyState } from '@/components/app/PageState'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  BOT_PLATFORMS,
  fetchBotRuns,
  fetchBotVersions,
  restoreBotVersion,
  retryBotDelivery,
  type Bot,
  type BotRun,
  type BotRunHistory,
  type BotVersion,
} from './bots-api'

function dateLabel(value: string) {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
    : '–'
}

function useHistoryData<T>(
  botId: string,
  load: (id: string, signal: AbortSignal) => Promise<T>,
  revision: string,
) {
  const [data, setData] = useState<T>()
  const [failed, setFailed] = useState(false)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    void load(botId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setData(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [botId, load, revision, version])
  return { data, failed, reload: () => setVersion((v) => v + 1) }
}

const RunContext = createContext<{
  bot: Bot
  data?: BotRunHistory
  reload: () => void
  failed: boolean
} | null>(null)

export function BotRunProvider({ bot, children }: { bot: Bot; children: ReactNode }) {
  const state = useHistoryData(
    bot.id,
    fetchBotRuns,
    JSON.stringify([bot.enabled, bot.proactive, bot.activity?.status, bot.workspace.environmentId]),
  )
  return <RunContext.Provider value={{ bot, ...state }}>{children}</RunContext.Provider>
}

export function RefreshRuns() {
  const { t } = useI18n()
  const history = useContext(RunContext)
  return (
    <div className="flex items-center gap-1 text-xs text-content-muted">
      {history?.failed && <span role="alert">{t('bots:history.loadError')}</span>}
      <Button
        variant="ghost"
        size="sm"
        aria-label={t('bots:history.refresh')}
        onClick={history?.reload}
      >
        <RefreshCw />
      </Button>
    </div>
  )
}

function RunLine({ run, last }: { run: BotRun; last: boolean }) {
  const { t } = useI18n()
  const history = useContext(RunContext)
  const [busy, setBusy] = useState('')
  const [failed, setFailed] = useState(false)
  const [sent, setSent] = useState<string[]>([])
  const labels: Record<string, string> = {
    running: t('bots:history.running'),
    completed: t('bots:history.completed'),
    failed: t('bots:history.failed'),
    submitted: t('bots:history.submitted'),
    interrupted: t('bots:history.interrupted'),
    skipped: t('bots:history.skipped'),
    missed: t('bots:history.missed'),
  }
  const resend = async (id: string) => {
    if (!history || busy) return
    setBusy(id)
    setFailed(false)
    try {
      await retryBotDelivery(history.bot.id, run.id, id)
      setSent((previous) => [...previous, id])
      history.reload()
    } catch {
      setFailed(true)
    } finally {
      setBusy('')
    }
  }
  const time = dateLabel(run.startedAt)
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]"
      aria-busy={Boolean(busy)}
    >
      <span>{last ? t('bots:history.last', { time }) : time}</span>
      <span className={run.status === 'failed' ? 'text-destructive' : undefined}>
        {labels[run.status] || t('bots:history.unknown')}
      </span>
      {['completed', 'submitted'].includes(run.status) && (
        <span>
          {run.destination === 'room' ? t('bots:history.room') : t('bots:history.conversation')}
        </span>
      )}
      {run.legacyFailure && (
        <span className="text-destructive">{t('bots:history.deliveryFailed')}</span>
      )}
      {run.deliveries.map((item) => {
        const known = BOT_PLATFORMS.find((platform) => platform === item.platform)
        const platformName = known
          ? platformLabel(t, known)
          : item.platform === 'browser'
            ? t('bots:history.browser')
            : t('bots:history.owner')
        const target = [platformName, item.group].filter(Boolean).join(' · ')
        const retry = item.status === 'failed' && !sent.includes(item.id)
        return (
          <span key={item.id} className="flex min-w-0 flex-wrap items-center gap-1">
            <span>{target}</span>
            {retry ? (
              <>
                <span className="text-destructive">{t('bots:history.deliveryFailed')}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={Boolean(busy) || !history?.bot.enabled}
                  aria-label={t('bots:history.retryTo', { target })}
                  onClick={() => void resend(item.id)}
                >
                  {t('bots:history.retry')}
                </Button>
              </>
            ) : (
              <span role="status">{t('bots:history.sent')}</span>
            )}
          </span>
        )
      })}
      {failed && (
        <span role="alert" className="text-destructive">
          {t('bots:history.retryFailed')}
        </span>
      )}
    </div>
  )
}

export function RunHistory({ taskId }: { taskId: string }) {
  const { t } = useI18n()
  const history = useContext(RunContext)
  if (!history) return null
  const { data, failed } = history
  if (!data)
    return failed ? null : (
      <span role="status" className="text-xs text-content-muted">
        {t('bots:history.loading')}
      </span>
    )
  const runs = data.runs.filter((run) => run.taskId === taskId)
  const next = taskId === 'brief' || taskId === 'check' ? data.next[taskId] : ''
  if (!next && !runs.length && (taskId === 'brief' || taskId === 'check')) return null
  return (
    <div className="mt-1 space-y-1 text-xs text-content-muted">
      {next && (
        <div>
          {Date.parse(next) <= Date.now()
            ? t('bots:history.due')
            : t('bots:history.next', { time: dateLabel(next) })}
        </div>
      )}
      {runs.length ? (
        <RunLine key={runs[0].id} run={runs[0]} last />
      ) : (
        <span>{t('bots:history.never')}</span>
      )}
      {runs.length > 1 && (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button size="sm" variant="ghost">
              {t('bots:history.older', { count: runs.length - 1 })}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent tabIndex={0} className="max-h-60 space-y-2 overflow-auto">
            {runs.slice(1).map((run) => (
              <RunLine key={run.id} run={run} last={false} />
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  )
}

export function VersionList({
  bot,
  revision,
  onRestore,
  disabled,
}: {
  bot: Bot
  revision: number
  onRestore: (bot: Bot, kind: string) => void
  disabled: boolean
}) {
  const { t } = useI18n()
  const { data, failed, reload } = useHistoryData(
    bot.id,
    fetchBotVersions,
    JSON.stringify([revision, bot.instructions, bot.model, bot.thinking, bot.activity?.status]),
  )
  const [selected, setSelected] = useState<BotVersion | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const names: Record<string, string> = {
    instructions: t('bots:history.instructions'),
    model: t('bots:history.model'),
    thinking: t('bots:history.thinking'),
    skill: t('bots:history.skill'),
  }
  const label = (entry: BotVersion) =>
    [names[entry.kind] || entry.kind, entry.name].filter(Boolean).join(' · ')
  const restore = async () => {
    if (!selected || busy) return
    setBusy(true)
    setError(false)
    try {
      const updated = await restoreBotVersion(bot.id, selected.id)
      onRestore(updated, selected.kind)
      setSelected(null)
      reload()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  if (failed)
    return (
      <div role="alert">
        {t('bots:history.loadError')}{' '}
        <Button size="sm" variant="ghost" onClick={reload}>
          {t('bots:history.reload')}
        </Button>
      </div>
    )
  if (!data) return <span role="status">{t('bots:history.loading')}</span>
  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-content-muted">
        {disabled && <span>{t('bots:history.unsaved')}</span>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={reload}>
          <RefreshCw />
          {t('bots:history.refreshVersions')}
        </Button>
      </div>
      {!data.length && <InlineEmptyState compact title={t('bots:history.empty')} />}
      <ul className="divide-y divide-stroke-soft text-xs text-content-muted">
        {data.map((entry) => (
          <li key={entry.id} className="py-2">
            <Collapsible>
              <div className="flex flex-wrap items-center gap-2">
                <strong className="min-w-0 font-medium text-content [overflow-wrap:anywhere]">
                  {label(entry)}
                </strong>
                <time>{dateLabel(entry.at)}</time>
                <CollapsibleTrigger asChild>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={[t('bots:history.full'), label(entry), dateLabel(entry.at)].join(
                      ' · ',
                    )}
                  >
                    {t('bots:history.full')}
                  </Button>
                </CollapsibleTrigger>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={[t('bots:history.restore'), label(entry), dateLabel(entry.at)].join(
                    ' · ',
                  )}
                  disabled={disabled || busy}
                  onClick={() => {
                    setSelected(entry)
                    setError(false)
                  }}
                >
                  {t('bots:history.restore')}
                </Button>
              </div>
              <CollapsibleContent className="mt-2 grid gap-2 sm:grid-cols-2">
                {(
                  [
                    ['before', t('bots:history.before')],
                    ['after', t('bots:history.after')],
                  ] as const
                ).map(([key, title]) => (
                  <div key={key} className="min-w-0 rounded-md bg-surface-subtle p-2">
                    {title}
                    <div
                      tabIndex={0}
                      role="region"
                      aria-label={title}
                      className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-content [overflow-wrap:anywhere]"
                    >
                      {entry[key] || t('bots:history.none')}
                    </div>
                  </div>
                ))}
              </CollapsibleContent>
            </Collapsible>
          </li>
        ))}
      </ul>
      <AlertDialog
        open={Boolean(selected)}
        onOpenChange={(open) => {
          if (!open && !busy) setSelected(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">
              {t('bots:history.confirm', { name: selected ? label(selected) : '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('bots:history.confirmHint')}</AlertDialogDescription>
          </AlertDialogHeader>
          <div
            tabIndex={0}
            role="region"
            aria-label={t('bots:history.before')}
            className="min-w-0 max-h-48 overflow-auto text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {selected?.before ||
              (selected?.kind === 'skill' ? t('bots:history.removeSkill') : t('bots:history.none'))}
          </div>
          {error && (
            <span role="alert" className="text-destructive">
              {t('bots:history.restoreFailed')}
            </span>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t('common:ui.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || disabled}
              onClick={(event) => {
                event.preventDefault()
                void restore()
              }}
            >
              {t('bots:history.restore')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
