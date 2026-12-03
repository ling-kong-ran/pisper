// 侧栏偏好（规格 v2 第 2.1 节）：收起 / 展开状态的唯一所有者，存在 'pisper-sidebar'，
// 经 page-state-storage 落盘并同步到 Runtime 镜像（随机回环端口换了也不丢）。
// 第 1–4 期 ui-store 里的 sidebarCollapsed / sidebarWidth 属于早已不挂载的旧侧栏，已经移除：
// 侧栏宽度固定 268（不可拖动），旧的收起值也不迁移——它记录的是旧侧栏，而 v2 要求侧栏默认展开占位，
// 只有用户在新侧栏里亲手收起才变窄轨。
import { create } from 'zustand'
import { STORAGE_KEYS } from '@/app/storage'
import { pageStateStorage } from '@/lib/page-state-storage'

export type SidebarPreference = {
  // 用户收起成 60px 窄轨。
  collapsed: boolean
  // “今天完成”分组折叠（规格 2.1：今天完成可折叠；需要你永不折叠）。
  doneCollapsed: boolean
  viewMode: 'projects' | 'recent'
  // 用户明确选择的项目优先于默认折叠策略。
  openedWorkspaces: string[]
  collapsedWorkspaces: string[]
}

// 记住的收起工作区上限：项目再多也只留最近收起的这些，偏好文件不会无限长。
export const SIDEBAR_COLLAPSED_WORKSPACE_LIMIT = 100
const WORKSPACE_KEY_MAX_LENGTH = 4096

export const DEFAULT_SIDEBAR_PREFERENCE: Readonly<SidebarPreference> = Object.freeze({
  collapsed: false,
  doneCollapsed: false,
  viewMode: 'projects',
  openedWorkspaces: [],
  collapsedWorkspaces: [],
})

function workspaceKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value.filter(
        (key): key is string =>
          typeof key === 'string' && key.length > 0 && key.length <= WORKSPACE_KEY_MAX_LENGTH,
      ),
    ),
  ].slice(-SIDEBAR_COLLAPSED_WORKSPACE_LIMIT)
}

// 存储内容按不可信输入解析：坏 JSON、错类型、未知字段一律回到默认值，永不抛错。
export function parseSidebarPreference(raw: unknown): SidebarPreference {
  const defaults = { ...DEFAULT_SIDEBAR_PREFERENCE, openedWorkspaces: [], collapsedWorkspaces: [] }
  try {
    const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!value || typeof value !== 'object' || Array.isArray(value)) return defaults
    const source = value as Record<string, unknown>
    const collapsedWorkspaces = workspaceKeys(source.collapsedWorkspaces)
    return {
      collapsed: source.collapsed === true,
      doneCollapsed: source.doneCollapsed === true,
      viewMode: source.viewMode === 'recent' ? 'recent' : 'projects',
      collapsedWorkspaces,
      openedWorkspaces: workspaceKeys(source.openedWorkspaces).filter(
        (key) => !collapsedWorkspaces.includes(key),
      ),
    }
  } catch {
    return defaults
  }
}

export function serializeSidebarPreference(preference: SidebarPreference) {
  return JSON.stringify(parseSidebarPreference(preference))
}

function readPreference(): SidebarPreference {
  try {
    return parseSidebarPreference(pageStateStorage.getItem(STORAGE_KEYS.sidebar))
  } catch {
    return parseSidebarPreference(null)
  }
}

type SidebarState = SidebarPreference & {
  // 页面要求的默认窄轨（组件工作室，规格 2.3 / 5.1）：只在内存里，进入页面时收成窄轨、离开时回到偏好。
  // 期间用户亲手展开 / 收起（按钮、⌘B）只改本次停留，不写进 'pisper-sidebar'，离开后偏好原样。
  // collapsed 始终是实际渲染的状态，preferenceCollapsed 是落盘的用户偏好。
  routeRail: boolean
  // 窗口窄（桌面壳或浏览器窗口宽不到 900）时自动收成窄轨，给内容让出位置；同样只在内存里，
  // 期间亲手展开 / 收起不落盘，窗口变宽后回到偏好。
  narrowRail: boolean
  preferenceCollapsed: boolean
  enterRouteRail: () => void
  leaveRouteRail: () => void
  enterNarrowRail: () => void
  leaveNarrowRail: () => void
  // 收起时 ⌘J / ⌥A 临时展开侧栏（规格 2.8）：只在内存里，不落盘，焦点离开侧栏后由外壳收回。
  peeking: boolean
  // 手机外壳的抽屉（规格 7.1）：内容与桌面侧栏相同，只用 ☰ 打开；只在内存里，不落盘。
  drawerOpen: boolean
  // “最近”里点了“显示更多”的工作区：只在内存里，重新打开应用回到每组几条。
  expandedWorkspaces: string[]
  recentExpanded: boolean
  setViewMode: (viewMode: SidebarPreference['viewMode']) => void
  setRecentExpanded: (recentExpanded: boolean) => void
  setCollapsed: (collapsed: boolean) => void
  toggleCollapsed: () => void
  setDoneCollapsed: (collapsed: boolean) => void
  setWorkspaceCollapsed: (key: string, collapsed: boolean) => void
  setWorkspaceExpanded: (key: string, expanded: boolean) => void
  setPeeking: (peeking: boolean) => void
  setDrawerOpen: (open: boolean) => void
}

export const useSidebarStore = create<SidebarState>((set, get) => {
  const save = (patch: Partial<SidebarPreference>) => {
    const current = get()
    const next = { ...current, collapsed: current.preferenceCollapsed, ...patch }
    // 存储不可用（隐私模式、配额）时界面照常切换，只是这次选择不会保留到下次启动。
    try {
      pageStateStorage.setItem(STORAGE_KEYS.sidebar, serializeSidebarPreference(next))
    } catch {
      // 忽略：侧栏状态不是关键数据。
    }
    set(patch.collapsed === undefined ? patch : { ...patch, preferenceCollapsed: patch.collapsed })
  }
  // 页面默认窄轨期间的收起 / 展开只改实际状态，不落盘。
  const applyCollapsed = (collapsed: boolean) => {
    set({ peeking: false })
    if (get().routeRail || get().narrowRail) set({ collapsed })
    else save({ collapsed })
  }
  const initial = readPreference()
  return {
    ...initial,
    preferenceCollapsed: initial.collapsed,
    routeRail: false,
    narrowRail: false,
    peeking: false,
    drawerOpen: false,
    expandedWorkspaces: [],
    recentExpanded: false,
    setViewMode: (viewMode) => save({ viewMode }),
    setRecentExpanded: (recentExpanded) => set({ recentExpanded }),
    // 亲手收起或展开都结束临时展开，避免“收起”按钮按下去侧栏却还开着。
    setCollapsed: (collapsed) => applyCollapsed(collapsed),
    toggleCollapsed: () => applyCollapsed(!get().collapsed),
    enterRouteRail: () => set({ routeRail: true, collapsed: true, peeking: false }),
    leaveRouteRail: () => {
      if (!get().routeRail) return
      set({
        routeRail: false,
        collapsed: get().narrowRail || get().preferenceCollapsed,
        peeking: false,
      })
    },
    enterNarrowRail: () => {
      if (get().narrowRail) return
      set({ narrowRail: true, collapsed: true, peeking: false })
    },
    leaveNarrowRail: () => {
      if (!get().narrowRail) return
      set({
        narrowRail: false,
        collapsed: get().routeRail || get().preferenceCollapsed,
        peeking: false,
      })
    },
    setDoneCollapsed: (doneCollapsed) => save({ doneCollapsed }),
    setWorkspaceCollapsed: (key, collapsed) => {
      const closed = get().collapsedWorkspaces.filter((item) => item !== key)
      const opened = get().openedWorkspaces.filter((item) => item !== key)
      save({
        collapsedWorkspaces: collapsed ? workspaceKeys([...closed, key]) : closed,
        openedWorkspaces: collapsed ? opened : workspaceKeys([...opened, key]),
      })
    },
    setWorkspaceExpanded: (key, expanded) => {
      const rest = get().expandedWorkspaces.filter((item) => item !== key)
      set({ expandedWorkspaces: expanded ? [...rest, key] : rest })
    },
    setPeeking: (peeking) => set({ peeking }),
    setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  }
})

// 其他标签页改了侧栏偏好时跟着变（与 shortcut-store 一致）；只在浏览器环境挂监听。
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEYS.sidebar && event.key !== null) return
    const preference = readPreference()
    // 页面默认窄轨期间只更新偏好，实际状态等离开页面时再跟上。
    useSidebarStore.setState((state) =>
      state.routeRail || state.narrowRail
        ? {
            ...preference,
            collapsed: state.collapsed,
            preferenceCollapsed: preference.collapsed,
          }
        : { ...preference, preferenceCollapsed: preference.collapsed },
    )
  })
}
