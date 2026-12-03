// API 处理器：注册所有路由，统一封装请求上下文（JSON/SSE/错误脱敏），
// 并把请求分发给对应的路由处理器。
import { redactSecretText } from '../security/secret-redaction.mjs'
import {
  bodyBuffer,
  bodyJson,
  json as sendJson,
  serializeSsePayload,
  sseSendGuarded,
  startSseHeartbeat,
} from './response.mjs'
import { createRouteRegistry } from './route-registry.mjs'
import { configSettingsRoutes } from './routes/config-settings.mjs'
import { boardRoutes } from './routes/board.mjs'
import { botRoutes } from './routes/bots.mjs'
import { roomRoutes } from './routes/rooms.mjs'
import { executorRoutes } from './routes/executors.mjs'
import { machineRoutes } from './routes/machines.mjs'
import { customUiRoutes } from './routes/custom-ui.mjs'
import { desktopRoutes } from './routes/desktop.mjs'
import { integrationRoutes } from './routes/integrations.mjs'
import { memoryAssetRoutes } from './routes/memory-assets.mjs'
import { mcpHostRoutes } from './routes/mcp-host.mjs'
import { directoryPickerRoutes } from './routes/directory-picker.mjs'
import { workspaceFolderRoutes } from './routes/workspace-folders.mjs'
import { NativeDirectoryPicker } from '../services/native-directory-picker.mjs'
import { remoteRoutes } from './routes/remote.mjs'
import { runRoutes } from './routes/runs.mjs'
import { sessionRuntimeRoutes } from './routes/sessions-runtime.mjs'
import { speechRoutes } from './routes/speech.mjs'
import { spriteEngineRoutes } from './routes/workflow-image-engines.mjs'
import { gameAssetRoutes } from './routes/game-assets.mjs'
import { workflowMediaRoutes } from './routes/workflow-media.mjs'
import { WorkflowInputError } from '../../shared/workflow-inputs.mjs'
import { errorPayload, pisperError } from '../../shared/errors.mjs'
import { workflowScheduleRoutes } from './routes/workflows-schedules.mjs'
import { RunRegistry } from '../services/run-registry.mjs'

const registry = createRouteRegistry([
  ...sessionRuntimeRoutes,
  ...speechRoutes,
  ...spriteEngineRoutes,
  ...workflowMediaRoutes,
  ...gameAssetRoutes,
  ...configSettingsRoutes,
  ...workflowScheduleRoutes,
  ...memoryAssetRoutes,
  ...remoteRoutes,
  ...runRoutes,
  ...integrationRoutes,
  ...mcpHostRoutes,
  ...directoryPickerRoutes,
  ...workspaceFolderRoutes,
  ...desktopRoutes,
  ...customUiRoutes,
  ...boardRoutes,
  ...botRoutes,
  ...roomRoutes,
  ...executorRoutes,
  ...machineRoutes,
])

// 错误信息对外统一脱敏，避免把密钥/令牌泄漏到响应体。
function publicError(error) {
  return redactSecretText(error instanceof Error ? error.message : String(error))
}

// 将路由错误映射为稳定的 HTTP 错误类别；未标注状态的路由错误保持兼容的 400。
function errorStatus(error) {
  const status = Number(error?.statusCode ?? error?.status)
  if (Number.isInteger(status) && status >= 400 && status < 500) return status
  if (Number.isInteger(status) && status >= 500 && status < 600) return status
  return 400
}

const CAPABILITY_ROUTES = [
  { pattern: /^\/api\/game-assets(?:\/|$)/, feature: 'imageAssets' },
  { pattern: /^\/api\/memory(?:\/|$)|^\/api\/settings\/memory$/, feature: 'memory' },
  { pattern: /^\/api\/settings\/beta-features$/, feature: 'betaFeatures' },
  { pattern: /^\/api\/(?:bots|bot-tasks|environments|rooms)(?:\/|$)/, feature: 'bots' },
  { pattern: /^\/api\/(?:machines|executor)(?:\/|$)/, feature: 'remoteMachines' },
  { pattern: /^\/api\/mcp(?:\/|$)/, feature: 'mcp' },
  { pattern: /^\/api\/mcp-host(?:\/|$)/, feature: 'mcp' },
  { pattern: /^\/api\/plugins\/web-search\/test$/, feature: 'webSearch' },
  { pattern: /^\/api\/plugins(?:\/|$)/, feature: 'plugins' },
  { pattern: /^\/api\/extensions(?:\/|$)/, feature: 'extensions' },
  { pattern: /^\/api\/channels(?:\/|$)/, feature: 'channels' },
  { pattern: /^\/api\/schedules(?:\/|$)/, feature: 'schedules' },
  { pattern: /^\/api\/(?:workflows|workflow-runs)(?:\/|$)/, feature: 'workflows' },
  {
    pattern:
      /^\/api\/(?:workflow-media|workflow-image-models|workflow-image-process|sprite-engines)(?:\/|$)/,
    feature: 'workflows',
  },
  { pattern: /^\/api\/remote(?:\/|$)/, feature: 'remoteAccess' },
  { pattern: /^\/api\/desktop-pet(?:\/|$)/, feature: 'desktopPet' },
  { pattern: /^\/api\/sessions\/[^/]+\/(?:git|vcs)(?:\/|$)/, feature: 'vcs' },
  { pattern: /^\/api\/sessions\/[^/]+\/goal(?:\/|$)/, feature: 'goals' },
  { pattern: /^\/api\/sessions\/[^/]+\/workflow-runs(?:\/|$)/, feature: 'workflows' },
  { pattern: /^\/api\/board\/events$/, feature: 'board.events' },
  { pattern: /^\/api\/sessions\/[^/]+\/questions(?:\/|$)/, feature: 'askUser' },
  {
    pattern: /^\/api\/sessions\/[^/]+\/agents\/[^/]+\/transcript(?:\/events)?$/,
    feature: 'agentTranscripts',
  },
  // 原生组件的新接口；组件列表与旧 iframe 路由不在其中，旧行为不受这项能力影响。
  // A8 的版本、导出、台账、回收站与暂存导入同样只在支持原生组件的 Runtime 上提供。
  {
    pattern:
      /^\/api\/custom-ui\/(?:provider-session|instances(?:\/|$)|trash(?:\/|$)|staged(?:\/|$)|components\/[^/]+\/(?:r|describe|fetch|provider-request|storage|errors|session|versions|export|usage)(?:\/|$))/,
    feature: 'components.native',
  },
  { pattern: /^\/api\/sessions\/[^/]+\/queue(?:\/|$)/, feature: 'sessionQueue' },
  { pattern: /^\/api\/sessions\/[^/]+\/export$/, feature: 'sessionExport' },
  { pattern: /^\/api\/workspace-folders$/, feature: 'workspaceFolders' },
  { pattern: /^\/api\/sessions\/[^/]+\/input\/[^/]+\/send-now$/, feature: 'inputInterrupt' },
]

export function requiredRuntimeFeature(pathname, method = 'GET') {
  if (pathname === '/api/session-trash' || pathname === '/api/session-trash/restore')
    return 'sessionTrash'
  // 工具目录和策略保存不依赖第三方插件 Worker，降级宿主仍需配置可用内置工具。
  if (pathname === '/api/plugins' && ['GET', 'PUT'].includes(method)) return ''
  return CAPABILITY_ROUTES.find(({ pattern }) => pattern.test(pathname))?.feature || ''
}

// 构建路由处理上下文：提供 JSON 响应、SSE 启动/发送、请求体解析等工具。
// startRun 把当前 SSE 流登记为可重挂的 run：发送 run 头帧（游标 0，不入缓冲），
// 之后的 sendSse 自动带上游标并写入环形缓冲，供断线重挂补发。
function createHandlerContext({ runtime, services, req, res, url, params }) {
  let sseStarted = false
  let activeRun = null
  let terminalSent = false
  // 瞬时背压不断连：sseSendGuarded 只在 stall 超时（持续排不出去）时才销毁连接。
  const writeSse = (event, data, id = null, payload = null) =>
    sseSendGuarded(res, event, data, id, payload)
  return {
    context: {
      runtime,
      services,
      req,
      res,
      url,
      params,
      body: () => bodyJson(req),
      bodyBuffer: (maxBytes) => bodyBuffer(req, maxBytes),
      json: (status, value) => sendJson(res, status, value),
      publicError,
      startSse() {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        res.flushHeaders?.()
        sseStarted = true
        // 空闲期心跳保活：防止移动网络/反代在长思考期间静默断连。
        startSseHeartbeat(res)
      },
      sendSse(event, data) {
        // 先入缓冲再写出：客户端断开时写出为空操作，但缓冲继续累积，保证可重挂。
        // 一帧只序列化一次，缓冲计字节与 socket 写出共享同一 payload。
        if (event === 'done' || event === 'error') terminalSent = true
        const payload = serializeSsePayload(data)
        let cursor = null
        if (activeRun) cursor = services.runs.record(activeRun, event, data, payload)
        writeSse(event, data, cursor, payload)
      },
      startRun(meta = {}) {
        activeRun = services.runs.begin(meta)
        writeSse('run', { runId: activeRun.id, ...meta, cursor: 0 })
        return { runId: activeRun.id }
      },
      endRun() {
        if (activeRun) services.runs.close(activeRun)
        activeRun = null
      },
      hasActiveRun: () => Boolean(activeRun),
      hasTerminal: () => terminalSent,
    },
    isSse: () => sseStarted,
  }
}

export function createApiHandler(
  runtime,
  {
    updates,
    desktopPet,
    engineVersion = 'unknown',
    remoteAccess,
    remoteControl,
    speech,
    speechModels,
    speechCatalog,
    speechTerms,
    runs,
    customUi,
    mcpHost,
    htmlPreviews,
    directoryPicker = new NativeDirectoryPicker(),
  } = {},
) {
  const services = {
    updates,
    desktopPet,
    engineVersion,
    remoteAccess,
    remoteControl,
    speech,
    speechModels,
    speechCatalog,
    speechTerms,
    customUi,
    mcpHost,
    htmlPreviews,
    directoryPicker,
    runs: runs || new RunRegistry(),
  }
  return async function handleApi(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false

    let handlerContext
    try {
      const requiredFeature = requiredRuntimeFeature(url.pathname, req.method)
      if (requiredFeature && runtime.capabilities?.features?.[requiredFeature] === false) {
        const error = pisperError('unsupported', 'capability', requiredFeature, { status: 409 })
        sendJson(res, 409, {
          error: error.message,
          ...errorPayload(error),
          capability: requiredFeature,
        })
        return true
      }
      const match = registry.match(req.method, url.pathname)
      if (!match) {
        const error = pisperError('not_found', 'request')
        sendJson(res, 404, { error: error.message, ...errorPayload(error) })
        return true
      }
      if (
        match.params?.sessionId &&
        runtime.sessionTrash?.has(match.params.sessionId) &&
        !(req.method === 'DELETE' && match.path === '/api/sessions/:sessionId')
      ) {
        throw pisperError('not_found', 'session')
      }
      handlerContext = createHandlerContext({
        runtime,
        services,
        req,
        res,
        url,
        params: match.params,
      })
      await match.handler(handlerContext.context)
    } catch (error) {
      if (handlerContext?.isSse()) {
        if (!handlerContext.context.hasTerminal?.())
          handlerContext.context.sendSse('error', {
            message: publicError(error),
            ...errorPayload(error),
          })
      } else if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const invalidWorkflowBundle = error?.code === 'workflow_bundle_invalid'
        sendJson(res, errorStatus(error), {
          error: invalidWorkflowBundle ? 'Invalid workflow archive.' : publicError(error),
          ...errorPayload(error),
          ...(invalidWorkflowBundle ? { code: 'workflow_bundle_invalid' } : {}),
          ...(typeof error?.code === 'string' && /^workflow_image_[a-z_]+$/.test(error.code)
            ? { code: error.code }
            : {}),
          ...(error instanceof WorkflowInputError
            ? {
                code: error.code,
                inputName: error.inputName,
                label: error.label,
                statusCode: error.statusCode,
              }
            : {}),
        })
      }
    }
    if (handlerContext?.isSse()) {
      // chat handler 正常返回却没有终态时也要显式失败，避免客户端把干净 EOF 当成成功。
      // 只有带 active run 的首连需要这条护栏，重挂路由的响应由已缓存的帧决定。
      if (handlerContext.context.hasActiveRun?.() && !handlerContext.context.hasTerminal?.()) {
        const error = pisperError('failed', 'session', 'the stream ended before the run finished')
        handlerContext.context.sendSse('error', { message: error.message, ...errorPayload(error) })
      }
      // SSE 结束前关闭 run：终态帧（done/error）已在上方记录，此后进入重放保留期。
      handlerContext.context.endRun?.()
      if (!res.writableEnded && !res.destroyed) res.end()
    }
    return true
  }
}
