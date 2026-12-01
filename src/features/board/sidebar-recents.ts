// 侧栏“最近”（取代原来的“今天完成”）：上面状态组（需要你、运行中、排队）之外的未归档会话，
// 按工作区分组、组可收起。组内排序看“最后操作”的入栈序号（activityOrder：新建、发消息、打开会话），
// 不看时间——开发测试时会改系统时间；没入栈过的旧会话（序号 0）排在后面，再按修改时间。
// 组内置顶的在前。组之间跟用户保存的项目顺序（orderWorkspaceGroups），不跟组里最新的会话走，
// 所以打开或发消息不会把整个项目顶上去；还没记过位置的目录留在末尾，保持传入时的先后。
// 已登记的项目即使还没有会话也列出。不按个数丢掉项目：有会话的目录（含未登记的）都留在列表里，
// 无项目会话仍归成一组，而不是按各自的临时文件夹拆开后再静默丢掉。每组默认几条，更早的用“显示更多”。
// 纯函数，不读 store：侧栏、手机抽屉和测试共用。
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
export const SIDEBAR_RECENT_LIMIT = 5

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

export function buildSidebarRecents(
  sessions: readonly RecentSession[],
  {
    items,
    shownIds,
    currentId,
    collapsed = new Set(),
    expanded = new Set(),
    limit = SIDEBAR_RECENT_LIMIT,
    order = [],
    registered = [],
  }: {
    // 看板卡片：有卡片的会话沿用它的状态与 Bot 头像。
    items: readonly Pick<BoardItem, 'id' | 'status' | 'lane' | 'bot'>[]
    // 上面状态组里已经列出的会话。
    shownIds: ReadonlySet<string>
    currentId: string
    // 收起的工作区、点了“显示更多”的工作区（sessionWorkspaceKey）。
    collapsed?: ReadonlySet<string>
    expanded?: ReadonlySet<string>
    limit?: number
    // 用户保存的项目顺序（workspace-order-store 的 order，键是 workspaceKey）。
    order?: readonly string[]
    // 登记的项目目录（registered-projects）。还没有会话的也会列出。
    registered?: readonly string[]
  },
): { groups: SidebarRecentGroup[]; rows: SidebarRecentRow[]; hiddenWorkspaces: number } {
  const cards = new Map(items.map((item) => [item.id, item]))
  const seen = new Set<string>()
  const byWorkspace = new Map<string, { key: string; cwd: string; rows: SidebarRecentRow[] }>()
  for (const session of sessions) {
    if (!session || typeof session.id !== 'string' || !session.id || seen.has(session.id)) continue
    seen.add(session.id)
    if (session.archived === true || shownIds.has(session.id)) continue
    // Bot 的长期会话在侧栏的 Bots 分区里，不在“最近”里再列一遍。
    if (session.botId) continue
    // 没发过消息的空草稿不算会话（与看板、历史会话一致）；正在看的那个除外，侧栏里得找得到它。
    if (
      typeof session.messageCount === 'number' &&
      session.messageCount <= 0 &&
      session.id !== currentId
    )
      continue
    const card = cards.get(session.id)
    const key = sessionWorkspaceKey(session)
    const workspace = byWorkspace.get(key) ?? { key, cwd: sessionWorkspaceCwd(session), rows: [] }
    workspace.rows.push({
      group: 'recent',
      id: session.id,
      title: boardSessionTitle(session as SessionSummary),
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
  // 组内：置顶在前，其余按最后操作。组的先后不看这条，避免一聊天整组就跳到顶上。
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
  const groups = ordered.map((workspace): SidebarRecentGroup => {
    const isCollapsed = collapsed.has(workspace.key)
    const isExpanded = !isCollapsed && expanded.has(workspace.key)
    const rows = isCollapsed
      ? workspace.rows.filter((row) => row.id === currentId)
      : isExpanded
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
    groups,
    rows: groups.flatMap((group) => group.rows),
    // 项目不再按个数截掉；留下字段是因为侧栏还读它。未登记、有会话的目录也在 groups 里。
    hiddenWorkspaces: 0,
  }
}
