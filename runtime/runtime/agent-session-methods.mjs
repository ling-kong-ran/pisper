import { normalizeExecutionMode } from '../security/execution-mode.mjs'
import { pisperError } from '../../shared/errors.mjs'
import { ATTACHMENTS_ONLY_PROMPT } from '../prompts/sessions.mjs'
import { PERMISSION_MODES } from '../services/session-permission-service.mjs'
import { projectQuestionSummary } from '../services/session-question-service.mjs'
import { exportFileName, sessionToMarkdown } from '../services/session-export.mjs'
import { modelThinkingState } from './provider-preferences.mjs'
import { boundSessionModelRef } from './session-model-ref.mjs'
import {
  ATTACHMENT_MARKER,
  finishedCompaction,
  queuedSessionInputs,
  startedCompaction,
} from './stream-projection.mjs'
import {
  captureQueuedSessionInput,
  promoteQueuedSessionInput,
  sessionInputQueueRevision,
  takeQueuedSessionInput,
  withdrawQueuedSessionInput,
} from './session-input-queue.mjs'
import { interruptCurrentStep } from './step-interrupt.mjs'
import { runPromptWithAbortGuard } from './abort-guard.mjs'
import { normalizePersistedCard, projectSessionCard } from '../services/session-card-summary.mjs'
import { buildBoardView, sortBoardViewItems } from '../services/session-board-view.mjs'
import { normalizeRemoteExecutor } from './executor-tools.mjs'

// 非常驻会话的模型选择：与常驻路径共用同一套绑定推导（显式 model_change 优先于
// provider 回显），避免网关改写回显后思考等级对齐到错误模型。
function configuredSessionModel(manager, metadata = {}, settings = {}, modelRuntime = null) {
  const selected = boundSessionModelRef(manager, modelRuntime, metadata)
  if (selected) return selected
  if (settings.defaultProvider && settings.defaultModel) {
    return { provider: settings.defaultProvider, modelId: settings.defaultModel }
  }
  return null
}

function configuredSessionThinkingLevel(manager, metadata = {}, settings = {}) {
  let selected = ''
  for (const entry of manager?.getBranch?.() || []) {
    if (entry?.type === 'thinking_level_change' && entry.thinkingLevel) {
      selected = String(entry.thinkingLevel)
    }
  }
  return selected || metadata.thinkingLevel || settings.defaultThinkingLevel || 'medium'
}

async function nonResidentSession(runtime, id) {
  const pending = runtime.pendingSessions.get(id)
  if (pending) return { manager: pending.manager, pending }
  const info = await runtime.findSessionInfo(id)
  return info ? { manager: runtime.openStoredSession(info.path), pending: null } : null
}

function supportsLightweightSessionConfiguration(runtime) {
  return runtime.sessions instanceof Map && runtime.pendingSessions instanceof Map
}

// 落在远程机器上的会话：cwd 只是大脑这边的占位目录，界面按机器和对方的目录显示、归组。
function withMachineFields(runtime, session) {
  const remote = normalizeRemoteExecutor(runtime.sessionMeta?.[session.id]?.remoteExecutor)
  if (!remote) return session
  return {
    ...session,
    machine: { ...runtime.machineSummary(remote.environmentId), cwd: remote.cwd },
    projectCwd: `machine://${remote.environmentId}${remote.cwd}`,
  }
}

export const agentSessionMethods = {
  async listSessions({ ids = null } = {}) {
    const sessions = (await this.sessionLifecycle.listSessions(ids ? { ids } : undefined)).map(
      (session) => withMachineFields(this, session),
    )
    const threads = this.botSessionProjects()
    if (!threads.size) return sessions
    // 当前 Runtime 不支持 Bots 时隐藏 Bot 会话（会话文件留着，不混入普通列表）。
    if (this.capabilities?.features?.bots === false)
      return sessions.filter((session) => !threads.has(session.id))
    // 打开时带上 botId（界面据此把它当成 Bot 的对话：侧栏“最近”不重复列出，会话页头换成 Bot）
    // 与 Bot 的目录（Bot 在执行节点上时会话 cwd 只是大脑这边的占位目录，按 Bot 的目录归组）。只做加法。
    // 群里的席位会话另带 roomId：侧栏“最近”、全部代理与历史据此不单独列出（从群里的“过程”进去）。
    return sessions.map((session) => {
      const thread = threads.get(session.id)
      return thread
        ? {
            ...session,
            botId: thread.botId,
            projectCwd: thread.cwd,
            ...(thread.roomId ? { roomId: thread.roomId } : {}),
          }
        : session
    })
  },

  // Bot 的会话 → { botId, cwd, roomId? }：Bot 就是长期会话加上它的设定；它在群里的席位也算它的会话。
  botSessionProjects() {
    if (!this.bots) return new Map()
    const threads = new Map()
    const bots = this.bots.list()
    for (const bot of bots) {
      const ids = [bot.threadSessionId, ...(this.bots.channelSessionIds?.(bot.id) || [])]
      for (const id of ids)
        if (id) threads.set(id, { botId: bot.id, cwd: bot.workspace?.cwd || '' })
    }
    for (const room of this.rooms?.list() || [])
      for (const seat of this.rooms.sessionsOfRoom(room.id)) {
        const bot = bots.find((item) => item.id === seat.botId)
        if (bot)
          threads.set(seat.sessionId, {
            botId: bot.id,
            cwd: room.cwd || bot.workspace?.cwd || '',
            roomId: room.id,
          })
      }
    return threads
  },

  // 看板卡片：事件摘要（内存）+ 落盘摘要（已加载的元数据）+ 审批 / 子代理 / 排队的实时状态。
  // 全部来自内存，不打开会话文件、不读消息分页。
  boardCardFor(session, { now, doneWindow, timeZoneOffsetMinutes }) {
    const id = session.id
    const card = projectSessionCard({
      session,
      entry: this.sessionCards?.entry(id) || null,
      persisted: normalizePersistedCard(this.sessionMeta?.[id]?.boardCard),
      live: this.liveSessions?.get(id) || null,
      approvals: this.permissions.getPending(id),
      agents: this.multiAgents.summaries(id),
      question: projectQuestionSummary(this.questions?.getPending(id) || []),
      queue: this.sessionQueue?.summary(id) || null,
      capabilities: {
        askUser: this.capabilities?.features?.askUser === true,
        sessionQueue: this.capabilities?.features?.sessionQueue === true,
      },
      now,
      doneWindow,
      timeZoneOffsetMinutes,
    })
    // 只做加法：Bot 的长期会话带上是哪个 Bot（名字与头像）；旧客户端忽略。
    const bot = this.botCardFor(id)
    return bot ? { ...card, bot } : card
  },

  // 这个会话是不是某个 Bot 的长期会话。当前 Runtime 支持 Bots 时投影。
  botCardFor(sessionId) {
    if (!sessionId || !this.bots || this.capabilities?.features?.bots === false) return null
    // 看板上每张卡都要问一次：按会话直接找，不为此把全部 Bot（连同上万字的指令）拷贝一遍。
    const seat = this.rooms?.seatOfSession(sessionId)
    const bot = seat
      ? this.bots.get(seat.botId)
      : this.bots.forSession
        ? this.bots.forSession(sessionId)
        : this.bots.list().find((item) => item.threadSessionId === sessionId)
    if (!bot) return null
    return {
      id: bot.id,
      name: bot.name,
      avatar: { character: bot.avatar.character, color: bot.avatar.color },
    }
  },

  // GET /api/sessions?view=board：现有列表字段 + card，按看板资格过滤后游标分页。
  // revision 是读取前的事件流修订号，客户端可带 after=revision 接上 /api/board/events 而不漏变化。
  async listBoardSessions({ cwds, lanes, limit, cursor, doneWindow, timeZoneOffsetMinutes }) {
    const revision = this.boardEvents?.revision ?? null
    const now = Date.now()
    const items = (await this.listSessions()).map((session) => ({
      ...session,
      card: this.boardCardFor(session, { now, doneWindow, timeZoneOffsetMinutes }),
    }))
    const view = buildBoardView(items, { cwds, lanes, limit, cursor })
    return {
      view: 'board',
      sessions: view.sessions,
      nextCursor: view.nextCursor,
      total: view.total,
      ...(revision !== null ? { revision } : {}),
    }
  },

  // 看板事件流的数据源：ids 为空时返回全部会话（快照），否则只投影这些会话。
  // 不上看板（idle）或已不存在的会话映射为 null，集线器据此发 removed。
  async boardHubItems(ids) {
    const now = Date.now()
    const wanted = ids ? new Set(ids) : null
    const projected = []
    for (const session of await this.listSessions(wanted ? { ids: [...wanted] } : undefined)) {
      if (wanted && !wanted.has(session.id)) continue
      projected.push({ ...session, card: this.boardCardFor(session, { now, doneWindow: '7d' }) })
    }
    const result = new Map()
    for (const { card, ...session } of sortBoardViewItems(projected))
      result.set(session.id, { id: session.id, session, card })
    for (const item of projected) if (!result.has(item.id)) result.set(item.id, null)
    for (const id of wanted || []) if (!result.has(id)) result.set(id, null)
    return result
  },

  // 目录变更（新建、改名、归档 / 置顶、移动工作区）都通知看板事件流的 catalog_changed。
  async createSession(name, cwd, { projectless = false, machine = null } = {}) {
    const created = machine
      ? await this.createMachineSession(name, machine)
      : await this.sessionLifecycle.createSession(name, cwd, { projectless })
    this.boardEvents?.catalogChanged()
    return withMachineFields(this, created)
  },

  async getSideChat(parentId, options) {
    return this.sideChats.get(parentId, options)
  },

  async findSessionInfo(id) {
    return this.sessionLifecycle.findSessionInfo(id)
  },

  async getSessionMessages(id) {
    return this.streamProjection.getSessionMessages(id)
  },

  trimSessionHistoryCache(protectedPath = '') {
    return this.streamProjection.trimSessionHistoryCache(protectedPath)
  },

  async readSessionHistoryEntries(path) {
    return this.streamProjection.readSessionHistoryEntries(path)
  },

  async getSessionHistoryMessages(id) {
    return this.streamProjection.getSessionHistoryMessages(id)
  },

  compactionAwareContextUsage(session, compaction = null) {
    return this.streamProjection.compactionAwareContextUsage(session, compaction)
  },

  decorateContextUsage(raw, compaction = null) {
    return this.streamProjection.decorateContextUsage(raw, compaction)
  },

  async getSessionContextBreakdown(id) {
    // 远程机器上的会话没有 MCP；其余会话能用的是已连上的服务。
    const onMachine = normalizeRemoteExecutor(this.sessionMeta?.[id]?.remoteExecutor)
    return this.streamProjection.getSessionContextBreakdown(id, {
      mcpAvailable: onMachine ? [] : (this.mcp?.sessionToolNames?.() ?? []),
    })
  },

  async getSessionContextUsage(id, compaction = null) {
    return this.streamProjection.getSessionContextUsage(id, compaction)
  },

  async getSessionMessagePage(id, options = {}) {
    return this.streamProjection.getSessionMessagePage(id, options)
  },

  async getSessionLive(id) {
    return this.streamProjection.getSessionLive(id)
  },

  // 准备附件可能等待磁盘或文档解析，实际入队前必须再次确认本轮仍在运行。
  // behavior：steer 排队（当前这一步走完就送达）、followUp（整轮结束后）、interrupt 插队
  // （按 steer 入队后立即打断当前这一步，见 step-interrupt.mjs）。
  async queueSessionMessage(id, input = {}) {
    const value = this.sessions.get(id)
    if (!value) throw pisperError('not_found', 'session', 'not loaded')
    const compacting = Boolean(value.compactionGate)
    // SDK 输入钩子和附件准备都可能跨过压缩结束；最后一个写入者负责唤醒队列。
    value.compactionQueueWriters = (value.compactionQueueWriters || 0) + 1
    try {
      return await this.enqueueSessionInput(id, value, input, compacting)
    } finally {
      value.compactionQueueWriters--
      this.drainCompactionInputQueue(id)
    }
  },

  async enqueueSessionInput(
    id,
    value,
    { message, attachments = [], behavior = 'steer' },
    compacting,
  ) {
    const text = String(message || '').trim()
    if (!text && !attachments.length) throw pisperError('invalid', 'message', 'message is required')
    if (text.length > 12_000) throw pisperError('too_large', 'message', 'max 12000 characters')
    // Web 与 TUI 按 “session … ended” 识别这条错误，把消息改作新消息发送；改文案时保留这几个词。
    if (!value.session.isStreaming && !compacting)
      throw pisperError('unavailable', 'session', 'the run has ended; send it as a new message')
    // 已经按了停止、引擎还没停稳：这时排进去的话会随收尾的 clearQueue 丢掉，当成新消息发又会撞上 busy。
    // 明说“正在停”，让发的人稍后再发，不假装收下。
    if (value.abortedAt)
      throw pisperError('busy', 'session', 'it is still stopping; send again in a moment')
    const displayText = text || ATTACHMENTS_ONLY_PROMPT
    const prepared = await this.preparePromptAttachments(value, attachments)
    const prompt = prepared.contexts.length
      ? `${displayText}${ATTACHMENT_MARKER}${prepared.contexts.join('\n\n')}`
      : displayText
    await this.selectToolsForMessage(value, displayText, { preserveRequested: true })
    // 准备附件时也可能刚好开始压缩；提交给引擎前再判断一次。
    compacting ||= Boolean(value.compactionGate)
    if (!value.session.isStreaming && !compacting)
      throw pisperError('unavailable', 'session', 'the run has ended; send it as a new message')
    if (value.abortedAt)
      throw pisperError('busy', 'session', 'it is still stopping; send again in a moment')
    if (compacting && typeof value.session.followUp !== 'function')
      throw pisperError('unavailable', 'session', 'the run has ended; send it as a new message')
    if (compacting) behavior = 'followUp'
    else if (value.conversationOnly && behavior === 'steer') behavior = 'interrupt'
    const streamingBehavior = behavior === 'followUp' ? 'followUp' : 'steer'
    const inputId = await captureQueuedSessionInput(
      value.session,
      streamingBehavior,
      { text: displayText, attachments },
      () =>
        compacting
          ? value.session.followUp(prompt, prepared.images, { source: 'interactive' })
          : value.session.prompt(prompt, {
              images: prepared.images,
              streamingBehavior,
              source: 'interactive',
            }),
    )
    if (compacting && inputId) (value.compactionInputIds ??= new Set()).add(inputId)
    value.modified = new Date().toISOString()
    this.sessionLifecycle.touchStoredSession(id, value.modified)
    // 只有插队请求的响应多带 interrupted，排队 / 本轮后的响应形状保持不变。
    const interrupt =
      behavior === 'interrupt' && !value.compactionGate
        ? { interrupted: this.interruptForInput(id, inputId) }
        : {}
    return {
      queued: true,
      behavior: streamingBehavior,
      ...interrupt,
      inputId,
      pendingMessageCount: value.session.pendingMessageCount || 0,
      ...this.publishSessionInputQueue(id),
    }
  },

  // 打断当前这一步并记下是为哪条输入打断的：之后的队列快照带上 sendNowInputIds（只增字段），
  // 前端据此给被打断的那段回复标“已打断”。记录随这一轮的 live 状态一起结束。
  interruptForInput(id, inputId) {
    const value = this.sessions.get(id)
    // Pi 每一步开头只送队首一条：插队的这条必须先排到最前面，否则送出去的是先排着的那条。
    if (inputId) promoteQueuedSessionInput(value?.session, inputId)
    const interrupted = interruptCurrentStep(value?.session)
    const live = this.liveSessions.get(id)
    if (interrupted && live && inputId) (live.sendNowInputIds ||= new Set()).add(inputId)
    return interrupted
  },

  publishSessionInputQueue(id, extra = {}) {
    const value = this.sessions.get(id)
    const sendNow = this.liveSessions.get(id)?.sendNowInputIds
    const snapshot = {
      queuedInputs: queuedSessionInputs(value?.session),
      queueRevision: sessionInputQueueRevision(value?.session),
      ...(sendNow?.size ? { sendNowInputIds: [...sendNow] } : {}),
      ...extra,
    }
    const live = this.liveSessions.get(id)
    if (live) {
      live.queuedInputs = snapshot.queuedInputs
      live.queueRevision = snapshot.queueRevision
    }
    this.streamProjection.invalidate(id, { transcript: false, usage: false })
    this.agentEmitters.get(id)?.('queue_update', snapshot)
    return snapshot
  },

  // 排队列表里的“立即发送”：挪到队首并打断当前这一步。已经被送达或撤回时 sent 为 false。
  sendQueuedSessionMessageNow(id, inputId) {
    const value = this.sessions.get(id)
    if (!value) throw pisperError('not_found', 'session', 'not loaded')
    if (typeof inputId !== 'string' || !inputId.trim())
      throw pisperError('invalid', 'input', 'inputId is required')
    const sent =
      !value.compactionGate &&
      value.session.isStreaming &&
      promoteQueuedSessionInput(value.session, inputId)
    const interrupted = sent && this.interruptForInput(id, inputId)
    if (sent) value.modified = new Date().toISOString()
    return {
      sent: Boolean(sent),
      interrupted: Boolean(interrupted),
      inputId,
      pendingMessageCount: value.session.pendingMessageCount || 0,
      ...this.publishSessionInputQueue(id),
    }
  },

  withdrawSessionMessage(id, inputId) {
    const value = this.sessions.get(id)
    if (!value) throw pisperError('not_found', 'session', 'not loaded')
    if (typeof inputId !== 'string' || !inputId.trim())
      throw pisperError('invalid', 'input', 'inputId is required')
    const pending = queuedSessionInputs(value.session).some((item) => item.id === inputId)
    const withdrawnInput = pending ? withdrawQueuedSessionInput(value.session, inputId) : null
    if (withdrawnInput) value.modified = new Date().toISOString()
    return {
      removed: Boolean(withdrawnInput),
      inputId,
      pendingMessageCount: value.session.pendingMessageCount || 0,
      ...this.publishSessionInputQueue(id, withdrawnInput ? { removedInputId: inputId } : {}),
      ...(withdrawnInput ? { withdrawnInput } : {}),
    }
  },

  beginSessionCompaction(value, live, reason, startedAt) {
    let finish
    const finished = new Promise((resolve) => {
      finish = resolve
    })
    value.compactionGate = { live, finished, finish }
    live.compaction = startedCompaction(reason, startedAt)
  },

  endSessionCompaction(value, live) {
    if (value.compactionGate?.live !== live) return
    // 停止超时被强制收尾时引擎不会再发 compaction_end：这里补上终态，否则 /live 一直报“压缩中”，
    // 输入框把之后的消息都当成压缩期间的排队。
    if (live.compaction?.active) {
      const aborted = Boolean(value.abortedAt || value.forceDisposed)
      live.compaction = finishedCompaction(
        live.compaction,
        {
          reason: live.compaction.reason,
          aborted,
          errorMessage: aborted ? '' : 'Compaction ended without a result',
        },
        new Date().toISOString(),
      )
      this.streamProjection.invalidate(value.session.sessionId)
    }
    value.compactionGate.finish()
    delete value.compactionGate
    this.drainCompactionInputQueue(value.session.sessionId)
  },

  // 同一份 SDK 队列：已有运行继续消费，只有它结束后仍有积压才开新一轮。
  drainCompactionInputQueue(sessionId) {
    if (this.roomsClosing) return
    const value = this.sessions.get(sessionId)
    if (
      !value?.compactionInputIds ||
      value.compactionGate ||
      value.compactionQueueWriters ||
      this.sessionRunIsActive(sessionId, value)
    )
      return
    const waiting = value.compactionInputIds
    delete value.compactionInputIds
    if (value.abortedAt || value.forceDisposed) return
    const inputs = queuedSessionInputs(value.session)
    if (!inputs.some((item) => waiting.has(item.id))) return
    const next = inputs.find((item) => item.id)
    if (!next) return
    let transfer
    try {
      transfer = takeQueuedSessionInput(value.session, next.id)
    } catch {
      console.warn('Could not take the message queued during compaction.')
      return
    }
    if (!transfer) return
    const { text: message, attachments } = transfer.input
    const restore = (error) => {
      if (!transfer || this.sessions.get(sessionId) !== value) return
      transfer.restore()
      transfer = null
      const live = this.liveSessions.get(sessionId)
      if (live) live.error = error instanceof Error ? error.message : String(error)
      this.publishSessionInputQueue(sessionId)
    }
    this.publishSessionInputQueue(sessionId)
    void this.streamPrompt({
      sessionId,
      message,
      attachments,
      compactionQueueDelivery: {
        accept: () => {
          transfer = null
        },
        pending: () => Boolean(transfer),
        restore,
      },
      send: () => {},
    }).catch(restore)
  },

  // 手动触发上下文压缩：压缩期间以 live.compaction 状态对外可见，
  // 失败时保留压缩状态与错误信息，便于前端展示与重试。
  async compactSession(id) {
    const value = await this.getOrCreateSession(id)
    const { session } = value
    const existingLive = this.liveSessions.get(session.sessionId)
    if (this.sessionRunIsActive(session.sessionId, value)) throw pisperError('busy', 'session')
    if (existingLive?.compaction?.active) throw pisperError('busy', 'session', 'compacting context')
    // 停止标记只属于单次运行或压缩：残留的旧标记会让下面的中止护栏一开始就倒计时。
    delete value.abortedAt

    const startedAt = new Date().toISOString()
    const live = existingLive || {
      streaming: false,
      text: '',
      thinkingText: '',
      tools: [],
      assets: [],
      error: '',
      goal: this.goals.get(session.sessionId),
      plan: this.plans.get(session.sessionId),
      agents: [],
      currentActivity: null,
      activityFeed: [],
      queuedInputs: queuedSessionInputs(session),
      contextUsage: this.compactionAwareContextUsage(session),
      compaction: null,
      startedAt: null,
      finishedAt: null,
      lastActivityAt: startedAt,
    }
    this.beginSessionCompaction(value, live, 'manual', startedAt)
    live.lastActivityAt = startedAt
    this.liveSessions.set(session.sessionId, live)
    this.streamProjection.invalidate(session.sessionId)

    try {
      // 和运行一样挂中止护栏：Provider 不理会停止时，到期强制收尾，压缩门闩不会一直占着会话。
      const result = await runPromptWithAbortGuard(value, () => session.compact())
      const finishedAt = new Date().toISOString()
      live.compaction = finishedCompaction(
        live.compaction,
        { reason: 'manual', result, aborted: false, willRetry: false },
        finishedAt,
      )
      live.contextUsage = this.compactionAwareContextUsage(session, live.compaction)
      live.lastActivityAt = finishedAt
      value.modified = finishedAt
      this.sessionLifecycle.touchStoredSession(session.sessionId, finishedAt)
      this.streamProjection.invalidate(session.sessionId, { allUsage: true })
      return { compaction: live.compaction, contextUsage: live.contextUsage }
    } catch (error) {
      const finishedAt = new Date().toISOString()
      const message = error instanceof Error ? error.message : String(error)
      live.compaction = finishedCompaction(
        live.compaction,
        {
          reason: 'manual',
          result: undefined,
          aborted: Boolean(value.abortedAt),
          willRetry: false,
          errorMessage: value.abortedAt ? '' : `Compaction failed: ${message}`,
        },
        finishedAt,
      )
      live.lastActivityAt = finishedAt
      this.streamProjection.invalidate(session.sessionId)
      throw error
    } finally {
      this.endSessionCompaction(value, live)
      delete value.abortedAt
      // 被强制收尾的运行时已经 dispose，不能再复用；下次打开会话时重建。
      if (value.forceDisposed && !this.sessionRunIsActive(session.sessionId, value))
        this.sessionLifecycle.disposeSessionRuntime(session.sessionId, value, { force: true })
    }
  },

  async renameSession(id, name, options = {}) {
    const renamed = await this.sessionLifecycle.renameSession(id, name, options)
    if (renamed) this.boardEvents?.catalogChanged()
    return renamed
  },

  async updateSessionOrganization(id, patch) {
    const updated = await this.sessionLifecycle.updateSessionOrganization(id, patch)
    if (updated) this.boardEvents?.catalogChanged()
    return updated
  },

  // 用户操作了这个会话（发消息、排队、重试）：入栈失败不影响这次操作本身，只少一次排序变化。
  async recordSessionActivity(id) {
    try {
      if (await this.sessionLifecycle.recordSessionActivity(String(id || '')))
        this.boardEvents?.catalogChanged()
    } catch {
      console.warn('Could not record the session activity order.')
    }
  },

  async setSessionModel(id, provider, modelId) {
    if (!supportsLightweightSessionConfiguration(this) || this.sessions.has(id)) {
      const result = await this.providerPreferences.setSessionModel(id, provider, modelId)
      if (result?.model) {
        // 重选成功后解除执行拦截：常驻运行时已切到新模型。
        const cached = this.sessions instanceof Map ? this.sessions.get(id) : null
        if (cached) delete cached.blockedModel
        this.sessionMeta[id] = {
          ...(this.sessionMeta[id] || {}),
          model: result.model,
          ...(result.thinkingLevel ? { thinkingLevel: result.thinkingLevel } : {}),
        }
        await this.saveSessionMeta()
      }
      return result
    }

    const target = await nonResidentSession(this, id)
    if (!target) return null
    const model = await this.providerPreferences.resolveSessionModel(provider, modelId)
    const settings = this.settingsManager.getGlobalSettings()
    const currentThinkingLevel = configuredSessionThinkingLevel(
      target.manager,
      this.sessionMeta[id],
      settings,
    )
    const thinking = modelThinkingState(model, currentThinkingLevel)
    target.manager.appendModelChange(model.provider, model.id)
    if (thinking.thinkingLevel !== currentThinkingLevel) {
      target.manager.appendThinkingLevelChange(thinking.thinkingLevel)
    }
    const modified = new Date().toISOString()
    if (target.pending) target.pending.modified = modified
    this.sessionLifecycle.touchStoredSession(id, modified)
    this.sessionMeta[id] = {
      ...(this.sessionMeta[id] || {}),
      model: `${model.provider}/${model.id}`,
      thinkingLevel: thinking.thinkingLevel,
    }
    await this.saveSessionMeta()
    this.streamProjection.invalidate(id)
    return {
      id,
      model: `${model.provider}/${model.id}`,
      provider: model.provider,
      modelId: model.id,
      thinkingLevel: thinking.thinkingLevel,
      availableThinkingLevels: thinking.availableLevels,
      thinkingStatus: thinking.status,
      thinkingMessage: thinking.message,
      contextUsage: null,
    }
  },

  async getSessionThinkingState(id) {
    if (!supportsLightweightSessionConfiguration(this) || this.sessions.has(id)) {
      return this.providerPreferences.getSessionThinkingState(id)
    }
    const target = await nonResidentSession(this, id)
    if (!target) return null
    const settings = this.settingsManager.getGlobalSettings()
    const selected = configuredSessionModel(
      target.manager,
      this.sessionMeta[id],
      settings,
      this.modelRuntime,
    )
    // 首次安装允许先关闭引导；读取空会话配置不应装配 AgentSession 或要求已有模型。
    if (!selected) {
      return {
        id,
        thinkingLevel: configuredSessionThinkingLevel(
          target.manager,
          this.sessionMeta[id],
          settings,
        ),
        availableLevels: [],
        status: 'unsupported',
        message: 'No model is configured for this session.',
        model: '',
      }
    }
    const model = await this.providerPreferences.resolveSessionModel(
      selected.provider,
      selected.modelId,
      { requireEnabled: false },
    )
    return {
      id,
      ...modelThinkingState(
        model,
        configuredSessionThinkingLevel(target.manager, this.sessionMeta[id], settings),
      ),
    }
  },

  async setSessionThinkingLevel(id, level) {
    if (!supportsLightweightSessionConfiguration(this) || this.sessions.has(id)) {
      const result = await this.providerPreferences.setSessionThinkingLevel(id, level)
      if (result?.thinkingLevel && this.sessionMeta && this.saveSessionMeta) {
        this.sessionMeta[id] = {
          ...(this.sessionMeta[id] || {}),
          thinkingLevel: result.thinkingLevel,
        }
        await this.saveSessionMeta()
      }
      return result
    }

    const target = await nonResidentSession(this, id)
    if (!target) return null
    const settings = this.settingsManager.getGlobalSettings()
    const selected = configuredSessionModel(
      target.manager,
      this.sessionMeta[id],
      settings,
      this.modelRuntime,
    )
    if (!selected) throw pisperError('unavailable', 'model')
    const model = await this.providerPreferences.resolveSessionModel(
      selected.provider,
      selected.modelId,
      { requireEnabled: false },
    )
    const requested = String(level || '')
    const thinking = modelThinkingState(model, requested)
    if (!thinking.availableLevels.includes(requested)) {
      throw pisperError('unsupported', 'model', 'thinking level')
    }
    const currentThinkingLevel = configuredSessionThinkingLevel(
      target.manager,
      this.sessionMeta[id],
      settings,
    )
    if (requested !== currentThinkingLevel) target.manager.appendThinkingLevelChange(requested)
    const modified = new Date().toISOString()
    if (target.pending) target.pending.modified = modified
    this.sessionLifecycle.touchStoredSession(id, modified)
    this.sessionMeta[id] = { ...(this.sessionMeta[id] || {}), thinkingLevel: requested }
    await this.saveSessionMeta()
    this.streamProjection.invalidate(id, { transcript: false, activity: true, usage: true })
    return { id, ...thinking }
  },

  async setSessionPermission(id, mode) {
    return this.sessionLifecycle.setSessionPermission(id, mode, PERMISSION_MODES)
  },

  async setSessionExecutionMode(id, mode) {
    return this.sessionLifecycle.setSessionExecutionMode(id, normalizeExecutionMode(mode, ''))
  },

  async setSessionRunMode(id, mode) {
    const result = await this.sessionLifecycle.setSessionRunMode(id, mode)
    // 显式切回 Plan：立即暂停活动 Goal/Team，避免隐藏延续与团队快照继续挂在会话上。
    if (result?.runMode === 'plan' && this.goals.get(id)?.status === 'active')
      await this.pauseSessionGoal(id)
    return result
  },

  resolveToolApproval(sessionId, approvalId, approved) {
    return this.permissions.resolve(sessionId, approvalId, approved)
  },

  // 导出 Markdown（标题菜单"导出"）：会话不存在返回 null。
  async exportSessionMarkdown(id, { locale = 'zh-CN' } = {}) {
    const session = (await this.listSessions()).find((item) => item.id === id)
    if (!session) return null
    const messages = await this.getSessionMessages(id)
    return {
      fileName: exportFileName(session.name),
      markdown: sessionToMarkdown({ session, messages, locale }),
    }
  },

  // 排在 X 之后启动（sessionQueue）：登记、立即开始、取消。
  async enqueueSessionStart(sessionId, input) {
    const request = input && typeof input === 'object' ? input : {}
    const result = await this.sessionQueue.enqueue({ ...request, sessionId })
    // 直接启动的由首条消息照常命名；真正排着的现在就起名。
    if (result.queued) await this.titleQueuedSession(sessionId, request.message)
    return result
  },

  startQueuedSession(sessionId) {
    return this.sessionQueue.startNow(sessionId)
  },

  cancelQueuedSession(sessionId) {
    return this.sessionQueue.cancel(sessionId)
  },

  // 回答 / 跳过 ask_user 的问题；输入非法时抛 QuestionInputError，由 HTTP 层转成 400。
  answerSessionQuestion(sessionId, questionId, input) {
    if (!this.questions) return { found: false, alreadyResolved: false, questionId, sessionId }
    return this.questions.answer(sessionId, questionId, input)
  },

  resolveMobileOperation(sessionId, operationId, input) {
    return this.mobileOperations.resolve(sessionId, operationId, input)
  },

  async setSessionCwd(id, input) {
    const moved = await this.sessionLifecycle.setSessionCwd(id, input)
    if (moved) this.boardEvents?.catalogChanged()
    return moved
  },
}
