// 会话级命令：重命名/删除/清空等操作的确认与执行。
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/app/use-i18n'
import type { Notify } from '@/app/route-context'
import type { ConfirmDialogOptions, PromptDialogOptions } from '@/hooks/useAppDialog'
import { workspaceName } from '@/lib/format'
import { ApiError } from '@/lib/http'
import { pickSystemDirectory } from '@/lib/pick-system-directory'
import type { SessionStateUpdate } from '@/lib/session-state'
import type { ModelOption, SessionState, SessionSummary } from '@/types/chat'
import { chatApi } from './chat-api'
import { compactionTriggerTokens, type CompactionPreferenceInput } from './compaction-threshold'
import { chatErrorMessage } from './chat-errors'
import { announceSessionsUpdated } from './events'
import { sessionRuntimeSelections } from './session-runtime-selections'

type SessionCommandOptions = {
  notify: Notify
  requestText: (options?: PromptDialogOptions) => Promise<string | null>
  requestConfirm: (options?: ConfirmDialogOptions) => Promise<boolean>
  availableModels: ModelOption[]
  sessionStatesRef: React.MutableRefObject<Record<string, SessionState>>
  updateSessionState: (id: string, update: SessionStateUpdate) => void
  updateSessions: (
    update: SessionSummary[] | ((current: SessionSummary[]) => SessionSummary[]),
  ) => SessionSummary[]
  replaceSessionStates: (states: Record<string, SessionState>) => void
  setGlobalError: (error: string) => void
  syncLiveSession: (id: string, options?: { force?: boolean }) => Promise<void>
}

export function useSessionCommands({
  notify,
  requestText,
  requestConfirm,
  availableModels,
  sessionStatesRef,
  updateSessionState,
  updateSessions,
  replaceSessionStates,
  setGlobalError,
  syncLiveSession,
}: SessionCommandOptions) {
  const { t, language } = useI18n()
  const [workspaceSession, setWorkspaceSession] = useState<SessionSummary | null>(null)
  const questionFollowupTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())

  useEffect(() => {
    const timers = questionFollowupTimersRef.current
    return () => {
      for (const timer of timers) globalThis.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const markRuntimeSelectionChanged = useCallback(
    (id: string) => {
      updateSessionState(id, (current) => ({
        ...current,
        runtimeSelectionRevision: (current.runtimeSelectionRevision || 0) + 1,
      }))
    },
    [updateSessionState],
  )

  // 更新会话摘要项（函数式），供会话命令同步列表字段。
  const updateSessionSummary = useCallback(
    (sessionId: string, update: (session: SessionSummary) => SessionSummary) => {
      updateSessions((current) =>
        current.map((session) => (session.id === sessionId ? update(session) : session)),
      )
    },
    [updateSessions],
  )

  // 暂停目标模式（goal）：调运行时并同步状态与摘要。
  const pauseGoal = useCallback(
    async (sessionId: string) => {
      if (!sessionId) return
      try {
        const result = await chatApi.pauseGoal(sessionId)
        updateSessionState(sessionId, { goal: result.goal || null })
        updateSessionSummary(sessionId, (session) => ({
          ...session,
          goal: result.goal || null,
        }))
        notify(t('chat:chatPage.goalPaused'), 'info')
      } catch (error) {
        updateSessionState(sessionId, { error: chatErrorMessage(error) })
      }
    },
    [notify, t, updateSessionState, updateSessionSummary],
  )

  // 设置目标模式的 token 预算。
  const setGoalBudget = useCallback(
    async (sessionId: string, tokenBudget: number | null) => {
      if (!sessionId) return
      try {
        const result = await chatApi.setGoalBudget(sessionId, tokenBudget)
        updateSessionState(sessionId, { goal: result.goal || null })
        updateSessionSummary(sessionId, (session) => ({
          ...session,
          goal: result.goal || null,
        }))
        notify(t('chat:chatPage.goalTokenBudgetUpdated'), 'info')
      } catch (error) {
        updateSessionState(sessionId, { error: chatErrorMessage(error) })
      }
    },
    [notify, t, updateSessionState, updateSessionSummary],
  )

  // 手动压缩上下文：流式或已在压缩时忽略；先本地置“运行中”，
  // 成功后回写压缩结果与用量，失败时同步实时状态恢复。
  const compactSession = useCallback(
    async (sessionId: string) => {
      const current = sessionStatesRef.current[sessionId]
      if (!sessionId || current?.streaming || current?.compaction?.active) return
      updateSessionState(sessionId, {
        compaction: {
          ...(current?.compaction || {}),
          active: true,
          status: 'running',
          reason: 'manual',
        },
        error: '',
      })
      try {
        const result = await chatApi.compactSession(sessionId)
        updateSessionState(sessionId, {
          compaction: result.compaction || null,
          contextUsage: result.contextUsage || null,
        })
        // 压缩期间排进来的消息会在服务端接着开一轮；立刻读 /live，运行中就交给轮询。
        void syncLiveSession(sessionId)
        notify(t('chat:chatPage.contextCompacted'))
      } catch (error) {
        await syncLiveSession(sessionId).catch(() => {})
        updateSessionState(sessionId, { error: chatErrorMessage(error) })
      }
    },
    [notify, sessionStatesRef, syncLiveSession, t, updateSessionState],
  )

  // 更新全局压缩阈值：调运行时偏好并批量回写所有会话的压缩预算。
  const setCompactionThreshold = useCallback(
    async (input: CompactionPreferenceInput | number) => {
      const preference = await chatApi.updateCompactionPreference(
        typeof input === 'number' ? { thresholdPercent: input } : input,
      )
      const states = Object.fromEntries(
        Object.entries(sessionStatesRef.current).map(([sessionId, state]) => {
          const contextWindow = Number(state.contextUsage?.contextWindow) || 0
          if (!contextWindow) return [sessionId, state]
          const compactAtTokens = compactionTriggerTokens({
            mode: preference.mode,
            percent: preference.percent,
            tokens: preference.tokens,
            contextWindow,
            summaryReserveTokens: preference.summaryReserveTokens,
          })
          return [
            sessionId,
            {
              ...state,
              contextUsage: {
                ...state.contextUsage,
                compactAtPercent: (compactAtTokens / contextWindow) * 100,
                compactAtTokens,
              },
            },
          ]
        }),
      )
      replaceSessionStates(states)
      return preference
    },
    [replaceSessionStates, sessionStatesRef],
  )

  // 应用思考强度状态：模型不匹配时忽略（响应来自已切换的模型），
  // 兼容新旧字段名并同步摘要。
  const applyThinkingState = useCallback(
    (sessionId: string, payload: Record<string, unknown> = {}) => {
      const responseModel = String(payload.model || '')
      const currentModel = String(sessionStatesRef.current[sessionId]?.model || '')
      if (responseModel && currentModel && responseModel !== currentModel) return

      const availableThinkingLevels = Array.isArray(payload.availableThinkingLevels)
        ? payload.availableThinkingLevels.map((level) => String(level))
        : Array.isArray(payload.availableLevels)
          ? payload.availableLevels.map((level) => String(level))
          : []
      const thinkingLevel = String(payload.thinkingLevel || '')
      updateSessionState(sessionId, {
        thinkingLevel: thinkingLevel || undefined,
        availableThinkingLevels,
        thinkingStatus: String(payload.thinkingStatus || payload.status || ''),
        thinkingMessage: String(payload.thinkingMessage || payload.message || ''),
        switchingThinking: false,
      })
      if (thinkingLevel) {
        updateSessionSummary(sessionId, (session) => ({ ...session, thinkingLevel }))
      }
    },
    [sessionStatesRef, updateSessionState, updateSessionSummary],
  )

  // 只读查询可以在生成时加载；档位仍以当前模型的后端能力为准。
  const loadSessionThinkingLevel = useCallback(
    async (sessionId: string) => {
      if (!sessionId) return
      const revision = sessionStatesRef.current[sessionId]?.runtimeSelectionRevision
      const current = sessionStatesRef.current[sessionId]
      if (current?.switchingModel || current?.switchingThinking) return
      try {
        const state = await chatApi.getThinkingLevel(sessionId)
        if (sessionStatesRef.current[sessionId]?.runtimeSelectionRevision !== revision) return
        applyThinkingState(sessionId, state)
      } catch {
        if (sessionStatesRef.current[sessionId]?.runtimeSelectionRevision !== revision) return
        updateSessionState(sessionId, {
          thinkingStatus: 'error',
          thinkingMessage: t('chat:focusSession.thinkingLevelsLoadFailed'),
        })
      }
    },
    [applyThinkingState, sessionStatesRef, t, updateSessionState],
  )

  // 生成时只记录预选，避免改动正在运行的模型；空闲时乐观更新，
  // 成功后回写并提示是否压缩上下文，失败时回滚模型。
  const switchSessionModel = useCallback(
    async (sessionId: string, nextModel: string) => {
      const selected = availableModels.find((item) => item.key === nextModel)
      if (!sessionId || !selected) return
      const current = sessionStatesRef.current[sessionId]
      if (current?.switchingModel || current?.switchingThinking) return
      if (current?.streaming || current?.pendingRuntimeSelection) {
        sessionRuntimeSelections.select(
          sessionId,
          selected.key === current.model ? undefined : { model: selected },
        )
        return
      }
      markRuntimeSelectionChanged(sessionId)
      const previousModel = current?.model || ''
      const shouldOfferCompaction =
        Boolean(current?.messages?.length) && !current?.compaction?.active
      // Optimistic update so the controlled select does not snap back while the request is in flight.
      updateSessionState(sessionId, {
        switchingModel: true,
        model: selected.key,
        error: '',
      })
      updateSessionSummary(sessionId, (session) => ({ ...session, model: selected.key }))
      try {
        const updated = await chatApi.updateModel(sessionId, selected.provider, selected.modelId)
        markRuntimeSelectionChanged(sessionId)
        updateSessionState(sessionId, {
          model: updated.model || selected.key,
          contextUsage: updated.contextUsage ?? null,
          switchingModel: false,
        })
        updateSessionSummary(sessionId, (session) => ({
          ...session,
          model: updated.model || selected.key,
        }))
        applyThinkingState(sessionId, updated)
        notify(t('chat:chatPage.switchedToModel', { model: selected.label }))
        if (shouldOfferCompaction) {
          const confirmed = await requestConfirm({
            title: t('chat:chatPage.compactAfterModelSwitch'),
            message: t('chat:chatPage.compactAfterModelSwitchDescription'),
            confirmLabel: t('chat:chatPage.compactNow'),
            tone: 'primary',
          })
          if (confirmed) await compactSession(sessionId)
        }
      } catch (error) {
        markRuntimeSelectionChanged(sessionId)
        updateSessionState(sessionId, {
          switchingModel: false,
          model: previousModel || undefined,
          error: chatErrorMessage(error),
        })
        if (previousModel) {
          updateSessionSummary(sessionId, (session) => ({ ...session, model: previousModel }))
        }
      }
    },
    [
      applyThinkingState,
      availableModels,
      compactSession,
      markRuntimeSelectionChanged,
      notify,
      requestConfirm,
      sessionStatesRef,
      t,
      updateSessionState,
      updateSessionSummary,
    ],
  )

  // 切换思考强度：乐观更新 → PUT → 应用响应状态，失败回滚。
  const switchSessionThinkingLevel = useCallback(
    async (sessionId: string, nextLevel: string) => {
      const level = String(nextLevel || '').trim()
      if (!sessionId || !level) return
      const previous = sessionStatesRef.current[sessionId] || {}
      if (previous.switchingModel || previous.switchingThinking) return
      if (previous.streaming || previous.pendingRuntimeSelection) {
        // 切换目标模型后尚不知道它的档位，不能把旧模型的等级冒充成新模型能力。
        if (previous.pendingRuntimeSelection?.model) return
        sessionRuntimeSelections.select(
          sessionId,
          level === previous.thinkingLevel ? undefined : { thinkingLevel: level },
        )
        return
      }
      markRuntimeSelectionChanged(sessionId)
      const previousLevel = String(previous.thinkingLevel || '')
      updateSessionState(sessionId, {
        switchingThinking: true,
        thinkingLevel: level,
        error: '',
      })
      updateSessionSummary(sessionId, (session) => ({ ...session, thinkingLevel: level }))
      try {
        const updated = await chatApi.setThinkingLevel(sessionId, level)
        markRuntimeSelectionChanged(sessionId)
        applyThinkingState(sessionId, updated)
        notify(
          t('chat:chatPage.switchedToThinkingLevel', {
            level: String(updated.thinkingLevel || level),
          }),
        )
      } catch (error) {
        markRuntimeSelectionChanged(sessionId)
        updateSessionState(sessionId, {
          switchingThinking: false,
          thinkingLevel: previousLevel || undefined,
          error: chatErrorMessage(error),
        })
        if (previousLevel) {
          updateSessionSummary(sessionId, (session) => ({
            ...session,
            thinkingLevel: previousLevel,
          }))
        }
      }
    },
    [
      applyThinkingState,
      markRuntimeSelectionChanged,
      notify,
      sessionStatesRef,
      t,
      updateSessionState,
      updateSessionSummary,
    ],
  )

  // 命令队列独立于路由；离开聊天页仍会应用，重新进入时消费未送达的结果。
  useEffect(
    () =>
      sessionRuntimeSelections.subscribe((id, entry) => {
        if (!entry) {
          updateSessionState(id, { pendingRuntimeSelection: undefined })
          return
        }
        const { selection, status } = entry
        if (status === 'pending' || status === 'applying') {
          markRuntimeSelectionChanged(id)
          updateSessionState(id, {
            pendingRuntimeSelection: {
              model: selection.model?.key,
              thinkingLevel: selection.thinkingLevel,
            },
            switchingModel: status === 'applying' && Boolean(selection.model),
            switchingThinking: status === 'applying' && Boolean(selection.thinkingLevel),
            error: '',
          })
          return
        }
        markRuntimeSelectionChanged(id)
        updateSessionState(id, {
          pendingRuntimeSelection: undefined,
          switchingModel: false,
          switchingThinking: false,
          ...(entry.error ? { error: chatErrorMessage(entry.error) } : {}),
        })
        if (status === 'error') return
        const result = entry.result || {}
        if (selection.model) {
          const model = String(result.model || selection.model.key)
          updateSessionState(id, { model, contextUsage: result.contextUsage ?? null })
          updateSessionSummary(id, (session) => ({ ...session, model }))
        }
        applyThinkingState(id, result)
        notify(
          selection.model
            ? t('chat:chatPage.switchedToModel', { model: selection.model.label })
            : t('chat:chatPage.switchedToThinkingLevel', {
                level: String(result.thinkingLevel || selection.thinkingLevel),
              }),
        )
      }),
    [
      applyThinkingState,
      markRuntimeSelectionChanged,
      notify,
      t,
      updateSessionState,
      updateSessionSummary,
    ],
  )

  // 切换执行模式：切到 full-access 前强制二次确认；
  // 成功后同步状态与摘要并返回是否生效。
  const switchSessionExecutionMode = useCallback(
    async (sessionId: string, executionMode: string) => {
      if (!sessionId) return false
      updateSessionState(sessionId, { switchingPermission: true, error: '' })
      try {
        if (executionMode === 'full-access') {
          const confirmed = await requestConfirm({
            title: t('chat:chatPage.enableFullAccess'),
            message: t(
              'chat:chatPage.fullAccessAllowsTheAgentToUseFilesAndNetworkServicesOutsideTheWorkspaceAndShellCommandsWillNoLon',
            ),
            confirmLabel: t('chat:chatPage.enableFullAccess'),
          })
          if (!confirmed) {
            updateSessionState(sessionId, { switchingPermission: false })
            return false
          }
        }
        const updated = await chatApi.updateExecutionMode(sessionId, executionMode)
        updateSessionState(sessionId, {
          executionMode: updated.executionMode,
          permissionMode: updated.permissionMode,
          switchingPermission: false,
        })
        updateSessionSummary(sessionId, (session) => ({
          ...session,
          executionMode: updated.executionMode,
          permissionMode: updated.permissionMode,
        }))
        notify(
          t('chat:chatPage.executionModeChangedToMode', {
            mode:
              updated.executionMode === 'approval-required'
                ? t('chat:chatPage.approvalRequired')
                : updated.executionMode === 'workspace-write'
                  ? t('chat:focusSession.workspaceWrite')
                  : t('chat:chatPage.fullAccess'),
          }),
        )
        return true
      } catch (error) {
        updateSessionState(sessionId, {
          switchingPermission: false,
          error: chatErrorMessage(error),
        })
        return false
      }
    },
    [notify, requestConfirm, t, updateSessionState, updateSessionSummary],
  )

  // 切换 Composer 运行模式（plan/goal/team）：持久化到会话元数据，刷新后保留。
  const switchSessionRunMode = useCallback(
    async (sessionId: string, runMode: string) => {
      if (!sessionId) return false
      try {
        const updated = await chatApi.updateRunMode(sessionId, runMode)
        const nextRunMode = String(updated.runMode || runMode)
        updateSessionState(sessionId, { runMode: nextRunMode })
        updateSessionSummary(sessionId, (session) => ({
          ...session,
          runMode: nextRunMode,
        }))
        return true
      } catch (error) {
        updateSessionState(sessionId, { error: chatErrorMessage(error) })
        return false
      }
    },
    [updateSessionState, updateSessionSummary],
  )

  // 审批卡片等 POST 成功后再移除；断网时仍保留重试入口。
  // SSE 可以先行移除已解决的审批，错误恢复则强制用服务端快照接管。
  const resolveToolApproval = useCallback(
    async (sessionId: string, approvalId: string, approved: boolean) => {
      updateSessionState(sessionId, { error: '' })
      try {
        const resolution = await chatApi.resolveApproval(sessionId, approvalId, approved)
        updateSessionState(sessionId, (current) => ({
          ...current,
          approvals: (current.approvals || []).filter((item) => item.id !== approvalId),
        }))
        if (resolution.alreadyResolved) void syncLiveSession(sessionId, { force: true })
      } catch (error) {
        await syncLiveSession(sessionId, { force: true })
        if (error instanceof ApiError && error.status === 404) {
          notify(t('chat:chatPage.approvalStatusUpdated'), 'info')
          return
        }
        updateSessionState(sessionId, { error: chatErrorMessage(error) })
        throw error
      }
    },
    [notify, syncLiveSession, t, updateSessionState],
  )

  // 回答代理的提问（ask_user）：POST 成功后移除本地问题。问题已在别处回答（409）或已经不在（404：运行停了、
  // Runtime 重启过）时也移除并提示，否则卡片会一直留着、怎么点都失败（旧 Runtime 的 /live 不带空的 questions）。
  // 其他失败用服务端快照接管，再抛给问题卡提示，答案留在卡片里。
  const answerQuestion = useCallback(
    async (
      sessionId: string,
      questionId: string,
      body: { answers: { selected: string[]; other?: string }[] } | { skip: true },
    ) => {
      const removeQuestion = () =>
        updateSessionState(sessionId, (current) => ({
          ...current,
          questions: (current.questions || []).filter(
            (item) => (item.id ?? item.questionId) !== questionId,
          ),
        }))
      try {
        await chatApi.answerQuestion(sessionId, questionId, body)
        removeQuestion()
        // bot_ask 等非阻塞提问回答后由 Runtime 异步开启新一轮：不传 force，避免打断 ask_user 的本地 SSE 流；
        // 若首次同步时尚未进入运行态，短延迟后再补同步一次，让新一轮流式回复及时接管界面。
        void syncLiveSession(sessionId).catch(() => undefined)
        if (!sessionStatesRef.current[sessionId]?.streaming) {
          const timer = globalThis.setTimeout(() => {
            questionFollowupTimersRef.current.delete(timer)
            if (!sessionStatesRef.current[sessionId]?.streaming) {
              void syncLiveSession(sessionId).catch(() => undefined)
            }
          }, 350)
          questionFollowupTimersRef.current.add(timer)
        }
      } catch (error) {
        await syncLiveSession(sessionId, { force: true }).catch(() => undefined)
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
          removeQuestion()
          notify(t('board:question.closed'), 'info')
          return
        }
        throw error
      }
    },
    [notify, sessionStatesRef, syncLiveSession, t, updateSessionState],
  )

  // 同一文件夹里别的会话留的言：“现在处理”在后台开一轮交给这个会话，随后转入实时同步；
  // “忽略”直接清掉。失败时用服务端快照接管（留言可能已被别处处理）。
  const deliverSessionMessages = useCallback(
    async (sessionId: string) => {
      try {
        await chatApi.deliverSessionMessages(sessionId)
      } catch (error) {
        notify(chatErrorMessage(error), 'error')
      }
      await syncLiveSession(sessionId, { force: true })
    },
    [notify, syncLiveSession],
  )

  const dismissSessionMessages = useCallback(
    async (sessionId: string) => {
      try {
        await chatApi.dismissSessionMessages(sessionId)
        updateSessionState(sessionId, (current) => ({
          ...current,
          workspace: current.workspace?.neighbours.length
            ? { ...current.workspace, messages: [] }
            : null,
        }))
      } catch (error) {
        notify(chatErrorMessage(error), 'error')
        await syncLiveSession(sessionId, { force: true })
      }
    },
    [notify, syncLiveSession, updateSessionState],
  )

  // 切换会话工作目录（流式中忽略），成功后同步摘要。
  const switchSessionCwd = useCallback(
    async (session: SessionSummary, cwd: string) => {
      if (!session?.id || sessionStatesRef.current[session.id]?.streaming) return
      updateSessionState(session.id, { switchingCwd: true, error: '' })
      try {
        const updated = await chatApi.updateCwd(session.id, cwd)
        updateSessionState(session.id, { cwd: updated.cwd, switchingCwd: false })
        updateSessionSummary(session.id, (current) => ({ ...current, cwd: updated.cwd }))
        setWorkspaceSession(null)
        notify(
          t('chat:chatPage.workingDirectoryChangedToWorkspace', {
            workspace: workspaceName(updated.cwd, language),
          }),
        )
      } catch (error) {
        updateSessionState(session.id, {
          switchingCwd: false,
          error: chatErrorMessage(error),
        })
        throw error
      }
    },
    [language, notify, sessionStatesRef, t, updateSessionState, updateSessionSummary],
  )

  const selectSessionWorkspace = useCallback(
    async (session: SessionSummary) => {
      if (!session?.id) return
      if (sessionStatesRef.current[session.id]?.streaming) {
        notify(t('chat:chatPage.stopTheActiveRunBeforeChangingTheWorkspace'), 'info')
        return
      }
      try {
        const result = await pickSystemDirectory(
          session.cwd,
          t('common:workspacePicker.setWorkingDirectory'),
        )
        if (result.status === 'picked') await switchSessionCwd(session, result.path)
        else if (result.status === 'unavailable') setWorkspaceSession(session)
      } catch (error) {
        updateSessionState(session.id, {
          switchingCwd: false,
          error: chatErrorMessage(error),
        })
      }
    },
    [notify, sessionStatesRef, switchSessionCwd, t, updateSessionState],
  )

  const renameSession = useCallback(
    async (session: SessionSummary) => {
      if (!session?.id) return
      if (sessionStatesRef.current[session.id]?.streaming) {
        notify(t('chat:chatPage.stopTheActiveRunBeforeRenamingTheChat'), 'info')
        return
      }
      const name = await requestText({
        title: t('chat:chatPage.renameChat'),
        inputLabel: t('chat:chatPage.chatTitle'),
        value: session.name,
        confirmLabel: t('chat:chatPage.save'),
      })
      if (name === null || name === session.name) return
      try {
        const updated = await chatApi.renameSession(session.id, name)
        updateSessionSummary(session.id, (current) => ({ ...current, name: updated.name }))
        announceSessionsUpdated({ id: session.id, name: updated.name })
        notify(t('chat:chatPage.chatTitleUpdated'))
      } catch (error) {
        setGlobalError(chatErrorMessage(error))
      }
    },
    [notify, requestText, sessionStatesRef, setGlobalError, t, updateSessionSummary],
  )

  return {
    workspaceSession,
    setWorkspaceSession,
    switchSessionCwd,
    selectSessionWorkspace,
    renameSession,
    pauseGoal,
    setGoalBudget,
    compactSession,
    setCompactionThreshold,
    loadSessionThinkingLevel,
    switchSessionModel,
    switchSessionThinkingLevel,
    switchSessionExecutionMode,
    switchSessionRunMode,
    resolveToolApproval,
    answerQuestion,
    deliverSessionMessages,
    dismissSessionMessages,
  }
}
