// @public 侧栏等组合边界可使用的工作区会话规则；不依赖页面或 Runtime。
// 展示列表可以搜索和截断，项目操作始终以完整会话目录为准。
export type WorkspaceSession = {
  id: string
  cwd?: string
  projectless?: boolean
  // Bot 的长期会话所属的项目目录（cwd 是任务的临时 worktree），有就按它归组。
  projectCwd?: string
}

export type WorkspaceSessionGroup<T extends WorkspaceSession> = {
  key: string
  cwd: string
  sessions: T[]
}

// NUL 不能出现在合法工作目录中，避免与名为 __no_workspace__ 的相对目录碰撞。
export const NO_WORKSPACE_KEY = '\0'

export function workspaceKey(cwd = '') {
  const path = cwd.trim().replace(/\\/g, '/')
  // 根目录也是可选项目，不能在移除尾斜杠时与“无工作区”合并。
  const normalized = /^\/+$/u.test(path) ? '/' : path.replace(/\/+$/, '')
  return /^[A-Za-z]:(?:\/|$)/.test(normalized) ? normalized.toLowerCase() : normalized
}

// 远程机器上的会话写成“机器名:目录名”，一眼能看出命令会跑到哪台机器上。
export function machineProjectLabel(machine: { name: string; cwd: string }) {
  const folder = machine.cwd.replace(/\/+$/, '').split('/').pop() || machine.cwd
  return machine.name ? `${machine.name}:${folder}` : folder
}

// 无项目会话各有一个临时文件夹，按目录分组会变成一堆一次性“项目”；统一归入无工作区。
export function sessionWorkspaceKey(session: WorkspaceSession) {
  return (
    (!session.projectless && workspaceKey(session.projectCwd || session.cwd)) || NO_WORKSPACE_KEY
  )
}

// 分组展示用的项目目录：无工作区分组没有目录可以打开或改名。
export function sessionWorkspaceCwd(session: WorkspaceSession) {
  return sessionWorkspaceKey(session) === NO_WORKSPACE_KEY
    ? ''
    : session.projectCwd || session.cwd || ''
}

export function groupSessionsByWorkspace<T extends WorkspaceSession>(sessions: readonly T[]) {
  const groups = new Map<string, WorkspaceSessionGroup<T>>()
  for (const session of sessions) {
    const key = sessionWorkspaceKey(session)
    const group = groups.get(key) || { key, cwd: sessionWorkspaceCwd(session), sessions: [] }
    group.sessions.push(session)
    groups.set(key, group)
  }
  return [...groups.values()]
}

// 最近条数限制只裁剪会话行；每个项目保留首条会话，避免新项目被置顶会话挤掉。
export function recentWorkspaceGroups<T extends WorkspaceSession>(
  sessions: readonly T[],
  limit: number,
  activeSessionId = '',
) {
  const recentIds = new Set(sessions.slice(0, limit).map((session) => session.id))
  return groupSessionsByWorkspace(sessions).map((group) => ({
    ...group,
    sessions: group.sessions.filter(
      (session, index) =>
        index === 0 || recentIds.has(session.id) || session.id === activeSessionId,
    ),
  }))
}

export function normalizeWorkspaceOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(value.filter((key): key is string => typeof key === 'string').map(workspaceKey)),
  ].filter((key) => key === NO_WORKSPACE_KEY || (key.length > 0 && !key.includes('\0')))
}

// 搜索、归档和最近列表截断不代表目录已删除；保留旧位置，只在末尾记录新目录。
export function reconcileWorkspaceOrder(order: readonly string[], keys: readonly string[]) {
  return normalizeWorkspaceOrder([...order, ...keys])
}

// 在当前列出的项目之间移动一位：只交换这两个键在完整顺序里的位置。
// 暂时没列出的旧目录保留原位（与 reconcileWorkspaceOrder 一样，看不见不代表已删除）。
export function moveWorkspaceInOrder(
  order: readonly string[],
  keys: readonly string[],
  key: string,
  offset: -1 | 1,
) {
  const full = reconcileWorkspaceOrder(order, keys)
  const listed = new Set(normalizeWorkspaceOrder(keys))
  const sequence = full.filter((item) => listed.has(item))
  const index = sequence.indexOf(key)
  const other = sequence[index + offset]
  if (index < 0 || other === undefined) return full
  return full.map((item) => (item === key ? other : item === other ? key : item))
}

// 只看 key：会话分组和侧栏项目分组都能用。没记过位置的目录排在已保存顺序后面，
// 彼此保持传入时的相对顺序（首次发现的留在末尾，写入偏好前不会先跳到前面）。
export function orderWorkspaceGroups<T extends { key: string }>(
  groups: readonly T[],
  order: readonly string[],
): T[] {
  const positions = new Map(order.map((key, index) => [key, index]))
  // 首次发现的目录在保存偏好前也先放在末尾，避免 effect 写入前闪动。
  return [...groups].sort(
    (left, right) =>
      (positions.get(left.key) ?? order.length) - (positions.get(right.key) ?? order.length),
  )
}

export function sessionsInWorkspace<T extends WorkspaceSession>(
  sessions: readonly T[],
  key: string,
) {
  return sessions.filter((session) => sessionWorkspaceKey(session) === key)
}

export function replacementActiveSessionId(
  currentId: string,
  remaining: readonly WorkspaceSession[],
  deletedIds: ReadonlySet<string>,
  directoryVerified: boolean,
): string | null {
  if (!currentId) return null
  if (
    !deletedIds.has(currentId) &&
    (!directoryVerified || remaining.some((s) => s.id === currentId))
  ) {
    return null
  }
  return remaining[0]?.id || ''
}

// 单个删除失败后停止后续请求，返回已经确定成功的 id，让调用方同步活动会话和准确报数。
export async function deleteSessionsSequentially(
  ids: readonly string[],
  remove: (id: string) => Promise<unknown>,
) {
  const deletedIds: string[] = []
  for (const id of ids) {
    try {
      await remove(id)
      deletedIds.push(id)
    } catch (error) {
      return { deletedIds, failedId: id, error }
    }
  }
  return { deletedIds, failedId: null, error: null }
}
