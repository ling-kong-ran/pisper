// 状态区下面按用户偏好列出项目或跨项目最近会话。
// 数据只读看板 store（useSidebarModel），与全部代理、手机标签栏同一个所有者，不新开轮询。
// 会话行是带 href 的链接（新标签打开、复制链接照常可用），当前会话行带 aria-current="page"。
// 需要你行悬停或聚焦 80ms 后，右侧时长换成快捷处理：普通批准“拒绝 D · 允许 A”，其余“打开 ↵”；
// 高风险、提问、失败以及审批详情还没到的一律只能打开，进会话处理（规格 1.4、3.5）。
// 处理后行 160ms 收起；新出现的需要你行 160ms 展开、琥珀点外圈扩散一次（600ms），并经 polite 读屏播报。
// 动效只用 transform / opacity，减少动效或页面隐藏时直接跳过，且都不循环。
// 本模块随看板 store 懒加载（入口预算），外壳先画骨架行。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { useHref } from 'react-router-dom'
import { Bot, ChevronRight, History, Pin, Plus, Search } from 'lucide-react'
import type { BoardLane } from '@shared/session-board-status.mjs'
import type { Notify } from '@/app/route-context'
import { sessionPath } from '@/app/routes'
import { useI18n } from '@/app/use-i18n'
import { StatusGlyph } from '@/components/app/StatusGlyph'
import { InlineEmptyState } from '@/components/app/PageState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SegmentedControl } from '@/components/ui/segmented-control'
import type { PromptDialogOptions } from '@/hooks/useAppDialog'
import { ariaKeyShortcuts } from '@/lib/shortcut-aria'
import { matchesBoardShortcut } from '@/lib/shortcuts'
import { relativeTime, workspaceName } from '@/lib/format'
import { cn } from '@/lib/utils'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { BotAvatarBadge } from '@/features/bots/public-avatar'
import { useShortcutStore } from '@/stores/shortcut-store'
import { useSidebarStore } from '@/stores/sidebar-store'
import { useBoardViewStore } from './board-view-store'
import {
  adjacentSidebarSession,
  type SidebarAttentionRow,
  type SidebarGroup,
  type SidebarGroupId,
  type SidebarRow,
} from './sidebar-model'
import {
  formatSidebarClock,
  formatSidebarDay,
  formatSidebarTime,
  formatSidebarWait,
  reasonText,
} from './sidebar-presentation'
import { requestOverviewFocus } from './overview-focus'
import {
  activeSidebarSessions,
  SIDEBAR_FLAT_RECENT_LIMIT,
  type SidebarRecentGroup,
} from './sidebar-recents'
import { launchChoiceForProject, useLaunchDefaultsStore } from './launch-defaults-store'
import { useSessionListQuery } from './useSessionListQuery'
import { useCatalogProjects } from './useCatalogProjects'
import { collapseRow, motionAllowed, SIDEBAR_ROW_COLLAPSE_MS } from './row-motion'
import { SessionRowMenu } from './SessionRowMenu'
import { sessionAlerts, type SessionAlert, type SessionAlertSnapshot } from './session-alerts'
import { SIDEBAR_COMMAND_EVENT, type SidebarCommand } from './sidebar-commands'
import { useBoardActions } from './useBoardActions'
import { useNow } from './useNow'
import { useSessionRowActions, type SessionRowActions } from './useSessionRowActions'
import { useSidebarModel } from './useSidebarModel'
import { sidebarStatusGroups, useSidebarRecents } from './useSidebarRecents'

const ROW_EXPAND_MS = 160
const RING_MS = 600

type Translate = ReturnType<typeof useI18n>['t']

function groupTitle(t: Translate, id: SidebarGroupId) {
  switch (id) {
    case 'attention':
      return t('board:sidebar.group.attention')
    case 'running':
      return t('board:sidebar.group.running')
    case 'queued':
      return t('board:sidebar.group.queued')
    case 'pinned':
      return t('board:sidebar.group.pinned')
    default:
      return t('board:sidebar.group.done')
  }
}

function sidebarRows(root: ParentNode | null) {
  return root
    ? [...root.querySelectorAll<HTMLElement>('[data-sidebar-row]')].filter(
        (row) => !row.closest('[hidden]'),
      )
    : []
}

// 焦点目标可能还没画出来（临时展开刚触发、分组刚加载）：逐帧找，最多等 20 帧。
// unclaimed：只在焦点无主（落在 body 上，或仍在侧栏里）时才移动，不抢页面自己放好的焦点。
function focusSidebarRow(
  pick: (rows: HTMLElement[]) => HTMLElement | undefined,
  options: { unclaimed?: boolean } = {},
) {
  focusWhenReady(() => pick(sidebarRows(document.querySelector('[data-sidebar-groups]'))), options)
}

function focusWhenReady(
  find: () => HTMLElement | undefined,
  { unclaimed = false }: { unclaimed?: boolean } = {},
) {
  let frames = 0
  const attempt = () => {
    const active = document.activeElement
    if (unclaimed && active && active !== document.body && !active.closest('[data-shell-sidebar]'))
      return
    const target = find()
    if (target) {
      target.focus()
      target.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if ((frames += 1) < 20) requestAnimationFrame(attempt)
  }
  requestAnimationFrame(attempt)
}

export type SidebarCommandsProps = {
  // 当前会话：读路由器的最新去向（连按 ⌥↓ 时界面还没换过去），不是已渲染的地址。
  resolveCurrentId: () => string
  // 已渲染页面上的会话：会话页（含新任务草稿，此时是空串）给出 id，其他页面为 null。
  // 用来在“从全部代理、设置、功能等页面回到原会话”时把焦点还给原来的会话行（规格 2.3）。
  renderedSessionId: string | null
  onOpenSession: (sessionId: string) => void
  // 新进入“需要你”的批准与提问：应用壳据此发“等待用户确认”（chat.waiting）系统通知（规格 8.4：与审批相同的通知）。
  // 失败不在这里通知（运行结束已有完成 / 失败的通知）。
  onWaiting?: (waiting: { title: string; reason: string }) => void
  // 提醒时刻（需要你、跑完、失败，见 session-alerts）：应用壳据此响提示音。同一次刷新里的几条一起交出。
  onAlerts?: (alerts: SessionAlert[]) => void
}

// 无界面的命令处理：⌘J / ⌥A / ⌥↑⌥↓ 由外壳的快捷键层转成事件交到这里。展开与收起时都挂着，
// 同时让看板同步在侧栏收起时也保持存活（窄轨计数、⌥A 目标都要实时），
// 需要你的读屏播报也放在这里：侧栏收成窄轨时分组不挂载，播报照样要有（规格 2.2）。
export function SidebarCommands({
  resolveCurrentId,
  renderedSessionId,
  onOpenSession,
  onWaiting,
  onAlerts,
}: SidebarCommandsProps) {
  const { t } = useI18n()
  const { model, items, sessions, isLoading } = useSidebarModel()
  // 提醒时刻按看板卡片前后两次的差异推出；首次载入只记快照。
  const onAlertsRef = useRef(onAlerts)
  onAlertsRef.current = onAlerts
  const alertSnapshotRef = useRef<SessionAlertSnapshot | null>(null)
  useEffect(() => {
    if (isLoading) return
    const { snapshot, alerts } = sessionAlerts(alertSnapshotRef.current, items)
    alertSnapshotRef.current = snapshot
    if (alerts.length) onAlertsRef.current?.(alerts)
  }, [items, isLoading])
  const recents = useSidebarRecents(items, sessions, renderedSessionId ?? '')
  const viewMode = useSidebarStore((state) => state.viewMode)
  const modelRef = useRef(model)
  modelRef.current = model
  // 窄轨与关闭的抽屉没有行节点，按当前视图的默认可见顺序切换。
  const visibleOrderRef = useRef<string[]>([])
  visibleOrderRef.current = [
    ...new Set([
      ...sidebarStatusGroups(model).flatMap((group) => group.rows.map((row) => row.id)),
      ...(viewMode === 'recent' ? recents.recentRows : recents.rows).map((row) => row.id),
    ]),
  ]
  const propsRef = useRef({ resolveCurrentId, onOpenSession })
  propsRef.current = { resolveCurrentId, onOpenSession }
  useEffect(() => {
    const listener = (event: Event) => {
      const command = (event as CustomEvent<SidebarCommand>).detail
      if (!command) return
      const current = modelRef.current
      if (command.kind === 'adjacent') {
        // 展开态按实际行导航，包括搜索结果，并跳过正在退场的行。
        const list = document.querySelector('[data-sidebar-groups]')
        const order = list
          ? [...new Set(sidebarRows(list).map((row) => row.dataset.sidebarRow!))]
          : visibleOrderRef.current
        const next = adjacentSidebarSession(
          order,
          propsRef.current.resolveCurrentId() || null,
          command.direction,
        )
        if (next) propsRef.current.onOpenSession(next)
        return
      }
      const sidebar = useSidebarStore.getState()
      // 手机外壳（外接键盘）：没有常驻侧栏，⌘J / ⌥A 打开抽屉（内容与桌面侧栏相同，规格 7.1）再聚焦对应的行。
      if (document.documentElement.hasAttribute('data-phone-shell')) {
        const target =
          command.kind === 'focus-attention'
            ? current.longestWaitingId
            : propsRef.current.resolveCurrentId()
        if (command.kind === 'focus-attention' && !target) return
        sidebar.setDrawerOpen(true)
        focusSidebarRow(
          (rows) =>
            rows.find((row) => row.dataset.sidebarRow === target) ??
            (command.kind === 'focus-list' ? rows[0] : undefined),
        )
        return
      }
      // 设置整页：侧栏是设置目录（规格 2.3），没有会话行。⌥A 落到底部的“● N 个需要你”状态行（回车去全部代理），
      // ⌘J 落到当前设置分区；不临时展开。
      const settings = document.querySelector('[data-settings-sidebar]')
      if (settings) {
        const selector =
          command.kind === 'focus-attention'
            ? '[data-sidebar-fleet-line]'
            : '[data-settings-section][aria-current="page"]'
        focusWhenReady(() => settings.querySelector<HTMLElement>(selector) ?? undefined)
        return
      }
      // 全部代理页（桌面）：⌥A 把焦点交给主区那一行（在那里一步处理），被当前筛选藏起来时先清掉筛选
      // （由页面判断，见 overview-focus）；⌘J 与其他页面一样聚焦侧栏的会话行。
      const overview = document.querySelector('[data-overview]')
      if (command.kind === 'focus-attention') {
        const target = current.longestWaitingId
        if (!target) return
        if (overview) {
          // 交给页面：虚拟列表（>30 行）里不在视口的行没挂载，DOM 里找不到不代表被筛选藏起来，
          // 页面按模型判断，需要时滚到那一行或清筛选。
          requestOverviewFocus(target)
          return
        }
        if (sidebar.collapsed) sidebar.setPeeking(true)
        focusSidebarRow((rows) => rows.find((row) => row.dataset.sidebarRow === target))
        return
      }
      if (sidebar.collapsed) sidebar.setPeeking(true)
      const currentId = propsRef.current.resolveCurrentId()
      focusSidebarRow((rows) => rows.find((row) => row.dataset.sidebarRow === currentId) ?? rows[0])
    }
    window.addEventListener(SIDEBAR_COMMAND_EVENT, listener)
    return () => window.removeEventListener(SIDEBAR_COMMAND_EVENT, listener)
  }, [])

  // 返回时焦点回到原会话行：记下离开会话页时的会话，回到同一个会话时把焦点交给它的行。
  // 侧栏收起时行不在界面上，不为此临时展开；页面自己已经放好焦点（如输入框）时不抢。
  const previousRef = useRef(renderedSessionId)
  const leftRef = useRef<string | null>(null)
  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = renderedSessionId
    if (renderedSessionId === null) {
      if (previous) leftRef.current = previous
      return
    }
    if (previous !== null) return
    const left = leftRef.current
    leftRef.current = null
    if (!left || left !== renderedSessionId || useSidebarStore.getState().collapsed) return
    focusSidebarRow((rows) => rows.find((row) => row.dataset.sidebarRow === left), {
      unclaimed: true,
    })
  }, [renderedSessionId])

  // 新进入“需要你”的行经 polite 读屏播报（“修复 CI 失败 需要你：等你批准”）；首次载入的既有事项不播。
  const onWaitingRef = useRef(onWaiting)
  onWaitingRef.current = onWaiting
  const seenRef = useRef<Set<string> | null>(null)
  const [announcement, setAnnouncement] = useState('')
  useEffect(() => {
    if (isLoading) return
    const rows = (model.groups.find((group) => group.id === 'attention')?.rows ??
      []) as SidebarAttentionRow[]
    const previous = seenRef.current
    seenRef.current = new Set(rows.map((row) => row.id))
    if (!previous) return
    const added = rows.filter((row) => !previous.has(row.id))
    if (!added.length) return
    for (const row of added)
      if (row.reasons.some((reason) => reason.kind === 'approval' || reason.kind === 'question'))
        onWaitingRef.current?.({ title: row.title, reason: reasonText(t, row.reasons) })
    setAnnouncement(
      added
        .map((row) =>
          t('board:sidebar.announce', { title: row.title, reason: reasonText(t, row.reasons) }),
        )
        .join(t('board:sidebar.announceSeparator')),
    )
  }, [model.groups, isLoading, t])
  return (
    <p data-sidebar-announce aria-live="polite" role="status" className="sr-only">
      {announcement}
    </p>
  )
}

export type SidebarRailCountsProps = {
  // 点计数：打开全部代理并筛到对应状态（沿用 /board 的筛选偏好 pisper-board-view）。
  onOpenBoard: () => void
}

// 窄轨上的两个计数（规格 2.1）：琥珀“● N”需要你、“◠ N”运行中；为 0 时变灰，不消失。
export function SidebarRailCounts({ onOpenBoard }: SidebarRailCountsProps) {
  const { t } = useI18n()
  const { model, isLoading } = useSidebarModel()
  const setLaneFilter = useBoardViewStore((state) => state.setLaneFilter)
  const open = (lane: BoardLane) => {
    setLaneFilter([lane])
    onOpenBoard()
  }
  const attention = model.counts.attention
  const running = model.counts.running
  const base =
    'grid size-10 place-items-center rounded-[var(--r-md)] text-xs font-semibold tabular-nums transition-colors duration-(--d-fast) focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus pointer-coarse:size-11'
  return (
    <div className="flex flex-col items-center gap-1" aria-busy={isLoading || undefined}>
      <button
        type="button"
        data-rail-count="attention"
        aria-label={t('board:sidebar.railAttention', { count: attention })}
        title={t('board:sidebar.railAttention', { count: attention })}
        className={cn(
          base,
          attention > 0
            ? 'bg-warning-soft text-warning-strong ring-1 ring-st-attn-border ring-inset hover:brightness-[.98]'
            : 'text-content-muted hover:bg-surface-hover',
        )}
        onClick={() => open('attention')}
      >
        <span className="flex flex-col items-center gap-0.5 leading-none">
          <StatusGlyph
            status="attention"
            className={cn('size-3.5', attention === 0 && 'text-content-faint')}
          />
          <span>{attention}</span>
        </span>
      </button>
      <button
        type="button"
        data-rail-count="running"
        aria-label={t('board:sidebar.railRunning', { count: running })}
        title={t('board:sidebar.railRunning', { count: running })}
        className={cn(
          base,
          'hover:bg-surface-hover',
          running > 0 ? 'text-content-secondary' : 'text-content-muted',
        )}
        onClick={() => open('running')}
      >
        <span className="flex flex-col items-center gap-0.5 leading-none">
          <StatusGlyph
            status="run"
            spin={running > 0}
            className={cn('size-3.5', running === 0 && 'text-content-faint')}
          />
          <span>{running}</span>
        </span>
      </button>
    </div>
  )
}

export type SidebarFleetLineProps = {
  // 点开回到全部代理（清掉状态筛选：这一行同时说的是需要你与运行中两组）。
  onOpenBoard: () => void
}

// 设置整页的侧栏底部常驻一行“● 3 个需要你 · ◠ 3 个运行中 ›”（规格 2.3）：在设置里也看得到谁在等你。
// 数据同侧栏分组（useSidebarModel → 看板 store），需要你为 0 时不染琥珀。
export function SidebarFleetLine({ onOpenBoard }: SidebarFleetLineProps) {
  const { t } = useI18n()
  const { model, isLoading } = useSidebarModel()
  const setLaneFilter = useBoardViewStore((state) => state.setLaneFilter)
  const attention = model.counts.attention
  const running = model.counts.running
  return (
    <button
      type="button"
      data-sidebar-fleet-line
      aria-busy={isLoading || undefined}
      aria-label={t('board:sidebar.fleet.label', { attention, running })}
      className="flex h-10 w-full min-w-0 items-center gap-1.5 rounded-[var(--r-md)] px-2.5 text-left text-[12.5px] text-content-secondary transition-colors duration-(--d-fast) hover:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:h-11"
      onClick={() => {
        setLaneFilter([])
        onOpenBoard()
      }}
    >
      <StatusGlyph
        status="attention"
        className={cn('size-3.5 flex-none', attention === 0 && 'text-content-faint')}
      />
      <span
        data-sidebar-fleet="attention"
        className={cn('truncate', attention > 0 && 'font-medium text-warning-strong')}
      >
        {t('board:sidebar.fleet.attention', { count: attention })}
      </span>
      <span aria-hidden="true" className="text-content-faint">
        ·
      </span>
      <StatusGlyph status="run" spin={running > 0} className="size-3.5 flex-none" />
      <span data-sidebar-fleet="running" className="truncate">
        {t('board:sidebar.fleet.running', { count: running })}
      </span>
      <ChevronRight className="ml-auto size-3.5 flex-none text-content-muted" aria-hidden="true" />
    </button>
  )
}

export type SidebarSessionsProps = {
  currentId: string
  notify: Notify
  requestText: (options?: PromptDialogOptions) => Promise<string | null>
  onOpenSession: (sessionId: string) => void
  // 打开全部代理（运行中“还有 N 个 →”会先筛到运行中）。
  onOpenBoard: () => void
  onSearchHistory: (query: string) => void
  onNewTask?: () => void
  // 归档成功：归档的是当前会话时由外壳回到主页。
  onArchived: (sessionId: string) => void
  // 手机抽屉（规格 7.1）：没有悬停，普通批准的“拒绝 / 允许”常驻在行下面（44px），一步处理。
  drawer?: boolean
}

export function SidebarSessions({
  currentId,
  notify,
  requestText,
  onOpenSession,
  onOpenBoard,
  onSearchHistory,
  onNewTask,
  onArchived,
  drawer = false,
}: SidebarSessionsProps) {
  const { t } = useI18n()
  const { model, items, sessions, isLoading, error, refetch } = useSidebarModel()
  const [query, setQuery] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const filterButton = useRef<HTMLButtonElement>(null)
  const filtering = Boolean(query.trim())
  const viewMode = useSidebarStore((state) => state.viewMode)
  const setViewMode = useSidebarStore((state) => state.setViewMode)
  const recentExpanded = useSidebarStore((state) => state.recentExpanded)
  const setRecentExpanded = useSidebarStore((state) => state.setRecentExpanded)
  const showProjects = viewMode === 'projects'
  const projects = useCatalogProjects()
  const projectLabels = useMemo(
    () => new Map(projects.map((project) => [project.key, project.label])),
    [projects],
  )
  const recents = useSidebarRecents(items, sessions, currentId, query, projectLabels)
  const labelFor = (key: string, cwd: string) =>
    projectLabels.get(key) || (cwd ? workspaceName(cwd) : t('board:filter.noProject'))
  const closeFilter = () => {
    setQuery('')
    setFilterOpen(false)
    filterButton.current?.focus()
  }
  const setWorkspaceCollapsed = useSidebarStore((state) => state.setWorkspaceCollapsed)
  const setWorkspaceExpanded = useSidebarStore((state) => state.setWorkspaceExpanded)
  const actions = useBoardActions()
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const setLaneFilter = useBoardViewStore((state) => state.setLaneFilter)
  const boardBindings = useShortcutStore((state) => state.boardBindings)
  const root = useHref('/')
  const hrefFor = useCallback((id: string) => root.replace(/\/$/, '') + sessionPath(id), [root])
  const ticking = model.counts.attention + model.counts.running > 0
  const now = useNow(ticking)
  const rootRef = useRef<HTMLDivElement>(null)

  // 处理中（已点允许 / 拒绝）正在收起的行：动作失败时恢复显示。
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set())
  const markLeaving = (id: string, on: boolean) =>
    setLeaving((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  // 新进入“需要你”的行：首次载入的既有事项不算新进入，只为之后出现的行播展开与外圈扩散动效；
  // 读屏播报在 SidebarCommands（侧栏收成窄轨时也要播）。
  const seenRef = useRef<Set<string> | null>(null)
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set())
  const attentionRows = useMemo(
    () =>
      (model.groups.find((group) => group.id === 'attention')?.rows ?? []) as SidebarAttentionRow[],
    [model.groups],
  )
  const attentionIdsRef = useRef<ReadonlySet<string>>(new Set())
  attentionIdsRef.current = new Set(attentionRows.map((row) => row.id))
  useEffect(() => {
    if (isLoading) return
    const ids = new Set(attentionRows.map((row) => row.id))
    const previous = seenRef.current
    seenRef.current = ids
    if (!previous) return
    const added = attentionRows.filter((row) => !previous.has(row.id))
    if (!added.length) return
    setFresh(new Set(added.map((row) => row.id)))
  }, [attentionRows, isLoading])

  const rowActions = useSessionRowActions({ notify, requestText, onOpenSession, onArchived })
  const report = rowActions.report

  // 普通批准一步处理：先收起（160ms），动作失败时恢复；需要确认（详情变化、变成高风险）时改为打开会话。
  const decide = useCallback(
    async (row: SidebarAttentionRow, approve: boolean, element: HTMLElement | null) => {
      if (row.quickAction.kind !== 'decide') {
        onOpenSession(row.id)
        return
      }
      const { approvalId, remaining } = row.quickAction
      // 同一会话还有别的审批：会话仍在“需要你”，行不收起，焦点留在这一行，下一条审批顶上来（规格 2.2 需要你永不折叠）。
      const leaves = remaining === 0
      // 键盘处理时焦点接到下一行，行收起后不丢焦点。
      const hadFocus = Boolean(element?.contains(document.activeElement))
      const rows = sidebarRows(rootRef.current)
      const index = rows.findIndex((entry) => entry.dataset.sidebarRow === row.id)
      const following = rows[index + 1] ?? rows[index - 1]
      if (hadFocus && leaves) following?.focus()
      // 动作与收起同时开始；收起播完才把行藏起来，失败时撤掉收起、行原样回来。
      let failed = false
      const collapsed = leaves
        ? collapseRow(element, { duration: SIDEBAR_ROW_COLLAPSE_MS, scale: 0.6 }).then(() => {
            if (!failed) markLeaving(row.id, true)
          })
        : Promise.resolve()
      const result = approve
        ? await actionsRef.current.approve(row.id, approvalId, { confirmCritical: false })
        : await actionsRef.current.deny(row.id, approvalId)
      if (result.ok) {
        if (!leaves) return
        // 处理成功但会话仍在“需要你”（处理期间又来了新的审批或问题）：行回来，不能藏着等你处理的事。
        await collapsed
        if (!attentionIdsRef.current.has(row.id)) return
        markLeaving(row.id, false)
        element?.getAnimations?.().forEach((animation) => animation.cancel())
        return
      }
      failed = true
      await collapsed
      markLeaving(row.id, false)
      element?.getAnimations?.().forEach((animation) => animation.cancel())
      if (result.reason === 'confirmation-required') onOpenSession(row.id)
      else report(result)
    },
    [onOpenSession, report],
  )

  // 行已不在需要你分组（处理成功、别处处理掉）时清掉收起标记。
  useEffect(() => {
    setLeaving((current) => {
      if (!current.size) return current
      const live = new Set(attentionRows.map((row) => row.id))
      const next = new Set([...current].filter((id) => live.has(id)))
      return next.size === current.size ? current : next
    })
  }, [attentionRows])

  const handlers: RowHandlers = useMemo(
    () => ({
      ...rowActions,
      decide: (row, approve, element) => void decide(row, approve, element),
    }),
    [decide, rowActions],
  )

  // 行间键盘：↑ / ↓ 移动，↵ 由链接本身打开；需要你行上 A / D 处理普通批准（跟随全部代理的改绑）。
  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLAnchorElement>, row: SidebarRow) => {
    if (event.altKey || event.metaKey || event.ctrlKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const rows = sidebarRows(rootRef.current)
      const index = rows.indexOf(event.currentTarget)
      rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
      return
    }
    if (row.group !== 'attention' || event.shiftKey) return
    // 全部代理的单字母键用自己的匹配器（应用快捷键的匹配器不接受无修饰的字母键）。
    const approve = matchesBoardShortcut(event.nativeEvent, boardBindings.boardApprove)
    const deny = !approve && matchesBoardShortcut(event.nativeEvent, boardBindings.boardDeny)
    if (!approve && !deny) return
    event.preventDefault()
    if (row.quickAction.kind === 'decide')
      handlers.decide(row, approve, event.currentTarget.closest('[data-sidebar-item]'))
  }

  const openRunning = () => {
    setLaneFilter(['running'])
    onOpenBoard()
  }

  if (isLoading) return <SidebarSkeleton label={t('board:sidebar.loading')} />

  const statusGroups = sidebarStatusGroups(model)
  const rowProps = {
    now,
    handlers,
    approveBinding: boardBindings.boardApprove,
    denyBinding: boardBindings.boardDeny,
    onKeyDown: onRowKeyDown,
    drawer,
  }
  const renderRecentRow = (row: SidebarRecentGroup['rows'][number], showProject: boolean) => (
    <SidebarRowItem
      key={row.id}
      row={row}
      href={hrefFor(row.id)}
      current={row.id === currentId}
      hidden={false}
      fresh={false}
      projectLabel={showProject ? labelFor(row.workspaceKey, row.cwd) : undefined}
      {...rowProps}
    />
  )
  return (
    <div ref={rootRef} data-sidebar-groups className="flex flex-col gap-3 pb-2">
      {Boolean(error) && model.groups.every((group) => group.count === 0) ? (
        <div className="flex flex-col items-start gap-1.5 px-2.5 py-2 text-xs text-content-muted">
          <p>{t('board:sidebar.error')}</p>
          <button
            type="button"
            className="rounded-sm text-content-secondary underline underline-offset-2 hover:text-content focus-visible:outline-2 focus-visible:outline-focus"
            onClick={refetch}
          >
            {t('board:sidebar.retry')}
          </button>
        </div>
      ) : statusGroups.every((group) => group.count === 0) ? (
        <div className="flex h-7 items-center gap-3 px-2.5 text-xs text-content-muted">
          {statusGroups.map((group) => (
            <section
              key={group.id}
              data-sidebar-group={group.id}
              aria-label={groupTitle(t, group.id)}
              className="flex items-center gap-1"
            >
              {groupTitle(t, group.id)}{' '}
              <span data-sidebar-count className="tabular-nums">
                {group.count}
              </span>
            </section>
          ))}
        </div>
      ) : (
        statusGroups
          .filter((group) => group.count > 0)
          .map((group) => (
            <SidebarGroupSection
              key={group.id}
              group={group}
              title={groupTitle(t, group.id)}
              footer={
                group.id === 'running' && group.hidden > 0 ? (
                  <MoreLink onClick={openRunning}>
                    {t('board:sidebar.moreRunning', { count: group.hidden })}
                  </MoreLink>
                ) : null
              }
            >
              {group.rows.map((row) => (
                <SidebarRowItem
                  key={row.id}
                  row={row}
                  href={hrefFor(row.id)}
                  current={
                    row.id === currentId &&
                    !(showProjects ? recents.rows : recents.recentRows).some(
                      (recent) => recent.id === row.id,
                    )
                  }
                  hidden={leaving.has(row.id)}
                  fresh={fresh.has(row.id)}
                  {...rowProps}
                />
              ))}
            </SidebarGroupSection>
          ))
      )}
      <div className="flex min-w-0 items-center justify-between gap-1 px-1">
        <SegmentedControl
          size="sm"
          aria-label={t('board:sidebar.view')}
          value={showProjects ? 'projects' : 'recent'}
          options={[
            { value: 'projects', label: t('board:sidebar.byProject') },
            { value: 'recent', label: t('board:sidebar.recent') },
          ]}
          onValueChange={setViewMode}
        />
        <Button
          className="max-[650px]:size-11"
          ref={filterButton}
          variant="ghost"
          size="icon-sm"
          aria-label={t('board:sidebar.filterChats')}
          title={t('board:sidebar.filterChats')}
          aria-expanded={filterOpen}
          onClick={() => (filterOpen ? closeFilter() : setFilterOpen(true))}
        >
          <Search />
        </Button>
      </div>
      {filterOpen && (
        <Input
          className="max-[650px]:min-h-11 pointer-coarse:min-h-11"
          data-sidebar-query
          autoFocus
          type="search"
          aria-label={t('board:sidebar.filterChats')}
          placeholder={t('board:sidebar.filterChats')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.stopPropagation()
              closeFilter()
            }
          }}
        />
      )}
      {!showProjects ? (
        <section aria-label={t('board:sidebar.group.recent')} data-sidebar-group="recent">
          {recents.recentRows.length ? (
            <ul className="m-0 flex list-none flex-col gap-px p-0">
              {recents.recentRows.map((row) => renderRecentRow(row, true))}
            </ul>
          ) : (
            <InlineEmptyState
              compact
              title={filtering ? t('board:sidebar.noMatches') : t('board:sidebar.emptyRecent')}
            />
          )}
          {(recents.recentHidden > 0 ||
            (recentExpanded && recents.recentTotal > SIDEBAR_FLAT_RECENT_LIMIT)) && (
            <MoreLink plain onClick={() => setRecentExpanded(!recentExpanded)}>
              {recentExpanded
                ? t('board:sidebar.showFewer')
                : t('board:sidebar.showMore', { count: recents.recentHidden })}
            </MoreLink>
          )}
        </section>
      ) : (
        <section aria-label={t('board:sidebar.group.projects')} data-sidebar-group="projects">
          {!recents.groups.length && (
            <InlineEmptyState
              compact
              title={filtering ? t('board:sidebar.noMatches') : t('board:sidebar.emptyRecent')}
            />
          )}
          <div className="flex flex-col gap-1">
            {recents.groups.map((group) => (
              <SidebarWorkspaceGroup
                key={group.key}
                group={group}
                label={labelFor(group.key, group.cwd)}
                filtering={filtering}
                onNewTask={
                  group.cwd && onNewTask
                    ? () => {
                        useLaunchDefaultsStore
                          .getState()
                          .rememberLaunch(launchChoiceForProject(group.cwd))
                        onNewTask()
                      }
                    : undefined
                }
                onCollapsedChange={(collapsed) => setWorkspaceCollapsed(group.key, collapsed)}
                onExpandedChange={(expanded) => setWorkspaceExpanded(group.key, expanded)}
              >
                {(rows) => rows.map((row) => renderRecentRow(row, false))}
              </SidebarWorkspaceGroup>
            ))}
          </div>
        </section>
      )}
      {filtering && (
        <MoreLink plain onClick={() => onSearchHistory(query.trim())}>
          {t('board:sidebar.searchHistory')}
        </MoreLink>
      )}
    </div>
  )
}

export function SidebarHistoryLink({ onOpenHistory }: { onOpenHistory: () => void }) {
  const { t } = useI18n()
  const href = useHref('/chat/history')
  const { data } = useSessionListQuery()
  const totalActive = useMemo(() => data && activeSidebarSessions(data.sessions).length, [data])
  return (
    <a
      data-sidebar-history
      href={href}
      className="flex h-8 items-center gap-2 rounded-[var(--r-md)] px-2.5 text-[13px] text-content-muted transition-colors duration-(--d-fast) hover:bg-surface-hover hover:text-content-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:h-11"
      onClick={(event) => {
        if (plainClick(event)) {
          event.preventDefault()
          onOpenHistory()
        }
      }}
    >
      <History className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      {t('board:sidebar.allChats')}
      <span className="ml-auto tabular-nums">{totalActive}</span>
    </a>
  )
}

function plainClick(event: ReactMouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

export function SidebarSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className="flex flex-col gap-1 px-1 pt-1"
    >
      {[64, 48, 72, 56].map((width) => (
        <div key={width} className="flex h-9 items-center gap-2.5 px-1.5" aria-hidden="true">
          <span className="size-4 flex-none rounded-full bg-surface-hover" />
          <span className="h-3 rounded-sm bg-surface-hover" style={{ width: `${width}%` }} />
        </div>
      ))}
    </div>
  )
}

// plain：“最近”的行只有标题、没有状态图标，链接与标题对齐，不留图标的缩进。
function MoreLink({
  children,
  onClick,
  plain = false,
}: {
  children: ReactNode
  onClick: () => void
  plain?: boolean
}) {
  return (
    <button
      type="button"
      className={cn(
        'flex h-7 w-full items-center gap-1 rounded-[var(--r-md)] px-2.5 text-left text-xs text-content-muted transition-colors duration-(--d-fast) hover:bg-surface-hover hover:text-content-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:h-11',
        !plain && 'pl-[34px]',
      )}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

// “最近”里的一个工作区：标题行收起 / 展开整组（记住），每组默认几条，“显示更多”在内存里展开全部。
// 收起时正在看的会话仍留在标题下面（数据层已经只留它），侧栏里永远找得到当前会话。
function SidebarWorkspaceGroup({
  group,
  label,
  filtering,
  onNewTask,
  onCollapsedChange,
  onExpandedChange,
  children,
}: {
  group: SidebarRecentGroup
  label: string
  filtering: boolean
  onNewTask?: () => void
  onCollapsedChange: (collapsed: boolean) => void
  onExpandedChange: (expanded: boolean) => void
  children: (rows: SidebarRecentGroup['rows']) => ReactNode
}) {
  const { t } = useI18n()
  const list = <ul className="m-0 flex list-none flex-col gap-px p-0">{children(group.rows)}</ul>
  return (
    <Collapsible
      open={!group.collapsed}
      onOpenChange={(open) => onCollapsedChange(!open)}
      data-sidebar-workspace={group.key}
    >
      <div className="group/header flex min-w-0 items-center">
        <h3 className="m-0 min-w-0 flex-1">
          <CollapsibleTrigger
            disabled={filtering}
            className="group/workspace flex h-7 w-full min-w-0 items-center gap-1.5 rounded-[var(--r-md)] px-2.5 text-left text-xs text-content-secondary transition-colors duration-(--d-fast) hover:bg-surface-hover hover:text-content focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:h-11"
            title={group.cwd || undefined}
          >
            <ChevronRight
              className="size-3.5 flex-none text-content-muted transition-transform duration-(--d-fast) group-data-[state=open]/workspace:rotate-90 motion-reduce:transition-none"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
            <span className="flex-none text-[11.5px] text-content-muted tabular-nums">
              <span className="sr-only">
                {t('board:sidebar.workspaceCount', { count: group.count })}
              </span>
              <span aria-hidden="true">{group.count}</span>
            </span>
          </CollapsibleTrigger>
        </h3>
        {onNewTask && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('board:project.newTaskHere')}
            title={t('board:project.newTaskHere')}
            onClick={onNewTask}
            className="max-[650px]:size-11 max-[650px]:opacity-100 opacity-0 group-hover/header:opacity-100 group-focus-within/header:opacity-100 pointer-coarse:opacity-100"
          >
            <Plus />
          </Button>
        )}
      </div>
      <CollapsibleContent>
        {list}
        {(group.hidden > 0 || group.expanded) && (
          <MoreLink plain onClick={() => onExpandedChange(!group.expanded)}>
            {group.expanded
              ? t('board:sidebar.showFewer')
              : t('board:sidebar.showMore', { count: group.hidden })}
          </MoreLink>
        )}
      </CollapsibleContent>
      {group.collapsed && group.rows.length > 0 && list}
    </Collapsible>
  )
}

// 状态组：需要你、运行中常驻，为 0 时只留标题与计数（不写“没有……”占位行，侧栏保持安静）。
function SidebarGroupSection({
  group,
  title,
  footer,
  children,
}: {
  group: SidebarGroup
  title: string
  footer: ReactNode
  children: ReactNode
}) {
  const headingId = `sidebar-group-${group.id}`
  const attention = group.id === 'attention'
  return (
    <section aria-labelledby={headingId} data-sidebar-group={group.id}>
      <h2 id={headingId} className="m-0">
        <span
          className={cn(
            'flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium',
            attention && group.count > 0 ? 'text-warning-strong' : 'text-content-muted',
          )}
        >
          {title}
          <span
            data-sidebar-count
            className={cn(
              'tabular-nums',
              attention &&
                group.count > 0 &&
                'inline-grid h-[18px] min-w-[18px] place-items-center rounded-full bg-warning-soft px-1.5 text-[11.5px] font-semibold ring-1 ring-st-attn-border ring-inset',
            )}
          >
            {group.count}
          </span>
        </span>
      </h2>
      {group.rows.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-px p-0">{children}</ul>
      )}
      {footer}
    </section>
  )
}

type RowHandlers = SessionRowActions & {
  decide: (row: SidebarAttentionRow, approve: boolean, element: HTMLElement | null) => void
}

function SidebarRowItem({
  row,
  href,
  current,
  now,
  hidden,
  fresh,
  handlers,
  approveBinding,
  denyBinding,
  onKeyDown,
  drawer = false,
  projectLabel,
}: {
  row: SidebarRow
  href: string
  current: boolean
  now: number
  hidden: boolean
  fresh: boolean
  handlers: RowHandlers
  approveBinding: string | null
  denyBinding: string | null
  onKeyDown: (event: ReactKeyboardEvent<HTMLAnchorElement>, row: SidebarRow) => void
  drawer?: boolean
  projectLabel?: string
}) {
  const { t, language } = useI18n()
  const itemRef = useRef<HTMLLIElement>(null)
  const ringRef = useRef<HTMLSpanElement>(null)
  const quickRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const attention = row.group === 'attention'

  // 新出现的需要你行：160ms 展开，圆点外圈扩散一次（600ms，不循环）。
  useLayoutEffect(() => {
    if (!fresh || !motionAllowed()) return
    const item = itemRef.current
    const ring = ringRef.current
    if (item && typeof item.animate === 'function') {
      item.style.transformOrigin = 'top center'
      item.animate(
        [
          { transform: 'scaleY(.6)', opacity: 0 },
          { transform: 'scaleY(1)', opacity: 1 },
        ],
        { duration: ROW_EXPAND_MS, easing: 'ease-out' },
      )
    }
    if (ring && typeof ring.animate === 'function')
      ring.animate(
        [
          { transform: 'scale(1)', opacity: 0.55 },
          { transform: 'scale(2.6)', opacity: 0 },
        ],
        { duration: RING_MS, easing: 'ease-out' },
      )
  }, [fresh])

  // 快捷处理层是叠在行右侧的绝对定位层：量出它的宽度写进 --quick-w，悬停 / 聚焦时行文字让出这段宽度，
  // 标题与原因按省略号截断，不从按钮底下穿过去。触屏上快捷层不显示（display: none），宽度为 0。
  useLayoutEffect(() => {
    const item = itemRef.current
    const quick = quickRef.current
    if (!item || !quick) return
    const measure = () => item.style.setProperty('--quick-w', `${quick.offsetWidth + 12}px`)
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(quick)
    return () => observer.disconnect()
  }, [])

  // 跨项目最近行补充项目名和相对时间；项目内只标出仍在运行或需要处理的状态。
  const plain = row.group === 'recent'
  const showGlyph = !plain || row.glyph === 'run' || row.glyph === 'attention'
  let meta = ''
  let reason = ''
  if (plain) meta = projectLabel && row.at !== null ? relativeTime(row.at, language) : ''
  else if (row.group === 'attention') {
    meta = formatSidebarWait(row.waitingSince === null ? null : now - row.waitingSince)
    reason = reasonText(t, row.reasons)
  } else if (row.group === 'running')
    meta = formatSidebarClock(row.startedAt === null ? null : now - row.startedAt)
  else if (row.group === 'queued') meta = `#${row.position}`
  else if (row.group === 'pinned') meta = formatSidebarDay(row.at, now)
  else meta = formatSidebarTime(row.finishedAt)

  const label =
    row.group === 'attention'
      ? meta
        ? t('board:sidebar.attentionRow', { title: row.title, reason, wait: meta })
        : t('board:sidebar.attentionRowNoWait', { title: row.title, reason })
      : undefined

  const reveal =
    'invisible opacity-0 transition-[opacity,visibility] delay-[80ms] duration-[120ms] group-hover/row:visible group-hover/row:opacity-100 group-focus-within/row:visible group-focus-within/row:opacity-100 group-data-[menu-open]/row:visible group-data-[menu-open]/row:opacity-100 pointer-coarse:visible pointer-coarse:opacity-100'
  // 时长淡出后宽度也收为 0（80ms 后一步到位，不做宽度动画），让出的位置给标题。
  const metaFade =
    'max-w-24 overflow-hidden whitespace-nowrap [transition:opacity_120ms_80ms,max-width_0s_80ms] group-hover/row:max-w-0 group-hover/row:opacity-0 group-focus-within/row:max-w-0 group-focus-within/row:opacity-0 group-data-[menu-open]/row:max-w-0 group-data-[menu-open]/row:opacity-0 pointer-coarse:group-hover/row:max-w-24 pointer-coarse:group-hover/row:opacity-100'
  // 与快捷层同一时刻（80ms 后）让出右侧宽度；行底色跟随整行（含快捷层）的悬停，指针停在按钮上时行也是悬停态。
  const quickRoom =
    'group-hover/row:pr-[max(10px,var(--quick-w,0px))] group-focus-within/row:pr-[max(10px,var(--quick-w,0px))] group-data-[menu-open]/row:pr-[max(10px,var(--quick-w,0px))]'
  const quickButton =
    'flex pointer-coarse:hidden h-[26px] flex-none items-center gap-1 rounded-[var(--r-sm)] px-2 text-[12.5px] leading-none font-medium transition-colors duration-(--d-fast) focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus'

  return (
    <li
      ref={itemRef}
      data-sidebar-item={row.id}
      data-menu-open={menuOpen || undefined}
      hidden={hidden}
      className="group/row relative"
    >
      <a
        href={href}
        data-sidebar-row={row.id}
        data-sidebar-group-row={row.group}
        aria-current={current ? 'page' : undefined}
        aria-label={label}
        className={cn(
          'flex min-w-0 items-center gap-2.5 rounded-[var(--r-md)] px-2.5 text-base text-content [transition:color_var(--d-fast),background-color_var(--d-fast),padding-right_0s_80ms] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
          attention
            ? drawer
              ? 'h-14'
              : 'h-12 pointer-coarse:h-14'
            : drawer
              ? 'h-11'
              : projectLabel
                ? 'h-10 pointer-coarse:h-11'
                : plain
                  ? 'h-8 pointer-coarse:h-11'
                  : 'h-9 pointer-coarse:h-11',
          quickRoom,
          drawer ? 'pr-14' : 'pointer-coarse:pr-14',
          current ? 'bg-surface-active' : 'group-hover/row:bg-surface-hover',
        )}
        onClick={(event) => {
          if (!plainClick(event)) return
          event.preventDefault()
          handlers.open(row)
        }}
        onKeyDown={(event) => onKeyDown(event, row)}
      >
        {showGlyph && (
          <span
            className={cn(
              'relative grid size-4 flex-none place-items-center',
              plain && 'size-3',
              attention && 'self-start mt-[7px]',
            )}
          >
            {row.group === 'pinned' ? (
              <Pin
                className="size-3.5 text-content-muted"
                strokeWidth={1.75}
                role="img"
                aria-label={t('board:sidebar.group.pinned')}
              />
            ) : (
              <StatusGlyph
                status={row.glyph}
                className={plain ? 'size-3' : undefined}
                phase={row.group === 'running' ? row.phase : undefined}
                label={attention ? undefined : glyphLabel(t, row)}
              />
            )}
            {attention && (
              <span
                ref={ringRef}
                aria-hidden="true"
                className="pointer-events-none absolute inset-1 rounded-full bg-st-attn-fill opacity-0"
              />
            )}
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-1.5">
            {plain && row.botSession && !row.bot && (
              <Bot
                role="img"
                aria-label={t('errors:subject.bot')}
                className="size-4 shrink-0 self-center"
              />
            )}
            {row.bot && (
              <BotAvatarBadge
                character={row.bot.character}
                color={row.bot.color}
                size={16}
                className="self-center"
              />
            )}
            <span
              className={cn(
                'min-w-0 truncate leading-5',
                row.group === 'done' && 'text-content-secondary',
              )}
            >
              {row.title || t('chat:chatHistoryPage.untitledChat')}
            </span>
            {plain && row.pinned && (
              <Pin
                className="size-3 flex-none self-center text-content-faint"
                strokeWidth={1.75}
                role="img"
                aria-label={t('board:sidebar.group.pinned')}
              />
            )}
            {(row.group === 'done' || plain) && row.unread && (
              <span
                role="img"
                aria-label={t('board:sidebar.unread')}
                className="size-1.5 flex-none translate-y-[-1px] self-center rounded-full bg-content-secondary"
              />
            )}
          </span>
          {attention && (
            <span className="truncate text-xs leading-[17px] text-warning-strong">{reason}</span>
          )}
          {projectLabel && (
            <span className="truncate text-xs leading-4 text-content-muted">{projectLabel}</span>
          )}
        </span>
        {meta && (
          <span
            aria-hidden={attention || undefined}
            className={cn(
              'flex-none text-xs tabular-nums',
              row.group === 'running'
                ? 'font-mono text-content-secondary'
                : current
                  ? 'text-content-secondary'
                  : 'text-content-muted',
              attention && 'self-start mt-[7px]',
              metaFade,
            )}
          >
            {meta}
          </span>
        )}
      </a>
      {drawer && row.group === 'attention' && row.quickAction.kind === 'decide' && (
        // 抽屉（手机）：没有悬停，“拒绝 / 允许”常驻在行下面，44px 触控目标，对齐标题。
        <div data-sidebar-drawer-actions className="flex gap-2 pr-2.5 pb-1.5 pl-[36px]">
          <button
            type="button"
            className="flex h-11 min-w-0 flex-1 items-center justify-center rounded-[var(--r-md)] bg-solid text-sm font-medium text-content ring-1 ring-stroke-strong ring-inset focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus active:bg-surface-hover"
            aria-label={t('board:sidebar.denyNamed', { title: row.title })}
            onClick={(event) =>
              handlers.decide(row, false, event.currentTarget.closest('[data-sidebar-item]'))
            }
          >
            {t('board:sidebar.deny')}
          </button>
          <button
            type="button"
            className="flex h-11 min-w-0 flex-1 items-center justify-center rounded-[var(--r-md)] bg-star text-sm font-medium text-on-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus active:bg-star-hover"
            aria-label={t('board:sidebar.approveNamed', { title: row.title })}
            onClick={(event) =>
              handlers.decide(row, true, event.currentTarget.closest('[data-sidebar-item]'))
            }
          >
            {t('board:sidebar.approve')}
          </button>
        </div>
      )}
      <div
        ref={quickRef}
        data-sidebar-quick
        className={cn(
          'absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-1',
          drawer ? 'top-0 translate-y-0' : reveal,
          'pointer-coarse:top-0 pointer-coarse:translate-y-0',
        )}
      >
        {!drawer &&
          row.group === 'attention' &&
          (row.quickAction.kind === 'decide' ? (
            <>
              <button
                type="button"
                className={cn(
                  quickButton,
                  'bg-solid text-content ring-1 ring-stroke-strong ring-inset hover:bg-surface-hover',
                )}
                aria-label={t('board:sidebar.denyNamed', { title: row.title })}
                aria-keyshortcuts={ariaKeyShortcuts(denyBinding)}
                onClick={(event) =>
                  handlers.decide(row, false, event.currentTarget.closest('[data-sidebar-item]'))
                }
              >
                {t('board:sidebar.deny')}
                <KeyHint binding={denyBinding} />
              </button>
              <button
                type="button"
                className={cn(quickButton, 'bg-star text-on-accent hover:bg-star-hover')}
                aria-label={t('board:sidebar.approveNamed', { title: row.title })}
                aria-keyshortcuts={ariaKeyShortcuts(approveBinding)}
                onClick={(event) =>
                  handlers.decide(row, true, event.currentTarget.closest('[data-sidebar-item]'))
                }
              >
                {t('board:sidebar.approve')}
                <KeyHint binding={approveBinding} />
              </button>
            </>
          ) : (
            <button
              type="button"
              className={cn(
                quickButton,
                'bg-solid text-content ring-1 ring-stroke-strong ring-inset hover:bg-surface-hover',
              )}
              aria-label={t('board:sidebar.openNamed', { title: row.title })}
              onClick={() => handlers.open(row)}
            >
              {t('board:sidebar.open')}
              <span aria-hidden="true" className="text-content-faint">
                ↵
              </span>
            </button>
          ))}
        <SessionRowMenu
          row={row}
          actions={handlers}
          canMarkHandled={row.group === 'attention' && row.status === 'failed'}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          className={drawer ? 'size-11' : 'pointer-coarse:size-11'}
          side={drawer ? 'bottom' : 'right'}
        />
      </div>
    </li>
  )
}

function KeyHint({ binding }: { binding: string | null }) {
  // 单字母键（KeyA → A）；改绑成组合键时只靠 aria-keyshortcuts 与速查说明，不在窄按钮里挤长键名。
  const letter = binding && /^Key[A-Z]$/.test(binding) ? binding.slice(3) : ''
  if (!letter) return null
  return (
    <span aria-hidden="true" className="font-normal opacity-60">
      {letter}
    </span>
  )
}

function glyphLabel(t: Translate, row: SidebarRow) {
  switch (row.glyph) {
    case 'run':
      return t('common:statusGlyph.run')
    case 'queued':
      return t('common:statusGlyph.queued')
    case 'failed':
      return t('common:statusGlyph.failed')
    case 'stopped':
      return t('common:statusGlyph.stopped')
    case 'attention':
      return t('common:statusGlyph.attention')
    default:
      return t('common:statusGlyph.done')
  }
}
