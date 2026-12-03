// 全部会话只订阅共享目录。筛选、分组和分页都在本地完成，浏览列表无需再次拉取目录。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Archive,
  ArchiveRestore,
  Link,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { Checkbox } from '@/components/ui/checkbox'
import { useRuntimeCapabilitiesStore } from '@/stores/runtime-capabilities-store'
import { SessionTrashDialog } from './SessionTrashDialog'
import { APP_NAME } from '@/app/brand'
import type { Notify } from '@/app/route-context'
import { useI18n } from '@/app/use-i18n'
import { STORAGE_KEYS } from '@/app/storage'
import { FEATURE_SEARCH_INPUT_ID } from '@/app/more-pages'
import { pageStateStorage } from '@/lib/page-state-storage'
import {
  FeatureAlert,
  FeatureList,
  FeaturePage,
  FeatureRow,
  FeatureSearch,
  FeatureSection,
  FeatureToolbar,
} from '@/components/app/FeaturePage'
import { PageState } from '@/components/app/PageState'
import { AppSelect } from '@/components/AppSelect'
import { StatusGlyph } from '@/components/app/StatusGlyph'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { OrbitSpinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { ConfirmDialogOptions, PromptDialogOptions } from '@/hooks/useAppDialog'
import { sessionShareHref } from '@/app/routes'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { sessionWorkspaceKey } from './session-workspaces'
import { relativeTime, workspaceName } from '@/lib/format'
import { useShortcutLabel } from '@/lib/shortcuts'
import { usePhoneShell } from '@/hooks/usePhoneShell'
import { useCatalogProjectsFromQuery } from '@/features/board/useCatalogProjects'
import {
  fetchStartupQuery,
  queryClient,
  SESSIONS_QUERY_KEY,
  startupQueryOptions,
} from '@/lib/startup-queries'
import type { SessionSummary } from '@/types/chat'
import {
  ACTIVE_SESSION_CHANGED_EVENT,
  announceActiveSession,
  announceSessionsUpdated,
  requestSessionSelection,
} from './events'
import {
  HISTORY_BATCH_SIZE,
  HISTORY_PROJECT_PREVIEW,
  countHistoryProjects,
  countHistoryScopes,
  selectHistoryProjects,
  selectHistorySessions,
  type HistoryGroupKey,
  type HistoryLayout,
  type HistoryScope,
  type HistorySort,
  type HistoryView,
} from './history-list'
import { applySessionOrganizationUpdate, orderVisibleSessions } from './session-list'
import {
  restoreCatalogSessions,
  moveCatalogSessionsToTrash,
  renameCatalogSession,
  SessionOrganizationProtocolError,
  updateSessionOrganization,
  type SessionOrganizationPatch,
} from './session-organization-api'
import { SessionChangeIndicator } from './SessionChangeIndicator'

const EMPTY_SESSIONS: SessionSummary[] = []

type SessionsData = { sessions?: SessionSummary[] }

// 写回权威缓存：与看板、聊天目录读到的是同一份列表，下一轮轮询以服务端快照为准。
function writeSessions(update: (sessions: SessionSummary[]) => SessionSummary[]) {
  queryClient.setQueryData<SessionsData>(SESSIONS_QUERY_KEY, (current) =>
    current ? { ...current, sessions: update(current.sessions || []) } : current,
  )
}

type ChatHistoryPageProps = {
  initialQuery?: string
  navigate: (page: string) => void
  // 从“功能”进入时由应用壳提供，渲染标题上方的“‹ 功能”。
  onBack?: () => void
  // 工具行主操作“新任务”：进入新任务草稿（与侧栏、⌘N 同一入口）。
  onNewTask?: () => void
  notify: Notify
  requestConfirm: (options: ConfirmDialogOptions) => Promise<boolean>
  requestText: (options: PromptDialogOptions) => Promise<string | null>
}

export function ChatHistoryPage({
  initialQuery = '',
  navigate,
  onBack,
  onNewTask,
  notify,
  requestConfirm,
  requestText,
}: ChatHistoryPageProps) {
  const { t, language } = useI18n()
  const supportsTrash = useRuntimeCapabilitiesStore(
    (state) => state.capabilities.features.sessionTrash,
  )
  const [selection, setSelection] = useState<{ key: string; ids: Set<string> } | null>(null)
  const bulkRef = useRef<HTMLButtonElement>(null)
  const selectRef = useRef<HTMLButtonElement>(null)
  const wasSelecting = useRef(false)
  const [moving, setMoving] = useState(false)
  const phone = usePhoneShell()
  const searchShortcut = useShortcutLabel('focusSearch')
  // 搜索词归页面自己（换页即清空，与原共享页头一致）；外壳的“/”按固定 id 聚焦这里的搜索框。
  const [query, setQuery] = useState(initialQuery)
  const searching = Boolean(query.trim())
  const sessionsQuery = useQuery(startupQueryOptions<SessionsData>('sessions'))
  const sessions = sessionsQuery.data?.sessions ?? EMPTY_SESSIONS
  const [historyView, setHistoryView] = useState<HistoryView>('active')
  const [layout, setLayout] = useState<HistoryLayout>('timeline')
  const [scope, setScope] = useState<HistoryScope>('all')
  const [sort, setSort] = useState<HistorySort>('activity')
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set())
  const projects = useCatalogProjectsFromQuery(sessionsQuery)
  const [projectFilter, setProjectFilter] = useState('')
  // 选中的项目被删掉或改了目录后回到全部项目，不停在一个下拉里已经没有的值上。
  const project = projects.some((item) => item.key === projectFilter) ? projectFilter : ''
  const filterKey = JSON.stringify([historyView, query, project, scope, sort, layout])
  const selectionKey = JSON.stringify([historyView, query, project, scope])
  const [pageLimit, setPageLimit] = useState({ filterKey, count: HISTORY_BATCH_SIZE })
  const completedBatchFocusRef = useRef(false)
  const completedBatchStatusRef = useRef<HTMLParagraphElement>(null)
  const [activeId, setActiveId] = useState(
    () => pageStateStorage.getItem(STORAGE_KEYS.activeSession) || '',
  )
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const loading = sessionsQuery.isPending || refreshing
  const listError =
    sessionsQuery.error && !sessionsQuery.data
      ? sessionsQuery.error instanceof Error
        ? sessionsQuery.error.message
        : String(sessionsQuery.error)
      : ''

  useEffect(() => {
    setPageLimit((current) =>
      current.filterKey === filterKey && current.count === HISTORY_BATCH_SIZE
        ? current
        : { filterKey, count: HISTORY_BATCH_SIZE },
    )
  }, [filterKey])

  // 手动刷新：与轮询共用同一个在途请求和同一份缓存。
  const load = useCallback(async () => {
    setRefreshing(true)
    setError('')
    try {
      await fetchStartupQuery<SessionsData>('sessions', true)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    document.title = `${t('chat:chatHistoryPage.chatHistory')} · ${APP_NAME}`
    return () => {
      document.title = APP_NAME
    }
  }, [t])

  useEffect(() => {
    const syncActive = (event: Event) =>
      setActiveId(
        (event as CustomEvent<{ id?: string }>).detail?.id ||
          pageStateStorage.getItem(STORAGE_KEYS.activeSession) ||
          '',
      )
    window.addEventListener(ACTIVE_SESSION_CHANGED_EVENT, syncActive)
    return () => window.removeEventListener(ACTIVE_SESSION_CHANGED_EVENT, syncActive)
  }, [])

  // 搜索先覆盖完整目录，再限制挂载行数；切换搜索词立即回到首批结果。
  const visibleCount = pageLimit.filterKey === filterKey ? pageLimit.count : HISTORY_BATCH_SIZE
  const projectLabels = useMemo(
    () => new Map(projects.map((item) => [item.key, item.label])),
    [projects],
  )
  const byProject = layout === 'project' && !project && !query.trim()
  const list = useMemo(
    () =>
      byProject
        ? null
        : selectHistorySessions(sessions, query, visibleCount, historyView, {
            project,
            projectLabels,
            scope,
            sort,
          }),
    [byProject, sessions, query, visibleCount, historyView, project, projectLabels, scope, sort],
  )
  const grouped = useMemo(
    () =>
      byProject
        ? selectHistoryProjects(sessions, query, historyView, HISTORY_PROJECT_PREVIEW, {
            projectOrder: projects.map((item) => item.key),
            projectLabels,
            scope,
            sort,
            expandedProjects,
          })
        : null,
    [
      byProject,
      sessions,
      query,
      historyView,
      projects,
      projectLabels,
      scope,
      sort,
      expandedProjects,
    ],
  )
  const total = list?.total ?? grouped?.total ?? 0
  useEffect(() => {
    setSelection(null)
  }, [selectionKey])
  const selecting = selection?.key === selectionKey
  useEffect(() => {
    if (selecting) selectRef.current?.focus()
    else if (wasSelecting.current) bulkRef.current?.focus()
    wasSelecting.current = selecting
  }, [selecting])
  useEffect(() => {
    if (!selecting || moving) return
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('[role="dialog"]')
      ) {
        event.preventDefault()
        setSelection(null)
      }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [selecting, moving])
  const displayed = (list?.items ?? grouped?.groups.flatMap((group) => group.items) ?? []).filter(
    (row) => !row.streaming && !row.queue,
  )

  const selectedIds = selecting
    ? sessions.filter((row) => selection.ids.has(row.id)).map((row) => row.id)
    : []
  const toggleSelection = (id: string) =>
    setSelection((current) => {
      const ids = new Set(current?.key === selectionKey ? current.ids : [])
      if (ids.has(id)) ids.delete(id)
      else ids.add(id)
      return { key: selectionKey, ids }
    })
  const scopeCounts = useMemo(() => countHistoryScopes(sessions, project), [sessions, project])
  const projectCounts = useMemo(
    () => countHistoryProjects(sessions, historyView, scope, query, projectLabels),
    [sessions, historyView, scope, query, projectLabels],
  )
  const filtered = searching || Boolean(project) || scope !== 'all'
  const scopeLabels: Record<HistoryScope, string> = {
    all: t('board:sidebar.filter.all'),
    attention: t('chat:chatHistoryPage.needsAttention'),
    running: t('chat:chatHistoryPage.statusRunning'),
    pinned: t('chat:chatHistoryPage.groupPinned'),
  }
  const groupLabels: Record<HistoryGroupKey, string> = {
    all: t('chat:chatHistoryPage.groupSessions'),
    pinned: t('chat:chatHistoryPage.groupPinned'),
    today: t('chat:chatHistoryPage.groupToday'),
    week: t('chat:chatHistoryPage.groupWeek'),
    earlier: t('chat:chatHistoryPage.groupEarlier'),
  }

  useEffect(() => {
    if (!completedBatchFocusRef.current) return
    completedBatchFocusRef.current = false
    completedBatchStatusRef.current?.focus()
  }, [list?.items.length, total])

  const openSession = (id: string) => {
    requestSessionSelection(id)
    navigate('chat')
  }

  const renameSession = async (session: SessionSummary) => {
    const name = await requestText({
      title: t('chat:chatHistoryPage.renameChat'),
      inputLabel: t('chat:chatHistoryPage.chatTitle'),
      value: session.name,
      confirmLabel: t('chat:chatHistoryPage.save'),
    })
    if (name === null || name === session.name) return
    try {
      const updated = await renameCatalogSession(session.id, name)
      writeSessions((current) =>
        current.map((item) => (item.id === session.id ? { ...item, name: updated.name } : item)),
      )
      announceSessionsUpdated({ id: session.id, name: updated.name })
      notify(t('chat:chatHistoryPage.chatTitleUpdated'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }

  const organizeSession = async (
    session: SessionSummary,
    patch: SessionOrganizationPatch,
    message: string,
  ) => {
    try {
      const updated = await updateSessionOrganization(session.id, patch)
      writeSessions((current) => applySessionOrganizationUpdate(current, updated))
      if (patch.archived && !session.archived) {
        notify(message, 'success', {
          action: {
            label: t('chat:chatHistoryPage.undo'),
            onAction: () =>
              void organizeSession(
                session,
                { archived: false },
                t('chat:chatHistoryPage.restored'),
              ),
          },
        })
      } else notify(message)
    } catch (caught) {
      setError(
        caught instanceof SessionOrganizationProtocolError
          ? t('chat:chatHistoryPage.sessionUpdateFailed')
          : caught instanceof Error
            ? caught.message
            : String(caught),
      )
    }
  }

  const deleteSessions = async (ids: string[], name?: string) => {
    if (!ids.length || moving) return
    const targets = new Set(ids)
    const pinned = sessions.filter((row) => targets.has(row.id) && row.pinned).length
    const approved = await requestConfirm({
      title: t('chat:trash.move'),
      message:
        (name
          ? t('chat:trash.confirmOne', { name })
          : t('chat:trash.confirmMany', { count: ids.length })) +
        (pinned ? ' ' + t('chat:trash.includesPinned', { count: pinned }) : ''),
      confirmLabel: t('chat:trash.move'),
    })
    if (!approved) return
    setMoving(true)
    setError('')
    try {
      await moveCatalogSessionsToTrash(ids)
      const removed = new Set(ids)
      writeSessions((current) => current.filter((item) => !removed.has(item.id)))
      if (removed.has(activeId)) {
        const nextId =
          orderVisibleSessions(sessions.filter((item) => !removed.has(item.id)))[0]?.id || ''
        setActiveId(nextId)
        if (nextId) pageStateStorage.setItem(STORAGE_KEYS.activeSession, nextId)
        else pageStateStorage.removeItem(STORAGE_KEYS.activeSession)
        announceActiveSession(nextId)
      }
      announceSessionsUpdated({ deletedIds: ids })
      setSelection(null)
      await queryClient.invalidateQueries({ queryKey: ['session-trash'] })
      notify(t('chat:trash.moved', { count: ids.length }), 'success', {
        action: {
          label: t('chat:chatHistoryPage.undo'),
          onAction: () => {
            void restoreCatalogSessions(ids)
              .then(async () => {
                announceSessionsUpdated()
                await Promise.all([
                  load(),
                  queryClient.invalidateQueries({ queryKey: ['session-trash'] }),
                ])
                notify(t('chat:trash.restored'))
              })
              .catch((caught) => notify(String(caught), 'error'))
          },
        },
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setMoving(false)
    }
  }

  // 状态只反映目录里已有的运行、失败、待审批与需处理字段，不推测其它状态。
  // 规格 6.1 / 6.5：运行中是中性弧；失败、待审批、需要处理都在等人，用琥珀圆点 + 原因文字。
  const statusLabel = (session: SessionSummary) => {
    if (session.streaming && !session.needsAttention)
      return (
        <span className="inline-flex shrink-0 items-center gap-1 text-content-secondary">
          <StatusGlyph status="run" className="size-3.5" />
          {t('chat:chatHistoryPage.statusRunning')}
        </span>
      )
    if (!session.needsAttention) return null
    return (
      <span className="inline-flex shrink-0 items-center gap-1 font-medium text-warning-strong">
        <StatusGlyph status="attention" className="size-3.5" />
        {session.attentionReason === 'failure'
          ? t('chat:chatHistoryPage.statusFailed')
          : session.attentionReason === 'approval'
            ? t('chat:chatHistoryPage.statusApproval')
            : session.attentionReason === 'question'
              ? t('chat:chatHistoryPage.statusQuestion')
              : t('chat:chatHistoryPage.needsAttention')}
      </span>
    )
  }

  const togglePin = (session: SessionSummary) =>
    organizeSession(
      session,
      { pinned: !session.pinned },
      session.pinned ? t('chat:chatHistoryPage.unpinned') : t('chat:chatHistoryPage.pinned'),
    )
  const copyLink = async (id: string) => {
    try {
      await navigator.clipboard.writeText(sessionShareHref(id))
      notify(t('board:action.copied'))
    } catch {
      notify(t('board:action.copyFailed'), 'error')
    }
  }
  const renderRow = (session: SessionSummary) => {
    const name = session.name || t('chat:chatHistoryPage.untitledChat')
    const model =
      session.model && !/(^|\/)unknown$/i.test(String(session.model))
        ? String(session.model).split('/').at(-1)
        : ''
    const active = session.id === activeId
    const displayTime = sort === 'created' ? session.created || session.modified : session.modified
    const last = session.lastMessage
    const summary =
      typeof last?.text === 'string' && last.text
        ? last.role === 'user'
          ? t('chat:chatHistoryPage.lastFromYou', { text: last.text })
          : last.text
        : session.firstMessage || ''
    return (
      <FeatureRow
        key={session.id}
        data-selected={(selecting && selection.ids.has(session.id)) || undefined}
        data-history-session={session.id}
        data-current={active || undefined}
        aria-current={active || undefined}
        // 本设备当前会话：名称前 3px 石墨刻度（不用强调色，规格 6.1）。
        className={cn(
          'chat-history-row group/row relative data-[selected]:bg-surface-active [&>div]:min-h-[54px] [&>div]:py-2 max-[650px]:[&>div]:min-h-14',
          active &&
            'after:absolute after:top-3.5 after:bottom-3.5 after:-left-3 after:w-[3px] after:rounded-r-[3px] after:bg-star max-[650px]:after:-left-2.5',
        )}
        onOpen={selecting ? undefined : () => openSession(session.id)}
        openLabel={
          selecting
            ? t('chat:trash.selectNamed', { name })
            : t('chat:chatHistoryPage.openChatNamed', { name })
        }
        name={
          <span className="chat-history-copy inline-flex max-w-full min-w-0 items-center gap-2">
            {session.unread && (
              <span
                role="img"
                aria-label={t('chat:chatHistoryPage.unread')}
                className="size-1.5 shrink-0 rounded-full bg-ink"
              />
            )}
            {session.pinned && (
              <Pin className="size-3.5 shrink-0 text-content-muted" aria-hidden="true" />
            )}
            <strong data-history-name className="min-w-0 truncate font-medium" title={name}>
              {name}
            </strong>
          </span>
        }
        nameMeta={
          !byProject &&
          !project && (
            <span className="block max-w-[min(20vw,9rem)] truncate" title={session.cwd}>
              {projectLabels.get(sessionWorkspaceKey(session))}
            </span>
          )
        }
        description={
          <span className={cn('line-clamp-1', summary ? 'text-content-secondary' : undefined)}>
            {summary || t('chat:chatHistoryPage.noMessageSummary')}
          </span>
        }
        meta={
          <>
            {statusLabel(session)}
            {session.archived && searching && <Badge>{t('chat:chatHistoryPage.archived')}</Badge>}
            <span className="shrink-0 tabular-nums">
              {t('chat:chatHistoryPage.countMessages', {
                count: session.messageCount || 0,
              })}
            </span>
            {model && (
              <>
                <span aria-hidden="true" className="max-[650px]:hidden">
                  ·
                </span>
                <span className="min-w-0 truncate font-mono max-[650px]:hidden">{model}</span>
              </>
            )}
            <SessionChangeIndicator
              sessionId={session.id}
              lastCompletedAt={session.lastCompletedAt}
              streaming={session.streaming}
            />
          </>
        }
        status={<time dateTime={displayTime}>{relativeTime(displayTime, language)}</time>}
        actions={
          selecting ? (
            <label className="grid size-11 cursor-pointer place-items-center">
              <Checkbox
                aria-label={t('chat:trash.selectNamed', { name })}
                checked={selection.ids.has(session.id)}
                disabled={moving || session.streaming || Boolean(session.queue)}
                onCheckedChange={() => toggleSelection(session.id)}
              />
            </label>
          ) : (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-pressed={Boolean(session.pinned)}
                aria-label={
                  session.pinned ? t('chat:chatHistoryPage.unpin') : t('chat:chatHistoryPage.pin')
                }
                className={cn(
                  'size-7 text-content-muted transition-opacity max-[650px]:hidden pointer-coarse:hidden',
                  !session.pinned &&
                    'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100',
                )}
                onClick={() => void togglePin(session)}
              >
                {session.pinned ? <PinOff /> : <Pin />}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0 text-content-muted max-[650px]:size-11 pointer-coarse:size-11"
                    aria-label={t('chat:chatHistoryPage.moreActionsForChat', {
                      name,
                    })}
                  >
                    <MoreHorizontal size={16} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  <DropdownMenuItem
                    className="min-h-11"
                    onSelect={() => void renameSession(session)}
                  >
                    <Pencil />
                    {t('chat:chatHistoryPage.renameChat')}
                  </DropdownMenuItem>
                  <DropdownMenuItem className="min-h-11" onSelect={() => void togglePin(session)}>
                    {session.pinned ? <PinOff /> : <Pin />}
                    {session.pinned
                      ? t('chat:chatHistoryPage.unpin')
                      : t('chat:chatHistoryPage.pin')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="min-h-11"
                    onSelect={() =>
                      void organizeSession(
                        session,
                        { archived: !session.archived },
                        session.archived
                          ? t('chat:chatHistoryPage.restored')
                          : t('chat:chatHistoryPage.movedToArchive'),
                      )
                    }
                  >
                    {session.archived ? <ArchiveRestore /> : <Archive />}
                    {session.archived
                      ? t('chat:chatHistoryPage.restore')
                      : t('chat:chatHistoryPage.archive')}
                  </DropdownMenuItem>
                  {session.unread && (
                    <DropdownMenuItem
                      className="min-h-11"
                      onSelect={() =>
                        void organizeSession(
                          session,
                          { read: true },
                          t('chat:chatHistoryPage.markedRead'),
                        )
                      }
                    >
                      {t('chat:chatHistoryPage.markRead')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem className="min-h-11" onSelect={() => void copyLink(session.id)}>
                    <Link />
                    {t('board:menu.copyLink')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    className="min-h-11"
                    disabled={
                      !supportsTrash || moving || session.streaming || Boolean(session.queue)
                    }
                    onSelect={() => void deleteSessions([session.id], name)}
                  >
                    <Trash2 />
                    {t('chat:chatHistoryPage.deleteChat')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )
        }
      />
    )
  }

  const title = t('chat:chatHistoryPage.chatHistory')
  const emptyTitle =
    searching || (filtered && scopeCounts[historyView] > 0)
      ? t('chat:chatHistoryPage.noMatchingConversations')
      : historyView === 'archived'
        ? t('chat:chatHistoryPage.noArchivedChats')
        : sessions.length
          ? t('chat:chatHistoryPage.noActiveChats')
          : t('chat:chatHistoryPage.noConversationsHaveLeftAnEchoYet')
  const emptyDescription = filtered
    ? t('chat:chatHistoryPage.tryADifferentSearch')
    : historyView === 'archived'
      ? t('chat:chatHistoryPage.archivedChatsAppearHere')
      : sessions.length
        ? t('chat:chatHistoryPage.restoreArchivedChats')
        : t('chat:chatHistoryPage.onceAConversationBeginsItWillBeQuietlyGatheredHere')

  return (
    <FeaturePage
      className="max-[650px]:[&_input[type=search]]:min-h-11"
      title={title}
      description={t('chat:chatHistoryPage.lede')}
      back={
        onBack && {
          label: t('navigation:sidebar.features'),
          ariaLabel: t('navigation:shell.backToFeaturesLabel'),
          onBack,
        }
      }
      toolbar={
        <FeatureToolbar
          search={
            <FeatureSearch
              id={FEATURE_SEARCH_INPUT_ID}
              value={query}
              onValueChange={setQuery}
              placeholder={t('chat:chatHistoryPage.searchPlaceholder')}
              shortcut={searchShortcut}
              clearLabel={t('navigation:more.clearSearch')}
            />
          }
          actions={
            onNewTask &&
            // 手机外壳的顶栏右侧已经有 ✎ 新任务，这里不再重复一个全宽主按钮。
            !phone && (
              // 主操作（原共享页头的“新会话”）：与侧栏“新任务”、⌘N 同一个新任务草稿。
              <Button type="button" className="h-9" onClick={onNewTask}>
                <SquarePen />
                {t('navigation:shell.newTask')}
              </Button>
            )
          }
          filters={
            <div className="flex min-w-0 flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {!searching && (
                  <SegmentedControl<HistoryView>
                    aria-label={t('chat:chatHistoryPage.historySections')}
                    value={historyView}
                    onValueChange={(view) => {
                      setHistoryView(view)
                      setScope('all')
                    }}
                    options={[
                      {
                        value: 'active',
                        label: t('chat:chatHistoryPage.activeChats'),
                        count: scopeCounts.active,
                        ariaLabel: t('chat:chatHistoryPage.activeChatsCount', {
                          count: scopeCounts.active,
                        }),
                      },
                      {
                        value: 'archived',
                        label: t('chat:chatHistoryPage.archived'),
                        count: scopeCounts.archived,
                        ariaLabel: t('chat:chatHistoryPage.archivedChats', {
                          count: scopeCounts.archived,
                        }),
                      },
                    ]}
                  />
                )}
                {!searching && !project && (
                  <SegmentedControl<HistoryLayout>
                    aria-label={t('chat:chatHistoryPage.layout')}
                    value={layout}
                    onValueChange={setLayout}
                    options={[
                      { value: 'timeline', label: t('chat:chatHistoryPage.timeline') },
                      { value: 'project', label: t('board:group.project') },
                    ]}
                  />
                )}
                <AppSelect
                  aria-label={t('chat:chatHistoryPage.sort')}
                  value={sort}
                  className="w-auto max-w-full"
                  onChange={(event) => setSort(event.target.value as HistorySort)}
                >
                  <option value="activity">{t('chat:chatHistoryPage.sortActivity')}</option>
                  <option value="modified">{t('chat:chatHistoryPage.sortModified')}</option>
                  <option value="created">{t('chat:chatHistoryPage.sortCreated')}</option>
                  <option value="title">{t('chat:chatHistoryPage.sortTitle')}</option>
                </AppSelect>
                {supportsTrash && (
                  <SessionTrashDialog
                    onRestored={() => {
                      notify(t('chat:trash.restored'))
                      void load()
                    }}
                  />
                )}
                {supportsTrash && !selecting && (
                  <Button
                    ref={bulkRef}
                    className="max-[650px]:min-h-11"
                    variant="outline"
                    disabled={!total}
                    onClick={() => setSelection({ key: selectionKey, ids: new Set() })}
                  >
                    {t('chat:trash.bulk')}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto text-content-muted max-[650px]:size-11"
                  aria-label={t('chat:chatHistoryPage.refresh')}
                  title={t('chat:chatHistoryPage.refresh')}
                  onClick={() => void load()}
                  disabled={loading}
                >
                  {loading ? <OrbitSpinner className="text-current" /> : <RefreshCw size={14} />}
                </Button>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
                {historyView === 'active' && !searching && (
                  <div
                    role="group"
                    aria-label={t('chat:chatHistoryPage.statusFilter')}
                    className="flex flex-wrap gap-1"
                  >
                    {(['all', 'attention', 'running', 'pinned'] as const)
                      .filter((key) => key === 'all' || scopeCounts[key] > 0 || scope === key)
                      .map((key) => (
                        <Button
                          key={key}
                          size="sm"
                          className="max-[650px]:min-h-11"
                          variant={scope === key ? 'secondary' : 'ghost'}
                          aria-pressed={scope === key}
                          onClick={() => setScope(key)}
                        >
                          {scopeLabels[key]}
                          <span className="text-xs text-content-muted tabular-nums">
                            {scopeCounts[key === 'all' ? 'active' : key]}
                          </span>
                        </Button>
                      ))}
                  </div>
                )}
                {projects.length > 0 &&
                  (phone || projects.length > 6 ? (
                    <AppSelect
                      aria-label={t('board:filter.projects')}
                      value={project}
                      className="w-56 max-w-full max-[650px]:w-full"
                      onChange={(event) => setProjectFilter(event.target.value)}
                    >
                      <option value="">{t('board:filter.allProjects')}</option>
                      {projects.map((item) => (
                        <option
                          key={item.key}
                          value={item.key}
                        >{`${item.label} (${projectCounts.get(item.key) || 0})`}</option>
                      ))}
                    </AppSelect>
                  ) : (
                    <div
                      role="group"
                      aria-label={t('board:filter.projects')}
                      className="flex min-w-0 flex-wrap gap-1"
                    >
                      <Button
                        variant={!project ? 'secondary' : 'ghost'}
                        size="sm"
                        className="max-[650px]:min-h-11"
                        aria-pressed={!project}
                        onClick={() => setProjectFilter('')}
                      >
                        {t('board:filter.allProjects')}
                      </Button>
                      {projects.map((item) => (
                        <Button
                          key={item.key}
                          size="sm"
                          className="max-w-full max-[650px]:min-h-11"
                          variant={project === item.key ? 'secondary' : 'ghost'}
                          aria-pressed={project === item.key}
                          title={item.cwd}
                          onClick={() => setProjectFilter(item.key)}
                        >
                          <span className="truncate">{item.label}</span>
                          <span className="text-xs text-content-muted tabular-nums">
                            {projectCounts.get(item.key) || 0}
                          </span>
                        </Button>
                      ))}
                    </div>
                  ))}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-content-muted tabular-nums">
                <span role="status">
                  {filtered
                    ? t('chat:chatHistoryPage.countCurrentlyFiltered', {
                        count: total,
                        total: searching ? sessions.length : scopeCounts[historyView],
                      })
                    : t('chat:chatHistoryPage.countChatHistoryItems', { count: total })}
                </span>
                {filtered && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="max-[650px]:min-h-11"
                    onClick={() => {
                      setQuery('')
                      setProjectFilter('')
                      setScope('all')
                    }}
                  >
                    {t('board:filter.clear')}
                  </Button>
                )}
              </div>
            </div>
          }
        />
      }
    >
      {selecting && (
        <div
          role="group"
          aria-label={t('chat:trash.bulk')}
          className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-stroke bg-solid py-2 max-[650px]:[&_button]:min-h-11"
        >
          <span role="status">{t('chat:trash.selected', { count: selectedIds.length })}</span>
          <Button
            ref={selectRef}
            size="sm"
            variant="outline"
            disabled={moving}
            onClick={() => {
              const all =
                displayed.length > 0 && displayed.every((row) => selection.ids.has(row.id))
              setSelection({
                key: selectionKey,
                ids: all ? new Set() : new Set(displayed.map((row) => row.id)),
              })
            }}
          >
            {displayed.length > 0 && displayed.every((row) => selection.ids.has(row.id))
              ? t('chat:trash.clear')
              : t('chat:trash.selectMatches', { count: displayed.length })}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={moving || !selectedIds.length}
            onClick={() => void deleteSessions(selectedIds)}
          >
            {t('chat:trash.move')}
          </Button>
          <Button size="sm" variant="ghost" disabled={moving} onClick={() => setSelection(null)}>
            {t('common:ui.cancel')}
          </Button>
        </div>
      )}
      {loading && !sessions.length ? (
        <PageState kind="loading" title={t('chat:chatHistoryPage.loadingChatHistory')} />
      ) : listError && !sessions.length ? (
        // 首次读取失败不显示成“还没有会话”：写明错误并给重试（规格 1.5 诚实降级）。
        <PageState
          kind="error"
          title={t('chat:chatHistoryPage.loadFailed')}
          description={listError}
          action={
            <Button
              variant="secondary"
              className="max-[650px]:h-11"
              loading={loading}
              disabled={loading}
              onClick={() => void load()}
            >
              {t('common:pageTemplate.retry')}
            </Button>
          }
        />
      ) : (
        <>
          {/* 读取成功后的操作失败（重命名、整理、删除）与刷新失败：写在列表上方，列表保留。 */}
          {(error || listError) && <FeatureAlert>{error || listError}</FeatureAlert>}
          {grouped && grouped.total ? (
            <div className="chat-history-list">
              {grouped.groups.map((group) => {
                const label = projectLabels.get(group.key) || workspaceName(group.cwd, language)
                return (
                  <FeatureSection
                    key={group.key}
                    data-history-project={group.key}
                    title={
                      <Button
                        variant="ghost"
                        size="sm"
                        className="max-w-full max-[650px]:min-h-11"
                        title={group.cwd}
                        onClick={() => setProjectFilter(group.key)}
                      >
                        <span className="truncate">{label}</span>
                      </Button>
                    }
                    count={group.count}
                    actions={
                      group.count > HISTORY_PROJECT_PREVIEW && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-content-secondary tabular-nums max-[650px]:min-h-11"
                          aria-expanded={expandedProjects.has(group.key)}
                          onClick={() =>
                            setExpandedProjects((current) => {
                              const next = new Set(current)
                              if (next.has(group.key)) next.delete(group.key)
                              else next.add(group.key)
                              return next
                            })
                          }
                        >
                          {expandedProjects.has(group.key)
                            ? t('chat:chatHistoryPage.collapse')
                            : t('chat:chatHistoryPage.showAllInProject', { count: group.count })}
                        </Button>
                      )
                    }
                  >
                    <FeatureList>{group.items.map(renderRow)}</FeatureList>
                  </FeatureSection>
                )
              })}
            </div>
          ) : list?.total ? (
            <div className="chat-history-list">
              {list.groups.map((group) => (
                // 分组（置顶 / 今天 / 近 7 天 / 更早）各是一个分区，标题旁是该组在完整筛选结果中的会话数。
                <FeatureSection key={group.key} title={groupLabels[group.key]} count={group.count}>
                  <FeatureList>{group.items.map(renderRow)}</FeatureList>
                </FeatureSection>
              ))}
              {list.total > HISTORY_BATCH_SIZE && (
                <div className="flex justify-center pt-4">
                  {list.total > list.items.length ? (
                    <Button
                      type="button"
                      variant="secondary"
                      className="tabular-nums max-[650px]:min-h-11 pointer-coarse:min-h-11"
                      onClick={() => {
                        const nextCount = visibleCount + HISTORY_BATCH_SIZE
                        completedBatchFocusRef.current = nextCount >= list.total
                        setPageLimit({ filterKey, count: nextCount })
                      }}
                    >
                      {t('chat:chatHistoryPage.loadMoreChats', {
                        shown: list.items.length,
                        total: list.total,
                      })}
                    </Button>
                  ) : (
                    <p
                      ref={completedBatchStatusRef}
                      tabIndex={-1}
                      role="status"
                      className="py-2 text-xs text-content-muted tabular-nums"
                    >
                      {t('chat:chatHistoryPage.allChatsShown', { count: list.total })}
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            <PageState kind="empty" title={emptyTitle} description={emptyDescription} />
          )}
        </>
      )}
    </FeaturePage>
  )
}
