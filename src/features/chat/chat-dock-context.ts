// 聊天页交给会话视图（SessionPanel）的低频数据与稳定回调；分屏相关字段随 Dockview 在 A4 删除。
import { createContext } from 'react'
import type { Notify } from '@/app/route-context'
import type {
  ChatAttachment,
  ModelOption,
  PendingAsset,
  ResourceInvocation,
  SessionState,
  SessionSummary,
} from '@/types/chat'
import type { BranchFromHereOptions, WithdrawnInput } from './chat-api'
import type { CompactionPreference, CompactionPreferenceInput } from './compaction-threshold'
import type { NewTaskDraftChrome } from './session-workspace-context'
import type { ConfirmDialogOptions } from '@/hooks/useAppDialog'

export type ChatDockContextValue = {
  sessions: SessionSummary[]
  // 会话状态走面板级订阅（流式高频），不再随 context 广播：
  // 订阅只在该会话 state 引用变化时触发，快照引用稳定。
  subscribeSessionState: (id: string, listener: () => void) => () => void
  getSessionState: (id: string) => SessionState
  defaultModel: string
  availableModels: ModelOption[]
  globalError: string
  activeId: string
  mobileLayout: boolean
  requestConfirm: (options?: ConfirmDialogOptions) => Promise<boolean>
  sessionTreePulseSessionId: string
  sessionTreePulseToken: number
  pendingAsset: PendingAsset | null
  onAssetConsumed: () => void
  // 通用通知与「打开模型设置」入口（视觉生成引导等场景使用）。
  notify: Notify
  openModelSettings: () => void
  loadSessionMessages: (id: string, options?: { force?: boolean; limit?: number }) => Promise<void>
  loadOlderMessages: (id: string) => Promise<boolean>
  sendPrompt: (
    value: string,
    sessionId: string,
    attachments?: ChatAttachment[],
    goalMode?: boolean,
    teamMode?: boolean,
    goalTokenBudget?: number | null,
    invocation?: ResourceInvocation | null,
    options?: { onAccepted?: () => void },
  ) => Promise<boolean | void>
  // 新任务草稿发出第一条消息：先由草稿建会话（写入项目与派发选择），再由本页发送并持有运行流；
  // 选了“排在…之后”时首条消息已登记进启动队列，不再发送。
  sendNewTask: (
    draft: NewTaskDraftChrome,
    value: string,
    attachments?: ChatAttachment[],
    goalMode?: boolean,
    teamMode?: boolean,
    goalTokenBudget?: number | null,
    invocation?: ResourceInvocation | null,
    options?: { onAccepted?: () => void },
  ) => Promise<boolean | void>
  retryLastTurn: (sessionId: string) => Promise<void>
  queuePrompt: (
    value: string,
    sessionId: string,
    attachments?: ChatAttachment[],
    behavior?: string,
    onAccepted?: () => void,
  ) => Promise<boolean>
  withdrawQueuedInput: (sessionId: string, inputId: string) => Promise<WithdrawnInput | null>
  sendQueuedInputNow: (sessionId: string, inputId: string) => Promise<boolean>
  deliverSessionMessages: (sessionId: string) => Promise<void>
  dismissSessionMessages: (sessionId: string) => Promise<void>
  abort: (sessionId: string) => Promise<void>
  pauseGoal: (sessionId: string) => Promise<void>
  setGoalBudget: (sessionId: string, tokenBudget: number | null) => Promise<void>
  compactSession: (sessionId: string) => Promise<void>
  setCompactionThreshold: (
    input: CompactionPreferenceInput | number,
  ) => Promise<CompactionPreference | void>
  switchSessionModel: (sessionId: string, model: string) => Promise<void>
  loadSessionThinkingLevel: (sessionId: string) => Promise<void>
  switchSessionThinkingLevel: (sessionId: string, level: string) => Promise<void>
  switchSessionExecutionMode: (sessionId: string, mode: string) => Promise<boolean>
  switchSessionRunMode: (sessionId: string, mode: string) => Promise<boolean>
  resolveToolApproval: (sessionId: string, approvalId: string, approved: boolean) => Promise<void>
  answerQuestion: (
    sessionId: string,
    questionId: string,
    body: { answers: { selected: string[]; other?: string }[] } | { skip: true },
  ) => Promise<void>
  selectSessionWorkspace: (session: SessionSummary) => Promise<void>
  renameSession: (session: SessionSummary) => Promise<void>
  branchFromEntry: (
    session: SessionSummary,
    boundaryEntryId: string,
    options?: BranchFromHereOptions,
  ) => Promise<void>
  createChildSession: (session: SessionSummary, boundaryEntryId: string) => Promise<void>
  reloadSessionBranch: (sessionId: string) => Promise<void>
}

export const ChatDockContext = createContext<ChatDockContextValue | null>(null)
