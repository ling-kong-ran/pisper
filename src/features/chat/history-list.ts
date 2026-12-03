import type { SessionSummary } from '@/types/chat'
import { compareSessionActivity, matchesSessionTokens, sessionSearchTokens } from './session-search'
import {
  groupSessionsByWorkspace,
  NO_WORKSPACE_KEY,
  sessionWorkspaceKey,
} from './session-workspaces'

export const HISTORY_BATCH_SIZE = 50
export type HistoryView = 'active' | 'archived'
export type HistoryScope = 'all' | 'attention' | 'running' | 'pinned'
export type HistorySort = 'activity' | 'modified' | 'created' | 'title'
export type HistoryLayout = 'timeline' | 'project'
export type HistoryGroupKey = 'pinned' | 'today' | 'week' | 'earlier' | 'all'
export type HistoryGroup = { key: HistoryGroupKey; count: number; items: SessionSummary[] }
export const HISTORY_PROJECT_PREVIEW = 5
export type HistoryProjectGroup = {
  key: string
  cwd: string
  count: number
  items: SessionSummary[]
}

const DAY_MS = 86_400_000

export function canSplitHistorySessions(compactDock: boolean, mobileApp: boolean): boolean {
  return !compactDock && !mobileApp
}

function createdTimestamp(session: SessionSummary) {
  return Date.parse(session.created || '') || Date.parse(session.modified || '') || 0
}

export function historyGroupKey(
  session: SessionSummary,
  now = Date.now(),
  sort: HistorySort = 'modified',
): HistoryGroupKey {
  if (session.pinned) return 'pinned'
  if (sort === 'title' || sort === 'activity') return 'all'
  const modified =
    sort === 'created' ? createdTimestamp(session) : Date.parse(session.modified || '')
  if (!Number.isFinite(modified)) return 'earlier'
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  if (modified >= startOfToday.getTime()) return 'today'
  // 近 7 天含今天，按日历日边界计算，避免同一天的会话因时刻不同落入两组。
  if (modified >= startOfToday.getTime() - 6 * DAY_MS) return 'week'
  return 'earlier'
}

// 计数覆盖完整筛选结果，分组内只放入已挂载的前 shown 条；尚未加载的分组不出现。
export function groupHistorySessions(
  ordered: SessionSummary[],
  shown: number,
  now = Date.now(),
  sort: HistorySort = 'modified',
): HistoryGroup[] {
  const groups = new Map<HistoryGroupKey, HistoryGroup>()
  ordered.forEach((session, index) => {
    const key = historyGroupKey(session, now, sort)
    const group = groups.get(key) ?? { key, count: 0, items: [] }
    group.count += 1
    if (index < shown) group.items.push(session)
    groups.set(key, group)
  })
  return [...groups.values()].filter((group) => group.items.length > 0)
}

type HistoryOptions = {
  projectLabels?: ReadonlyMap<string, string>
  scope?: HistoryScope
  sort?: HistorySort
}

function matchesScope(session: SessionSummary, view: HistoryView, scope: HistoryScope) {
  if (view === 'archived') return Boolean(session.archived)
  if (session.archived) return false
  switch (scope) {
    case 'attention':
      return Boolean(session.needsAttention)
    case 'running':
      return Boolean(session.streaming)
    case 'pinned':
      return Boolean(session.pinned)
    default:
      return true
  }
}

function filterHistorySessions(
  sessions: SessionSummary[],
  query: string,
  view: HistoryView,
  project: string,
  { projectLabels, scope = 'all' }: HistoryOptions,
) {
  const tokens = sessionSearchTokens(query)
  return sessions.filter((session) => {
    const key = sessionWorkspaceKey(session)
    if (project && project !== key) return false
    // 搜索始终覆盖归档目录，即使用户从某个状态筛选进入搜索。
    return tokens.length
      ? matchesSessionTokens(session, tokens, projectLabels?.get(key))
      : matchesScope(session, view, scope)
  })
}

export function sortHistorySessions(sessions: SessionSummary[], sort: HistorySort = 'modified') {
  return [...sessions].sort((left, right) => {
    const pin = Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))
    if (pin) return pin
    switch (sort) {
      case 'activity':
        return compareSessionActivity(left, right)
      case 'created':
        return createdTimestamp(right) - createdTimestamp(left)
      case 'title': {
        const a = (left.name || '').trim()
        const b = (right.name || '').trim()
        return (
          Number(!a) - Number(!b) ||
          a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
        )
      }
      default:
        return (Date.parse(right.modified || '') || 0) - (Date.parse(left.modified || '') || 0)
    }
  })
}

export function selectHistorySessions(
  sessions: SessionSummary[],
  query: string,
  limit: number,
  view: HistoryView = 'active',
  {
    project = '',
    now = Date.now(),
    sort = 'modified',
    ...options
  }: HistoryOptions & { project?: string; now?: number } = {},
): { total: number; items: SessionSummary[]; groups: HistoryGroup[] } {
  const ordered = sortHistorySessions(
    filterHistorySessions(sessions, query, view, project, options),
    sort,
  )
  const items = ordered.slice(0, Math.max(0, limit))
  return {
    total: ordered.length,
    items,
    groups: groupHistorySessions(ordered, items.length, now, sort),
  }
}

export function selectHistoryProjects(
  sessions: SessionSummary[],
  query: string,
  view: HistoryView = 'active',
  preview = HISTORY_PROJECT_PREVIEW,
  {
    projectOrder = [],
    expandedProjects,
    sort,
    ...options
  }: HistoryOptions & {
    projectOrder?: readonly string[]
    expandedProjects?: ReadonlySet<string>
  } = {},
): { total: number; groups: HistoryProjectGroup[] } {
  const filtered = filterHistorySessions(sessions, query, view, '', options)
  const positions = new Map(projectOrder.map((key, index) => [key, index]))
  // 没保存顺序时，无项目也参与按时间排序；有顺序时，未登记的无项目分组排在最后。
  const rank = (key: string) =>
    positions.get(key) ??
    (projectOrder.length > 0 && key === NO_WORKSPACE_KEY
      ? projectOrder.length + 1
      : projectOrder.length)
  const groups = groupSessionsByWorkspace(filtered)
    .map((group) => ({
      group,
      latest: group.sessions.reduce(
        (latest, session) => Math.max(latest, Date.parse(session.modified || '') || 0),
        0,
      ),
    }))
    .sort((a, b) => rank(a.group.key) - rank(b.group.key) || b.latest - a.latest)
    .map(({ group }) => {
      const items = sortHistorySessions(group.sessions, sort)
      return {
        key: group.key,
        cwd: group.cwd,
        count: items.length,
        items: expandedProjects?.has(group.key) ? items : items.slice(0, Math.max(0, preview)),
      }
    })
  return { total: filtered.length, groups }
}

export function countHistoryScopes(sessions: SessionSummary[], project = '') {
  const counts = { active: 0, archived: 0, attention: 0, running: 0, pinned: 0 }
  for (const session of sessions) {
    if (project && sessionWorkspaceKey(session) !== project) continue
    if (session.archived) {
      counts.archived++
      continue
    }
    counts.active++
    if (session.needsAttention) counts.attention++
    if (session.streaming) counts.running++
    if (session.pinned) counts.pinned++
  }
  return counts
}

export function countHistoryProjects(
  sessions: SessionSummary[],
  view: HistoryView,
  scope: HistoryScope = 'all',
  query = '',
  projectLabels?: ReadonlyMap<string, string>,
) {
  const counts = new Map<string, number>()
  for (const session of filterHistorySessions(sessions, query, view, '', {
    projectLabels,
    scope,
  })) {
    const key = sessionWorkspaceKey(session)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return counts
}
