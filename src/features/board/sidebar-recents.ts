// “最近”跨项目按最后活动排列；项目使用保存的顺序，组内置顶在前。
// 两种视图共享同一行数据，收起项目只影响项目视图。
import { matchesSessionTokens, sessionSearchTokens } from '@/features/chat/session-search'
import type { SessionSummary } from '@/types/chat'
import {
  orderWorkspaceGroups,
  sessionWorkspaceCwd,
  sessionWorkspaceKey,
} from '@/features/chat/session-workspaces'
import { boardSessionTitle, type BoardItem } from './board-model'
import { withRegisteredProjects } from './board-projects'
import { boardStatusGlyph } from './card-presentation'
import type { SidebarRecentRow } from './sidebar-model'

// 每组默认显示的条数；当前打开的会话不受这个限制。项目本身不设个数上限。
export const SIDEBAR_RECENT_LIMIT = 6
export const SIDEBAR_FLAT_RECENT_LIMIT = 15

type RecentSession = Pick<
  SessionSummary,
  'id' | 'name' | 'firstMessage' | 'modified' | 'archived' | 'unread' | 'pinned' | 'cwd'
> & {
  messageCount?: number
  botId?: string
  projectless?: boolean
  projectCwd?: string
  activityOrder?: number
}

export type SidebarRecentGroup = {
  // sessionWorkspaceKey：无项目会话统一是 NO_WORKSPACE_KEY。
  key: string
  cwd: string
  // 组内全部条数（标题上的计数）。
  count: number
  // 要画出来的行：收起时只剩正在看的会话（如果在这一组）。
  rows: SidebarRecentRow[]
  // 没收起、也没点“显示更多”时被截掉的条数。
  hidden: number
  collapsed: boolean
  expanded: boolean
}

function activityOrder(session: RecentSession) {
  const value = session.activityOrder
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

// 最近操作在前：先比入栈序号，都没入栈过再比修改时间，最后按 id 保证稳定。
function byRecency(left: SidebarRecentRow, right: SidebarRecentRow) {
  return (
    right.order - left.order ||
    (right.at ?? -Infinity) - (left.at ?? -Infinity) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  )
}

function modifiedAt(session: RecentSession) {
  const value = Date.parse(session.modified || '')
  return Number.isFinite(value) ? value : null
}

// 目录可能在同步期间包含重复项。分组与固定入口用同一套未归档计数规则。
export function activeSidebarSessions(sessions: readonly RecentSession[]) {
  const seen = new Set<string>()
  return sessions.filter((session) => {
    if (!session || typeof session.id !== 'string' || !session.id || seen.has(session.id))
      return false
    seen.add(session.id)
    return session.archived !== true
  })
}

export function buildSidebarRecents(
  sessions: readonly RecentSession[],
  {
    items,
    currentId,
    collapsed = new Set(),
    opened = new Set(),
    expanded = new Set(),
    recentExpanded = false,
    query = '',
    projectLabels,
    limit = SIDEBAR_RECENT_LIMIT,
    order = [],
    registered = [],
  }: {
    // 看板卡片：有卡片的会话沿用它的状态与 Bot 头像。
    items: readonly Pick<BoardItem, 'id' | 'status' | 'lane' | 'bot'>[]
    currentId: string
    // 收起的工作区、点了“显示更多”的工作区（sessionWorkspaceKey）。
    collapsed?: ReadonlySet<string>
    opened?: ReadonlySet<string>
    expanded?: ReadonlySet<string>
    recentExpanded?: boolean
    query?: string
    projectLabels?: ReadonlyMap<string, string>
    limit?: number
    // 用户保存的项目顺序（workspace-order-store 的 order，键是 workspaceKey）。
    order?: readonly string[]
    // 登记的项目目录（registered-projects）。还没有会话的也会列出。
    registered?: readonly string[]
  },
) {
  const cards = new Map(items.map((item) => [item.id, item]))
  const active = activeSidebarSessions(sessions)
  const term = query.trim().toLowerCase()
  const tokens = sessionSearchTokens(query)
  const matchingChats = new Set<string>()
  const byWorkspace = new Map<string, { key: string; cwd: string; rows: SidebarRecentRow[] }>()
  for (const session of active) {
    const card = cards.get(session.id)
    const key = sessionWorkspaceKey(session)
    const workspace = byWorkspace.get(key) ?? { key, cwd: sessionWorkspaceCwd(session), rows: [] }
    const title = boardSessionTitle(session)
    // 标题显示会截断，搜索仍能找到末尾的词；Bot 的工作目录和所属项目目录都可匹配。
    if (
      term &&
      matchesSessionTokens(
        session,
        tokens,
        [title, workspace.cwd, projectLabels?.get(key)].join(' '),
      )
    )
      matchingChats.add(session.id)
    workspace.rows.push({
      group: 'recent',
      workspaceKey: key,
      cwd: workspace.cwd,
      botSession: Boolean(session.botId),
      id: session.id,
      title,
      ...(card?.bot ? { bot: card.bot } : {}),
      status: card?.status ?? 'done',
      pinned: session.pinned === true,
      glyph: card ? boardStatusGlyph(card) : 'done',
      at: modifiedAt(session),
      order: activityOrder(session),
      unread: session.unread === true,
    })
    byWorkspace.set(key, workspace)
  }
  // 项目内置顶在前；跨项目的最近会话只看最后活动。
  const listed = [...byWorkspace.values()].map((workspace) => {
    workspace.rows.sort(
      (left, right) => Number(right.pinned) - Number(left.pinned) || byRecency(left, right),
    )
    return {
      key: workspace.key,
      cwd: workspace.cwd,
      count: workspace.rows.length,
      rows: workspace.rows,
    }
  })
  // 登记过但还没有会话的项目补在后面（0 条）；已出现的按 workspaceKey 去重。
  // 然后按保存的顺序排。没记过的留在末尾，相对顺序就是上面首次出现的顺序，不跟活动漂移。
  const ordered = orderWorkspaceGroups(
    withRegisteredProjects(listed, registered).map((project) =>
      'rows' in project ? project : { key: project.key, cwd: project.cwd, count: 0, rows: [] },
    ),
    order,
  )
  const matching = ordered.flatMap((workspace) => {
    if (
      !term ||
      [workspace.cwd, workspace.key, projectLabels?.get(workspace.key)].some((value) =>
        value?.toLowerCase().includes(term),
      )
    )
      return [workspace]
    const rows = workspace.rows.filter((row) => matchingChats.has(row.id))
    return rows.length ? [{ ...workspace, rows, count: rows.length }] : []
  })
  const recent = matching.flatMap((workspace) => workspace.rows).sort(byRecency)
  const recentRows =
    recentExpanded || term
      ? recent
      : recent.filter((row, index) => index < SIDEBAR_FLAT_RECENT_LIMIT || row.id === currentId)
  const groups = matching.map((workspace, index): SidebarRecentGroup => {
    const autoCollapse =
      ordered.length > 3 &&
      index >= 2 &&
      !opened.has(workspace.key) &&
      !workspace.rows.some((row) => row.id === currentId)
    const isCollapsed = !term && (collapsed.has(workspace.key) || autoCollapse)
    const isExpanded = !term && !isCollapsed && expanded.has(workspace.key)
    const rows = isCollapsed
      ? workspace.rows.filter((row) => row.id === currentId)
      : isExpanded || term
        ? workspace.rows
        : workspace.rows.filter((row, index) => index < limit || row.id === currentId)
    return {
      key: workspace.key,
      cwd: workspace.cwd,
      count: workspace.rows.length,
      rows,
      hidden: isCollapsed || isExpanded ? 0 : workspace.rows.length - rows.length,
      collapsed: isCollapsed,
      expanded: isExpanded,
    }
  })
  return {
    workspaceKeys: ordered.map((group) => group.key),
    totalActive: active.length,
    recentTotal: recent.length,
    recentHidden: recent.length - recentRows.length,
    groups,
    rows: groups.flatMap((group) => group.rows),
    recentRows,
  }
}
