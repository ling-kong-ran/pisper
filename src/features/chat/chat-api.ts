// @public 聊天领域对应用壳和其他 Feature 提供的会话 API；不加载聊天页面。
// 聊天 API 客户端：封装会话列表/详情/发送/流式事件等请求。
// consumeEventStream 逐行解析 SSE，事件按类型分发到各调度器。
import { consumeEventStream, streamEventsWithResume } from '@/lib/api'
import {
  requestBlob,
  requestJson as requestHttpJson,
  waitForMobileRuntimeReady,
  type HttpRequestOptions,
} from '@/lib/http'
import { fetchStartupQuery, invalidateStartupQuery } from '@/lib/startup-queries'
import { localizedRuntimeError } from '@/lib/runtime-error'
// 会话目录缓存键随会话 API 一起公开：chatApi.listSessions 读写的就是这份缓存，
// 目录垫片与看板通过同一个键协作，不各自持有会话列表。
export { SESSIONS_QUERY_KEY } from '@/lib/startup-queries'
import type {
  ChatAttachment,
  ChatMessage,
  EntityRecord,
  ResourceInvocation,
  SessionSummary,
} from '@/types/chat'
import { parseContextBreakdown } from './context-breakdown'
import type { CompactionPreference, CompactionPreferenceInput } from './compaction-threshold'

export type ApiRecord = EntityRecord
export type SavedToolOutput = {
  id: string
  tool: string
  label: string
  bytes: number
  lines: number
  truncated: boolean
  partial: boolean
  savedAt: string
  text: string
}
export type QueuedInputResponse = ApiRecord & {
  inputId?: string | null
  queueRevision?: number
  queuedInputs?: EntityRecord[]
}
export type WithdrawnInput = { text: string; attachments: ChatAttachment[] }
export type SendQueuedInputNowResponse = QueuedInputResponse & { sent: boolean; inputId: string }
export type WithdrawQueuedInputResponse = QueuedInputResponse & {
  removed: boolean
  inputId: string
  pendingMessageCount: number
  withdrawnInput?: WithdrawnInput
}
type StreamEventHandler = (event: string, data: ApiRecord) => boolean | void
// 流的所有者用 signal 停止消费（含断流重挂）；Runtime 的 run 不随连接结束。
type StreamOptions = { signal?: AbortSignal }

type SessionListResponse = { sessions: SessionSummary[] }
type MessagePageResponse = EntityRecord & {
  messages: ChatMessage[]
  // 读页时这一轮是否仍在运行（旧 Runtime 没有这个字段）。
  streaming?: boolean
  pageInfo: {
    start: number
    hasMore: boolean
    nextCursor: string | null
  }
}
type LiveSessionResponse = MessagePageResponse & { configurationBusy?: boolean }

type CompactionPreferenceResponse = CompactionPreference

export type SessionTreeNode = {
  id: string
  parentId: string | null
  type: string
  kind: string
  role: string
  text: string
  status: string
  label: string
  timestamp: string
  active: boolean
  leaf: boolean
  branchPoint: boolean
}

export type SessionTreeLineage = {
  parentSessionId: string
  sourceEntryId: string
  sourceSessionName: string
  derivedAt: string | null
  childSessionIds: string[]
}

export type SessionTreeResponse = {
  sessionId: string
  leafId: string | null
  nodeCount: number
  branchCount: number
  streaming: boolean
  nodes: SessionTreeNode[]
  lineage: SessionTreeLineage | null
}

export type SessionTreeNavigationResult = {
  cancelled: boolean
  editorText: string | null
  // 撤销这次导航要传回导航接口的条目（加法字段）；旧 Runtime 没有、或无法原样恢复时为空，界面不提供撤销。
  restoreEntryId?: string
}

export type SessionTreeNavigationResponse = SessionTreeResponse & SessionTreeNavigationResult

// “回到这里（含文件）”：先按回退预览确认，再把文件回退到这一轮结束时，最后切换对话分支。
export type BranchFromHereOptions = { rewindFiles?: boolean }

export type FileRewindItem = {
  path: string
  action: 'restore' | 'delete' | 'unavailable'
  reason?: string
}

export type FileRewindPreview = { files: FileRewindItem[]; incomplete: boolean }

export type FileRewindResult = {
  restored: string[]
  deleted: string[]
  unavailable: { path: string; reason: string }[]
  incomplete: boolean
}

export type SessionTreeLabelMatch = {
  sessionId: string
  sessionName: string
  sessionCreated: string
  sessionModified: string
  entryId: string
  label: string
  summary: string
  nodeTimestamp: string
  active: boolean
}

export type SessionCommand = {
  name: string
  invocation: string
  description: string
  argumentHint: string
  source: 'prompt' | 'skill'
  scope: 'user' | 'project' | 'package' | 'custom'
}

export type SideQuestionResult = {
  text: string
  // 模型想调用工具：旁问不执行工具，只交回已经写出的文字。
  toolCallIgnored: boolean
}

export type SessionCommandsResponse = {
  sessionId: string
  commands: SessionCommand[]
  counts: {
    total: number
    prompts: number
    skills: number
    diagnostics: number
  }
}

type ChatConfigResponse = EntityRecord & {
  provider?: string
  model?: string
  providers: Array<
    EntityRecord & {
      id: string
      name?: string
      configured?: boolean
      enabled?: boolean
      models: Array<EntityRecord & { id: string; name?: string; kind?: string }>
    }
  >
}

export type GitChangesResponse = EntityRecord & {
  vcs?: string
  isRepo: boolean
  gitAvailable?: boolean
  svnAvailable?: boolean
  cwd?: string
  branch?: string
  hasHead?: boolean
  files: Array<{ path: string; status: string }>
  diff: string
  diffTruncated?: boolean
  ahead?: number | null
  error?: string
}

// 会话文件变更审批：edit/write 的修改前快照对比结果，无 VCS 也可用。
// 内容相同、只改了换行符或 BOM 时的说明：[改动前, 当前]；没变的一项为 null。
export type SessionFileFormatChange = {
  lineEnding: ['crlf' | 'lf', 'crlf' | 'lf'] | null
  bom: [boolean, boolean] | null
}

export type SessionFileChangeFile = {
  path: string
  status: 'modified' | 'created' | 'deleted'
  added: number
  removed: number
  changeCount: number
  snapshot: boolean
  canRevert: boolean
  approved: boolean
  reverted: boolean
  pending: boolean
  changedAt: string
  formatChange?: SessionFileFormatChange | null
}

export type SessionFileChangesResponse = EntityRecord & {
  files: SessionFileChangeFile[]
  summary: { files: number; pending: number; added: number; removed: number }
  reverted?: number
}

const sessionPath = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}`

async function requestJson<T>(path: string, options: HttpRequestOptions = {}): Promise<T> {
  const result = await requestHttpJson<T>(path, options)
  // 会话摘要发生变更后立即失效；调用方随后显式刷新也会复用这次在途查询。
  if (options.method && options.method !== 'GET') {
    if (
      /^\/api\/sessions(?:$|\/[^/]+(?:\/(?:derive|model|cwd|execution-mode|run-mode|thinking-level|goal|tree\/navigate))?$)/.test(
        path,
      )
    ) {
      void invalidateStartupQuery('sessions')
    }
    if (path === '/api/settings/compaction') void invalidateStartupQuery('config')
  }
  return result
}

// 聊天 API 客户端：按领域分组封装所有会话/树/审批/目标模式/Git/工作流运行
// 等 HTTP 调用。全部走 requestJson（自动超时与错误归一化），
// 流式接口 openStream 单独用 fetch + streamEventsWithResume 消费 SSE（含断流重挂）。
export const chatApi = {
  // —— 会话目录与消息 ——
  listSessions: ({ refresh = true } = {}) =>
    fetchStartupQuery<SessionListResponse>('sessions', refresh),

  // 搜索会话树标签（供命令面板/跳转）。
  searchSessionTreeLabels: (query: string, limit = 20, signal?: AbortSignal) => {
    const params = new URLSearchParams({ query, limit: String(limit) })
    return requestJson<{ labels: SessionTreeLabelMatch[] }>(`/api/session-labels?${params}`, {
      signal,
    })
  },

  listSessionTreeLabels: (limit = 500) =>
    requestJson<{ labels: SessionTreeLabelMatch[] }>(`/api/session-labels?limit=${limit}`),

  // projectless：不选项目，由 Runtime 为会话新建空文件夹（此时忽略 cwd）。
  createSession: (
    name: string,
    cwd = '',
    options: { projectless?: boolean; machine?: { id: string; cwd: string } | null } = {},
  ) =>
    requestJson<SessionSummary>('/api/sessions', {
      method: 'POST',
      // 落到远程机器要先连过去确认目录，可能要等到 ssh 超时。
      ...(options.machine ? { timeout: 40_000 } : {}),
      data: {
        name,
        ...(options.machine ? { machine: options.machine } : {}),
        ...(options.projectless ? { projectless: true } : cwd ? { cwd } : {}),
      },
    }),

  getContextBreakdown: (sessionId: string, signal?: AbortSignal) =>
    requestJson<unknown>(`${sessionPath(sessionId)}/context-breakdown`, { signal }).then(
      parseContextBreakdown,
    ),

  deriveSession: (sessionId: string, boundaryEntryId: string, name: string) =>
    requestJson<SessionSummary>(`${sessionPath(sessionId)}/derive`, {
      method: 'POST',
      data: { boundaryEntryId, name },
    }),

  // —— 会话树（分支/标签/导航）——
  getSessionTree: (sessionId: string) =>
    requestJson<SessionTreeResponse>(`${sessionPath(sessionId)}/tree`),

  navigateSessionTree: (sessionId: string, targetEntryId: string, summarize: boolean) =>
    requestJson<SessionTreeNavigationResponse>(`${sessionPath(sessionId)}/tree/navigate`, {
      method: 'POST',
      data: { targetEntryId, summarize },
      timeout: 180_000,
    }),

  navigateSessionTreeTarget: (sessionId: string, targetEntryId: string) =>
    requestJson<SessionTreeNavigationResult>(`${sessionPath(sessionId)}/tree/navigate`, {
      method: 'POST',
      data: { targetEntryId, summarize: false, includeTree: false },
      timeout: 180_000,
    }),

  previewFileRewind: (sessionId: string, entryId: string) =>
    requestJson<FileRewindPreview>(
      `${sessionPath(sessionId)}/tree/${encodeURIComponent(entryId)}/file-rewind`,
    ),

  deliverSessionMessages: (sessionId: string) =>
    requestJson<{ started: boolean }>(`${sessionPath(sessionId)}/session-messages/deliver`, {
      method: 'POST',
    }),

  dismissSessionMessages: (sessionId: string) =>
    requestJson<{ removed: number }>(`${sessionPath(sessionId)}/session-messages`, {
      method: 'DELETE',
    }),

  rewindFiles: (sessionId: string, entryId: string) =>
    requestJson<FileRewindResult>(
      `${sessionPath(sessionId)}/tree/${encodeURIComponent(entryId)}/file-rewind`,
      { method: 'POST', timeout: 180_000 },
    ),

  setSessionTreeLabel: (sessionId: string, entryId: string, label: string) =>
    requestJson<SessionTreeResponse>(
      `${sessionPath(sessionId)}/tree/labels/${encodeURIComponent(entryId)}`,
      { method: 'PUT', data: { label } },
    ),

  getSessionCommands: (sessionId: string) =>
    requestJson<SessionCommandsResponse>(`${sessionPath(sessionId)}/commands`),

  // 新任务页还没有会话：按所选项目目录取同一套 Prompt / Skill 命令。
  getWorkspaceCommands: (cwd: string) =>
    requestJson<SessionCommandsResponse>(`/api/commands?cwd=${encodeURIComponent(cwd)}`),

  getConfig: ({ refresh = false } = {}) => fetchStartupQuery<ChatConfigResponse>('config', refresh),

  getCompactionPreference: () =>
    requestJson<CompactionPreferenceResponse>('/api/settings/compaction'),

  updateCompactionPreference: (input: CompactionPreferenceInput) =>
    requestJson<CompactionPreferenceResponse>('/api/settings/compaction', {
      method: 'PATCH',
      data: input,
    }),

  getLiveSession: (sessionId: string, options: HttpRequestOptions = {}) =>
    requestJson<LiveSessionResponse>(`${sessionPath(sessionId)}/live`, options),

  getMessages: (sessionId: string, options: { limit: number; before?: string }) => {
    const params = new URLSearchParams({ limit: String(options.limit) })
    if (options.before) params.set('before', options.before)
    return requestJson<MessagePageResponse>(`${sessionPath(sessionId)}/messages?${params}`)
  },

  // —— 流式对话与排队 ——
  // 断流自动重挂：run 帧携带 runId，后续帧带游标；连接中断后凭
  // /api/runs/:id/events?after= 续传补发，缓冲溢出由 resync_required 上报。
  openStream: async (
    input: {
      sessionId: string
      message: string
      attachments: unknown[]
      goalMode: boolean
      teamMode: boolean
      goalTokenBudget?: number | null
      invocation?: ResourceInvocation | null
    },
    onEvent: StreamEventHandler,
    { signal }: StreamOptions = {},
  ) => {
    await streamEventsWithResume({
      open: async () => {
        await waitForMobileRuntimeReady()
        return fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
          signal,
        })
      },
      resume: async (runId, cursor) => {
        await waitForMobileRuntimeReady()
        return fetch(`/api/runs/${encodeURIComponent(runId)}/events?after=${cursor}`, { signal })
      },
      onEvent,
      signal,
    })
  },

  // 旁问（/btw）：带当前会话上下文的一次性问题，不进会话、不登记 run，断开即取消，不重挂。
  askSideQuestion: async (
    sessionId: string,
    question: string,
    { signal, onDelta }: { signal?: AbortSignal; onDelta?: (text: string) => void } = {},
  ): Promise<SideQuestionResult> => {
    await waitForMobileRuntimeReady()
    const response = await fetch(`${sessionPath(sessionId)}/side-question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
      signal,
    })
    let result: SideQuestionResult | null = null
    await consumeEventStream<Record<string, unknown>>(response, (event, data) => {
      if (event === 'delta' && typeof data.text === 'string') onDelta?.(data.text)
      else if (event === 'error')
        throw new Error(localizedRuntimeError(data, String(data.message || '')))
      else if (event === 'done') {
        result = {
          text: typeof data.text === 'string' ? data.text : '',
          toolCallIgnored: data.toolCallIgnored === true,
        }
        return false
      }
    })
    if (!result) throw new Error('side question ended before completion')
    return result
  },

  // 重试最后一轮：服务端先把活跃叶子撤回上一轮边界，再复用同一 SSE 管道原地重跑。
  retryLastTurn: async (
    sessionId: string,
    onEvent: StreamEventHandler,
    { signal }: StreamOptions = {},
  ) => {
    await streamEventsWithResume({
      open: async () => {
        await waitForMobileRuntimeReady()
        return fetch(`${sessionPath(sessionId)}/retry`, { method: 'POST', signal })
      },
      resume: async (runId, cursor) => {
        await waitForMobileRuntimeReady()
        return fetch(`/api/runs/${encodeURIComponent(runId)}/events?after=${cursor}`, { signal })
      },
      onEvent,
      signal,
    })
  },

  queueInput: (
    sessionId: string,
    message: string,
    attachments: ChatAttachment[],
    behavior: string,
  ) =>
    requestJson<QueuedInputResponse>(`${sessionPath(sessionId)}/input`, {
      method: 'POST',
      data: { message, attachments, behavior },
    }),

  // 排队列表里的“立即发送”：挪到队首并打断当前这一步（需要 inputInterrupt 能力）。
  sendQueuedInputNow: (sessionId: string, inputId: string) =>
    requestJson<SendQueuedInputNowResponse>(
      `${sessionPath(sessionId)}/input/${encodeURIComponent(inputId)}/send-now`,
      { method: 'POST', data: {} },
    ),

  withdrawQueuedInput: (sessionId: string, inputId: string) =>
    requestJson<WithdrawQueuedInputResponse>(
      `${sessionPath(sessionId)}/input/${encodeURIComponent(inputId)}`,
      { method: 'DELETE' },
    ),

  compactSession: (sessionId: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/compact`, {
      method: 'POST',
      data: {},
      timeout: 180_000,
    }),

  getSessionWorkflowRuns: (sessionId: string) =>
    requestJson<{ runs: EntityRecord[] }>(`${sessionPath(sessionId)}/workflow-runs`),

  resolveWorkflowApproval: (runId: string, nodeId: string, approved: boolean) =>
    requestJson<ApiRecord>(
      `/api/workflow-runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(nodeId)}`,
      { method: 'POST', data: { approved } },
    ),

  stopWorkflowRun: (runId: string) =>
    requestJson<ApiRecord>(`/api/workflow-runs/${encodeURIComponent(runId)}/stop`, {
      method: 'POST',
      data: {},
    }),

  abort: (sessionId: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/abort`, {
      method: 'POST',
      data: {},
    }),

  resolveMobileOperation: (
    sessionId: string,
    operationId: string,
    result: { ok: boolean; result?: ApiRecord; error?: string },
  ) =>
    requestJson<ApiRecord>(
      `${sessionPath(sessionId)}/mobile-operations/${encodeURIComponent(operationId)}`,
      { method: 'POST', data: result },
    ),

  pauseGoal: (sessionId: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/goal`, {
      method: 'PATCH',
      data: { action: 'pause' },
    }),

  setGoalBudget: (sessionId: string, tokenBudget: number | null) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/goal`, {
      method: 'PATCH',
      data: { action: 'set-budget', tokenBudget },
    }),

  // —— Git / VCS 变更 ——
  getGitChanges: (sessionId: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/git/changes`),

  commitGitChanges: (sessionId: string, message: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/git/commit`, {
      method: 'POST',
      data: { message },
      timeout: 60_000,
    }),

  pushGitChanges: (sessionId: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/git/push`, {
      method: 'POST',
      data: {},
      timeout: 150_000,
    }),

  revertGitChanges: (sessionId: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/git/revert`, {
      method: 'POST',
      data: {},
      timeout: 60_000,
    }),

  getVcsChanges: (sessionId: string, options: { signal?: AbortSignal } = {}) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/vcs/changes`, options),

  // 单文件差异：消息文件 chip「查看改动」；非版本控制工作区回退到修改前快照。
  getFileDiff: (
    sessionId: string,
    path: string,
    { preferSession = false, ...options }: { signal?: AbortSignal; preferSession?: boolean } = {},
  ) =>
    requestJson<{
      isRepo: boolean
      diff: string
      diffTruncated?: boolean
      source?: string
      canRevert?: boolean
    }>(
      `${sessionPath(sessionId)}/vcs/file-diff?path=${encodeURIComponent(path)}${preferSession ? '&prefer=session' : ''}`,
      options,
    ),

  commitVcsChanges: (sessionId: string, message: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/vcs/commit`, {
      method: 'POST',
      data: { message },
      timeout: 150_000,
    }),

  pushVcsChanges: (sessionId: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/vcs/push`, {
      method: 'POST',
      data: {},
      timeout: 150_000,
    }),

  revertVcsChanges: (sessionId: string) =>
    requestJson<GitChangesResponse>(`${sessionPath(sessionId)}/vcs/revert`, {
      method: 'POST',
      data: {},
      timeout: 60_000,
    }),

  // —— 会话文件变更审批（无 Git/SVN 时的快照 diff / 撤销 / 批准）——
  createHtmlPreview: (sessionId: string, path: string) =>
    requestJson<{ url: string }>(`${sessionPath(sessionId)}/html-preview`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  getSessionFileChanges: (sessionId: string, options: { signal?: AbortSignal } = {}) =>
    requestJson<SessionFileChangesResponse>(`${sessionPath(sessionId)}/file-changes`, options),

  getSessionFileChangeDiff: (
    sessionId: string,
    path: string,
    options: { signal?: AbortSignal } = {},
  ) =>
    requestJson<{ diff: string; diffTruncated?: boolean; found?: boolean }>(
      `${sessionPath(sessionId)}/file-changes/diff?path=${encodeURIComponent(path)}`,
      options,
    ),

  revertSessionFileChanges: (sessionId: string, path = '') =>
    requestJson<SessionFileChangesResponse>(`${sessionPath(sessionId)}/file-changes/revert`, {
      method: 'POST',
      data: { path },
      timeout: 60_000,
    }),

  approveSessionFileChanges: (sessionId: string, path = '') =>
    requestJson<SessionFileChangesResponse>(`${sessionPath(sessionId)}/file-changes/approve`, {
      method: 'POST',
      data: { path },
    }),

  // —— 会话运行控制（模型/思考/执行模式/审批/目录）——
  updateModel: (sessionId: string, provider: string, model: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/model`, {
      method: 'PUT',
      data: { provider, model },
    }),

  getThinkingLevel: (sessionId: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/thinking-level`),

  setThinkingLevel: (sessionId: string, level: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/thinking-level`, {
      method: 'PUT',
      data: { level },
    }),

  updateExecutionMode: (sessionId: string, mode: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/execution-mode`, {
      method: 'PUT',
      data: { mode },
    }),

  updateRunMode: (sessionId: string, mode: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/run-mode`, {
      method: 'PUT',
      data: { mode },
    }),

  resolveApproval: (sessionId: string, approvalId: string, approved: boolean) =>
    requestJson<ApiRecord>(
      `${sessionPath(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      {
        method: 'POST',
        data: { approved },
      },
    ),

  // 回答代理的提问（ask_user，能力 askUser）：{ answers: [{ selected, other? }] } 或 { skip: true }。
  answerQuestion: (
    sessionId: string,
    questionId: string,
    body: { answers: { selected: string[]; other?: string }[] } | { skip: true },
  ) =>
    requestJson<ApiRecord>(
      `${sessionPath(sessionId)}/questions/${encodeURIComponent(questionId)}`,
      { method: 'POST', data: body },
    ),

  startQueuedSession: (sessionId: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/queue/start`, { method: 'POST', data: {} }),

  // 存档的大块工具输出：界面最多拿 1MB（partial 表示还有），下载给整份。
  savedToolOutput: (sessionId: string, outputId: string, signal?: AbortSignal) =>
    requestJson<SavedToolOutput>(
      `${sessionPath(sessionId)}/tool-outputs/${encodeURIComponent(outputId)}`,
      { signal },
    ),

  downloadSavedToolOutput: (sessionId: string, outputId: string) =>
    requestBlob(
      `${sessionPath(sessionId)}/tool-outputs/${encodeURIComponent(outputId)}?download=1`,
      { timeout: 60_000 },
    ),

  // 会话导出 Markdown（A9，能力 sessionExport）：附件下载，文件名在 Content-Disposition 里。
  exportSessionMarkdown: (sessionId: string, language: string) =>
    requestBlob(
      `${sessionPath(sessionId)}/export?format=markdown&lang=${language === 'en-US' ? 'en-US' : 'zh-CN'}`,
      { timeout: 60_000 },
    ),

  updateCwd: (sessionId: string, cwd: string) =>
    requestJson<ApiRecord>(`${sessionPath(sessionId)}/cwd`, {
      method: 'PUT',
      data: { cwd },
    }),

  renameSession: (sessionId: string, name: string) =>
    requestJson<ApiRecord>(sessionPath(sessionId), {
      method: 'PATCH',
      data: { name },
    }),
}
