// 用同一份未归档会话生成跨项目最近列表和项目分组。
// 组的先后读用户保存的项目顺序，并补上还没有会话的登记项目。
// 侧栏渲染与 ⌥↑ / ⌥↓ 的切换顺序（SidebarCommands）共用，保证键盘顺序就是看得见的顺序。
import { useEffect, useMemo } from 'react'
import { useRegisteredProjectsStore } from '@/features/chat/registered-projects-store'
import { useWorkspaceOrderStore } from '@/features/chat/workspace-order-store'
import { useSidebarStore } from '@/stores/sidebar-store'
import type { SessionSummary } from '@/types/chat'
import type { BoardItem } from './board-model'
import type { SidebarModel } from './sidebar-model'
import { buildSidebarRecents } from './sidebar-recents'

// 侧栏常驻的状态组：需要你、运行中一直在（为 0 时只留标题），排队只在有排队时；
// 置顶与今天完成不单列，归进最近与项目列表（项目内置顶在前）。
export function sidebarStatusGroups(model: SidebarModel) {
  return model.groups.filter(
    (group) =>
      group.id === 'attention' ||
      group.id === 'running' ||
      (group.id === 'queued' && group.count > 0),
  )
}

export function useSidebarRecents(
  items: readonly BoardItem[],
  sessions: readonly SessionSummary[] | undefined,
  currentId: string,
) {
  // 侧栏与快捷键共享折叠状态，键盘仍能切到其他分区里可见的会话。
  const collapsedKeys = useSidebarStore((state) => state.collapsedWorkspaces)
  const expandedKeys = useSidebarStore((state) => state.expandedWorkspaces)
  // 组间顺序与管理项目同一份偏好；登记项目即使还没有会话也要出现在这同一份结果里。
  const order = useWorkspaceOrderStore((state) => state.order)
  const registered = useRegisteredProjectsStore((state) => state.projects)
  const recents = useMemo(
    () =>
      buildSidebarRecents(sessions ?? [], {
        items,
        currentId,
        collapsed: new Set(collapsedKeys),
        expanded: new Set(expandedKeys),
        order,
        registered,
      }),
    [collapsedKeys, currentId, expandedKeys, items, order, registered, sessions],
  )
  // 目录快照会随聊天活动重排，首次看到的项目要记住位置。
  useEffect(() => {
    useWorkspaceOrderStore.getState().rememberWorkspaces(recents.groups.map((group) => group.key))
  }, [recents.groups])
  return recents
}
