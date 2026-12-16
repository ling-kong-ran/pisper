// 会话运行时路由：健康检查、诊断、用量、会话 CRUD、会话运行（SSE 流式）、
// 消息/历史/树/标签、权限审批、模型/工作目录切换等核心 API。
import { projectStoredTeam } from '../../services/team-workflow.mjs'
import { SessionOrganizationInputError } from '../../services/chat-session-organization.mjs'
import { SideChatError } from '../../services/side-chat-service.mjs'
import { QuestionInputError, isQuestionId } from '../../services/session-question-service.mjs'
import { SessionQueueError } from '../../services/session-start-queue.mjs'
import { errorPayload, pisperError } from '../../../shared/errors.mjs'
import { errorBody } from '../response.mjs'

// 排队接口的统一错误出口：校验与状态错误带稳定 code，其余照常抛给通用错误处理。
async function handleQueue(json, action) {
  try {
    json(200, await action())
  } catch (error) {
    if (!(error instanceof SessionQueueError)) throw error
    json(error.status, { error: error.message, code: error.code, ...errorPayload(error) })
  }
}
import { BoardViewQueryError } from '../../services/session-board-view.mjs'
import { parseBoardViewQuery } from './board.mjs'
import { respondError } from './bots.mjs'

// 子代理过程推送：多久比一次有没有变化；每次只重发最后这么多条（前面的已经定了，不会再变）。
const AGENT_TRANSCRIPT_TICK_MS = 250
const AGENT_TRANSCRIPT_TAIL = 2

// 一帧推送：第一帧和形状变了（条数变少、省略数变了）时发完整的 messages，
// 其余只发 from 之后的几条，界面用前面已有的接上。
export function transcriptFrame(previous, transcript) {
  const { messages, ...meta } = transcript
  if (
    !previous?.available ||
    !transcript.available ||
    previous.omitted !== transcript.omitted ||
    messages.length < previous.messages.length
  )
    return transcript
  const from = Math.max(0, previous.messages.length - AGENT_TRANSCRIPT_TAIL)
  return { ...meta, from, tail: messages.slice(from) }
}

function isMobileAppRequest(runtime, req) {
  const mobileProfile = String(runtime.capabilities?.profile || '').startsWith('mobile-')
  return (
    mobileProfile || Boolean(req.pisperDevice && req.headers['x-pisper-client'] === 'mobile-app')
  )
}

async function speechTermsForSession(runtime, services, sessionId) {
  if (!services.speechTerms) return []
  // 只接受会话标识，由 Runtime 解析目录；客户端不能提交任意文件系统路径。
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  const cwd =
    id && typeof runtime.sessionWorkspaceCwd === 'function'
      ? await runtime.sessionWorkspaceCwd(id)
      : ''
  return services.speechTerms.termsForWorkspace(cwd)
}

const routes = [
  {
    method: 'GET',
    path: '/api/speech/terms',
    async handler({ runtime, services, url, json }) {
      json(200, {
        terms: await speechTermsForSession(runtime, services, url.searchParams.get('sessionId')),
      })
    },
  },
  {
    method: 'GET',
    path: '/api/health',
    handler({ runtime, services, json }) {
      json(200, {
        ok: true,
        engine: '@earendil-works/pi-coding-agent',
        version: services.engineVersion,
        // 客户端版本握手：同大版本内服务端承诺前向兼容。
        apiVersion: 1,
        minClientVersion: 1,
        capabilities: runtime.capabilities,
      })
    },
  },
  {
    method: 'GET',
    path: '/api/runtime/capabilities',
    handler({ runtime, json }) {
      json(200, runtime.capabilities)
    },
  },
  {
    method: 'POST',
    path: '/api/speech/transcribe',
    async handler({ runtime, req, services, bodyBuffer, json }) {
      const sampleRate = Number(req.headers['x-pisper-sample-rate'])
      if (sampleRate !== 16000)
        throw pisperError('invalid', 'speech', 'sample rate must be 16000 Hz')
      if (!services.speech) throw pisperError('unavailable', 'speech')
      const bytes = await bodyBuffer(32_000_000)
      if (!bytes.length || bytes.byteLength % 4 !== 0)
        throw pisperError('invalid', 'speech', 'invalid PCM data')
      const samples = new Float32Array(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      )
      const terms = await speechTermsForSession(
        runtime,
        services,
        req.headers['x-pisper-chat-session'],
      )
      const text = await services.speech.transcribe(samples, { terms })
      json(200, { text })
    },
  },
  {
    method: 'POST',
    path: '/api/speech/stream/start',
    async handler({ runtime, req, services, json }) {
      if (!services.speech) throw pisperError('unavailable', 'speech')
      services.speech.sweepExpiredSessions()
      const terms = await speechTermsForSession(
        runtime,
        services,
        req.headers['x-pisper-chat-session'],
      )
      json(200, await services.speech.startSession({ terms }))
    },
  },
  {
    method: 'POST',
    path: '/api/speech/stream/chunk',
    async handler({ req, services, bodyBuffer, json }) {
      if (!services.speech) throw pisperError('unavailable', 'speech')
      const sampleRate = Number(req.headers['x-pisper-sample-rate'])
      if (sampleRate !== 16000)
        throw pisperError('invalid', 'speech', 'sample rate must be 16000 Hz')
      const bytes = await bodyBuffer(32_000_000)
      if (!bytes.length || bytes.byteLength % 4 !== 0)
        throw pisperError('invalid', 'speech', 'invalid PCM data')
      const samples = new Float32Array(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      )
      json(200, await services.speech.acceptChunk(req.headers['x-pisper-speech-session'], samples))
    },
  },
  {
    method: 'POST',
    path: '/api/speech/stream/finish',
    async handler({ req, services, json }) {
      if (!services.speech) throw pisperError('unavailable', 'speech')
      json(200, await services.speech.finishSession(req.headers['x-pisper-speech-session']))
    },
  },
  {
    method: 'POST',
    path: '/api/speech/stream/cancel',
    async handler({ req, services, json }) {
      if (!services.speech) throw pisperError('unavailable', 'speech')
      json(200, await services.speech.cancelSession(req.headers['x-pisper-speech-session']))
    },
  },
  {
    method: 'GET',
    path: '/api/client-info',
    handler({ runtime, req, json }) {
      // 远程模式还要求有效配对设备，避免普通 Desktop Web 请求伪造移动操作通道。
      json(200, { client: isMobileAppRequest(runtime, req) ? 'mobile-app' : 'web' })
    },
  },
  {
    method: 'GET',
    path: '/api/runtime/diagnostics',
    handler({ runtime, json }) {
      json(200, runtime.getRuntimeDiagnostics())
    },
  },
  {
    method: 'GET',
    path: '/api/usage/today',
    async handler({ runtime, json }) {
      json(200, await runtime.getTodayUsage())
    },
  },
  {
    method: 'GET',
    path: '/api/sessions',
    async handler({ runtime, url, json }) {
      // 默认列表的形状与行为保持不变（包括忽略 ?limit）；只有显式 view=board 才走看板视图。
      if (
        url?.searchParams.get('view') !== 'board' ||
        typeof runtime.listBoardSessions !== 'function'
      ) {
        json(200, { sessions: await runtime.listSessions() })
        return
      }
      try {
        json(200, await runtime.listBoardSessions(parseBoardViewQuery(url.searchParams)))
      } catch (error) {
        if (!(error instanceof BoardViewQueryError)) throw error
        json(error.statusCode, { error: error.message, code: error.code, ...errorPayload(error) })
      }
    },
  },
  {
    method: 'GET',
    path: '/api/session-labels',
    async handler({ runtime, url, json }) {
      json(200, {
        labels: await runtime.searchSessionTreeLabels(url.searchParams.get('query'), {
          limit: url.searchParams.get('limit'),
        }),
      })
    },
  },
  {
    method: 'POST',
    path: '/api/sessions',
    async handler({ runtime, body, json }) {
      const input = await body()
      // projectless 只接受字面量 true：不选项目时 Runtime 自建空目录，忽略 cwd。
      // machine 把会话放到远程机器上；连不上、目录不存在这些错误带 code，界面据此给出下一步。
      const machine =
        input?.machine &&
        typeof input.machine === 'object' &&
        runtime.capabilities?.features?.remoteMachines
          ? {
              id: String(input.machine.id || ''),
              cwd: String(input.machine.cwd ?? '').slice(0, 4096),
            }
          : null
      try {
        json(
          201,
          await runtime.createSession(input.name, input.cwd, {
            projectless: input?.projectless === true,
            machine,
          }),
        )
      } catch (error) {
        if (!machine) throw error
        respondError(json, error)
      }
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/side-chat',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSideChat(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/side-chat',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSideChat(params.sessionId, { create: true }))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/derive',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      json(
        201,
        await runtime.deriveSession(
          params.sessionId,
          String(input.boundaryEntryId || ''),
          String(input.name || ''),
        ),
      )
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/tree',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionTree(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/tree/navigate',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      if (typeof input.targetEntryId !== 'string' || !input.targetEntryId.trim()) {
        throw pisperError('invalid', 'input', 'targetEntryId is required')
      }
      if (input.summarize != null && typeof input.summarize !== 'boolean') {
        throw pisperError('invalid', 'input', 'summarize must be a boolean')
      }
      if (input.includeTree != null && typeof input.includeTree !== 'boolean') {
        throw pisperError('invalid', 'input', 'includeTree must be a boolean')
      }
      json(
        200,
        await runtime.navigateSessionTree(params.sessionId, input.targetEntryId, {
          summarize: Boolean(input.summarize),
          ...(input.includeTree === false ? { includeTree: false } : {}),
        }),
      )
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/tree/:entryId/file-rewind',
    async handler({ runtime, params, json }) {
      json(200, await runtime.previewFileRewind(params.sessionId, params.entryId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/tree/:entryId/file-rewind',
    async handler({ runtime, params, json }) {
      json(200, await runtime.rewindFiles(params.sessionId, params.entryId))
    },
  },
  // 同一文件夹里别的会话留的言：会话页的“现在处理”在后台开一轮交给它，“忽略”直接清掉。
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/session-messages/deliver',
    async handler({ runtime, params, json }) {
      json(200, await runtime.deliverSessionMessages(params.sessionId))
    },
  },
  {
    method: 'DELETE',
    path: '/api/sessions/:sessionId/session-messages',
    async handler({ runtime, params, json }) {
      json(200, await runtime.dismissSessionMessages(params.sessionId))
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/tree/labels/:entryId',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      if (typeof input.label !== 'string')
        throw pisperError('invalid', 'input', 'label must be a string')
      json(200, await runtime.setSessionTreeLabel(params.sessionId, params.entryId, input.label))
    },
  },
  {
    method: 'GET',
    path: '/api/commands',
    async handler({ runtime, url, json }) {
      const cwd = url.searchParams.get('cwd') || ''
      if (cwd.length > 4096) throw pisperError('too_large', 'path', 'max 4096 characters')
      json(200, await runtime.getWorkspaceCommands(cwd))
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/commands',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionCommands(params.sessionId))
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/model',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      const updated = await runtime.setSessionModel(
        params.sessionId,
        String(input.provider || ''),
        String(input.model || ''),
      )
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/thinking-level',
    async handler({ runtime, params, json }) {
      const state = await runtime.getSessionThinkingState(params.sessionId)
      if (!state) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, state)
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/thinking-level',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      const updated = await runtime.setSessionThinkingLevel(
        params.sessionId,
        String(input.level || ''),
      )
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/cwd',
    async handler({ runtime, params, body, json }) {
      const updated = await runtime.setSessionCwd(params.sessionId, (await body()).cwd)
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/goal',
    handler({ runtime, params, json }) {
      const goal = runtime.getSessionGoal(params.sessionId)
      if (!goal) json(404, errorBody(pisperError('not_found', 'task', 'no goal in this session')))
      else json(200, { goal })
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/team',
    handler({ runtime, params, json }) {
      const team = runtime.getTeamProjection(params.sessionId)
      if (!team) json(404, errorBody(pisperError('not_found', 'agent', 'no team in this session')))
      else json(200, { team })
    },
  },
  {
    method: 'PATCH',
    path: '/api/sessions/:sessionId/goal',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      if (input.action === 'pause') {
        const goal = await runtime.pauseSessionGoal(params.sessionId)
        if (!goal)
          json(404, errorBody(pisperError('not_found', 'task', 'no active goal in this session')))
        else json(200, { goal })
      } else if (input.action === 'set-budget') {
        const goal = await runtime.setSessionGoalBudget(params.sessionId, input.tokenBudget)
        json(200, { goal })
      } else {
        throw pisperError('invalid', 'operation', 'action must be pause or set-budget')
      }
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/git/changes',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionGitChanges(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/git/commit',
    async handler({ runtime, params, body, json }) {
      json(200, await runtime.commitSessionGitChanges(params.sessionId, (await body()).message))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/git/push',
    async handler({ runtime, params, json }) {
      json(200, await runtime.pushSessionGitChanges(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/git/revert',
    async handler({ runtime, params, json }) {
      json(200, await runtime.revertSessionGitChanges(params.sessionId))
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/vcs/changes',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionVcsChanges(params.sessionId))
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/vcs/file-diff',
    async handler({ runtime, params, url, json }) {
      json(
        200,
        await runtime.getSessionFileDiff(params.sessionId, url.searchParams.get('path'), {
          preferSession: url.searchParams.get('prefer') === 'session',
        }),
      )
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/html-preview',
    async handler({ runtime, services, params, body, json }) {
      const input = await body()
      json(
        200,
        await services.htmlPreviews.create({
          workspace: await runtime.sessionWorkspaceCwd(params.sessionId),
          path: input?.path,
        }),
      )
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/file-changes',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionFileChanges(params.sessionId))
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/change-summary',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionChangeSummary(params.sessionId))
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/file-changes/diff',
    async handler({ runtime, params, url, json }) {
      json(
        200,
        await runtime.getSessionFileChangeDiff(params.sessionId, url.searchParams.get('path')),
      )
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/file-changes/revert',
    async handler({ runtime, params, body, json }) {
      json(
        200,
        await runtime.revertSessionFileChanges(params.sessionId, (await body())?.path || ''),
      )
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/file-changes/approve',
    async handler({ runtime, params, body, json }) {
      json(
        200,
        await runtime.approveSessionFileChanges(params.sessionId, (await body())?.path || ''),
      )
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/vcs/commit',
    async handler({ runtime, params, body, json }) {
      json(200, await runtime.commitSessionVcsChanges(params.sessionId, (await body()).message))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/vcs/push',
    async handler({ runtime, params, json }) {
      json(200, await runtime.pushSessionVcsChanges(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/vcs/revert',
    async handler({ runtime, params, json }) {
      json(200, await runtime.revertSessionVcsChanges(params.sessionId))
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/context-breakdown',
    async handler({ runtime, params, json }) {
      const breakdown = await runtime.getSessionContextBreakdown(params.sessionId)
      if (!breakdown) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, breakdown)
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/execution-mode',
    async handler({ runtime, params, body, json }) {
      const updated = await runtime.setSessionExecutionMode(params.sessionId, (await body()).mode)
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/permission',
    async handler({ runtime, params, body, json }) {
      const updated = await runtime.setSessionPermission(params.sessionId, (await body()).mode)
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'PUT',
    path: '/api/sessions/:sessionId/run-mode',
    async handler({ runtime, params, body, json }) {
      const updated = await runtime.setSessionRunMode(params.sessionId, (await body()).mode)
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/approvals/:approvalId',
    async handler({ runtime, params, body, json }) {
      const resolution = runtime.resolveToolApproval(
        params.sessionId,
        params.approvalId,
        Boolean((await body()).approved),
      )
      if (!resolution.found) json(404, errorBody(pisperError('not_found', 'request', 'approval')))
      else json(200, resolution)
    },
  },
  {
    // 导出 Markdown：GET …/export?format=markdown&lang=zh-CN|en-US，以附件下载。
    method: 'GET',
    path: '/api/sessions/:sessionId/export',
    async handler({ runtime, params, url, res, json }) {
      const format = url.searchParams.get('format') || 'markdown'
      if (format !== 'markdown') {
        json(400, {
          error: 'Only Markdown export is supported.',
          code: 'export_format_unsupported',
        })
        return
      }
      const locale = url.searchParams.get('lang') === 'en-US' ? 'en-US' : 'zh-CN'
      const exported = await runtime.exportSessionMarkdown(params.sessionId, { locale })
      if (!exported) {
        json(404, { error: 'Session not found.', code: 'session_not_found' })
        return
      }
      const body = Buffer.from(exported.markdown.toWellFormed(), 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`,
        'Cache-Control': 'no-store',
      })
      res.end(body)
    },
  },
  {
    // 排在 X 之后启动（规格 8.4 sessionQueue）：{startAfter, message, runMode?}。
    // 前置会话已经结束时直接启动，返回 {queued: false, started: true}。
    method: 'POST',
    path: '/api/sessions/:sessionId/queue',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      void runtime.recordSessionActivity?.(params.sessionId)
      await handleQueue(json, () => runtime.enqueueSessionStart(params.sessionId, input))
    },
  },
  {
    // 立即开始：跳过等待。
    method: 'POST',
    path: '/api/sessions/:sessionId/queue/start',
    async handler({ runtime, params, json }) {
      await handleQueue(json, () => runtime.startQueuedSession(params.sessionId))
    },
  },
  {
    // 取消排队：会话留下，返回原消息供客户端放回草稿。
    method: 'DELETE',
    path: '/api/sessions/:sessionId/queue',
    async handler({ runtime, params, json }) {
      await handleQueue(json, () => runtime.cancelQueuedSession(params.sessionId))
    },
  },
  {
    // 回答或跳过 ask_user 的问题（规格 8.4）：{answers: [{selected: [label…], other?}]} 或 {skip: true}。
    // 输入按 unknown 校验、限长；重复回答返回结构化冲突，客户端据此刷新而不是重试。
    method: 'POST',
    path: '/api/sessions/:sessionId/questions/:questionId',
    async handler({ runtime, params, body, json }) {
      if (!isQuestionId(params.questionId)) {
        json(404, { error: 'Question not found.', code: 'question_not_found' })
        return
      }
      let resolution
      try {
        resolution = runtime.answerSessionQuestion(
          params.sessionId,
          params.questionId,
          await body(),
        )
      } catch (error) {
        if (!(error instanceof QuestionInputError)) throw error
        json(400, { error: error.message, code: error.code, ...errorPayload(error) })
        return
      }
      if (!resolution.found) json(404, { error: 'Question not found.', code: 'question_not_found' })
      else if (resolution.alreadyResolved)
        json(409, {
          error: 'These questions were already answered.',
          code: 'question_already_resolved',
          ...resolution,
        })
      else json(200, resolution)
    },
  },
  {
    method: 'PATCH',
    path: '/api/sessions/:sessionId/organization',
    async handler({ runtime, params, body, json }) {
      let updated
      try {
        updated = await runtime.updateSessionOrganization(params.sessionId, await body())
      } catch (error) {
        if (!(error instanceof SessionOrganizationInputError)) throw error
        json(400, { error: error.message, code: error.code, ...errorPayload(error) })
        return
      }
      if (!updated) json(404, { error: 'Session not found.', code: 'session_not_found' })
      else json(200, updated)
    },
  },
  {
    method: 'PATCH',
    path: '/api/sessions/:sessionId',
    async handler({ runtime, params, body, json }) {
      const updated = await runtime.renameSession(params.sessionId, (await body()).name, {
        manual: true,
      })
      if (!updated) json(404, errorBody(pisperError('not_found', 'session')))
      else json(200, updated)
    },
  },
  {
    method: 'GET',
    path: '/api/session-trash',
    handler({ runtime, json }) {
      json(200, { sessions: runtime.sessionTrash.list() })
    },
  },
  {
    method: 'POST',
    path: '/api/session-trash',
    async handler({ runtime, body, json }) {
      json(200, { ids: await runtime.sessionTrash.move((await body())?.ids) })
    },
  },
  {
    method: 'POST',
    path: '/api/session-trash/restore',
    async handler({ runtime, body, json }) {
      json(200, { ids: await runtime.sessionTrash.restore((await body())?.ids) })
    },
  },
  {
    method: 'DELETE',
    path: '/api/sessions/:sessionId',
    async handler({ runtime, params, json }) {
      // 临时侧聊有独立的 24 小时生命周期，不属于可恢复的会话目录。
      if (runtime.sideChats?.isSideChat(params.sessionId)) {
        if (!(await runtime.deleteSession(params.sessionId)))
          throw pisperError('not_found', 'session')
      } else await runtime.sessionTrash.move([params.sessionId])
      json(200, { deleted: true, id: params.sessionId })
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/messages',
    async handler({ runtime, params, url, json }) {
      json(
        200,
        await runtime.getSessionMessagePage(params.sessionId, {
          before: url.searchParams.get('before'),
          limit: url.searchParams.get('limit'),
        }),
      )
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/live',
    async handler({ runtime, params, json }) {
      json(200, await runtime.getSessionLive(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/compact',
    async handler({ runtime, params, json }) {
      json(200, await runtime.compactSession(params.sessionId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/input',
    async handler({ runtime, params, body, json }) {
      const input = await body()
      void runtime.recordSessionActivity?.(params.sessionId)
      json(
        200,
        await runtime.queueSessionMessage(params.sessionId, {
          message: input.message,
          attachments: input.attachments,
          behavior: input.behavior,
        }),
      )
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/input/:inputId/send-now',
    async handler({ runtime, params, json }) {
      json(200, await runtime.sendQueuedSessionMessageNow(params.sessionId, params.inputId))
    },
  },
  {
    method: 'DELETE',
    path: '/api/sessions/:sessionId/input/:inputId',
    async handler({ runtime, params, json }) {
      json(200, await runtime.withdrawSessionMessage(params.sessionId, params.inputId))
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/mobile-operations/:operationId',
    async handler({ runtime, req, params, body, json }) {
      if (!isMobileAppRequest(runtime, req)) {
        json(
          403,
          errorBody(
            pisperError(
              'forbidden',
              'device',
              'only the Pisper mobile app can report device results',
            ),
          ),
        )
        return
      }
      const accepted = runtime.resolveMobileOperation(
        params.sessionId,
        params.operationId,
        await body(),
      )
      json(accepted ? 200 : 404, { accepted })
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/abort',
    async handler({ runtime, params, json }) {
      const goal = runtime.getSessionGoal(params.sessionId)
      json(200, {
        aborted: await runtime.abortSession(params.sessionId),
        goal,
        // 已完成目标的团队不随 abort 响应回灌，避免 plan 轮次中止后残留面板。
        team: projectStoredTeam(
          goal,
          runtime.getTeamProjection(params.sessionId, { compact: true }),
        ),
      })
    },
  },
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/workflow-runs',
    handler({ runtime, params, json }) {
      json(200, runtime.getSessionWorkflowRuns(params.sessionId))
    },
  },
  // 会话派出的子 agent（摘要）与 Bot 之间的来往：Bot 的对话把它们作为时间线里的事件显示，在跑的随状态刷新。
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/agents',
    handler({ runtime, params, json }) {
      json(200, {
        agents: runtime.listSessionAgents(params.sessionId),
        links: runtime.listSessionLinks(params.sessionId),
      })
    },
  },
  // 存档的大块工具输出（工具行的“查看完整输出”）：默认 JSON，界面显示最多 1MB；download=1 时整份作为文本附件。
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/tool-outputs/:outputId',
    async handler({ runtime, params, url, res, json }) {
      if (url.searchParams.get('download') !== '1') {
        json(
          200,
          await runtime.getSavedToolOutput(params.sessionId, params.outputId, {
            maxBytes: 1024 * 1024,
          }),
        )
        return
      }
      const saved = await runtime.getSavedToolOutput(params.sessionId, params.outputId)
      const body = Buffer.from(saved.text.toWellFormed(), 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename="${saved.id}.txt"`,
        'Cache-Control': 'no-store',
      })
      res.end(body)
    },
  },
  // 只读查看会话派出的某个子 agent 的过程（检查器的“子代理”标签，运行中按需轮询）。
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/agents/:agentId/transcript',
    handler({ runtime, params, json }) {
      const transcript = runtime.getSessionAgentTranscript(params.sessionId, params.agentId)
      if (!transcript) json(404, { error: 'Agent not found.', code: 'agent_not_found' })
      else json(200, transcript)
    },
  },
  // 子代理过程的推送：先发一份完整的，之后有变化才发（多数时候只发最后几条），子代理结束后发 done 收尾。
  // 运行中正在输出的文字也在里面，界面跟着子代理一起动，不用轮询。
  {
    method: 'GET',
    path: '/api/sessions/:sessionId/agents/:agentId/transcript/events',
    async handler({ runtime, res, params, json, startSse, sendSse }) {
      const read = () => runtime.getSessionAgentTranscript(params.sessionId, params.agentId)
      const first = read()
      if (!first) {
        json(404, { error: 'Agent not found.', code: 'agent_not_found' })
        return
      }
      startSse()
      let closed = false
      res.once('close', () => (closed = true))
      let sent = null
      let version = runtime.getSessionAgentTranscriptVersion(params.sessionId, params.agentId)
      const send = (transcript) => {
        sendSse('transcript', transcriptFrame(sent, transcript))
        sent = transcript
      }
      send(first)
      while (!closed && sent?.active) {
        await new Promise((resolve) => setTimeout(resolve, AGENT_TRANSCRIPT_TICK_MS))
        if (closed) break
        const next = runtime.getSessionAgentTranscriptVersion(params.sessionId, params.agentId)
        if (next === null) break
        if (next === version) continue
        version = next
        const transcript = read()
        if (!transcript) break
        send(transcript)
      }
      // 收尾由外层结束响应（和其它 SSE 路由一样）。
      if (!closed) sendSse('done', {})
    },
  },
  // 停掉会话派出的某个子 agent：只认这个会话自己的子 agent。
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/agents/:agentId/stop',
    handler({ runtime, params, json }) {
      const agent = runtime.stopSessionAgent(params.sessionId, params.agentId)
      if (!agent)
        json(404, { error: 'Agent not found or already finished.', code: 'agent_not_found' })
      else json(200, { agent })
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/side-question',
    async handler({ runtime, res, params, body, startSse, sendSse }) {
      const input = await body()
      // 校验失败时按普通 JSON 错误返回；进入 SSE 后客户端断开即取消上游请求。
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        const result = await runtime.askSideQuestion(params.sessionId, input?.question, {
          signal: controller.signal,
          onStart: startSse,
          onDelta: (text) => sendSse('delta', { text }),
        })
        sendSse('done', {
          text: result.text,
          toolCallIgnored: result.toolCallIgnored,
          usage: result.usage,
        })
      } finally {
        res.off('close', abort)
      }
    },
  },
  {
    method: 'POST',
    path: '/api/sessions/:sessionId/retry',
    async handler({ runtime, req, params, startSse, sendSse, startRun }) {
      // 先完成树导航与输入恢复，再开启 SSE：无可重试内容时按普通错误返回。
      const prepared = await runtime.prepareLastTurnRetry(params.sessionId)
      void runtime.recordSessionActivity?.(params.sessionId)
      startSse()
      const runId = startRun({ kind: 'chat', sessionId: params.sessionId })?.runId
      await runtime.streamPrompt({
        sessionId: params.sessionId,
        message: prepared.message,
        attachments: prepared.attachments,
        mobileClient: isMobileAppRequest(runtime, req),
        runId,
        send: sendSse,
      })
    },
  },
  {
    method: 'POST',
    path: '/api/chat',
    async handler({ runtime, req, body, json, startSse, sendSse, startRun }) {
      const input = await body()
      const message = String(input.message || '').trim()
      runtime.sideChats?.assertAvailable(input.sessionId)
      const invocation =
        input.invocation && typeof input.invocation === 'object' ? input.invocation : null
      if (!message && !invocation)
        throw pisperError('invalid', 'message', 'message or invocation is required')
      const unavailableFeature =
        invocation?.kind === 'workflow' && runtime.capabilities?.features?.workflows === false
          ? 'workflows'
          : (input.goalMode || input.teamMode) && runtime.capabilities?.features?.goals === false
            ? 'goals'
            : input.teamMode && runtime.capabilities?.features?.multiAgent === false
              ? 'multiAgent'
              : Array.isArray(input.attachments) &&
                  input.attachments.some((attachment) => attachment?.kind === 'image') &&
                  runtime.capabilities?.features?.imageProcessing === false
                ? 'imageProcessing'
                : ''
      if (unavailableFeature) {
        json(409, {
          ...errorBody(
            pisperError('unsupported', 'capability', unavailableFeature, { status: 409 }),
          ),
          capability: unavailableFeature,
        })
        return
      }
      // 发消息是一次用户操作：会话入栈到侧栏“最近”的最上面（失败只记日志，不影响这次发送）。
      void runtime.recordSessionActivity?.(input.sessionId)
      startSse()
      // 登记为可重挂的 run：首帧发出 runId，客户端断线后可按游标续传。
      const runId = startRun({ kind: 'chat', sessionId: String(input.sessionId || '') })?.runId
      if (invocation?.kind === 'workflow') {
        const result = await runtime.runWorkflow(String(invocation.resourceId || ''), {
          trigger: 'chat',
          inputs: invocation.arguments,
          sourceSessionId: String(input.sessionId || ''),
          sourceMessage: message,
        })
        if (!result) throw pisperError('not_found', 'workflow')
        sendSse('invocation_started', { invocation, run: result.run })
        sendSse('done', {
          sessionId: String(input.sessionId || ''),
          text: '',
          invocation: { ...invocation, runId: result.run.id },
        })
        return
      }
      const skillName = invocation?.kind === 'skill' ? String(invocation.resourceName || '') : ''
      const toolName = invocation?.kind === 'tool' ? String(invocation.resourceId || '') : ''
      const requestedToolNames = toolName ? [toolName] : null
      const prompt = skillName ? `/skill:${skillName}${message ? `\n${message}` : ''}` : message
      await runtime.streamPrompt({
        sessionId: input.sessionId,
        message: prompt,
        attachments: input.attachments,
        requestedToolNames: requestedToolNames || input.requestedToolNames,
        goalMode: Boolean(input.goalMode),
        teamMode: Boolean(input.teamMode),
        goalTokenBudget: input.goalTokenBudget == null ? null : Number(input.goalTokenBudget),
        mobileClient: isMobileAppRequest(runtime, req),
        // run 由 HTTP 层登记：/live 与看板卡片据此告诉其它客户端去 /api/runs/:runId/events 挂接。
        runId,
        send: sendSse,
      })
    },
  },
]

// 过期 ID 必须在启动 SSE 之前拒绝；所有既有会话端点共用此边界，避免读取与发消息行为不一致。
export const sessionRuntimeRoutes = routes.map((route) => ({
  ...route,
  async handler(context) {
    try {
      context.runtime.sideChats?.assertAvailable(context.params?.sessionId)
      return await route.handler(context)
    } catch (error) {
      if (!(error instanceof SideChatError)) throw error
      context.json(error.statusCode, {
        error: error.message,
        code: error.code,
        ...errorPayload(error),
      })
    }
  },
}))
