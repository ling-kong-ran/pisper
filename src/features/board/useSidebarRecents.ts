// 侧栏“最近”的数据：状态组（需要你、运行中、排队）之外的未归档会话，按工作区分组（sidebar-recents）。
// 组的先后读用户保存的项目顺序，并补上还没有会话的登记项目。
// 侧栏渲染与 ⌥↑ / ⌥↓ 的切换顺序（SidebarCommands）共用，保证键盘顺序就是看得见的顺序。
import { useMemo } from 'react'
import { useRegisteredProjectsStore } from '@/features/chat/registered-projects-store'
import { useWorkspaceOrderStore } from '@/features/chat/workspace-order-store'
import { useSidebarStore } from '@/stores/sidebar-store'
import type { SessionSummary } from '@/types/chat'
import type { BoardItem } from './board-model'
import type { SidebarModel } from './sidebar-model'
import { buildSidebarRecents } from './sidebar-recents'

// 侧栏常驻的状态组：需要你、运行中一直在（为 0 时只留标题），排队只在有排队时；
// 置顶与今天完成不单列，归进“最近”（置顶排在最前）。
export function sidebarStatusGroups(model: SidebarModel) {
  return model.groups.filter(
    (group) =>
      group.id === 'attention' ||
      group.id === 'running' ||
      (group.id === 'queued' && group.count > 0),
  )
}

export function useSidebarRecents(
  model: SidebarModel,
  items: readonly BoardItem[],
  sessions: readonly SessionSummary[] | undefined,
  currentId: string,
) {
  const shownIds = useMemo(
    () => new Set(sidebarStatusGroups(model).flatMap((group) => group.rows.map((row) => row.id))),
    [model],
  )
  // 收起 / 显示更多的工作区：侧栏与键盘切换读同一份，收起的组里的会话 ⌥↑ / ⌥↓ 也跳过。
  const collapsedKeys = useSidebarStore((state) => state.collapsedWorkspaces)
  const expandedKeys = useSidebarStore((state) => state.expandedWorkspaces)
  // 组间顺序与管理项目同一份偏好；登记项目即使还没有会话也要出现在这同一份结果里。
  const order = useWorkspaceOrderStore((state) => state.order)
  const registered = useRegisteredProjectsStore((state) => state.projects)
  return useMemo(
    () =>
      buildSidebarRecents(sessions ?? [], {
        items,
        shownIds,
        currentId,
        collapsed: new Set(collapsedKeys),
        expanded: new Set(expandedKeys),
        order,
        registered,
      }),
    [collapsedKeys, currentId, expandedKeys, items, order, registered, sessions, shownIds],
  )
}
