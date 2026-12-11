// SessionLifecycle：会话生命周期管理——创建/列出/查找/重命名/删除会话，
// 常驻会话运行时（resident runtime）的缓存与回收，会话树导航/标签，
// 以及权限/执行模式/工作目录切换等元数据操作。
import { DEFAULT_SESSION_NAME, DERIVED_SESSION_SUFFIX } from './session-default-names.mjs'
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { SessionManager } from './pi-coding-agent.mjs'
import { errorMessage, pisperError } from '../../shared/errors.mjs'
import { APPROVAL_SETTLED, QUESTION_CANCELLED } from '../prompts/sessions.mjs'
import { ensureSessionFilePersisted } from './session-file-persist.mjs'
import { createProjectlessDirectory, isProjectlessDirectory } from './projectless-chats.mjs'
import {
  DEFAULT_EXECUTION_MODE,
  permissionModeForExecutionMode,
} from '../security/execution-mode.mjs'
import { isCompletedTurnBoundaryMessage } from './session-derivation.mjs'
import { projectStoredTeam } from '../services/team-workflow.mjs'
import { isSideChatId } from '../services/side-chat-service.mjs'
import { createLastMessageCache, lastMessageFromMessages } from './session-last-message.mjs'
import { parseSessionModelRef } from './session-model-ref.mjs'
import { projectQuestionSummary } from '../services/session-question-service.mjs'
import {
  applySessionOrganizationPatch,
  nextSessionActivityOrder,
  normalizeSessionOrganization,
  parseSessionOrganizationPatch,
  projectSessionOrganization,
  recordSessionActivity,
  recordSessionCompletion,
} from '../services/chat-session-organization.mjs'
import {
  appendTreePosition,
  findPendingTreePosition,
  isLineBoundary,
  projectSessionTree,
  scanSessionTreeLabels,
  treeRestoreTarget,
} from './session-tree.mjs'

// Pi 会话管理器给空会话填的英文占位；列表输出时视为“无摘要”，由客户端显示本地化文案。
const PI_EMPTY_FIRST_MESSAGE = '(no messages)'
const MAX_MANUAL_SESSION_TITLE_CHARS = 120

// Pi 压缩后的模型上下文只保留最近几轮。会话目录仍统计当前分支的完整对话。
function catalogConversation(messages, manager) {
  const history =
    manager && messages.some((message) => message?.role === 'compactionSummary')
      ? manager
          .getBranch()
          .filter((entry) => entry.type === 'message')
          .map((entry) => entry.message)
      : messages
  return history.filter((message) => message?.role === 'user' || message?.role === 'assistant')
}

function extractFirstUserText(messages) {
  const content = messages.find((message) => message?.role === 'user')?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join(' ')
}

// 新增的可选字段：还没读到或会话没有文字消息时不出现，旧客户端忽略它。
function lastMessageField(lastMessage) {
  return lastMessage ? { lastMessage } : {}
}

// 手动输入的标题独立于首条消息自动命名；超过输入框上限时明确报错，避免静默截断。
function cleanManualSessionTitle(value) {
  const title = String(value || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  if (title.length > MAX_MANUAL_SESSION_TITLE_CHARS) {
    throw pisperError(
      'invalid',
      'session',
      `title is max ${MAX_MANUAL_SESSION_TITLE_CHARS} characters`,
    )
  }
  return title
}

// Composer 运行模式（plan/goal/team）：会话级偏好，随 sessionMeta 持久化。
const COMPOSER_RUN_MODES = new Set(['plan', 'goal', 'team'])
export const DEFAULT_COMPOSER_RUN_MODE = 'plan'
const MAX_RESIDENT_SESSION_RUNTIMES = 3
const SESSION_RUNTIME_IDLE_TTL_MS = 5 * 60 * 1000
// 删除运行中的会话时最多等引擎停多久，之后直接释放。
const DELETE_ABORT_WAIT_MS = 3_000
const SESSION_HISTORY_CACHE_MEMORY_MULTIPLIER = 4

export class SessionLifecycle {
  constructor({
    isTrashed = () => false,
    cwd,
    sessionDir,
    sessions,
    pendingSessions,
    liveSessions,
    startingRuns = new Map(),
    sessionHistoryCache,
    sessionHistoryPaths,
    sessionContextUsageCache,
    agentWakeupTimers,
    getSessionMeta,
    getSettingsManager,
    getGoals,
    getPlans,
    getMultiAgents,
    getBotCommands,
    getTeamWorkflows,
    getPermissions,
    getQuestions,
    getSessionQueue,
    getBrowserAutomation,
    getExecutionMode,
    resolveDirectory,
    cleanSessionTitle,
    listStoredSessions,
    upsertStoredSession,
    openStoredSession,
    saveSessionMeta,
    saveUsageLedger,
    getUsageLedger,
    createSessionRuntime,
    markSessionTracked,
    setSessionModel,
    syncGoalTools,
    pauseSessionGoal,
    invalidateProjection,
    getRuntimeState,
    setRuntimeVersion,
    projectlessRoot = '',
  }) {
    this.isTrashed = isTrashed
    this.cwd = cwd
    this.projectlessRoot = projectlessRoot
    this.sessionDir = sessionDir
    this.sessions = sessions
    this.pendingSessions = pendingSessions
    this.liveSessions = liveSessions
    this.startingRuns = startingRuns
    this.sessionHistoryCache = sessionHistoryCache
    this.sessionHistoryPaths = sessionHistoryPaths
    this.sessionContextUsageCache = sessionContextUsageCache
    this.agentWakeupTimers = agentWakeupTimers
    this.getSessionMeta = getSessionMeta
    this.getSettingsManager = getSettingsManager
    this.getGoals = getGoals
    this.getPlans = getPlans
    this.getMultiAgents = getMultiAgents
    this.getBotCommands = getBotCommands || (() => null)
    this.getTeamWorkflows = getTeamWorkflows
    this.getPermissions = getPermissions
    // 提问服务（ask_user）是可选依赖：没有时等同于没有待回答的问题。
    this.getQuestions = typeof getQuestions === 'function' ? getQuestions : () => null
    // 启动排队（sessionQueue）同样可选。
    this.getSessionQueue = typeof getSessionQueue === 'function' ? getSessionQueue : () => null
    this.getBrowserAutomation = getBrowserAutomation
    this.getExecutionMode = getExecutionMode
    this.resolveDirectory = resolveDirectory
    this.cleanSessionTitle = cleanSessionTitle
    this.listStoredSessions = listStoredSessions
    this.upsertStoredSession = upsertStoredSession
    this.openStoredSession = openStoredSession
    this.saveSessionMeta = saveSessionMeta
    this.saveUsageLedger = saveUsageLedger
    this.getUsageLedger = getUsageLedger
    this.createSessionRuntime = createSessionRuntime
    this.markSessionTracked = markSessionTracked
    this.setSessionModel = setSessionModel
    this.syncGoalTools = syncGoalTools
    this.pauseSessionGoal = pauseSessionGoal
    this.invalidateProjection = invalidateProjection
    this.getRuntimeState = getRuntimeState
    this.setRuntimeVersion = setRuntimeVersion
    // 会话文件标签扫描缓存：path → { mtimeMs, size, scannedBytes, lastId,
    // activeChain, assistantIds, entries }。扫描结果同步持久化到索引文件，
    // 重启后只需 stat 校验，不再全量遍历会话文件。
    // 列表“最近一条”的会话文件尾部读取缓存，见 session-last-message.mjs。
    this.lastMessages = createLastMessageCache()
    this.sessionLabelScanCache = new Map()
    this.sessionLabelScans = new Map()
    this.sessionLabelIndex = null
    this.sessionLabelIndexDirty = false
    this.sessionLabelIndexFlush = null
    this.organizationUpdate = Promise.resolve()
  }

  touchSessionRuntime(value) {
    if (value) value.lastAccessedAt = Date.now()
    return value
  }

  cachedStoredSession(id) {
    const state = this.getRuntimeState()
    return (
      state.storedSessionsUpserts?.get(id) || state.storedSessionsCache?.find((s) => s.id === id)
    )
  }

  syncStoredSessionSnapshot(id, value) {
    const cached = this.cachedStoredSession(id)
    const path = value?.session?.sessionFile || cached?.path || value?.manager?.getSessionFile?.()
    if (!path) return
    const meta = this.getSessionMeta()[id]
    const session = value?.session
    const conversation = Array.isArray(session?.messages)
      ? catalogConversation(session.messages, session.sessionManager)
      : null
    const created = cached?.created || new Date(value?.created || value?.modified || Date.now())
    this.upsertStoredSession({
      allMessagesText: '',
      ...cached,
      id,
      path,
      cwd: value?.cwd || meta?.cwd || cached?.cwd || this.cwd,
      name: meta?.name || value?.name || cached?.name || DEFAULT_SESSION_NAME,
      created,
      modified: value?.modified ? new Date(value.modified) : cached?.modified || created,
      messageCount: conversation?.length ?? cached?.messageCount ?? 0,
      firstMessage: conversation
        ? extractFirstUserText(conversation)
        : (cached?.firstMessage ?? ''),
    })
  }

  touchStoredSession(id, modified) {
    const cached = this.cachedStoredSession(id)
    const timestamp = new Date(modified)
    if (cached && Number.isFinite(timestamp.getTime()))
      this.upsertStoredSession({ ...cached, modified: timestamp })
  }

  // 会话是否在运行：已受理还在准备（startingRuns）、显式 runActive、实时流、或引擎会话 isStreaming 任一为真。
  sessionRunIsActive(id, value = this.sessions.get(id)) {
    return this.startingRuns.has(id) || this.sessionEngineRunIsActive(id, value)
  }

  // 不含准备阶段的运行判断：给准备阶段自己用（它已登记了 startingRuns，不能把自己算成“正在运行”）。
  sessionEngineRunIsActive(id, value = this.sessions.get(id)) {
    return Boolean(
      value?.runActive || this.liveSessions.get(id)?.streaming || value?.session?.isStreaming,
    )
  }

  // 会话运行时是否受保护（不可被闲置回收）：运行中、目标激活、
  // 有待唤醒的 Agent 完成通知或活动子 Agent 时保持驻留。
  sessionRuntimeIsProtected(id, value) {
    return Boolean(
      this.sessionRunIsActive(id, value) ||
      value?.compactionGate ||
      value?.compactionQueueWriters ||
      value?.session?.pendingMessageCount ||
      this.getGoals().get(id)?.status === 'active' ||
      this.agentWakeupTimers.has(id) ||
      value?.pendingAgentNotifications?.length ||
      this.getMultiAgents().hasActive?.(id) ||
      // Bot 对话转到后台的命令：跑完要把结果交回这个运行时。
      this.getBotCommands()?.hasActive?.(id),
    )
  }

  // 释放会话运行时：运行中且非 force 时拒绝；释放时清理所有会话级内存状态。
  disposeSessionRuntime(id, value, { force = false } = {}) {
    if (!value || this.sessions.get(id) !== value || (!force && this.sessionRunIsActive(id, value)))
      return false
    const wakeupTimer = this.agentWakeupTimers.get(id)
    if (wakeupTimer) clearTimeout(wakeupTimer)
    this.agentWakeupTimers.delete(id)
    this.pendingSessions.delete(id)
    this.liveSessions.delete(id)
    this.getPermissions().resolveSession(id, false, APPROVAL_SETTLED.runtimeReleased)
    // 非阻塞持久提问（如 bot_ask）回答后会按需重载会话，不能随空闲释放或重建运行时被取消。
    this.getQuestions()?.cancelSession(id, QUESTION_CANCELLED.runtimeReleased, {
      includePersistent: false,
    })
    this.syncStoredSessionSnapshot(id, value)
    try {
      value.session.dispose()
    } finally {
      this.sessions.delete(id)
      this.sessionContextUsageCache.delete(id)
      this.invalidateProjection(id)
      const sessionPath = value.session.sessionFile
      if (sessionPath) this.sessionHistoryCache.delete(sessionPath)
    }
    return true
  }

  // 闲置回收：先按空闲 TTL 驱逐超时运行时的 LRU，再按驻留上限淘汰溢出部分。
  evictIdleSessionRuntimes(exceptId = '', now = Date.now()) {
    const state = this.getRuntimeState()
    const maximum = Math.max(
      1,
      Number(state.maxResidentSessionRuntimes) || MAX_RESIDENT_SESSION_RUNTIMES,
    )
    const idleTtlMs = Math.max(
      0,
      Number(state.sessionRuntimeIdleTtlMs) || SESSION_RUNTIME_IDLE_TTL_MS,
    )
    const candidates = () =>
      [...this.sessions.entries()]
        .filter(([id, value]) => id !== exceptId && !this.sessionRuntimeIsProtected(id, value))
        .sort((left, right) => (left[1].lastAccessedAt || 0) - (right[1].lastAccessedAt || 0))
    let evicted = 0
    if (idleTtlMs > 0) {
      for (const [id, value] of candidates()) {
        if (now - (value.lastAccessedAt || 0) < idleTtlMs) continue
        if (this.disposeSessionRuntime(id, value)) evicted += 1
      }
    }
    const overflow = candidates()
    while (this.sessions.size > maximum && overflow.length) {
      const [id, value] = overflow.shift()
      if (this.disposeSessionRuntime(id, value)) evicted += 1
    }
    return evicted
  }

  // 关闭全部会话（进程退出路径）：暂停目标、终止子 Agent、释放权限并清理所有会话状态。
  async disposeSessions() {
    for (const [id, value] of [...this.sessions]) {
      await this.pauseSessionGoal(id)
      this.getMultiAgents().abortParent(id)
      this.disposeSessionRuntime(id, value, { force: true })
    }
    for (const timer of this.agentWakeupTimers.values()) clearTimeout(timer)
    this.agentWakeupTimers.clear()
    this.pendingSessions.clear()
    this.liveSessions.clear()
    this.sessionContextUsageCache.clear()
    this.sessions.clear()
    // 等标签索引的异步落盘链写完后才允许退出，避免临时文件残留。
    if (this.sessionLabelIndexFlush) {
      try {
        await this.sessionLabelIndexFlush
      } catch {}
    }
  }

  // 使会话运行时失效（工具/插件/MCP 等资源变更后）：版本号 +1，
  // 非运行中的会话全部释放，下次打开时按新资源重建。
  invalidateSessionRuntimes() {
    const state = this.getRuntimeState()
    this.setRuntimeVersion(state.sessionRuntimeVersion + 1)
    for (const [id, value] of this.sessions) {
      if (this.sessionRunIsActive(id, value)) continue
      this.getMultiAgents().abortParent(id)
      this.getPermissions().resolveSession(
        id,
        false,
        'Agent Runtime resources changed before the tool could run.',
      )
      value.session.dispose()
      this.sessions.delete(id)
      this.invalidateProjection(id)
    }
  }

  // 重新载入非运行中的会话资源，保留对话上下文；正在运行的会话在本轮结束后自动按新版本重建。
  async refreshSessionRuntimes() {
    const state = this.getRuntimeState()
    const version = state.sessionRuntimeVersion + 1
    this.setRuntimeVersion(version)
    for (const [id, value] of [...this.sessions]) {
      if (this.sessionRunIsActive(id, value)) {
        value.runtimeVersion = -1
        continue
      }
      try {
        await value.session.reload()
        value.runtimeVersion = version
      } catch {
        this.disposeSessionRuntime(id, value)
      }
    }
  }

  getRuntimeDiagnostics() {
    const now = Date.now()
    const memory = process.memoryUsage()
    const state = this.getRuntimeState()
    const resident = [...this.sessions.entries()]
    const protectedSessions = resident.filter(([id, value]) =>
      this.sessionRuntimeIsProtected(id, value),
    ).length
    const idleAges = resident
      .filter(([id, value]) => !this.sessionRuntimeIsProtected(id, value))
      .map(([, value]) => Math.max(0, now - (value.lastAccessedAt || now)))
    const historySourceBytes = [...this.sessionHistoryCache.values()].reduce(
      (total, entry) => total + entry.size,
      0,
    )
    return {
      timestamp: new Date(now).toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      workspaceCwd: this.cwd,
      memory: {
        rss: memory.rss,
        heapTotal: memory.heapTotal,
        heapUsed: memory.heapUsed,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
      },
      sessions: {
        resident: resident.length,
        protected: protectedSessions,
        idle: resident.length - protectedSessions,
        pending: this.pendingSessions.size,
        live: this.liveSessions.size,
        oldestIdleMs: idleAges.length ? Math.max(...idleAges) : 0,
        maxResident: state.maxResidentSessionRuntimes,
        idleTtlMs: state.sessionRuntimeIdleTtlMs,
      },
      historyCache: {
        entries: this.sessionHistoryCache.size,
        sourceBytes: historySourceBytes,
        estimatedBytes: historySourceBytes * SESSION_HISTORY_CACHE_MEMORY_MULTIPLIER,
        maxEntries: state.maxSessionHistoryCacheEntries,
        maxSourceBytes: state.maxSessionHistoryCacheSourceBytes,
        maxEstimatedBytes: state.maxSessionHistoryCacheEstimatedBytes,
      },
    }
  }

  // 会话工作目录解析优先级：活动运行时 > 待物化会话 > 元数据 > 存储会话 > 默认 cwd。
  async sessionWorkspaceCwd(id) {
    if (!id) return this.cwd
    const activeCwd = this.sessions.get(id)?.cwd
    if (activeCwd) return activeCwd
    const pendingCwd = this.pendingSessions.get(id)?.cwd
    if (pendingCwd) return pendingCwd
    const metaCwd = this.getSessionMeta()[id]?.cwd
    if (metaCwd) return metaCwd
    const stored = await this.findSessionInfo(id)
    return stored?.cwd || this.cwd
  }

  // 会话列表：磁盘会话 + 活动运行时 + 待物化会话合并，附目标/计划/Agent/血缘信息。
  // ids：只投影这几个会话（看板增量每秒几次，只有一两张卡变了，不为它们把全部会话算一遍）。
  async listSessions({ includeSideChats = false, ids = null } = {}) {
    const wanted = ids ? new Set(ids) : null
    const stored = await this.listStoredSessions()
    const sessions = wanted ? stored.filter((session) => wanted.has(session.id)) : stored
    const settings = this.getSettingsManager().getGlobalSettings()
    const sessionMeta = this.getSessionMeta()
    const goals = this.getGoals()
    const plans = this.getPlans()
    const multiAgents = this.getMultiAgents()
    const teamWorkflows = this.getTeamWorkflows()
    const defaultModel =
      settings.defaultProvider && settings.defaultModel
        ? `${settings.defaultProvider}/${settings.defaultModel}`
        : ''
    const defaultThinkingLevel = settings.defaultThinkingLevel || 'medium'
    const childrenByParent = new Map()
    for (const [childId, meta] of Object.entries(sessionMeta)) {
      const parentId = String(meta?.parentSessionId || '')
      if (!parentId) continue
      childrenByParent.set(parentId, [...(childrenByParent.get(parentId) || []), childId])
    }
    const pendingQuestionsFor = (id) => this.getQuestions()?.getPending(id) || []
    const questionField = (pending) => {
      const question = projectQuestionSummary(pending)
      return question ? { question } : {}
    }
    const queueField = (id) => {
      const queue = this.getSessionQueue()?.summary(id)
      return queue ? { queue } : {}
    }
    const sessionValue = (id, value) => ({
      permissionMode:
        sessionMeta[id]?.permissionMode ||
        permissionModeForExecutionMode(this.getExecutionMode(id)),
      executionMode: this.getExecutionMode(id),
      runMode: sessionMeta[id]?.runMode || DEFAULT_COMPOSER_RUN_MODE,
      goal: goals.get(id),
      plan: plans.get(id),
      // 团队快照只跟随仍活跃的目标投影；已完成目标的团队不回灌到列表。
      team: projectStoredTeam(goals.get(id), teamWorkflows.get(id)),
      agents: multiAgents
        .summaries(id)
        .filter((agent) => ['queued', 'starting', 'running'].includes(agent.status)),
      lineage: sessionMeta[id]?.parentSessionId
        ? {
            parentSessionId: sessionMeta[id].parentSessionId,
            sourceEntryId: sessionMeta[id].derivedFromEntryId || '',
            sourceSessionName: sessionMeta[id].derivedFromSessionName || '',
            derivedAt: sessionMeta[id].derivedAt || null,
            childSessionIds: childrenByParent.get(id) || [],
          }
        : childrenByParent.has(id)
          ? { childSessionIds: childrenByParent.get(id) }
          : null,
      ...value,
      ...this.projectlessField(value.cwd),
      ...projectSessionOrganization(
        sessionMeta[id],
        this.getPermissions().getPending(id).length,
        pendingQuestionsFor(id).length,
      ),
      // 等你回答（ask_user）：只在有待回答的问题时出现，旧客户端忽略这个字段。
      ...questionField(pendingQuestionsFor(id)),
      // 排在别的会话之后等待启动：只在排队时出现。
      ...queueField(id),
    })
    const result = sessions.map((session) => {
      const active = this.sessions.get(session.id)
      const conversation =
        active && catalogConversation(active.session.messages, active.session.sessionManager)
      const firstMessage =
        session.firstMessage === PI_EMPTY_FIRST_MESSAGE ? '' : session.firstMessage
      const contextModel = active?.session.model
        ? `${active.session.model.provider}/${active.session.model.id}`
        : sessionMeta[session.id]?.model || defaultModel
      return sessionValue(session.id, {
        id: session.id,
        name:
          active?.name ||
          sessionMeta[session.id]?.name ||
          session.name ||
          firstMessage ||
          DEFAULT_SESSION_NAME,
        firstMessage: conversation ? extractFirstUserText(conversation) : firstMessage || '',
        ...lastMessageField(
          active
            ? lastMessageFromMessages(active.session.messages)
            : this.lastMessages.get(session),
        ),
        messageCount: conversation?.length ?? session.messageCount,
        model: contextModel,
        thinkingLevel:
          active?.session.thinkingLevel ||
          sessionMeta[session.id]?.thinkingLevel ||
          defaultThinkingLevel,
        cwd: active?.cwd || sessionMeta[session.id]?.cwd || session.cwd || this.cwd,
        created: session.created.toISOString(),
        modified: active?.modified || session.modified.toISOString(),
        streaming: this.sessionRunIsActive(session.id, active),
      })
    })
    const persistedIds = new Set(result.map((session) => session.id))
    for (const [id, value] of this.sessions) {
      if (persistedIds.has(id) || (wanted && !wanted.has(id))) continue
      const conversation = catalogConversation(value.session.messages, value.session.sessionManager)
      result.unshift(
        sessionValue(id, {
          id,
          name: value.name || DEFAULT_SESSION_NAME,
          firstMessage: extractFirstUserText(conversation),
          ...lastMessageField(lastMessageFromMessages(value.session.messages)),
          messageCount: conversation.length,
          model: value.session.model
            ? `${value.session.model.provider}/${value.session.model.id}`
            : defaultModel,
          thinkingLevel: value.session.thinkingLevel || defaultThinkingLevel,
          cwd: value.cwd || this.cwd,
          created: value.created,
          modified: value.modified,
          streaming: this.sessionRunIsActive(id, value),
        }),
      )
    }
    for (const [id, value] of this.pendingSessions) {
      if (persistedIds.has(id) || this.sessions.has(id) || (wanted && !wanted.has(id))) continue
      result.unshift(
        sessionValue(id, {
          id,
          name: value.name,
          firstMessage: '',
          messageCount: 0,
          model: sessionMeta[id]?.model || defaultModel,
          thinkingLevel: sessionMeta[id]?.thinkingLevel || defaultThinkingLevel,
          cwd: value.cwd,
          created: value.created,
          modified: value.modified,
          // 新会话第一条消息正在准备（运行时还没装配好）时也算运行中。
          streaming: this.startingRuns.has(id),
          agents: [],
        }),
      )
    }
    result.sort(
      (left, right) => new Date(right.modified).getTime() - new Date(left.modified).getTime(),
    )
    return result.filter(
      (session) =>
        !this.isTrashed(session.id) &&
        (includeSideChats || (!isSideChatId(session.id) && !sessionMeta[session.id]?.sideChat)),
    )
  }

  // 创建会话：先写最小会话文件供重启与并发整理定位，真正的运行时等首次消息时才装配。
  // 无项目会话只出现在列表字段里：旧客户端忽略它，照常按 cwd 分组。
  projectlessField(cwd) {
    return isProjectlessDirectory(this.projectlessRoot, cwd) ? { projectless: true } : {}
  }

  async createSession(name, cwd, { id: requestedId, metadata = {}, projectless = false } = {}) {
    const resolvedName = this.cleanSessionTitle(name) || DEFAULT_SESSION_NAME
    // 不选项目时忽略传入目录，给这个会话新建独立的空文件夹。
    const effectiveCwd =
      projectless && this.projectlessRoot
        ? await createProjectlessDirectory(this.projectlessRoot)
        : await this.resolveDirectory(cwd, this.cwd)
    const manager = SessionManager.create(
      effectiveCwd,
      this.sessionDir,
      requestedId ? { id: requestedId } : undefined,
    )
    const id = manager.getSessionId()
    const now = new Date().toISOString()
    manager.appendSessionInfo(resolvedName)
    await ensureSessionFilePersisted(manager, resolvedName, effectiveCwd)
    // 最小文件落盘会重新载入 manager，因此继承项必须在它之后追加，避免首次恢复丢失思考等级。
    const inheritedModel = parseSessionModelRef(metadata.model)
    if (inheritedModel) manager.appendModelChange(inheritedModel.provider, inheritedModel.modelId)
    if (metadata.thinkingLevel) manager.appendThinkingLevelChange(metadata.thinkingLevel)
    this.pendingSessions.set(id, {
      manager,
      name: resolvedName,
      cwd: effectiveCwd,
      created: now,
      modified: now,
    })
    const sessionMeta = this.getSessionMeta()
    sessionMeta[id] = {
      ...(sessionMeta[id] || {}),
      name: resolvedName,
      manual: resolvedName !== DEFAULT_SESSION_NAME,
      cwd: effectiveCwd,
      executionMode: DEFAULT_EXECUTION_MODE,
      permissionMode: permissionModeForExecutionMode(DEFAULT_EXECUTION_MODE),
      ...metadata,
    }
    // 新建也是一次操作：新会话入栈到“最近”最上面。
    sessionMeta[id] = recordSessionActivity(sessionMeta[id], nextSessionActivityOrder(sessionMeta))
    await this.saveSessionMeta()
    try {
      await this.markSessionTracked?.(id, effectiveCwd)
    } catch {
      // 索引失败时不阻止新建会话；日志不包含会话 ID、路径或原始异常。
      console.warn('Could not create the file change index for the new session.')
    }
    // 新会话文件已落盘；把它的信息增量插入存储会话缓存，使 listSessions /
    // findSessionInfo 立即可见，而无需为单个新文件全量重扫所有会话（listAll
    // 会逐行读完每个 .jsonl，会话多时非常慢）。
    this.upsertStoredSession({
      path: manager.getSessionFile(),
      id,
      cwd: effectiveCwd,
      name: resolvedName,
      parentSessionPath: undefined,
      created: new Date(now),
      modified: new Date(now),
      messageCount: 0,
      firstMessage: '',
      allMessagesText: '',
    })
    const settings = this.getSettingsManager().getGlobalSettings()
    const model =
      settings.defaultProvider && settings.defaultModel
        ? `${settings.defaultProvider}/${settings.defaultModel}`
        : ''
    return {
      id,
      name: resolvedName,
      messageCount: 0,
      model: sessionMeta[id].model || model,
      thinkingLevel: sessionMeta[id].thinkingLevel || settings.defaultThinkingLevel || 'medium',
      cwd: effectiveCwd,
      ...this.projectlessField(effectiveCwd),
      created: now,
      modified: now,
      permissionMode: sessionMeta[id].permissionMode,
      ...projectSessionOrganization(sessionMeta[id]),
      executionMode: this.getExecutionMode(id),
      runMode: sessionMeta[id].runMode || DEFAULT_COMPOSER_RUN_MODE,
      goal: null,
      plan: this.getPlans().get(id),
      agents: [],
      contextUsage: null,
    }
  }

  // 获取会话的 SessionManager：活动运行时优先，其次待物化，最后从磁盘打开。
  async sessionTreeManager(id) {
    const sessionId = String(id || '').trim()
    if (!sessionId) throw pisperError('not_found', 'session')
    const active = this.sessions.get(sessionId)
    if (active?.session?.sessionManager) return active.session.sessionManager
    const pending = this.pendingSessions.get(sessionId)
    if (pending?.manager) return pending.manager
    const info = await this.findSessionInfo(sessionId)
    if (!info?.path) throw pisperError('not_found', 'session')
    const manager = this.openStoredSession(info.path)
    if (manager.getSessionId() !== sessionId)
      throw pisperError('invalid', 'session', 'session id mismatch')
    return manager
  }

  // 会话谱系只读取元数据，不加载其它会话树，避免打开追忆时产生级联磁盘读取。
  getSessionLineage(id) {
    const sessionId = String(id || '').trim()
    const sessionMeta = this.getSessionMeta()
    const current = sessionMeta[sessionId] || {}
    const childSessionIds = Object.entries(sessionMeta)
      .filter(([, meta]) => String(meta?.parentSessionId || '') === sessionId)
      .map(([childId]) => childId)
    return current.parentSessionId || childSessionIds.length
      ? {
          parentSessionId: String(current.parentSessionId || ''),
          sourceEntryId: String(current.derivedFromEntryId || ''),
          sourceSessionName: String(current.derivedFromSessionName || ''),
          derivedAt: current.derivedAt || null,
          childSessionIds,
        }
      : null
  }

  // 会话树投影（带运行状态和跨会话谱系标记）。
  async getSessionTree(id) {
    const sessionId = String(id || '').trim()
    const manager = await this.sessionTreeManager(sessionId)
    return {
      ...projectSessionTree(manager, {
        sessionId,
        streaming: this.sessionRunIsActive(sessionId, this.sessions.get(sessionId)),
      }),
      lineage: this.getSessionLineage(sessionId),
    }
  }

  // 标签索引路径：与会话目录同级，独立于会话文件本身。
  sessionLabelIndexPath() {
    return resolve(dirname(this.sessionDir), 'pisper-session-label-index.json')
  }

  // 加载标签索引：磁盘快照直接装入内存缓存，重启后文件 (mtime, size) 未变就无需重扫。
  async ensureSessionLabelIndex() {
    if (this.sessionLabelIndex) return this.sessionLabelIndex
    let files = {}
    try {
      const parsed = JSON.parse(await readFile(this.sessionLabelIndexPath(), 'utf8'))
      if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === 'object') {
        files = parsed.files
      }
    } catch {
      // 索引不存在或损坏时从零重建。
    }
    // 磁盘索引中的快照直接装入内存缓存：重启后只要文件 (mtime, size)
    // 未变，搜索就完全不需要读会话文件。
    for (const [path, snapshot] of Object.entries(files)) {
      if (
        !snapshot ||
        !Array.isArray(snapshot.entries) ||
        !Array.isArray(snapshot.activeChain) ||
        !Array.isArray(snapshot.assistantIds)
      )
        continue
      this.sessionLabelScanCache.set(path, snapshot)
    }
    this.sessionLabelIndex = files
    this.sessionLabelIndexDirty = false
    return this.sessionLabelIndex
  }

  // 标签索引落盘：串行化 + 临时文件 rename 原子替换。
  flushSessionLabelIndex() {
    if (!this.sessionLabelIndexDirty || !this.sessionLabelIndex) return
    this.sessionLabelIndexDirty = false
    const snapshot = JSON.stringify({ version: 1, files: this.sessionLabelIndex })
    // 串行化写入：并发变更按顺序落盘，后写者胜。
    this.sessionLabelIndexFlush = (this.sessionLabelIndexFlush || Promise.resolve())
      .then(async () => {
        const target = this.sessionLabelIndexPath()
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
        try {
          await writeFile(tmp, snapshot)
          await rename(tmp, target)
        } catch {
          this.sessionLabelIndexDirty = true
        }
      })
      .catch(() => {})
    return this.sessionLabelIndexFlush
  }

  // 重新扫描单个会话文件的标签：可增量则只扫新增字节，否则全量；结果写入缓存与索引。
  async rescanSessionLabelFile(path, fileStats, cached) {
    // 文件变大且上次扫描边界在完整行尾时只扫新追加的字节；否则（变小、
    // 原地重写、边界在半行中间）全量扫描，保证增量边界可靠。
    const canTail = Boolean(
      cached && cached.size < fileStats.size && (await isLineBoundary(path, cached.scannedBytes)),
    )
    const scanned = await scanSessionTreeLabels(path, canTail ? { previous: cached } : {})
    const entries = scanned.labels.map((entry) => ({
      sessionId: entry.sessionId,
      sessionName: entry.sessionName,
      sessionCreated: entry.sessionCreated,
      entryId: entry.entryId,
      label: entry.label,
      nodeTimestamp: entry.nodeTimestamp,
      active: entry.active,
    }))
    const next = {
      mtimeMs: fileStats.mtimeMs,
      size: fileStats.size,
      scannedBytes: scanned.scannedBytes,
      lastId: scanned.lastId,
      activeChain: scanned.activeChain,
      assistantIds: scanned.assistantIds,
      entries,
    }
    this.sessionLabelScanCache.set(path, next)
    while (this.sessionLabelScanCache.size > 400) {
      const oldest = this.sessionLabelScanCache.keys().next().value
      if (!oldest) break
      this.sessionLabelScanCache.delete(oldest)
      delete this.sessionLabelIndex?.[oldest]
    }
    const index = await this.ensureSessionLabelIndex()
    index[path] = next
    this.sessionLabelIndexDirty = true
    void this.flushSessionLabelIndex()
    return entries
  }

  // 读取某会话文件的标签条目（带 mtime/size 缓存与并发去重）。
  async sessionTreeLabelEntries(path) {
    let fileStats = null
    try {
      fileStats = await stat(path)
    } catch {
      // 文件在目录列举与扫描之间被删除。
      this.sessionLabelScanCache.delete(path)
      const index = await this.ensureSessionLabelIndex()
      if (index[path]) {
        delete index[path]
        this.sessionLabelIndexDirty = true
        void this.flushSessionLabelIndex()
      }
      return []
    }
    const cached = this.sessionLabelScanCache.get(path)
    if (cached && cached.mtimeMs === fileStats.mtimeMs && cached.size === fileStats.size)
      return cached.entries
    // 同一文件的并发扫描共享一次结果（连续按键会触发多次搜索）。
    let inflight = this.sessionLabelScans.get(path)
    if (!inflight) {
      inflight = this.rescanSessionLabelFile(path, fileStats, cached)
      this.sessionLabelScans.set(path, inflight)
      void inflight.finally(() => {
        if (this.sessionLabelScans.get(path) === inflight) this.sessionLabelScans.delete(path)
      })
    }
    return inflight
  }

  // 标签搜索：空关键字列出全部；带关键字时按最近修改排序、分批并发扫描（每批 8 个文件）。
  async searchSessionTreeLabels(query, options = {}) {
    const keyword = String(query || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase()
      .slice(0, 80)
    const requestedLimit = Number(options?.limit)
    // 空关键字 = 列出全部标签（标签页用）；有关键字时默认限制 20 条。
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(1000, Math.floor(requestedLimit)))
      : keyword
        ? 20
        : 500
    // 流式只扫 label 行 + id→parentId 索引，不加载会话树或消息内容；
    // 扫描结果按文件 (mtime, size) 缓存，未变化的会话不会重复读取；
    // 冷启动时按批次并发扫描（每批 8 个文件），把首次搜索延迟压下去。
    const storedById = new Map((await this.listStoredSessions()).map((s) => [s.id, s]))
    const sessions = (await this.listSessions()).sort(
      (left, right) => Date.parse(right.modified || '') - Date.parse(left.modified || ''),
    )
    const candidates = []
    for (const session of sessions) {
      const stored = storedById.get(session.id)
      if (!stored?.path) continue
      candidates.push({ session, path: stored.path })
    }
    const matches = []
    const SCAN_CONCURRENCY = 8
    for (
      let start = 0;
      start < candidates.length && matches.length < limit;
      start += SCAN_CONCURRENCY
    ) {
      const batch = candidates.slice(start, start + SCAN_CONCURRENCY)
      const found = await Promise.all(
        batch.map(async ({ session, path }) => {
          try {
            const entries = await this.sessionTreeLabelEntries(path)
            return entries
              .filter((entry) => entry.label.toLocaleLowerCase().includes(keyword))
              .map((entry) => ({ session, entry }))
          } catch {
            // A session may be deleted between the catalog and file scans.
            return []
          }
        }),
      )
      for (const group of found) {
        for (const { session, entry } of group) {
          matches.push({
            sessionId: session.id || entry.sessionId,
            sessionName: String(session.name || entry.sessionName || ''),
            sessionCreated: String(session.created || entry.sessionCreated || ''),
            sessionModified: String(session.modified || ''),
            entryId: entry.entryId,
            label: entry.label,
            summary: '',
            nodeTimestamp: entry.nodeTimestamp,
            active: entry.active,
          })
          if (matches.length >= limit) return matches
        }
      }
    }
    return matches
  }

  // 树导航（切换分支）：通过引擎的 navigateTree 重建会话，可选择是否摘要新分支。
  async navigateSessionTree(id, targetEntryId, options = {}) {
    const sessionId = String(id || '').trim()
    const entryId = String(targetEntryId || '').trim()
    if (!sessionId || !entryId) throw pisperError('invalid', 'message', 'tree entry')
    const existing = this.sessions.get(sessionId)
    if (this.sessionRunIsActive(sessionId, existing)) {
      throw pisperError('busy', 'session')
    }
    const value = await this.getOrCreateSession(sessionId)
    if (this.sessionRunIsActive(sessionId, value)) {
      throw pisperError('busy', 'session')
    }
    const manager = value.session.sessionManager
    if (!manager.getEntry(entryId)) throw pisperError('not_found', 'message', 'tree entry')
    const pendingPositionId = findPendingTreePosition(manager, entryId)
    const navigationEntryId = pendingPositionId || entryId
    if (manager.getLeafId() === navigationEntryId) {
      // 已在目标位置：什么都没变，没有可撤销的导航。
      const navigation = { cancelled: false, editorText: null, restoreEntryId: '' }
      return options?.includeTree === false
        ? navigation
        : {
            ...projectSessionTree(manager, { sessionId, streaming: false }),
            lineage: this.getSessionLineage(sessionId),
            ...navigation,
          }
    }

    // 导航前记下撤销目标（只加字段）：前端“从此处继续”“切到标记所在分支”的撤销把它原样传回本接口。
    const restoreEntryId = treeRestoreTarget(manager)
    value.runActive = true
    try {
      const result = await value.session.navigateTree(navigationEntryId, {
        summarize: Boolean(options?.summarize),
      })
      if (!result.cancelled && !result.summaryEntry && !pendingPositionId)
        appendTreePosition(manager, entryId)
      value.modified = new Date().toISOString()
      this.touchStoredSession(sessionId, value.modified)
      this.sessionHistoryPaths.delete(sessionId)
      this.sessionContextUsageCache.delete(sessionId)
      if (value.session.sessionFile) this.sessionHistoryCache.delete(value.session.sessionFile)
      this.invalidateProjection(sessionId)
      const navigation = {
        cancelled: Boolean(result.cancelled),
        editorText: typeof result.editorText === 'string' ? result.editorText : null,
        restoreEntryId: result.cancelled ? '' : restoreEntryId,
      }
      return options?.includeTree === false
        ? navigation
        : {
            ...projectSessionTree(manager, { sessionId, streaming: false }),
            lineage: this.getSessionLineage(sessionId),
            ...navigation,
          }
    } finally {
      value.runActive = false
    }
  }

  // 重试最后一轮：沿活跃路径向上找到最近的用户消息条目，把活跃叶子撤回到该轮
  // 之前的边界（旧回合保留在树分支中，不追加重复用户消息），并取出该轮的
  // 文本与图片附件，由 HTTP 层重新走 streamPrompt。
  async prepareLastTurnRetry(id) {
    const sessionId = String(id || '').trim()
    if (!sessionId) throw pisperError('invalid', 'session')
    const value = await this.getOrCreateSession(sessionId)
    const manager = value.session.sessionManager
    let entry = null
    const leafId = manager.getLeafId()
    if (leafId) entry = manager.getEntry(leafId)
    let userEntry = null
    while (entry) {
      if (entry.type === 'message' && entry.message?.role === 'user') {
        userEntry = entry
        break
      }
      entry = entry.parentId ? manager.getEntry(entry.parentId) : null
    }
    if (!userEntry) throw pisperError('not_found', 'message', 'no user message to retry')
    const parentId = userEntry.parentId
    if (!parentId || !manager.getEntry(parentId))
      throw pisperError('not_found', 'message', 'retry point')
    const content = userEntry.message.content
    const parts = Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }]
    const message = parts
      .filter((part) => part?.type === 'text')
      .map((part) => String(part.text || ''))
      .join('\n')
      .trim()
    const attachments = parts
      .filter((part) => part?.type === 'image' && part.data)
      .map((part, index) => ({
        id: `retry-image-${index}`,
        kind: 'image',
        name: `image-${index + 1}`,
        mimeType: part.mimeType || 'image/png',
        data: part.data,
      }))
    if (!message && !attachments.length)
      throw pisperError('not_found', 'message', 'no user message to retry')
    // 复用树导航的校验与缓存失效逻辑；不在此处创建摘要。
    await this.navigateSessionTree(sessionId, parentId, { summarize: false, includeTree: false })
    return { message, attachments }
  }

  // 设置节点标签：空标签 = 删除（appendLabelChange 写墓碑）；返回更新后的树。
  async setSessionTreeLabel(id, targetEntryId, label) {
    const sessionId = String(id || '').trim()
    const entryId = String(targetEntryId || '').trim()
    const normalizedLabel = String(label || '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!sessionId || !entryId) throw pisperError('invalid', 'message', 'tree entry')
    if (normalizedLabel.length > 80)
      throw pisperError('invalid', 'input', 'label is max 80 characters')
    const existing = this.sessions.get(sessionId)
    if (this.sessionRunIsActive(sessionId, existing)) {
      throw pisperError('busy', 'session')
    }
    const value = await this.getOrCreateSession(sessionId)
    if (this.sessionRunIsActive(sessionId, value)) {
      throw pisperError('busy', 'session')
    }
    const manager = value.session.sessionManager
    if (!manager.getEntry(entryId)) throw pisperError('not_found', 'message', 'tree entry')
    if ((manager.getLabel(entryId) || '') === normalizedLabel) {
      return {
        ...projectSessionTree(manager, { sessionId, streaming: false }),
        lineage: this.getSessionLineage(sessionId),
      }
    }
    value.runActive = true
    try {
      manager.appendLabelChange(entryId, normalizedLabel || undefined)
      value.modified = new Date().toISOString()
      this.touchStoredSession(sessionId, value.modified)
      this.sessionHistoryPaths.delete(sessionId)
      this.sessionContextUsageCache.delete(sessionId)
      if (value.session.sessionFile) this.sessionHistoryCache.delete(value.session.sessionFile)
      this.invalidateProjection(sessionId)
      return {
        ...projectSessionTree(manager, { sessionId, streaming: false }),
        lineage: this.getSessionLineage(sessionId),
      }
    } finally {
      value.runActive = false
    }
  }

  // 从历史节点衍生新会话：只允许已完成回复的边界；源会话运行中也允许（基于磁盘快照分支）。
  async deriveSession(id, boundaryEntryId, name) {
    const sourceId = String(id || '').trim()
    const entryId = String(boundaryEntryId || '').trim()
    if (!sourceId || !entryId) throw pisperError('invalid', 'message', 'derive boundary')
    const active = this.sessions.get(sourceId)
    if (this.pendingSessions.has(sourceId))
      throw pisperError('unavailable', 'session', 'no finished reply to derive from yet')

    const info = await this.findSessionInfo(sourceId)
    const sourcePath = active?.session?.sessionFile || info?.path
    const sourceFile = sourcePath ? await stat(sourcePath).catch(() => null) : null
    if (!sourceFile?.isFile()) throw pisperError('not_found', 'session', 'source not saved yet')

    // 从已完成的历史节点衍生时，即使源会话仍在流式生成也允许：
    // 历史节点已持久化到磁盘，openStoredSession 只会读到最新写入点，
    // 而 createBranchedSession 在独立的 manager 副本上写新文件，不触碰源会话。
    const manager = this.openStoredSession(sourcePath)
    if (manager.getSessionId() !== sourceId)
      throw pisperError('invalid', 'session', 'source session id mismatch')
    const branch = manager.getBranch(entryId)
    const boundary = branch.find((entry) => entry?.id === entryId)
    if (boundary?.type !== 'message' || !isCompletedTurnBoundaryMessage(boundary.message)) {
      throw pisperError('invalid', 'message', 'derive only from a finished agent reply')
    }

    const sessionMeta = this.getSessionMeta()
    const sourceMeta = sessionMeta[sourceId] || {}
    const sourceName =
      active?.name || sourceMeta.name || info?.name || info?.firstMessage || DEFAULT_SESSION_NAME
    const derivedName =
      this.cleanSessionTitle(name) ||
      `${this.cleanSessionTitle(sourceName)}${DERIVED_SESSION_SUFFIX}`
    const context = manager.buildSessionContext()
    const now = new Date().toISOString()
    let derivedPath = ''
    let derivedId = ''
    try {
      derivedPath = manager.createBranchedSession(entryId) || ''
      derivedId = manager.getSessionId()
      if (!derivedPath || !derivedId || derivedId === sourceId) {
        throw pisperError('failed', 'session', 'could not create the derived session file')
      }
      manager.appendSessionInfo(derivedName)
      const model =
        sourceMeta.model ||
        (context.model?.provider && context.model.modelId
          ? `${context.model.provider}/${context.model.modelId}`
          : '')
      const executionMode = this.getExecutionMode(sourceId)
      sessionMeta[derivedId] = {
        name: derivedName,
        manual: true,
        cwd: sourceMeta.cwd || active?.cwd || info?.cwd || manager.getCwd() || this.cwd,
        executionMode,
        permissionMode: sourceMeta.permissionMode || permissionModeForExecutionMode(executionMode),
        runMode: sourceMeta.runMode || DEFAULT_COMPOSER_RUN_MODE,
        ...(model ? { model } : {}),
        thinkingLevel:
          context.thinkingLevel ||
          this.getSettingsManager().getGlobalSettings().defaultThinkingLevel ||
          'medium',
        parentSessionId: sourceId,
        derivedFromEntryId: entryId,
        derivedFromSessionName: sourceName,
        derivedAt: now,
        // 从远程会话分出来的还在那台机器上，工具不能悄悄换成本机。
        ...(sourceMeta.remoteExecutor ? { remoteExecutor: sourceMeta.remoteExecutor } : {}),
      }
      await this.saveSessionMeta()
    } catch (error) {
      if (derivedId && sessionMeta[derivedId]) delete sessionMeta[derivedId]
      if (derivedPath) await unlink(derivedPath).catch(() => {})
      throw error
    }

    this.invalidateProjection(derivedId)
    // 衍生会话文件已写入；用内存中的条目统计消息数后增量插入缓存，
    // 避免全量重扫。buildSessionContext 基于 openStoredSession 已加载的
    // fileEntries，不会重读磁盘。
    let derivedMessages = []
    let derivedInfoOk = true
    try {
      derivedMessages = catalogConversation(manager.buildSessionContext().messages || [], manager)
    } catch {
      // 上下文构造失败时回退到全量重扫，保证衍生会话仍可被列出。
      derivedInfoOk = false
      await this.listStoredSessions({ refresh: true })
    }
    if (derivedInfoOk) {
      this.upsertStoredSession({
        path: derivedPath,
        id: derivedId,
        cwd: sessionMeta[derivedId]?.cwd,
        name: derivedName,
        parentSessionPath: sourcePath,
        created: new Date(now),
        modified: new Date(now),
        messageCount: derivedMessages.length,
        firstMessage: extractFirstUserText(derivedMessages),
        allMessagesText: '',
      })
    }
    const derived = (await this.listSessions()).find((session) => session.id === derivedId)
    if (derived) return derived
    return {
      id: derivedId,
      name: derivedName,
      firstMessage: info?.firstMessage || '',
      messageCount: context.messages.filter((message) =>
        ['user', 'assistant'].includes(message.role),
      ).length,
      model: sessionMeta[derivedId].model || '',
      thinkingLevel: context.thinkingLevel,
      cwd: sessionMeta[derivedId].cwd,
      ...this.projectlessField(sessionMeta[derivedId].cwd),
      created: now,
      modified: now,
      streaming: false,
      permissionMode: sessionMeta[derivedId].permissionMode,
      executionMode: sessionMeta[derivedId].executionMode,
      runMode: sessionMeta[derivedId].runMode || DEFAULT_COMPOSER_RUN_MODE,
      ...projectSessionOrganization(sessionMeta[derivedId]),
      goal: null,
      plan: null,
      agents: [],
      lineage: {
        parentSessionId: sourceId,
        sourceEntryId: entryId,
        sourceSessionName: sourceName,
        derivedAt: now,
        childSessionIds: [],
      },
    }
  }

  // 查找会话信息：缓存 miss 时回退到磁盘全量扫描（新会话文件可能晚于缓存构建）。
  async findSessionInfo(id) {
    const sessions = await this.listStoredSessions()
    let session = sessions.find((item) => item.id === id)
    if (!session) {
      // The stored-session cache may have been built before this session file
      // appeared on disk (a fresh session materialized after its first prompt).
      // Fall back to a disk scan so freshly created sessions never read as
      // "not found" once their resident runtime is released.
      session = (await this.listStoredSessions({ refresh: true })).find((item) => item.id === id)
    }
    return session || null
  }

  // 重命名会话：同时更新运行时/待物化/存储三处名称并写回元数据。
  async renameSession(id, name, { manual = true } = {}) {
    const title = cleanManualSessionTitle(name)
    if (!title) throw pisperError('invalid', 'session', 'title is required')
    const active = this.sessions.get(id)
    const pending = this.pendingSessions.get(id)
    if (this.sessionRunIsActive(id, active)) {
      throw pisperError('busy', 'session')
    }
    const modified = new Date().toISOString()
    if (active) {
      active.session.setSessionName(title)
      active.name = title
      active.modified = modified
    } else if (pending) {
      pending.manager.appendSessionInfo(title)
      pending.name = title
      pending.modified = modified
    } else {
      const info = await this.findSessionInfo(id)
      if (!info) return null
      const manager = this.openStoredSession(info.path)
      manager.appendSessionInfo(title)
    }
    const sessionMeta = this.getSessionMeta()
    sessionMeta[id] = { ...(sessionMeta[id] || {}), name: title, manual: Boolean(manual) }
    await this.saveSessionMeta()
    // 列表与查找共享长驻快照；同步更新单条，避免刷新后旧标题回流或全量重扫历史。
    const cached = this.cachedStoredSession(id)
    if (cached) this.upsertStoredSession({ ...cached, name: title, modified: new Date(modified) })
    this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
    return { id, name: title, manual: Boolean(manual) }
  }

  // 组织状态独立于重命名接口；同一进程中的并发 PATCH 按写入顺序落盘。
  updateSessionOrganization(id, input) {
    const patch = parseSessionOrganizationPatch(input)
    const update = this.organizationUpdate
      .catch(() => {})
      .then(async () => {
        if (
          !this.sessions.has(id) &&
          !this.pendingSessions.has(id) &&
          !(await this.findSessionInfo(id))
        )
          return null
        const pending = this.pendingSessions.get(id)
        if (
          pending &&
          this.pendingSessions.get(id) !== pending &&
          !this.sessions.has(id) &&
          !(await this.findSessionInfo(id))
        )
          return null
        const sessionMeta = this.getSessionMeta()
        const previous = sessionMeta[id]
        const next = applySessionOrganizationPatch(
          previous,
          patch,
          patch.opened ? this.activityOrderFor(id) : 0,
        )
        // 只是打开了已在栈顶、本来就已读的会话：状态没变，不改写元数据文件。
        const unchanged =
          JSON.stringify(normalizeSessionOrganization(previous)) ===
          JSON.stringify(normalizeSessionOrganization(next))
        if (unchanged)
          return (await this.listSessions()).find((session) => session.id === id) || null
        sessionMeta[id] = next
        try {
          await this.saveSessionMeta()
        } catch (error) {
          if (sessionMeta[id] === next) {
            if (previous === undefined) delete sessionMeta[id]
            else sessionMeta[id] = previous
          }
          throw error
        }
        this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
        return (await this.listSessions()).find((session) => session.id === id) || null
      })
    this.organizationUpdate = update
    return update
  }

  // 入栈序号：已经在栈顶的会话保持原号，反复打开同一个会话不必每次改写元数据。
  activityOrderFor(id) {
    const sessionMeta = this.getSessionMeta()
    const next = nextSessionActivityOrder(sessionMeta)
    const current = normalizeSessionOrganization(sessionMeta[id]).activityOrder
    return current > 0 && current === next - 1 ? current : next
  }

  // 用户在会话里发消息（含排队、重试）：入栈到“最近”最上面。与整理 PATCH 同一条写入队列。
  recordSessionActivity(id) {
    const update = this.organizationUpdate
      .catch(() => {})
      .then(async () => {
        if (
          !this.sessions.has(id) &&
          !this.pendingSessions.has(id) &&
          !(await this.findSessionInfo(id))
        )
          return false
        const sessionMeta = this.getSessionMeta()
        const previous = sessionMeta[id]
        const order = this.activityOrderFor(id)
        if (normalizeSessionOrganization(previous).activityOrder === order) return false
        const next = recordSessionActivity(previous, order)
        sessionMeta[id] = next
        try {
          await this.saveSessionMeta()
        } catch (error) {
          if (sessionMeta[id] === next) {
            if (previous === undefined) delete sessionMeta[id]
            else sessionMeta[id] = previous
          }
          throw error
        }
        this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
        return true
      })
    this.organizationUpdate = update
    return update
  }

  // 只在 Agent 轮次真正结算时标记未读；成功回复同时清掉旧失败状态。
  recordSessionCompletion(id, failed, completedAt = new Date().toISOString()) {
    if (!this.sessions.has(id) && !this.pendingSessions.has(id)) return Promise.resolve()
    const sessionMeta = this.getSessionMeta()
    sessionMeta[id] = recordSessionCompletion(sessionMeta[id], { failed, completedAt })
    this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
    return this.saveSessionMeta()
  }

  // 切换权限模式：非 ask 模式立即结算（approve/deny）全部待审批项。
  async setSessionPermission(id, mode, permissionModes) {
    const permissionMode = String(mode || '')
    if (!permissionModes.has(permissionMode))
      throw pisperError('invalid', 'input', 'permission mode')
    if (
      !this.sessions.has(id) &&
      !this.pendingSessions.has(id) &&
      !(await this.findSessionInfo(id))
    )
      return null
    const active = this.sessions.get(id)
    if (this.sessionRunIsActive(id, active)) {
      throw pisperError('busy', 'session')
    }
    const sessionMeta = this.getSessionMeta()
    sessionMeta[id] = { ...(sessionMeta[id] || {}), permissionMode }
    await this.saveSessionMeta()
    if (permissionMode !== 'ask') {
      this.getPermissions().resolveSession(
        id,
        true,
        APPROVAL_SETTLED.permissionMode(permissionMode),
      )
    }
    this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
    return { id, permissionMode, executionMode: this.getExecutionMode(id) }
  }

  // 切换执行模式：运行中则仅标记 runtimeVersion 失效（下次 prompt 重建工具集），
  // 否则直接释放运行时；并同步权限模式。
  async setSessionExecutionMode(id, executionMode) {
    if (!executionMode) throw pisperError('invalid', 'input', 'execution mode')
    if (
      !this.sessions.has(id) &&
      !this.pendingSessions.has(id) &&
      !(await this.findSessionInfo(id))
    )
      return null
    const active = this.sessions.get(id)
    const running = this.sessionRunIsActive(id, active)
    const permissionMode = permissionModeForExecutionMode(executionMode)
    const sessionMeta = this.getSessionMeta()
    sessionMeta[id] = { ...(sessionMeta[id] || {}), executionMode, permissionMode }
    await this.saveSessionMeta()
    if (running) {
      // Authorization reads session metadata for every tool call. Keep this run alive,
      // then force the next prompt to rebuild the mode-specific tool catalog.
      active.runtimeVersion = -1
    } else if (active) {
      this.disposeSessionRuntime(id, active)
    }
    this.getPermissions().resolveSession(
      id,
      executionMode === 'full-access',
      executionMode === 'full-access'
        ? APPROVAL_SETTLED.fullAccess
        : APPROVAL_SETTLED.executionModeChanged,
    )
    this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
    return { id, executionMode, permissionMode }
  }

  // 切换 Composer 运行模式（plan/goal/team）：仅持久化会话级偏好，
  // 不影响运行中的工具集与权限，下一条消息按新模式发送。
  async setSessionRunMode(id, mode) {
    const runMode = String(mode || '')
    if (!COMPOSER_RUN_MODES.has(runMode)) throw pisperError('invalid', 'input', 'run mode')
    if (
      !this.sessions.has(id) &&
      !this.pendingSessions.has(id) &&
      !(await this.findSessionInfo(id))
    )
      return null
    // 运行中切换会让进行中的 Goal/Team 轮次与后续消息的模式错位，必须等本轮收尾。
    if (this.sessionRunIsActive(id, this.sessions.get(id))) throw pisperError('busy', 'session')
    const sessionMeta = this.getSessionMeta()
    sessionMeta[id] = { ...(sessionMeta[id] || {}), runMode }
    await this.saveSessionMeta()
    this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
    return { id, runMode }
  }

  // 切换会话工作目录：重建会话运行时（新 cwd 的工具/资源），保留原模型。
  async setSessionCwd(id, input) {
    const cwd = await this.resolveDirectory(input, this.cwd)
    const active = this.sessions.get(id)
    const pending = this.pendingSessions.get(id)
    const sessionMeta = this.getSessionMeta()
    if (pending) {
      pending.cwd = cwd
      pending.modified = new Date().toISOString()
      sessionMeta[id] = { ...(sessionMeta[id] || {}), cwd }
      this.syncStoredSessionSnapshot(id, pending)
      await this.saveSessionMeta()
      this.invalidateProjection(id, { transcript: false, activity: true, usage: false })
      return { id, cwd }
    }
    if (this.sessionRunIsActive(id, active)) {
      throw pisperError('busy', 'session')
    }
    const activeSessionFile = active?.session.sessionFile
    const activeSessionFileInfo = activeSessionFile
      ? await stat(activeSessionFile).catch(() => null)
      : null
    const info = activeSessionFileInfo?.isFile()
      ? { path: activeSessionFile, name: active.name }
      : await this.findSessionInfo(id)
    if (!active && !info) return null

    const name = active?.name || info?.name || sessionMeta[id]?.name || DEFAULT_SESSION_NAME
    const previousModel = active?.session.model
    if (active) {
      active.session.dispose()
      this.sessions.delete(id)
    }
    sessionMeta[id] = { ...(sessionMeta[id] || {}), cwd }
    await this.saveSessionMeta()

    const manager = info?.path
      ? this.openStoredSession(info.path)
      : SessionManager.create(this.cwd, this.sessionDir, { id })
    const next = await this.createSessionRuntime(manager, name)
    if (!info?.path) next.session.setSessionName(name)
    next.modified = new Date().toISOString()
    this.syncStoredSessionSnapshot(id, next)
    if (
      previousModel &&
      (!next.session.model ||
        previousModel.provider !== next.session.model.provider ||
        previousModel.id !== next.session.model.id)
    ) {
      await this.setSessionModel(id, previousModel.provider, previousModel.id)
    }
    this.invalidateProjection(id)
    return { id, cwd: next.cwd }
  }

  // 只读调用方不能凭一个不存在的 ID 创建新会话；恢复已有会话仍复用同一套装配逻辑。
  async getExistingSession(id) {
    if (!id) return null
    return this.getOrCreateSession(id, { createIfMissing: false })
  }

  // 获取或创建会话运行时：优先活动缓存，其次待物化，再磁盘恢复，最后按选项新建。
  async getOrCreateSession(id, { createIfMissing = true, signal } = {}) {
    if (this.isTrashed(id)) {
      if (!createIfMissing) return null
      throw pisperError('not_found', 'session')
    }
    const state = this.getRuntimeState()
    if (id && this.sessions.has(id)) {
      const current = this.sessions.get(id)
      // 只看引擎运行：本次 prompt 的准备阶段不应让过期运行时（技能、插件变更后）被沿用。
      if (
        this.sessionEngineRunIsActive(id, current) ||
        (current.runtimeVersion ?? state.sessionRuntimeVersion) === state.sessionRuntimeVersion
      )
        return this.touchSessionRuntime(current)
      current.session.dispose()
      this.sessions.delete(id)
      this.invalidateProjection(id)
    }
    if (id && this.pendingSessions.has(id)) {
      const pending = this.pendingSessions.get(id)
      if (!signal) this.pendingSessions.delete(id)
      try {
        const value = await this.createSessionRuntime(pending.manager, pending.name, signal)
        signal?.throwIfAborted()
        if (this.pendingSessions.get(id) === pending) this.pendingSessions.delete(id)
        value.created = pending.created
        value.modified = pending.modified
        this.syncStoredSessionSnapshot(id, value)
        return value
      } catch (error) {
        if (!signal) this.pendingSessions.set(id, pending)
        throw error
      }
    }
    if (id) {
      const info = await this.findSessionInfo(id)
      if (info)
        return this.createSessionRuntime(this.openStoredSession(info.path), undefined, signal)
    }
    if (!createIfMissing) return null
    return this.createSessionRuntime(
      SessionManager.create(this.cwd, this.sessionDir),
      undefined,
      signal,
    )
  }

  // 中止会话运行：先持久化目标/Team 终态，再终止子 Agent 和引擎会话。
  async abortSession(id) {
    const wakeupTimer = this.agentWakeupTimers.get(id)
    if (wakeupTimer) {
      clearTimeout(wakeupTimer)
      this.agentWakeupTimers.delete(id)
    }
    const value = this.sessions.get(id)
    const live = this.liveSessions.get(id)
    const goal = this.getGoals().get(id)
    const team = this.getTeamWorkflows?.().get?.(id)
    // 准备阶段的运行还没有 live：记下停止，开跑前由 runSessionPrompt 收尾。
    const starting =
      this.startingRuns.get(id) || (value?.prepareGeneration?.cancel && value.prepareGeneration)
    if (starting) starting.aborted = true
    const known = Boolean(value || live || goal || team || starting)
    if (value) {
      value.abortedAt = Date.now()
      // 正在运行的 prompt 由中止护栏按这个时间点开始倒计时。
      value.armAbortGuard?.()
    }
    await this.pauseSessionGoal(id)
    // Bot 的对话：停的只是这一句回复；派出去的子 agent 和它们等着的批准照常（要停就对它说“停掉那件”）。
    if (!value?.conversationOnly) {
      this.getMultiAgents().abortParent(id)
      this.getPermissions().resolveSession(id, false, APPROVAL_SETTLED.stopped)
    }
    // 停止运行即取消本轮阻塞提问（规格 8.4）：代理拿到 cancelled，不会把沉默当成回答；
    // bot_ask 等非阻塞持久提问不绑在这一轮上，继续保留等用户回答。
    this.getQuestions()?.cancelSession(id, QUESTION_CANCELLED.stopped, {
      includePersistent: false,
    })
    if (live) {
      const finishedAt = new Date().toISOString()
      live.streaming = false
      live.finishedAt = finishedAt
      live.lastActivityAt = finishedAt
      live.error = errorMessage('cancelled', { subject: 'session' })
      live.thinkingText = ''
      live.queuedInputs = []
      live.agents = this.getMultiAgents()
        .summaries(id)
        .filter((agent) => ['queued', 'starting', 'running'].includes(agent.status))
      live.currentActivity = null
    }
    if (!value) {
      starting?.cancel?.()
      this.invalidateProjection(id)
      return known
    }
    value.session.clearQueue?.()
    // Pi 的 abort 会等待会话 idle；Provider 流失联时该 Promise 可能永不结束，不能阻塞停止接口。
    try {
      void Promise.resolve(value.session.abort()).catch(() => {})
    } catch {}
    starting?.cancel?.()
    this.invalidateProjection(id)
    return true
  }

  // 删除会话：清理目标/计划/浏览器会话/子 Agent/审批，删除会话文件（限定在会话目录内）。
  async deleteSession(id) {
    await this.getGoals().remove(id)
    await this.getTeamWorkflows?.().remove?.(id)
    await this.getPlans().remove(id)
    await this.getBrowserAutomation().closeSession(id)
    await this.getMultiAgents().removeParent(id)
    this.getPermissions().resolveSession(id, false, APPROVAL_SETTLED.deleted)
    this.getQuestions()?.cancelSession(id, QUESTION_CANCELLED.deleted)
    const active = this.sessions.get(id)
    const pending = this.pendingSessions.get(id)
    this.pendingSessions.delete(id)
    let sessionFile =
      active?.session.sessionFile ||
      pending?.manager?.getSessionFile?.() ||
      this.cachedStoredSession(id)?.path
    if (active) {
      if (this.sessionRunIsActive(id, active)) {
        // Pi 的 abort 等会话 idle，Provider 流失联时可能永不结束（见 abortSession）：最多等一小会儿，
        // 之后直接 dispose。不设上限的话删除接口不返回，会话停在“目标和子 agent 已删、文件还在”的半删状态。
        let timer = null
        await Promise.race([
          Promise.resolve()
            .then(() => active.session.abort())
            .catch(() => {}),
          new Promise((resolveWait) => {
            timer = setTimeout(resolveWait, Number(this.deleteAbortWaitMs) || DELETE_ABORT_WAIT_MS)
          }),
        ])
        clearTimeout(timer)
      }
      active.session.dispose()
      this.sessions.delete(id)
    }
    if (!sessionFile) sessionFile = (await this.findSessionInfo(id))?.path
    this.sessionHistoryPaths.delete(id)
    this.sessionContextUsageCache.delete(id)
    if (sessionFile) this.sessionHistoryCache.delete(sessionFile)
    this.invalidateProjection(id)
    const sessionMeta = this.getSessionMeta()
    const usageLedger = this.getUsageLedger()
    const removeMetadata = async () => {
      if (sessionMeta[id]) {
        delete sessionMeta[id]
        await this.saveSessionMeta()
      }
      if (usageLedger.sessionScans?.[id]) {
        delete usageLedger.sessionScans[id]
        await this.saveUsageLedger()
      }
    }
    if (sessionFile) {
      const root = resolve(this.sessionDir)
      const target = resolve(sessionFile)
      if (target !== root && !target.startsWith(`${root}${sep}`)) {
        throw pisperError('forbidden', 'path', 'outside the session folder')
      }
      try {
        await unlink(target)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    const state = this.getRuntimeState()
    state.storedSessionsDeletes?.add(id)
    state.storedSessionsUpserts?.delete(id)
    if (state.storedSessionsCache) {
      state.storedSessionsCache = state.storedSessionsCache.filter((session) => session.id !== id)
    }
    await removeMetadata()
    return Boolean(sessionFile || active || pending)
  }
}
