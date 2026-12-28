// AgentRuntimeService：Pisper 的核心服务类，串起 Pi 引擎会话、工具、服务与外部 API。
// 职责包括：会话创建/生命周期管理、消息流式执行与实时事件桥接、上下文压缩、
// 多 Agent 协作、目标(Goal)/计划(Plan)、记忆、资产、权限审批、Provider/模型偏好等。
// 对外暴露的能力被 HTTP API（runtime/http/）与 agent-runtime-facade 包装层消费。
import { waitWithSignal } from '../services/wait-with-signal.mjs'
import { CODE_BLOCK_TITLE, DEFAULT_SESSION_NAME } from './session-default-names.mjs'
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path'
import {
  createAgentSession,
  createCodemodeExtension,
  createCompressedReadTool,
  SessionManager,
  SettingsManager,
} from './pi-coding-agent.mjs'
import { ensureSessionFilePersisted } from './session-file-persist.mjs'
import { findLastMessageEntryId } from './session-tree.mjs'
import {
  createSessionWithTransientStreamRetry,
  installTransientStreamRetry,
} from './stream-retry.mjs'
import { mergeStoredSessionScan, upsertStoredSessionCache } from './stored-session-cache.mjs'
export { createSessionWithTransientStreamRetry, installTransientStreamRetry }
import {
  capturePromptCacheShape,
  comparePromptCacheShapes,
  promptCacheRuntime,
} from './prompt-cache-diagnostics.mjs'
import { SessionTrash } from '../services/session-trash.mjs'
import { readJson, writeJsonAtomic } from '../storage/json-file.mjs'
import { cleanupRemovedLocalEmbeddingData } from '../data-dir-migration.mjs'
import { checkDataFiles } from '../services/startup-data-check.mjs'
import { ChannelService } from '../services/channels/channel-service.mjs'
import { NotificationSettingsService } from '../services/notification-settings-service.mjs'
import { McpService } from '../services/mcp-service.mjs'
import { migrateKimiCodeProvider } from '../services/provider-migrations.mjs'
import { ProviderModelCatalogService } from '../services/provider-model-catalog-service.mjs'
import { ProviderModelRefreshScheduler } from '../services/provider-model-refresh-scheduler.mjs'
import { ProviderKeyringService } from '../services/provider-keyring-service.mjs'
import { ModelMetadataService } from '../services/model-metadata-service.mjs'
import { ProviderModelDiscoveryService } from '../services/provider-model-discovery-service.mjs'
import { ProviderRequestService } from '../services/provider-request-service.mjs'
import { ScheduleService } from '../services/schedule-service.mjs'
import { WorkflowService } from '../services/workflow-service.mjs'
import { SkillsService } from '../services/skills-service.mjs'
import { SessionPermissionService } from '../services/session-permission-service.mjs'
import { MobileOperationService } from '../services/mobile-operation-service.mjs'
import { SideChatService } from '../services/side-chat-service.mjs'
import { ToolPluginService } from '../services/tool-plugin-service.mjs'
import { WebSearchService } from '../services/web-search-service.mjs'
import { ConversationMemoryCapture, localDayKey } from './conversation-memory-capture.mjs'
import { AuxiliaryTitleTasks, generateSessionTitle } from './auxiliary-model.mjs'
import { LocalMemoryRuntime } from '../services/memory/local-memory-runtime.mjs'
import { createSemanticMemorySummarizer } from '../services/memory/semantic-memory.mjs'
import { createMemoryModelClient } from '../services/memory/memory-model-client.mjs'
import { VisualGenerationService } from '../services/visual-generation/index.mjs'
import { WorkflowImageProcessor } from '../services/workflow-image-processing.mjs'
import { ImageOperationService } from '../services/image-operation-service.mjs'
import { ImageToolsPlugin } from '../services/image-tools-plugin.mjs'
import { GameAssetsService } from '../services/game-assets-service.mjs'
import { ImageAgentService } from '../services/image-agent-service.mjs'
import { WorkflowImageNodeService } from '../services/workflow-image-node-service.mjs'
import { SpriteEngineService } from '../services/sprite-engine-service.mjs'
import { WorkflowMediaService } from '../services/workflow-media-service.mjs'
import {
  MultiAgentService,
  MULTI_AGENT_TOOL_NAMES,
  agentCompletionPrompt,
} from '../services/multi-agent-service.mjs'
import { GoalService, goalBudgetPrompt, goalContinuationPrompt } from '../services/goal-service.mjs'
import {
  briefContinuation,
  contextUserTexts,
  hasInjectedProfile,
  injectedMemoryIds,
} from './injected-context.mjs'
import { createSettleBarrierExtension, SettleBarrier } from './settle-barrier.mjs'
import { installModelFallback, modelRef } from './model-fallback.mjs'
import { installStepInterrupt } from './step-interrupt.mjs'
import { runPromptWithAbortGuard } from './abort-guard.mjs'
import { PermissionRuleService } from '../services/permission-rules.mjs'
import {
  projectGoalTeam,
  shouldAttachTeamSnapshot,
  TeamWorkflowService,
  teamExecutionPrompt,
} from '../services/team-workflow.mjs'
import {
  AGENT_PROFILES_SKILL,
  SUBAGENT_MODEL_TIERS,
  loadAgentProfiles,
} from '../services/agent-profiles.mjs'
import {
  createMultiAgentRuntime,
  createSubagentUsageHandler,
  multiAgentUpdateActivity,
} from './multi-agent-runtime-adapter.mjs'
import { GitChangesService } from '../services/git-changes-service.mjs'
import { VcsChangesService } from '../services/vcs-changes-service.mjs'
import { PlanService } from '../services/plan-service.mjs'
import { BrowserAutomationService } from '../services/browser-automation-service.mjs'
import { DesktopBrowserHostService } from '../services/desktop-browser-host-service.mjs'
import { DesktopComputerService } from '../services/desktop-computer-service.mjs'
import {
  normalizeWorkspacePath,
  resolveWorkspaceDirectory,
  workspacePathKey,
} from './workspace-directories.mjs'
import { isProjectlessDirectory, projectlessChatsRoot } from './projectless-chats.mjs'
import { assetMessageAttachment, attachmentIdentity } from '../services/session-assets.mjs'
import { hideLegacyReplyAssets } from '../services/workspace-asset-capture.mjs'
import { dedupeAssetsForDisplay } from '../services/asset-storage.mjs'
import * as assetStorage from '../services/asset-storage.mjs'
import {
  ASSET_DOCUMENT_EXTENSIONS,
  ASSET_TEXT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  decodeUtf8Text,
  mimeFromName,
  mimeMayContainText,
  readFilePrefix,
  safeAttachmentName,
} from '../services/asset-content.mjs'
import { TOOL_CATALOG, createAppTools, createMultiAgentTools } from '../tools/registry.mjs'
import { BUILTIN_SKILLS } from '../services/custom-ui-sdk-docs.mjs'
import { createGoalTools, GOAL_TOOL_NAMES } from '../tools/app/goal.mjs'
import { ASK_USER_TOOL_NAME, createAskUserTool } from '../tools/app/ask-user.mjs'
import {
  BOT_CONVERSATION_TOOL_NAMES,
  createBotConversationTools,
} from '../tools/app/bot-conversation.mjs'
import { createSessionCoordinationTools } from '../tools/app/session-coordination.mjs'
import { sessionMessageContent } from '../services/workspace-coordination.mjs'
import { BotCommandJobs, botCommandResultPrompt } from './bot-background-commands.mjs'
import { SessionQuestionService } from '../services/session-question-service.mjs'
import { SessionStartQueue } from '../services/session-start-queue.mjs'
import { recordThinkingDuration } from '../services/thinking-durations.mjs'
import {
  createPlanTools,
  PLAN_ALL_TOOL_NAMES,
  PLAN_COMPATIBILITY_TOOL_NAMES,
} from '../tools/app/plan.mjs'
import { createToolDiscoveryTool, TOOL_DISCOVERY_NAME } from '../tools/app/tool-discovery.mjs'
import { TOOL_GATEWAY_NAME } from '../tools/app/tool-gateway.mjs'
import { createPisperBashTool } from '../tools/host-bash.mjs'
import { pisperToolOutputBudgetExtension } from '../tools/tool-output-budget.mjs'
import { ToolOutputStore, savedOutputIdIn } from '../services/tool-output-store.mjs'
import { createSavedOutputTool, SAVED_OUTPUT_TOOL_NAME } from '../tools/app/saved-output.mjs'
import { createScriptSleepTool, SCRIPT_SLEEP_TOOL_NAME } from '../tools/app/script-sleep.mjs'
import { SshMachineService } from '../services/ssh-machine-service.mjs'
import {
  hotToolNames,
  mergePromotedToolNames,
  schemaOnlyToolDefinitions,
} from '../tools/tool-activation.mjs'
import {
  DEFAULT_EXECUTION_MODE,
  normalizeExecutionMode,
  permissionModeForExecutionMode,
} from '../security/execution-mode.mjs'
import { applyPisperSystemPrompt, pisperPromptExtension } from '../prompts/pisper-system-prompt.mjs'
import { createRuntimeToolGateway } from './tool-gateway-runtime.mjs'
import {
  createLeanCodingTools,
  createLeanReadTool,
  leanToolDefinition,
} from '../tools/lean-coding-tools.mjs'
import { agentSessionMethods } from './agent-session-methods.mjs'
import { roomMethods } from './room-methods.mjs'
import { boundSessionModelRef } from './session-model-ref.mjs'
import {
  DEFAULT_COMPACTION_THRESHOLD_PERCENT,
  createCompactionSettingsManager,
  installTurnBoundaryCompaction,
  normalizeCompactionThreshold,
  pisperCompactionExtension,
} from './compaction-policy.mjs'
import {
  AgentRuntimeFacade,
  ISOLATED_CONTEXT_BLOCKED_TOOLS,
  createScheduleWorkflowAdapter,
} from './agent-runtime-facade.mjs'
import {
  BOT_CONVERSATION_BLOCKED_TOOLS,
  ToolActivation,
  runToolBlocker,
} from './tool-activation.mjs'
import {
  createExecutorTools,
  machineSystemPrompt,
  normalizeRemoteExecutor,
  REMOTE_EXECUTOR_TOOL_NAMES,
} from './executor-tools.mjs'
import { desktopRuntimeCapabilities } from '../runtime-capabilities.mjs'
import { prepareRuntimeInitialization } from './mobile-initialization.mjs'
import {
  bridgeAgentSessionEvent,
  createLiveRunState,
  finishAgentLifecycle,
} from './agent-event-bridge.mjs'
import { SessionLifecycle } from './session-lifecycle.mjs'
import { ProviderPreferences } from './provider-preferences.mjs'
import {
  ProviderOAuthService,
  isOAuthExpiredError,
  markOAuthExpired,
} from '../services/provider-oauth-service.mjs'
import {
  ATTACHMENT_MARKER,
  MAX_LIVE_ACTIVITY_ITEMS,
  StreamProjection,
  addSessionUsage,
  beginTextBlock,
  finishedCompaction,
  isInternalParentMessage,
  livePlanChanges,
  liveThinkingTail,
  pushLiveActivity,
  queuedSessionInputs,
  setLiveActivity,
  textFromContent,
} from './stream-projection.mjs'
import { archivePreviewImagePart, dispatchToolPreviewImage } from './tool-preview-images.mjs'
import { releaseConsumedSessionInput, sessionInputQueueRevision } from './session-input-queue.mjs'
import { createRequestTimingTracker, sessionRequestTiming } from './request-timing.mjs'
import { finishRunStartTiming, markRunStage, measureRunStage } from './run-start-timing.mjs'
import { SessionCardSummaries } from '../services/session-card-summary.mjs'
import { BoardEventHub } from '../services/board-event-hub.mjs'
import { BOARD_SNAPSHOT_LIMIT } from '../services/session-board-view.mjs'
import { normalizeStoredBetaFlags } from '../../shared/beta-features.mjs'
import { errorPayload, pisperError } from '../../shared/errors.mjs'
import { BotService } from '../services/bots/bot-service.mjs'
import { RoomService } from '../services/rooms/room-service.mjs'
import { botSystemPrompt } from '../services/bots/bot-model.mjs'
import { botConversationPrompt } from '../services/bots/bot-conversation.mjs'
import { BotMemoryService } from '../services/bots/bot-memory-service.mjs'
import { BotHistory } from '../services/bots/bot-history.mjs'
import { BotSkillService } from '../services/bots/bot-skill-service.mjs'
import { BotLinkService } from '../services/bots/bot-links.mjs'
import { BotProactiveStore } from '../services/bots/bot-proactive.mjs'
import { EnvironmentService } from '../services/bots/environment-service.mjs'
import { ExecutorHub } from '../services/bots/executor-hub.mjs'
// 资产索引里回复可见性标记的版本：低于它的索引启动时迁移一次。
const REPLY_VISIBILITY_VERSION = 1
// 附件文本/文档提取后的最大字符数，防止超大文件撑爆上下文。
const MAX_EXTRACTED_CHARS = 400_000
// 资产（上传文件）存储上限；聊天中直接注入的资产另有更严格的限制。
const MAX_ASSET_BYTES = 24 * 1024 * 1024
const MAX_CHAT_ASSET_BYTES = 10 * 1024 * 1024
const MAX_SESSION_TITLE_CHARS = 20
// 常驻会话运行时（resident runtime）的上限：会话关闭后运行时不会立即销毁，
// 而是保留最近使用的一批以加速重新打开；超出的空闲运行时被周期回收。
const MAX_RESIDENT_SESSION_RUNTIMES = 3
const SESSION_RUNTIME_IDLE_TTL_MS = 5 * 60 * 1000
const SESSION_RUNTIME_SWEEP_INTERVAL_MS = 60 * 1000
// 同一工具调用的实时更新最短间隔（见 runSessionPrompt 的工具更新合并）。
const TOOL_UPDATE_INTERVAL_MS = 100
// 测试与旧调用方仍从这里引入。
export { runPromptWithAbortGuard }
const SESSION_HISTORY_READ_CHUNK_BYTES = 1024 * 1024
// 历史消息缓存：限制条目数与源文件大小，避免大量会话文件导致内存膨胀。
const MAX_SESSION_HISTORY_CACHE_ENTRIES = 4
const MAX_SESSION_HISTORY_CACHE_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_SESSION_HISTORY_CACHE_ESTIMATED_BYTES = 48 * 1024 * 1024

// 会话模型绑定推导统一在 session-model-ref.mjs：显式 model_change 优先于 provider 回显，
// 避免网关剥掉响应里的路由前缀后，历史会话恢复时被静默改绑到默认模型。
export {
  boundSessionModelRef,
  parseSessionModelRef,
  storedSessionModel,
  storedSessionModelId,
} from './session-model-ref.mjs'

// 从多 Agent 工具的执行结果中提取 Agent 摘要信息，供实时活动流展示。
export function multiAgentResultAgent(toolName, details) {
  if (!MULTI_AGENT_TOOL_NAMES.includes(toolName) || !details) return null
  if (toolName === 'wait_agent') return details.agent?.id ? details.agent : null
  if (['spawn_agent', 'send_message', 'followup_task', 'interrupt_agent'].includes(toolName))
    return details.id ? details : null
  return null
}

// 等待 Agent 完成并确认（acknowledge）结果：确认后 Agent 不再进入“完成”提示流。
export async function waitForAgentMailbox(multiAgents, sessionId, timeoutMs, target) {
  const result = await multiAgents.wait(sessionId, timeoutMs, target)
  if (!result.timedOut && result.agent) await multiAgents.acknowledge(sessionId, [result.agent])
  return result
}

// 标题截断：按 Unicode 码点截断（避免截断代理对产生乱码），超出部分以省略号结尾。
function truncateTitle(value) {
  const characters = Array.from(String(value || '').trim())
  return characters.length > MAX_SESSION_TITLE_CHARS
    ? `${characters.slice(0, MAX_SESSION_TITLE_CHARS).join('')}…`
    : characters.join('')
}

// 从首条消息清洗出会话标题：取第一句、去掉 Markdown 列表前缀与“标题：”等引导词、
// 去除首尾标点，供自动命名使用。
function cleanSessionTitle(value) {
  const title = String(value || '')
    .split(/\r?\n/)[0]
    .replace(/^\s*(?:[-*#>]+\s*)?/, '')
    .replace(/^\s*(?:会话)?标题\s*[:：]\s*/i, '')
    .replace(/^[“”"'`]+|[“”"'`。.!！?？]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return truncateTitle(title)
}
function promptCacheTools(session) {
  const names = session?.getActiveToolNames?.() || []
  if (typeof session?.getToolDefinition === 'function')
    return names.map((name) => session.getToolDefinition(name)).filter(Boolean)
  return session?.agent?.state?.tools || []
}

// 把各种来源的用量数据规整为统一的非负数值结构，缺省字段补 0。
function normalizedUsage(usage) {
  const number = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0)
  return {
    input: number(usage?.input),
    output: number(usage?.output),
    cacheRead: number(usage?.cacheRead),
    cacheWrite: number(usage?.cacheWrite),
    reasoning: number(usage?.reasoning),
    totalTokens: number(usage?.totalTokens ?? usage?.total),
  }
}

function addUsage(target, usage) {
  const value = normalizedUsage(usage)
  for (const key of Object.keys(value)) target[key] = (target[key] || 0) + value[key]
  return target
}

async function resolveDirectory(input, fallback) {
  return resolveWorkspaceDirectory(input, fallback)
}

function isEmbeddedMobileRuntime(profile = process.env.PISPER_RUNTIME_PROFILE) {
  return ['mobile-embedded', 'mobile-store'].includes(profile)
}

export async function resolveSessionDirectory(
  runtime,
  sessionManager,
  sessionId,
  profile = process.env.PISPER_RUNTIME_PROFILE,
) {
  const metadata = runtime.sessionMeta[sessionId] || {}
  const managerCwd = sessionManager.getCwd() || runtime.cwd
  try {
    return await resolveDirectory(metadata.cwd, managerCwd)
  } catch (error) {
    if (!isEmbeddedMobileRuntime(profile)) throw error
    // 移动端升级过本机 Runtime 后，历史会话可能仍保存旧的绝对沙盒路径；
    // 回退到当前稳定工作区并修正元数据，避免打开会话或压缩上下文被旧路径卡住。
    const cwd = await resolveDirectory(runtime.cwd, runtime.cwd)
    runtime.sessionMeta[sessionId] = { ...metadata, cwd }
    await runtime.saveSessionMeta()
    return cwd
  }
}

// 由首条消息生成会话标题：去掉代码块、取第一句，失败时回退到附件名或默认名。
export function sessionTitleFromFirstMessage(message, attachments = []) {
  const content = String(message || '')
    .replace(/```[\s\S]*?```/g, CODE_BLOCK_TITLE)
    .trim()
  const firstSentence = content.match(/^.*?(?:[。！？!?]+|[.]+(?=\s|$)|\r?\n|$)/u)?.[0] || ''
  const title = firstSentence.replace(/\s+/g, ' ').trim()
  const attachmentName = attachments
    .map((attachment) => safeAttachmentName(attachment?.name))
    .find(Boolean)
  return cleanSessionTitle(title || attachmentName) || DEFAULT_SESSION_NAME
}

// 解析办公文档附件：base64 解码后交给 officeparser 提取文本；模块懒加载，真正收到文档附件时才引入依赖。
async function extractDocumentText(attachment) {
  const buffer = Buffer.from(String(attachment.data || ''), 'base64')
  if (!buffer.length)
    throw pisperError('invalid', 'attachment', `${safeAttachmentName(attachment.name)} is empty`)
  // Lazily loaded: officeparser is only needed when a document attachment arrives.
  const { OfficeParser } = await import('officeparser')
  const ast = await OfficeParser.parseOffice(buffer, {
    fileType: String(attachment.extension || '').toLowerCase() || undefined,
    ocr: false,
  })
  const extracted = typeof ast.toText === 'function' ? await ast.toText() : await ast.to('text')
  const text = typeof extracted === 'string' ? extracted : extracted?.value
  if (!text?.trim())
    throw pisperError(
      'invalid',
      'attachment',
      `${safeAttachmentName(attachment.name)} has no extractable text`,
    )
  return text.slice(0, MAX_EXTRACTED_CHARS)
}

export class AgentRuntimeService extends AgentRuntimeFacade {
  // 构造器只做依赖装配：把所有服务/路径/配置对象挂到 this 上，不做 IO。
  // 真正的文件读写与初始化在 init() 中按阶段进行。
  constructor({
    cwd,
    dataDir,
    appVersion,
    providerModelDiscovery,
    browserAutomationDriver,
    capabilities = desktopRuntimeCapabilities(),
    eventObserver,
    customUi = null,
  } = {}) {
    super()
    this.cwd = normalizeWorkspacePath(cwd)
    cwd = this.cwd
    this.eventObserver = typeof eventObserver === 'function' ? eventObserver : null
    this.capabilities = capabilities
    this.dataDir = dataDir
    // 原生组件写入的窄接口（app-runtime 注入 CustomUiService.agentInterface()）；没有时 component_create 报未初始化。
    this.customUi = customUi
    this.providerUserAgent = String(appVersion || '').trim()
      ? `Pisper/${String(appVersion).trim()}`
      : 'Pisper'
    this.providerModelDiscovery = providerModelDiscovery || new ProviderModelDiscoveryService()
    this.sessionDir = join(dataDir, 'sessions')
    this.authPath = join(dataDir, 'auth.json')
    this.modelsPath = join(dataDir, 'models.json')
    this.providerKeyringPath = join(dataDir, 'pisper-provider-keyrings.json')
    this.providerModelCatalogPath = join(dataDir, 'pisper-provider-models.json')
    this.modelMetadataPath = join(dataDir, 'pisper-model-metadata.json')
    this.piDevCachePath = join(dataDir, 'pi-dev-models-cache.json')
    this.modelMetadata = new ModelMetadataService({ path: this.modelMetadataPath })
    this.providerModelCatalog = new ProviderModelCatalogService({
      path: this.providerModelCatalogPath,
      metadata: this.modelMetadata,
      piDevCachePath: this.piDevCachePath,
    })
    this.providerKeyring = new ProviderKeyringService({ path: this.providerKeyringPath })
    this.settingsPath = join(dataDir, 'settings.json')
    this.chatDockLayoutPath = join(dataDir, 'pisper-chat-dock-layout.json')
    this.chatDockLayoutWrite = Promise.resolve()
    this.appConfigPath = join(dataDir, 'pisper.json')
    this.toolPlugins = new ToolPluginService(this.appConfigPath, { dataDir })
    this.webSearch = new WebSearchService({ configPath: this.appConfigPath })
    this.providerRequests = new ProviderRequestService({
      getSession: (sessionId) => this.getExistingSession(sessionId),
      getModelRuntime: () => this.modelRuntime,
    })
    this.visualGeneration = new VisualGenerationService({
      modelsPath: this.modelsPath,
      authPath: this.authPath,
      appConfigPath: this.appConfigPath,
      getModelRuntime: () => this.modelRuntime,
    })
    this.spriteEngines = new SpriteEngineService({ dataDir })
    this.workflowMedia = new WorkflowMediaService({ dataDir })
    this.workflowImageProcessor = new WorkflowImageProcessor({ engines: this.spriteEngines })
    this.imageToolsPlugin = new ImageToolsPlugin({
      isAgentEnabled: async () =>
        (await this.toolPlugins.getState()).enabledTools.includes('image_assets'),
    })
    const createImageOperations = (directory, media) =>
      new ImageOperationService({
        dataDir: directory,
        media,
        processor: this.workflowImageProcessor,
        generateImage: (request, options) => this.visualGeneration.generate(request, options),
      })
    const bindImageOperations = (service, consumer) =>
      this.imageToolsPlugin.bind(
        {
          execute: (request, { signal } = {}) =>
            service.execute({ ...request, signal: signal ?? request.signal }),
        },
        consumer,
      )
    this.workflowImageOperations = createImageOperations(dataDir, this.workflowMedia)
    this.workflowImageNodes = new WorkflowImageNodeService({
      operations: bindImageOperations(this.workflowImageOperations, 'workflow'),
    })
    const gameAssetDir = join(dataDir, 'game-assets')
    this.gameAssetMedia = new WorkflowMediaService({ dataDir: gameAssetDir })
    this.gameAssetImageOperations = createImageOperations(gameAssetDir, this.gameAssetMedia)
    this.gameAssetOperations = bindImageOperations(this.gameAssetImageOperations, 'workbench')
    this.gameAssets = new GameAssetsService({
      dataDir: gameAssetDir,
      media: this.gameAssetMedia,
      operations: this.gameAssetOperations,
    })
    const agentImageDir = join(dataDir, 'image-tools-agent')
    this.agentImageMedia = new WorkflowMediaService({ dataDir: agentImageDir })
    this.agentImageOperations = createImageOperations(agentImageDir, this.agentImageMedia)
    this.imageAssets = new ImageAgentService({
      operations: this.agentImageOperations,
      media: this.agentImageMedia,
      plugin: this.imageToolsPlugin,
    })
    this.sessionMetaPath = join(dataDir, 'pisper-sessions.json')
    this.usagePath = join(dataDir, 'pisper-usage.json')
    this.assetsDir = join(dataDir, 'pisper-assets')
    this.assetIndexPath = join(dataDir, 'pisper-assets.json')
    // 记忆的后台任务只走这个入口：优先辅助模型，计入用量账本，有每日上限。
    this.memoryModel = createMemoryModelClient({
      getModelRuntime: () => this.modelRuntime,
      getAuxiliaryModel: () => this.resolveAuxiliaryModel(),
      getDefaultModel: () => this.resolveDefaultModel(),
      recordUsage: (...args) => this.recordUsage(...args),
    })
    this.memory = new LocalMemoryRuntime({
      path: join(dataDir, 'pisper-memory.sqlite'),
      cwd,
      isProjectless: (path) => isProjectlessDirectory(projectlessChatsRoot(dataDir), path),
      modelClient: this.memoryModel,
    })
    this.memorySummarizer = createSemanticMemorySummarizer({ modelClient: this.memoryModel })
    this.memoryCapture = new ConversationMemoryCapture({
      getModelRuntime: () => this.modelRuntime,
      getAuxiliaryModel: () => this.resolveAuxiliaryModel(),
      waitForInitialization: () => this.waitForInitialization('memory'),
      memory: this.memory,
      recordUsage: (...args) => this.recordUsage(...args),
      modelClient: this.memoryModel,
    })
    this.auxiliaryTitles = new AuxiliaryTitleTasks()
    this.goals = new GoalService({ path: join(dataDir, 'pisper-goals.json') })
    this.gitChanges = new GitChangesService()
    this.vcsChanges = new VcsChangesService({ git: this.gitChanges })
    this.plans = new PlanService({
      path: join(dataDir, 'pisper-plans.json'),
      legacyPath: join(dataDir, 'pisper-task-lists.json'),
    })
    // 超过预算的工具输出整份存在会话自己的目录里，删会话时一起删。
    this.toolOutputs = new ToolOutputStore({ dataDir })
    this.desktopBrowserHost = new DesktopBrowserHostService()
    this.desktopComputer = new DesktopComputerService()
    this.browserAutomation = new BrowserAutomationService({
      driver: browserAutomationDriver,
      desktopHost: this.desktopBrowserHost,
    })
    this.goalEmitters = new Map()
    // 正在运行的会话的流事件发射器：运行中途的旁路事件（如切换备用模型）经它下发给当前订阅者。
    this.runEmitters = new Map()
    this.settleBarrier = new SettleBarrier()
    this.agentEmitters = new Map()
    this.mcp = new McpService({ path: join(dataDir, 'pisper-mcp.json'), cwd })
    this.skills = new SkillsService({
      path: join(dataDir, 'pisper-skills.json'),
      agentDir: dataDir,
      cwd,
      configPath: this.appConfigPath,
      computerUseAvailable: this.capabilities?.features?.computerUse !== false,
      getSettingsManager: (skillsCwd = this.cwd) => {
        if (!this.settingsManager || workspacePathKey(skillsCwd) === workspacePathKey(this.cwd))
          return this.settingsManager
        return SettingsManager.create(skillsCwd, this.dataDir)
      },
      // codemode 在桌面端按场景自动激活（连了 MCP 或没有 bash），也可在插件页 custom 模式勾选；移动端因 capability 不具备自动不装。
      // codemode 必须在 pisperPromptExtension 之前注册：它先向 systemPromptOptions.sections 写入
      // codemode 小节，随后 pisperPromptExtension 再统一渲染并返回最终 systemPrompt，保证转录与请求一致。
      // Pi 的内置 mcp / tool-search 刻意不装：MCP 与按需工具由 McpService 和 discover_tools 负责。
      extensionFactories: [
        ...(this.capabilities?.features?.codemode ? [createCodemodeExtension()] : []),
        pisperPromptExtension,
        (pi) =>
          pisperCompactionExtension(pi, {
            resolveAuxiliaryModel: () => this.resolveAuxiliaryModel(),
            savedOutputs: (sessionId) => this.toolOutputs.note(sessionId),
          }),
        createSettleBarrierExtension(this.settleBarrier),
        // 收紧交给模型的工具输出，大的整份存档；远程执行节点的会话不动 bash / read 等（Pi 的完整输出文件在远端）。
        (pi) =>
          pisperToolOutputBudgetExtension(pi, {
            // 子代理按它的父会话算。
            isRemoteSession: (sessionId) =>
              Boolean(this.sessions.get(this.toolOutputs.owner(sessionId))?.remoteExecutor),
            store: this.toolOutputs,
          }),
      ],
      // 内置技能 pisper-component：组件工作室的生成会话用 /skill:pisper-component 显式加载（不进模型自动调用列表）；
      // pisper-subagents：用户让代理写子代理定义时由模型按需加载。
      builtinSkills: [...BUILTIN_SKILLS, AGENT_PROFILES_SKILL],
      builtinSkillsDir: join(dataDir, 'builtin-skills'),
    })
    this.channels = new ChannelService({
      path: join(dataDir, 'pisper-channels.json'),
      cwd,
      agent: {
        prompt: (input) => this.promptFromChannel(input),
        abort: (sessionId) => this.abortSession(sessionId),
        setExecutionMode: (sessionId, mode) => this.setSessionExecutionMode(sessionId, mode),
        setRunMode: (sessionId, mode) => this.setSessionRunMode(sessionId, mode),
        setCwd: (sessionId, input) => this.setSessionCwd(sessionId, input),
        resolveApproval: (sessionId, approvalId, approved) =>
          this.resolveToolApproval(sessionId, approvalId, approved),
        validateDirectory: (input) => resolveDirectory(input, this.cwd),
      },
      // 渠道里点名 Bot（B3）：Bots 实验功能打开时才参与分派。
      bots: this.botChannelAdapter(),
    })
    this.notificationSettings = new NotificationSettingsService({
      path: this.appConfigPath,
      browserEventsPath: join(dataDir, 'pisper-browser-notifications.json'),
      channels: this.channels,
    })
    this.workflows = new WorkflowService({
      path: join(dataDir, 'pisper-workflows.json'),
      cwd,
      agent: {
        prompt: (input) => this.promptFromChannel({ sessionId: '', ...input }),
        abort: (sessionId) => this.abortSession(sessionId),
        validateDirectory: (input) => resolveDirectory(input, this.cwd),
      },
      notifications: this.notificationSettings,
      resolveMediaInputs: (inputs) => this.workflowMedia.resolveInputs(inputs),
      executeImageNode: (request) => this.workflowImageNodes.execute(request),
    })
    this.schedules = new ScheduleService({
      path: join(dataDir, 'pisper-schedules.json'),
      cwd,
      agent: {
        prompt: (input) => this.promptFromChannel({ sessionId: '', ...input }),
        validateDirectory: (input) => resolveDirectory(input, this.cwd),
      },
      workflows: createScheduleWorkflowAdapter(this.workflows),
      notifications: this.notificationSettings,
      // 定时给 Bot 派活（B3）。
      bots: this.botChannelAdapter(),
    })
    this.sessions = new Map()
    this.maxResidentSessionRuntimes = MAX_RESIDENT_SESSION_RUNTIMES
    this.sessionRuntimeIdleTtlMs = SESSION_RUNTIME_IDLE_TTL_MS
    this.sessionRuntimeSweepIntervalMs = SESSION_RUNTIME_SWEEP_INTERVAL_MS
    this.sessionRuntimeSweepTimer = null
    this.pendingSessions = new Map()
    // 已受理、还在准备（装配运行时、选工具等）的运行：id → { aborted, timedOut, message, acceptedAt }。
    // 准备阶段对外就算运行中；建立 live 或到点超时后移除。见 streamPrompt。
    this.startingRuns = new Map()
    this.preparationCancels = new Set()
    this.storedSessionsCache = null
    this.storedSessionsPromise = null
    this.sessionRuntimeVersion = 0
    this.liveSessions = new Map()
    this.planEmitters = new Map()
    this.sessionHistoryCache = new Map()
    this.sessionHistoryReadChunkBytes = SESSION_HISTORY_READ_CHUNK_BYTES
    this.maxSessionHistoryCacheEntries = MAX_SESSION_HISTORY_CACHE_ENTRIES
    this.maxSessionHistoryCacheSourceBytes = MAX_SESSION_HISTORY_CACHE_SOURCE_BYTES
    this.maxSessionHistoryCacheEstimatedBytes = MAX_SESSION_HISTORY_CACHE_ESTIMATED_BYTES
    this.sessionHistoryPaths = new Map()
    this.sessionContextUsageCache = new Map()
    this.modelRuntime = null
    this.settingsManager = null
    this.compactionThreshold = normalizeCompactionThreshold(DEFAULT_COMPACTION_THRESHOLD_PERCENT)
    this.compactionThresholdPercent = this.compactionThreshold.percent
    this.betaFeatureFlags = {}
    this.betaFeatureWrite = Promise.resolve()
    this.sessionMeta = {}
    this.permissionRules = new PermissionRuleService({
      path: join(dataDir, 'pisper-permission-rules.json'),
    })
    this.permissions = new SessionPermissionService({
      approvalPath: join(dataDir, 'pisper-approvals.json'),
      rules: this.permissionRules,
      getMode: (sessionId) =>
        this.sessionMeta[sessionId]?.permissionMode ||
        permissionModeForExecutionMode(this.getSessionExecutionMode(sessionId)),
      getExecutionMode: (sessionId) => this.getSessionExecutionMode(sessionId),
      // 主窗口可能被 Computer Use 最小化了：先还回来，否则用户看不到审批卡片。
      onApprovalRequested: (sessionId) => this.desktopComputer.release(sessionId),
      getToolRisk: (toolName) => this.getToolRisk(toolName),
      isThirdPartyTool: (toolName) => this.toolPlugins?.isThirdPartyTool?.(toolName) || false,
      isToolBlocked: (sessionId, toolName) => {
        const value = this.sessions.get(sessionId)
        return value ? runToolBlocker(value)(toolName) : false
      },
      // Bot 的会话不围工作目录（Bots 实验功能关着时 botForSession 为空，照普通会话处理）。
      isUnfenced: (sessionId) => Boolean(this.botForSession?.(sessionId)),
      // 远程会话的 read 读的是另一台电脑，本机的报告路径在那边不算数。
      isAgentReport: (sessionId, path) =>
        !this.sessions.get(sessionId)?.remoteExecutor &&
        Boolean(this.multiAgents?.isReportFile(sessionId, path)),
      // 远程会话的文件在另一台电脑上：大脑读不到，审批时不做本地改动预览。
      skipFileChangePreview: (sessionId) => Boolean(this.sessions.get(sessionId)?.remoteExecutor),
      onEvent: (sessionId, event, data) => {
        this.boardEvents?.touch(sessionId)
        this.botSessionEvent(sessionId, event, data)
      },
    })
    // ask_user / bot_ask 的待回答问题：事件同时推给本轮运行流与看板事件流；
    // bot_ask 持久提问写入磁盘，空闲释放运行时或重启后仍可回答。
    this.questions = new SessionQuestionService({
      path: dataDir ? join(dataDir, 'pisper-pending-questions.json') : '',
      onEvent: (sessionId, event, data) => {
        this.boardEvents?.touch(sessionId)
        this.botSessionEvent(sessionId, event, data)
      },
    })
    // 排在 X 之后（sessionQueue）：前置会话这一轮结束时在后台启动排队的会话，事件推给看板事件流。
    this.sessionQueue = new SessionStartQueue({
      path: join(dataDir, 'pisper-session-queue.json'),
      startSession: ({ sessionId, message, runMode }) =>
        this.streamPrompt({
          sessionId,
          message,
          goalMode: runMode === 'goal' || runMode === 'team',
          teamMode: runMode === 'team',
          send: () => {},
        }),
      isRunning: (sessionId) => this.sessionRunIsActive(sessionId, this.sessions.get(sessionId)),
      sessionExists: async (sessionId) =>
        Boolean(
          sessionId &&
          (this.sessions.has(sessionId) ||
            this.pendingSessions?.has(sessionId) ||
            (await this.findSessionInfo(sessionId))),
        ),
      onChange: (sessionId) => this.boardEvents?.touch(sessionId),
      onError: () => console.warn('Could not start the queued session.'),
    })
    this.mobileOperations = new MobileOperationService()
    this.multiAgents = new MultiAgentService({
      path: join(dataDir, 'pisper-agents.json'),
      // 子代理的对话记录（只读查看用），跟着父会话删除。
      transcriptDir: join(dataDir, 'pisper-agent-transcripts'),
      // 子代理的长结果整份存这里，完成通知只带开头和路径；同样跟着子代理记录与父会话删除。
      reportDir: join(dataDir, 'pisper-agent-reports'),
      agentDir: this.dataDir,
      getModelRuntime: () => this.modelRuntime,
      getSettingsManager: () => this.settingsManager,
      // 子代理与会话用同一份阈值（百分比或绝对 token），换模型时按那个窗口再折算。
      getCompactionThresholdPercent: () => this.compactionThreshold,
      createSession: (options) =>
        createSessionWithTransientStreamRetry(createAgentSession, options),
      createResourceLoader: ({ cwd: childCwd, appendSystemPrompt, skillPaths }) =>
        this.skills.createResourceLoader(childCwd, {
          appendSystemPrompt,
          extraSkillPaths: skillPaths || [],
        }),
      // 子代理和主会话装的是同一套扩展：它的大块输出存进父会话的存档。
      onChildSession: (childSessionId, parentSessionId) =>
        this.toolOutputs.link(childSessionId, parentSessionId),
    })
    this.teamWorkflows = new TeamWorkflowService({ path: join(dataDir, 'pisper-teams.json') })
    // Bot 的电脑（B6）：本机之外已配对的执行节点，以及它们连回来的长轮询中枢。
    this.environments = new EnvironmentService({ path: join(dataDir, 'pisper-environments.json') })
    this.executorHub = new ExecutorHub()
    // 远程机器里走 SSH 的那些：存怎么连；密钥留给系统的 ssh，选了密码登录的密码单独 0600 存放。
    this.sshMachines = new SshMachineService({
      path: join(dataDir, 'pisper-ssh-machines.json'),
      dataDir,
    })
    // Bot 注册表（B1）。Bot 就是一个长期会话加上它的设定（指令、工具范围、电脑与目录、权限、渠道）：
    // 运行时按会话找到 Bot 并套用设定（botForSession），渠道与定时任务把话发进这个会话（messageBot）。
    this.botHistory = new BotHistory({ dataDir })
    this.bots = new BotService({
      history: this.botHistory,
      path: join(dataDir, 'pisper-bots.json'),
      validateDirectory: (input) => resolveDirectory(input, this.cwd),
      getEnvironment: (id) => this.environments.get(id),
      // 正在说话、或还有子 agent 在干活的 Bot 不能删除：先停下（群里的席位也算）。
      isBusy: (botId) => {
        const bot = this.bots.get(botId)
        return Boolean(
          bot &&
          this.botSessionIds(bot).some(
            (sessionId) =>
              this.botChannelTurns?.has(sessionId) ||
              this.sessionRunIsActive(sessionId) ||
              this.multiAgents.hasActive(sessionId) ||
              this.botCommands?.hasActive(sessionId),
          ),
        )
      },
    })
    // Bot 群聊：一份共用的聊天记录，每个 Bot 在每个群里一条席位会话（见 room-methods.mjs）。
    // 群里有页面要显示的东西变了：经看板事件流推一帧 room（不带正文），页面再去取增量。
    this.rooms = new RoomService({
      dataDir,
      onChange: (roomId, scope) => this.roomStoreChanged?.(roomId, scope),
    })
    // 每个 Bot 的记忆是引擎里的一个独立空间：只写自己的，全局默认只读。
    this.botMemory = new BotMemoryService({
      dataDir,
      memory: this.memory,
      waitForMemory: () => this.waitForInitialization('memory'),
      getBotName: (id) => this.bots?.get(id)?.name || '',
    })
    // 每个 Bot 自己写的技能（做完复盘写入，它派出的子 agent 自动带上）。
    this.botSkills = new BotSkillService({ dataDir, history: this.botHistory })
    // Bot 之间的来往（只在内存里）：哪条链在等谁回话、跳数与频率限制。
    this.botLinks = new BotLinkService()
    // Bot 对话转到后台的命令：跑完把结果交回对话（和子 agent 做完一样）。
    this.botCommands = new BotCommandJobs({
      onFinished: (sessionId, job) =>
        this.injectParentNotice(sessionId, botCommandResultPrompt(job)),
    })
    // 主动巡看与每日简报的上次时间（每个 Bot 一个小文件）；计时器在初始化完成后启动。
    this.botProactive = new BotProactiveStore({ dataDir })
    this.botProactiveTimer = null
    this.modelListRefresh = null
    // 这一轮是从哪个聊天叫起来的：审批、提问与回复都回到那里（只在内存里，这一轮结束就清掉）。
    this.botChatOrigins = new Map()
    // bot_notify 最近一小时发过的时间（按 Bot），防止它一轮轮地刷屏。
    this.botNotifyTimes = new Map()
    // 渠道、定时、别的 Bot 叫起来的那一轮：运行开始时取走，写到 value.botTurnTrust。
    this.botPendingTrust = new Map()
    this.multiAgents.setCompletionNotifier((agent) => this.injectAgentCompletion(agent))
    this.sessionMetaWrite = Promise.resolve()
    this.usageLedger = { days: {}, sessionScans: {} }
    this.usageWrite = Promise.resolve()
    this.assetIndex = { assets: [] }
    this.assetWrite = Promise.resolve()
    this.assetIndexDirty = false
    this.assetReconcile = Promise.resolve(false)
    this.providerState = { refreshPromise: null }
    Object.defineProperty(this, 'providerModelRefreshPromise', {
      configurable: true,
      get: () => this.providerState.refreshPromise,
      set: (value) => {
        this.providerState.refreshPromise = value
      },
    })
    this.agentWakeupTimers = new Map()
    this.assetProjectionRevision = 0
    this.streamProjection = new StreamProjection({
      cwd: this.cwd,
      sessions: () => this.sessions,
      liveSessions: () => this.liveSessions,
      startingRuns: () => this.startingRuns,
      sessionMeta: () => this.sessionMeta,
      assetIndex: () => this.assetIndex,
      getAssetRevision: () => this.assetProjectionRevision,
      getExecutionMode: (id) => this.getSessionExecutionMode(id),
      goals: { get: (id) => this.goals.get(id) },
      plans: { get: (id) => this.plans.get(id) },
      teamWorkflows: { get: (id) => this.getTeamProjection(id, { compact: true }) },
      multiAgents: { summaries: (id) => this.multiAgents.summaries(id) },
      permissions: { getPending: (id) => this.permissions.getPending(id) },
      questions: { getPending: (id) => this.questions.getPending(id) },
      coordination: {
        revision: () => this.workspaceCoordination?.revision || 0,
        projection: (id, cwd) => this.workspaceCoordination?.projection(id, cwd) || null,
      },
      settingsManager: () => this.settingsManager,
      modelRuntime: () => this.modelRuntime,
      compactionThreshold: () => this.compactionThreshold,
      compactionThresholdPercent: () => this.compactionThresholdPercent,
      findSessionInfo: (id) => this.findSessionInfo(id),
      openStoredSession: (path) => this.openStoredSession(path),
      touchSessionRuntime: (value) => this.touchSessionRuntime(value),
      saveSessionMeta: () => this.saveSessionMeta(),
      history: () => ({
        cache: this.sessionHistoryCache,
        paths: this.sessionHistoryPaths,
        contextUsageCache: this.sessionContextUsageCache,
        readChunkBytes: this.sessionHistoryReadChunkBytes,
        maxEntries: this.maxSessionHistoryCacheEntries,
        maxSourceBytes: this.maxSessionHistoryCacheSourceBytes,
        maxEstimatedBytes: this.maxSessionHistoryCacheEstimatedBytes,
      }),
      onInvalidate: (id) => this.boardEvents?.touch(id),
    })
    // 看板卡片摘要（事件增量维护）与看板事件流集线器；两者构造时都不启动任何定时器。
    this.sessionCards = new SessionCardSummaries({
      loadChangeSummary: (id) => this.getSessionChangeSummary(id),
      persist: (id, card, { save }) => this.persistBoardCard(id, card, save),
      onChange: (id) => this.boardEvents?.touch(id),
    })
    this.boardEvents = new BoardEventHub({
      listItems: (ids) => this.boardHubItems(ids),
      // 席位会话的每次变化都“可能”改了群页面（在做哪一步、等你批准）：交给群聊判断，签名没变不发帧。
      onTouch: (id) => this.roomSeatTouched?.(id),
      roomState: (roomId) => this.roomLiveState?.(roomId) ?? null,
      snapshotLimit: BOARD_SNAPSHOT_LIMIT,
      onError: () => console.warn('Could not refresh the board event stream.'),
    })
    this.toolActivation = new ToolActivation({
      getSessionMeta: () => this.sessionMeta,
      saveSessionMeta: () => this.saveSessionMeta(),
      getGoal: (id) => this.goals.get(id),
      promoteTools: (value, names) => this.promoteSessionTools(value, names),
      hasSubagents: (id) =>
        Boolean(
          this.multiAgents?.list?.(id)?.length ||
          this.multiAgents?.summaries?.(id)?.length ||
          this.teamWorkflows?.isActive?.(id),
        ),
    })
    this.lifecycleState = {}
    for (const property of [
      'maxResidentSessionRuntimes',
      'sessionRuntimeIdleTtlMs',
      'maxSessionHistoryCacheEntries',
      'maxSessionHistoryCacheSourceBytes',
      'maxSessionHistoryCacheEstimatedBytes',
      'sessionRuntimeVersion',
      'storedSessionsCache',
      'storedSessionsUpserts',
      'storedSessionsDeletes',
    ]) {
      Object.defineProperty(this.lifecycleState, property, {
        enumerable: true,
        get: () => this[property],
        set: (value) => {
          this[property] = value
        },
      })
    }
    this.sessionTrash = new SessionTrash({
      dataDir: this.dataDir,
      lookup: (ids) => this.listSessions({ ids }),
      busy: (id) =>
        this.sessionRuntimeIsProtected(id, this.sessions.get(id)) ||
        Boolean(this.sessionQueue?.summary(id)),
      purge: (id) => this.deleteSession(id),
      changed: (ids) => {
        for (const id of ids) this.boardEvents?.touch(id)
        this.boardEvents?.catalogChanged()
      },
    })
    this.sessionLifecycle = new SessionLifecycle({
      isTrashed: (id) => this.sessionTrash.has(id),
      cwd: this.cwd,
      sessionDir: this.sessionDir,
      sessions: this.sessions,
      pendingSessions: this.pendingSessions,
      liveSessions: this.liveSessions,
      startingRuns: this.startingRuns,
      sessionHistoryCache: this.sessionHistoryCache,
      sessionHistoryPaths: this.sessionHistoryPaths,
      sessionContextUsageCache: this.sessionContextUsageCache,
      agentWakeupTimers: this.agentWakeupTimers,
      getSessionMeta: () => this.sessionMeta,
      getSettingsManager: () => this.settingsManager,
      getGoals: () => this.goals,
      getPlans: () => this.plans,
      getMultiAgents: () => this.multiAgents,
      getBotCommands: () => this.botCommands,
      getTeamWorkflows: () => ({
        get: (id) => this.getTeamProjection(id, { compact: true }),
        remove: (id) => this.teamWorkflows.remove(id),
      }),
      getPermissions: () => this.permissions,
      getQuestions: () => this.questions,
      getSessionQueue: () => this.sessionQueue,
      getBrowserAutomation: () => this.browserAutomation,
      getExecutionMode: (id) => this.getSessionExecutionMode(id),
      resolveDirectory,
      cleanSessionTitle,
      listStoredSessions: (options) => this.listStoredSessions(options),
      upsertStoredSession: (info) => this.upsertStoredSession(info),
      openStoredSession: (path) => this.openStoredSession(path),
      saveSessionMeta: () => this.saveSessionMeta(),
      saveUsageLedger: () => this.saveUsageLedger(),
      getUsageLedger: () => this.usageLedger,
      createSessionRuntime: (manager, name, signal) =>
        this.createSessionRuntime(manager, name, signal),
      markSessionTracked: (id, cwd) => this.getFileChangesService().markSessionTracked(id, cwd),
      setSessionModel: (id, provider, model) => this.setSessionModel(id, provider, model),
      syncGoalTools: (value, goal) => this.syncGoalTools(value, goal),
      pauseSessionGoal: (id) => this.pauseSessionGoal(id),
      invalidateProjection: (id, scopes) => this.streamProjection.invalidate(id, scopes),
      getRuntimeState: () => this.lifecycleState,
      setRuntimeVersion: (version) => {
        this.sessionRuntimeVersion = version
      },
      projectlessRoot: this.dataDir ? projectlessChatsRoot(this.dataDir) : '',
    })
    this.sideChats = new SideChatService({
      getMetadata: () => this.sessionMeta,
      saveMetadata: () => this.saveSessionMeta(),
      // 扫描侧聊寿命只读轻量元数据；不因后台清理加载全部会话正文。
      hasSession: async (id) =>
        Boolean(
          this.sessionMeta[id] ||
          this.sessions.has(id) ||
          this.pendingSessions.has(id) ||
          (await this.findSessionInfo(id)),
        ),
      getSummary: async (id) =>
        (await this.sessionLifecycle.listSessions({ includeSideChats: true })).find(
          (session) => session.id === id,
        ) || null,
      createSession: ({ id, cwd, metadata }) =>
        this.sessionLifecycle.createSession('Side chat', cwd, { id, metadata }),
      deleteSession: (id) => this.deleteSession(id),
      isProtected: (id) => this.sessionRuntimeIsProtected(id, this.sessions.get(id)),
    })
    this.providerPreferences = new ProviderPreferences({
      authPath: this.authPath,
      modelsPath: this.modelsPath,
      appConfigPath: this.appConfigPath,
      providerUserAgent: this.providerUserAgent,
      providerModelDiscovery: this.providerModelDiscovery,
      providerModelCatalog: this.providerModelCatalog,
      providerKeyring: this.providerKeyring,
      modelMetadata: this.modelMetadata,
      getModelRuntime: () => this.modelRuntime,
      setModelRuntime: (runtime) => {
        this.modelRuntime = runtime
      },
      getSettingsManager: () => this.settingsManager,
      getSession: (id) => this.getOrCreateSession(id),
      isSessionRunActive: (id, value) => this.sessionRunIsActive(id, value),
      contextUsage: (session, compaction) => this.compactionAwareContextUsage(session, compaction),
      invalidateProjection: (id, scopes) => {
        if (scopes?.allUsage) this.streamProjection.invalidateAllUsage()
        else this.streamProjection.invalidate(id, scopes)
      },
      invalidateSessionRuntimes: () => this.invalidateSessionRuntimes(),
      reloadModelRuntime: () => this.reloadModelRuntime(),
      getConfig: () => this.getConfig(),
      discoverProviderModels: (id, input) => this.discoverProviderModels(id, input),
      reconcileDefaultModel: () => this.reconcileDefaultModel(),
      providerState: this.providerState,
    })
    this.providerOAuth = new ProviderOAuthService({
      getModelRuntime: () => this.modelRuntime,
      authPath: this.authPath,
      appConfigPath: this.appConfigPath,
      onLoginSucceeded: async (providerId) =>
        this.providerPreferences.withConfigurationWrite(async () => {
          // 登录成功后若之前被手动停用，自动重新启用并同步默认模型。
          const appConfig = await readJson(this.appConfigPath, { disabledProviders: [] })
          const disabled = Array.isArray(appConfig.disabledProviders)
            ? appConfig.disabledProviders
            : []
          if (disabled.includes(providerId)) {
            await writeJsonAtomic(this.appConfigPath, {
              ...appConfig,
              disabledProviders: disabled.filter((item) => item !== providerId),
            })
          }
          await this.reloadModelRuntime()
          this.invalidateSessionRuntimes()
          await this.reconcileDefaultModel()
          return this.getConfig()
        }),
      onLogoutSucceeded: async () =>
        this.providerPreferences.withConfigurationWrite(async () => {
          await this.reloadModelRuntime()
          this.invalidateSessionRuntimes()
          await this.reconcileDefaultModel()
          return this.getConfig()
        }),
    })
  }

  // 百分比字段始终与对象里的 percent 对齐：旧读者仍看 compactionThresholdPercent。
  applyCompactionThreshold(threshold) {
    this.compactionThreshold = threshold
    this.compactionThresholdPercent = threshold.percent
  }

  async init(options = {}) {
    const startup = prepareRuntimeInitialization(this, options)
    const { stage, attempt } = startup

    stage('filesystem')
    // 先把读不了的数据文件挪开：后面每个服务读到的都是能解析的内容。
    await attempt('dataCheck', async () => {
      this.startupReport.setAside.push(...(await checkDataFiles(this.dataDir)))
    })
    // 建目录与清理旧数据，保证后续文件读写路径都存在。会话目录建不出来就没法继续。
    await attempt('sessionDir', () => mkdir(this.sessionDir, { recursive: true }), {
      required: true,
    })
    await attempt('assetsDir', () => mkdir(this.assetsDir, { recursive: true }))
    await attempt('spriteEngines', () => this.spriteEngines.init())
    await attempt('workflowMedia', () => this.workflowMedia.init())
    // 旧模型目录删不掉（Windows 上可能被占用）只是多占点磁盘，下次启动再试。
    await attempt('legacyCleanup', () => cleanupRemovedLocalEmbeddingData(this.dataDir))

    stage('session-state')
    await this.sessionTrash.init()
    // 只加载轻量状态；会话正文等用户真正请求列表或恢复会话时再读取。
    await attempt(
      'sessionState',
      async () => {
        this.sessionMeta = await readJson(this.sessionMetaPath, {})
        this.usageLedger = await readJson(this.usagePath, { days: {}, sessionScans: {} })
        this.usageLedger.days ||= {}
        this.usageLedger.sessionScans ||= {}
      },
      { files: ['pisper-sessions.json', 'pisper-usage.json'] },
    )
    // 会话之间的留言：会话页要显示还没处理的留言。读不了就当没有。
    await attempt('sessionMessages', () => this.getWorkspaceCoordination().load(), {
      files: ['session-messages.json'],
    })
    await attempt(
      'assetIndex',
      async () => {
        this.assetIndex = await readJson(this.assetIndexPath, { assets: [] })
        this.assetIndex.assets = Array.isArray(this.assetIndex.assets) ? this.assetIndex.assets : []
        this.startAssetReconciliation()
      },
      { files: ['pisper-assets.json'] },
    )
    await attempt(
      'appConfig',
      async () => {
        const appConfig = await readJson(this.appConfigPath, {})
        // 旧配置只有 compactionThresholdPercent；新配置以 compactionThreshold 为准，百分比字段仍写回。
        this.applyCompactionThreshold(
          normalizeCompactionThreshold(
            appConfig.compactionThreshold ?? appConfig.compactionThresholdPercent,
          ),
        )
        this.betaFeatureFlags = normalizeStoredBetaFlags(appConfig.betaFeatures)
      },
      { files: ['pisper.json'] },
    )

    stage('providers')
    // 兼容历史 KimiCode Provider 配置，再加载模型目录/元数据。
    await attempt('providerMigration', () =>
      migrateKimiCodeProvider({
        authPath: this.authPath,
        modelsPath: this.modelsPath,
        settingsPath: this.settingsPath,
        appConfigPath: this.appConfigPath,
      }),
    )
    await attempt('providerCatalog', () => this.providerModelCatalog.init(), {
      files: ['pisper-provider-models.json'],
    })
    await attempt('modelMetadata', () => this.modelMetadata.init(), {
      files: ['pisper-model-metadata.json'],
    })
    await attempt(
      'settings',
      () => {
        this.settingsManager = SettingsManager.create(this.cwd, this.dataDir)
      },
      { files: ['settings.json'], required: true },
    )

    stage('skills')
    await attempt('skills', () => this.skills.init(), { files: ['pisper-skills.json'] })
    stage('mcp')
    await attempt('mcp', () => this.mcp.init(), { files: ['pisper-mcp.json'] })
    stage('default-tools')
    await attempt('toolPlugins', () => this.initializeToolPlugins(), {
      files: ['pisper-plugins.json'],
    })

    stage('model-runtime')
    // 模型运行时就绪后对齐默认模型，再初始化记忆（记忆的语义摘要依赖模型）。
    // 模型配置读不了时应用仍要能打开：用户得进设置页重新配置。
    await attempt(
      'modelRuntime',
      async () => {
        await this.reloadModelRuntime()
        await this.reconcileDefaultModel()
      },
      { files: ['models.json'] },
    )
    await startup.initializeRequiredMemory()

    stage('automation-services')
    // 移动嵌入宿主仍使用这些同源服务对象，但只初始化能力清单允许的模块。
    const { features } = this.capabilities
    if (features.goals)
      await attempt('goals', () => this.goals.init({ pauseActive: true }), {
        files: ['pisper-goals.json'],
      })
    if (features.plans)
      await attempt('plans', () => this.plans.init(), {
        files: ['pisper-plans.json', 'pisper-task-lists.json'],
      })
    if (features.multiAgent)
      await attempt('multiAgents', () => this.multiAgents.init(), {
        files: ['pisper-agents.json'],
      })
    // 超过 7 天的工具输出存档：启动后稍等再清，之后每天一次，不占启动时间。
    this.toolOutputs.startSweeping()
    if (features.goals && features.multiAgent)
      await attempt('teamWorkflows', () => this.teamWorkflows.init({ pauseActive: true }), {
        files: ['pisper-teams.json'],
      })
    if (features.channels)
      await attempt('channels', () => this.channels.init(), { files: ['pisper-channels.json'] })
    if (features.workflows)
      await attempt('workflows', () => this.workflows.init(), { files: ['pisper-workflows.json'] })
    if (features.schedules)
      await attempt('schedules', () => this.schedules.init(), { files: ['pisper-schedules.json'] })
    if (features.bots || features.remoteMachines)
      await attempt('environments', () => this.environments.init(), {
        files: ['pisper-environments.json'],
      })
    if (features.remoteMachines)
      await attempt('sshMachines', () => this.sshMachines.init(), {
        files: ['pisper-ssh-machines.json', 'pisper-ssh-secrets.json'],
      })
    if (features.bots)
      await attempt('bots', () => this.bots.init(), { files: ['pisper-bots.json'] })
    if (features.bots)
      await attempt('rooms', () => this.rooms.init(), { files: ['pisper-rooms.json'] })
    await attempt('pendingQuestions', () => this.restorePendingQuestions(), {
      files: ['pisper-pending-questions.json'],
    })
    await attempt('sideChats', () => this.sideChats.sweep())
    void this.sessionTrash.sweep().catch(() => console.warn('Session trash cleanup will retry.'))
    this.startSessionRuntimeSweeper()
    this.startBotProactiveTimer()
    this.startModelListRefresh()
    await startup.complete()
    // 排队恢复放在就绪之后：前置会话的那一轮已随上次进程结束，等它的会话现在启动（后台进行，不拖住启动）。
    if (this.capabilities.features.sessionQueue)
      void this.sessionQueue
        .resume()
        .catch(() => console.warn('Could not resume the session queue.'))
    // 群里上次退出时手上还有活的 Bot 接着做（同样在就绪之后、后台进行）。
    if (features.bots)
      void this.resumeRoomWork?.().catch(() => console.warn('[rooms] Could not resume room work.'))
  }

  async waitForInitialization(service) {
    if (service === 'memory') await this.memoryReady
  }

  async reloadModelRuntime() {
    // 委托给 ProviderPreferences：统一处理 Provider 鉴权与模型运行时装配。
    return this.providerPreferences.reload()
  }

  getTeamProjection(sessionId, options) {
    return projectGoalTeam(this.teamWorkflows.get(sessionId), this.goals.get(sessionId), options)
  }

  getLiveTeamProjection(id, goal = this.goals.get(id)) {
    // 事件沿用本轮策略，避免后台成员更新重新附加普通轮次已清除的旧团队。
    const attach = this.liveSessions.get(id)?.attachTeam ?? shouldAttachTeamSnapshot({ goal })
    return projectGoalTeam(attach ? this.teamWorkflows.get(id) : null, goal, { compact: true })
  }

  // 目标状态变化时：更新实时状态、失效投影缓存，并通知前端（goal_update 事件）。
  emitGoalUpdate(sessionId, goal, send = this.goalEmitters.get(sessionId)) {
    const live = this.liveSessions.get(sessionId)
    const team = this.getLiveTeamProjection(sessionId, goal)
    if (live) {
      live.goal = goal || null
      live.team = team
    }
    this.streamProjection.invalidate(sessionId, { transcript: false, activity: true, usage: false })
    try {
      send?.('goal_update', { sessionId, goal: goal || null, team })
    } catch {}
  }

  // 计划更新：对比新旧计划生成变更摘要（livePlanChanges）供前端增量展示。
  emitPlanUpdate(sessionId, plan, send = this.planEmitters.get(sessionId)) {
    const live = this.liveSessions.get(sessionId)
    const nextPlan = plan || this.plans.get(sessionId)
    const updatedAt = nextPlan?.updatedAt || new Date().toISOString()
    const currentActivity = {
      type: 'plan',
      plan: nextPlan,
      changes: livePlanChanges(live?.plan, nextPlan),
      updatedAt,
    }
    if (live) {
      live.plan = nextPlan
      setLiveActivity(live, currentActivity)
    }
    this.streamProjection.invalidate(sessionId, { transcript: false, activity: true, usage: false })
    try {
      send?.('plan_update', { sessionId, plan: nextPlan, currentActivity })
    } catch {}
  }

  // Agent 状态更新：把多 Agent 摘要同步进实时状态，并推送给前端活动流。
  emitAgentUpdate(sessionId, agent, send = this.agentEmitters.get(sessionId)) {
    const activeRuntime = this.sessions?.get?.(sessionId)
    if (
      activeRuntime?.session &&
      !activeRuntime.conversationOnly &&
      !activeRuntime.session.getActiveToolNames?.().includes('wait_agent')
    ) {
      // 首次派生出子代理时立即展开 wait_agent / send_message 等管理工具，供下一轮直接使用。
      this.syncGoalTools?.(activeRuntime, this.goals?.get?.(sessionId))
    }
    if (
      this.sideChats?.isSideChat(sessionId) &&
      ['completed', 'failed', 'interrupted'].includes(agent?.status)
    ) {
      // 父轮次结束后，子 Agent 仍可能继续执行；最后一次完成也属于侧聊活动。
      void this.sideChats.touch(sessionId).catch(() => {
        console.warn('Could not save side chat activity time.')
      })
    }
    const allAgents = this.multiAgents.summaries(sessionId)
    const updatedAgent = allAgents.find((item) => item.id === agent?.id) || null
    const agents = allAgents.filter((item) =>
      ['queued', 'starting', 'running'].includes(item.status),
    )
    const live = this.liveSessions.get(sessionId)
    const team = this.getLiveTeamProjection(sessionId)
    const { communication, currentActivity } = multiAgentUpdateActivity(
      agent,
      updatedAgent,
      live?.currentActivity,
    )
    if (live) {
      live.agents = agents
      live.team = team
      if (updatedAgent) {
        live.activityFeed = pushLiveActivity(live.activityFeed, currentActivity)
        if (live.currentActivity?.type !== 'tool') live.currentActivity = currentActivity
      }
    }
    this.streamProjection.invalidate(sessionId, { transcript: false, activity: true, usage: false })
    try {
      send?.('agent_update', {
        sessionId,
        agent: updatedAgent,
        agents,
        team,
        currentActivity,
        communication,
      })
    } catch {}
  }

  getSessionExecutionMode(sessionId) {
    return normalizeExecutionMode(
      this.sessionMeta[sessionId]?.executionMode,
      DEFAULT_EXECUTION_MODE,
    )
  }

  // 列出磁盘上的全部会话：带缓存与并发去重（同一次扫描只跑一遍）。
  listStoredSessions({ refresh = false } = {}) {
    if (this.storedSessionsPromise) return this.storedSessionsPromise
    if (!refresh && this.storedSessionsCache) return Promise.resolve(this.storedSessionsCache)
    // 扫描可能已读过正在变更的文件。合并首次读取前和扫描期间的写入，删除优先。
    const upserts = (this.storedSessionsUpserts ??= new Map())
    const deletes = (this.storedSessionsDeletes = new Set())
    const scan = SessionManager.listAll(this.sessionDir)
      .then((sessions) => {
        this.storedSessionsCache = mergeStoredSessionScan(sessions, upserts, deletes)
        return this.storedSessionsCache
      })
      .finally(() => {
        this.storedSessionsPromise = null
        this.storedSessionsDeletes = null
        if (this.storedSessionsCache) this.storedSessionsUpserts = null
      })
    this.storedSessionsPromise = scan
    return scan
  }

  upsertStoredSession(info) {
    // 只做增量插入，避免新建/物化单个会话时全量重扫所有会话文件。
    if (this.storedSessionsDeletes?.has(info.id)) return
    if (!this.storedSessionsCache) this.storedSessionsUpserts ??= new Map()
    upsertStoredSessionCache(this.storedSessionsCache, info)
    this.storedSessionsUpserts?.set(info.id, info)
  }

  openStoredSession(path) {
    return SessionManager.open(path, this.sessionDir)
  }

  optionalToolNames(value) {
    return this.toolActivation.optionalToolNames(value)
  }

  syncGoalTools(value, goal) {
    return this.toolActivation.syncGoalTools(value, goal)
  }

  async promoteSessionTools(value, toolNames = []) {
    return this.toolActivation.promoteSessionTools(value, toolNames)
  }

  async selectToolsForMessage(value, message, options = {}) {
    if (this.toolActivation) {
      return this.toolActivation.selectToolsForMessage(value, message, options)
    }
    const requested = [
      ...new Set(
        (Array.isArray(options.requestedToolNames) ? options.requestedToolNames : [])
          .map((name) => String(name || '').trim())
          .filter(Boolean),
      ),
    ]
    value.requestedToolNames = options.preserveRequested
      ? [...new Set([...(value.requestedToolNames || []), ...requested])]
      : requested
    await this.promoteSessionTools(value, requested)
    return value.session.getActiveToolNames()
  }

  async pauseSessionGoal(id) {
    const goal = await this.goals.pause(id)
    if (goal?.mode === 'team') {
      await this.teamWorkflows.pause(id)
      this.multiAgents.abortParent(id, 'Team goal was paused; active members were stopped.')
    }
    const value = this.sessions.get(id)
    if (value) this.syncGoalTools(value, goal)
    this.emitGoalUpdate(id, goal)
    return goal
  }

  async setSessionGoalBudget(id, tokenBudget) {
    const goal = await this.goals.setBudget(id, tokenBudget)
    if (goal?.mode === 'team' && goal.status === 'budget_limited') {
      await this.teamWorkflows.markBudgetLimited(id, goal.teamTokenBudget)
      this.multiAgents.abortParent(
        id,
        'Team token budget was reached; remaining members were stopped.',
      )
    }
    const value = this.sessions.get(id)
    if (value) this.syncGoalTools(value, goal)
    this.emitGoalUpdate(id, goal)
    return goal
  }

  getSessionGoal(id) {
    return this.goals.get(id)
  }

  touchSessionRuntime(value) {
    return this.sessionLifecycle.touchSessionRuntime(value)
  }

  sessionRunIsActive(id, value = this.sessions.get(id)) {
    return this.sessionLifecycle.sessionRunIsActive(id, value)
  }

  sessionRuntimeIsProtected(id, value) {
    return this.sessionLifecycle.sessionRuntimeIsProtected(id, value)
  }

  disposeSessionRuntime(id, value, options) {
    return this.sessionLifecycle.disposeSessionRuntime(id, value, options)
  }

  evictIdleSessionRuntimes(exceptId = '', now = Date.now()) {
    return this.sessionLifecycle.evictIdleSessionRuntimes(exceptId, now)
  }

  startSessionRuntimeSweeper() {
    if (this.sessionRuntimeSweepTimer) return
    const intervalMs = Math.max(
      1_000,
      Number(this.sessionRuntimeSweepIntervalMs) || SESSION_RUNTIME_SWEEP_INTERVAL_MS,
    )
    this.sessionRuntimeSweepTimer = setInterval(() => {
      try {
        this.evictIdleSessionRuntimes()
      } catch {}
      void this.sessionTrash.sweep().catch(() => console.warn('Session trash cleanup will retry.'))
      void this.sideChats.sweep().catch(() => {
        // 后台清理失败可在下次扫描重试，不输出会话内容与个人路径。
        console.warn('Side chat cleanup failed; will retry later.')
      })
    }, intervalMs)
    this.sessionRuntimeSweepTimer.unref?.()
  }

  // 空闲刷新模型目录与 pi.dev 窗口数据；只在没有任何运行时动手，见 provider-model-refresh-scheduler。
  startModelListRefresh() {
    if (this.modelListRefresh) return
    this.modelListRefresh = new ProviderModelRefreshScheduler({
      isBusy: () => this.hasActiveWork(),
      refreshProviderModels: () => this.refreshProviderModels(),
      refreshModelMetadata: (maxAgeMs) =>
        this.providerModelCatalog.refreshMetadataIfStale(maxAgeMs),
    })
    this.modelListRefresh.start()
  }

  // 是否有会话在跑（含准备阶段）或子代理在执行：后台维护任务据此让路。
  hasActiveWork() {
    const ids = new Set([
      ...this.sessions.keys(),
      ...this.liveSessions.keys(),
      ...this.startingRuns.keys(),
    ])
    for (const id of ids) if (this.sessionRunIsActive(id)) return true
    return Boolean(this.multiAgents?.executingCount?.())
  }

  getRuntimeDiagnostics() {
    return {
      ...this.sessionLifecycle.getRuntimeDiagnostics(),
      projectionCache: this.streamProjection.cache.stats(),
      // 只增字段：子代理占用的并发槽位与上限，看板舰队计量浮层显示“子代理 x/4”。
      ...(this.multiAgents
        ? {
            subAgents: {
              running: this.multiAgents.executingCount(),
              maxConcurrent: this.multiAgents.maxConcurrent,
            },
          }
        : {}),
    }
  }

  async sessionWorkspaceCwd(id) {
    return this.sessionLifecycle.sessionWorkspaceCwd(id)
  }

  async disposeSessions() {
    this.providerOAuth?.dispose()
    return this.sessionLifecycle.disposeSessions()
  }

  invalidateSessionRuntimes() {
    return this.sessionLifecycle.invalidateSessionRuntimes()
  }

  refreshSessionRuntimes() {
    return this.sessionLifecycle.refreshSessionRuntimes()
  }

  // 会话元数据持久化：写盘串行化（链式 Promise），防止并发写覆盖。
  // 整份文件随会话数变大（几千个会话时几 MB），每次保存都要把它序列化一遍，所以：
  // - 已有一次排着、还没开始的写时不再排新的：它开始时才取内容，自然带上这次的改动；
  // - 内容在真正开始写的那一刻同步序列化（writeJsonAtomic 的第一步），不再先深拷贝一份。
  // 没有定时器，返回的 Promise 落定时这次改动一定已经在盘上（或写失败）。
  saveSessionMeta() {
    if (this.sessionMetaQueued) return this.sessionMetaQueued
    const queued = (this.sessionMetaWrite || Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (this.sessionMetaQueued === queued) this.sessionMetaQueued = null
        return writeJsonAtomic(this.sessionMetaPath, this.sessionMeta)
      })
    this.sessionMetaQueued = queued
    this.sessionMetaWrite = queued
    return queued
  }

  async markSessionTitle(id, name, manual) {
    this.sessionMeta[id] = { ...(this.sessionMeta[id] || {}), name, manual: Boolean(manual) }
    this.sessionLifecycle.syncStoredSessionSnapshot(id, this.sessions.get(id))
    await this.saveSessionMeta()
  }

  // 排队的会话要等前一个会话结束才发出首条消息：先按排队消息起名（与首条消息自动命名同一规则），
  // 列表、看板卡片和页头在排队期间就能认出这条任务，不显示“新会话”。手动改过标题则不动；
  // 起名失败不影响排队本身。
  async titleQueuedSession(id, message) {
    if (this.sessionMeta[id]?.manual) return
    const title = sessionTitleFromFirstMessage(message)
    await this.renameSession(id, title, { manual: false }).catch(() => null)
  }

  saveUsageLedger() {
    const snapshot = JSON.parse(JSON.stringify(this.usageLedger))
    this.usageWrite = this.usageWrite
      .catch(() => {})
      .then(() => writeJsonAtomic(this.usagePath, snapshot))
    return this.usageWrite
  }

  // 记录单条用量：同一 key 只记一次（幂等）；历史超过 45 天的按天清理。
  async recordUsage(day, key, usage) {
    if (!day || !key) return false
    const normalized = normalizedUsage(usage)
    if (!normalized.totalTokens && !normalized.input && !normalized.output) return false
    const days = this.usageLedger.days
    days[day] ||= { records: {} }
    days[day].records ||= {}
    if (days[day].records[key]) return false
    days[day].records[key] = normalized
    const retainedDays = Object.keys(days).sort().slice(-45)
    for (const existingDay of Object.keys(days)) {
      if (!retainedDays.includes(existingDay)) delete days[existingDay]
    }
    await this.saveUsageLedger()
    return true
  }

  // 增量扫描会话历史文件中的用量：从上次扫描位置继续读，按换行切分逐条解析，
  // 只在会话文件追加场景下工作，避免每次都全量重读。
  async scanSessionUsage(info, day) {
    const file = await stat(info.path)
    const scans = this.usageLedger.sessionScans
    const previous = scans[info.id]
    const records = this.usageLedger.days[day]?.records || {}
    const hasRecordedSessionUsage = Object.keys(records).some((key) =>
      key.startsWith(`session:${info.id}:`),
    )
    if (!previous && hasRecordedSessionUsage) {
      scans[info.id] = { path: info.path, size: file.size }
      return true
    }

    let offset =
      previous?.path === info.path && file.size >= Number(previous.size || 0)
        ? Number(previous.size || 0)
        : 0
    if (offset >= file.size) return false

    const handle = await open(info.path, 'r')
    let changed = false
    let position = offset
    let scannedUntil = offset
    let remainder = Buffer.alloc(0)
    try {
      while (position < file.size) {
        const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, file.size - position))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
        if (!bytesRead) break
        position += bytesRead
        const combined = remainder.length
          ? Buffer.concat([remainder, chunk.subarray(0, bytesRead)])
          : chunk.subarray(0, bytesRead)
        const newline = combined.lastIndexOf(0x0a)
        if (newline < 0) {
          remainder = combined
          continue
        }
        const complete = combined.subarray(0, newline).toString('utf8')
        remainder = combined.subarray(newline + 1)
        scannedUntil = position - remainder.length
        for (const line of complete.split('\n')) {
          if (!line.trim()) continue
          try {
            const entry = JSON.parse(line.trimEnd())
            if (
              entry.type !== 'message' ||
              entry.message?.role !== 'assistant' ||
              !entry.message.usage
            )
              continue
            const timestamp = entry.message.timestamp || entry.timestamp
            if (localDayKey(timestamp) !== day) continue
            const key = `session:${info.id}:${entry.id}`
            this.usageLedger.days[day] ||= { records: {} }
            this.usageLedger.days[day].records ||= {}
            if (this.usageLedger.days[day].records[key]) continue
            this.usageLedger.days[day].records[key] = normalizedUsage(entry.message.usage)
            changed = true
          } catch {
            // Ignore malformed or partially written history lines.
          }
        }
      }
    } finally {
      await handle.close()
    }
    if (scannedUntil !== Number(previous?.size || 0) || previous?.path !== info.path) {
      scans[info.id] = { path: info.path, size: scannedUntil }
      changed = true
    }
    return changed
  }

  // 汇总今日用量：先增量扫描今日有改动的会话，再聚合各记录。
  async getTodayUsage() {
    const day = localDayKey()
    const sessions = await this.listStoredSessions()
    let changed = false
    for (const info of sessions) {
      if (localDayKey(info.modified) !== day) continue
      if (await this.scanSessionUsage(info, day)) changed = true
    }
    if (changed) await this.saveUsageLedger()
    const totals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 0,
    }
    for (const usage of Object.values(this.usageLedger.days[day]?.records || {}))
      addUsage(totals, usage)
    return { day, ...totals }
  }

  // 资产索引保存：版本号递增并失效资产投影缓存，写盘同样串行化。
  saveAssetIndex() {
    this.assetIndexDirty = false
    this.assetProjectionRevision += 1
    this.streamProjection.invalidateAssets()
    const snapshot = structuredClone(this.assetIndex)
    this.assetWrite = this.assetWrite
      .catch(() => {})
      .then(() => writeJsonAtomic(this.assetIndexPath, snapshot))
      .catch((error) => {
        // 没写上：标回“有改动”，下一次 flush 再写，不能只留在内存里等重启丢掉。
        this.assetIndexDirty = true
        throw error
      })
    return this.assetWrite
  }

  // 只迁移一次：之后的资产在归档时就带上了标记。放在对账之后，要动资产的操作都会等它完成。
  async migrateLegacyReplyAssets() {
    if (this.assetIndex.replyVisibilityVersion >= REPLY_VISIBILITY_VERSION) return
    await hideLegacyReplyAssets(this.assetIndex.assets)
    this.assetIndex.replyVisibilityVersion = REPLY_VISIBILITY_VERSION
    await this.saveAssetIndex()
  }

  // 启动时对账资产索引：删除磁盘上已不存在的孤儿资产记录。
  startAssetReconciliation() {
    this.assetReconcile = Promise.resolve()
      .then(() => {
        const assets = structuredClone(this.assetIndex.assets)
        return assetStorage.reconcileAssetIndex({
          assets,
          assetsDir: this.assetsDir,
          save: async () => {
            this.assetIndex.assets = assets
            await this.saveAssetIndex()
          },
        })
      })
      .then(async (changed) => {
        // 迁移失败只是旧回复多显示一些附件，不影响对账结果；下次启动再试。
        await this.migrateLegacyReplyAssets().catch(() => {})
        return changed
      })
      .catch(() => false)
    return this.assetReconcile
  }

  publicAsset(asset) {
    return assetStorage.publicAsset(asset)
  }

  // 创建资产（上传文件或链接）：链接去重后直接入库；文件走 base64 存储。
  async createAsset(input) {
    await this.assetReconcile
    const now = new Date().toISOString()
    const source = String(input.source || 'upload')
    if (input.kind === 'link' || input.url) {
      const url = new URL(String(input.url || ''))
      if (!['http:', 'https:'].includes(url.protocol))
        throw pisperError('invalid', 'url', 'only http or https')
      const existing = this.assetIndex.assets.find(
        (asset) => asset.kind === 'link' && asset.url === url.href,
      )
      if (existing) return this.publicAsset(existing)
      const asset = {
        id: randomUUID(),
        kind: 'link',
        name: safeAttachmentName(input.name || url.hostname),
        url: url.href,
        mimeType: 'text/uri-list',
        size: 0,
        source,
        sessionId: input.sessionId || '',
        sessionName: input.sessionName || '',
        created: now,
        modified: now,
      }
      this.assetIndex.assets.unshift(asset)
      await this.saveAssetIndex()
      return this.publicAsset(asset)
    }

    const name = safeAttachmentName(input.name)
    const buffer =
      input.text !== undefined
        ? Buffer.from(String(input.text), 'utf8')
        : Buffer.from(String(input.data || ''), 'base64')
    if (!buffer.length) throw pisperError('invalid', 'file', `${name} is empty`)
    if (buffer.length > MAX_ASSET_BYTES)
      throw pisperError('too_large', 'file', `${name}: max 24 MB`)
    const mimeType = String(input.mimeType || mimeFromName(name))
    const kind =
      mimeType.startsWith('image/') || IMAGE_EXTENSIONS.has(extname(name).toLowerCase())
        ? 'image'
        : 'file'
    const asset = await assetStorage.storeAssetBuffer({
      assets: this.assetIndex.assets,
      assetsDir: this.assetsDir,
      buffer,
      name,
      kind,
      mimeType,
      source,
      sessionId: input.sessionId,
      sessionName: input.sessionName,
      created: now,
    })
    await this.saveAssetIndex()
    return this.publicAsset(asset)
  }

  // 工具预览图异步归档：从工具结果提取图像（内容内联图或已落盘的 details.path），
  // 存为资产后通过 tool_update 补发 previewImage。事件回调是同步的，归档只能后置；
  // 因此在下发前校验 live 会话未被替换，避免旧轮次的活动卡片被晚到的帧覆盖。
  // 具体提取/归档/补发逻辑在 tool-preview-images.mjs，这里只注入运行时依赖。
  attachToolPreviewImage({ live, session, sessionName, toolCallId, toolName, result, emit }) {
    void dispatchToolPreviewImage(
      {
        archivePreview: async (part) => {
          await this.assetReconcile
          const asset = await archivePreviewImagePart(part, {
            assets: this.assetIndex.assets,
            assetsDir: this.assetsDir,
            sessionId: session.sessionId,
            sessionName,
            created: new Date().toISOString(),
          })
          if (asset) await this.saveAssetIndex()
          return asset
        },
        findAssetByFilePath: (filePath) =>
          assetStorage.findAssetByFilePath(this.assetIndex.assets, filePath),
        isLiveSessionCurrent: () => this.liveSessions.get(session.sessionId) === live,
        resolve,
      },
      { live, toolCallId, toolName, result, emit },
    )
  }

  // deferSave：一批文件（一条命令的产物）只在最后由 flushGeneratedAssets 写一次索引。
  async recordGeneratedFile(
    sessionId,
    value,
    filePath,
    { hiddenInReply = false, deferSave = false } = {},
  ) {
    await this.assetReconcile
    const name = basename(filePath)
    const known = this.assetIndex.assets.length
    const asset = await assetStorage.archiveGeneratedAsset({
      assets: this.assetIndex.assets,
      assetsDir: this.assetsDir,
      filePath,
      kind: IMAGE_EXTENSIONS.has(extname(name).toLowerCase()) ? 'image' : 'file',
      mimeType: mimeFromName(filePath),
      sessionId,
      sessionName: value.name,
      hiddenInReply,
    })
    if (!asset) return null
    // 已归档过、又不挂到回复上的文件什么都没变（更新代码、重复构建）：不写盘。
    const changed = !hiddenInReply || this.assetIndex.assets.length !== known
    if (changed && deferSave) this.assetIndexDirty = true
    else if (changed) await this.saveAssetIndex()
    return this.publicAsset(assetStorage.assetForSession(asset, sessionId) || asset)
  }

  async flushGeneratedAssets() {
    if (this.assetIndexDirty) await this.saveAssetIndex()
  }

  async listAssets({ query = '', kind = '', sessionId = '' } = {}) {
    await this.assetReconcile
    const needle = String(query || '')
      .trim()
      .toLowerCase()
    const assets = this.assetIndex.assets
      .map((asset) => (sessionId ? assetStorage.assetForSession(asset, sessionId) : asset))
      .filter(Boolean)
      .filter((asset) => {
        if (kind && asset.kind !== kind) return false
        return (
          !needle ||
          `${asset.name} ${asset.sessionName} ${asset.url || ''}`.toLowerCase().includes(needle)
        )
      })
    return dedupeAssetsForDisplay(assets).map((asset) => this.publicAsset(asset))
  }

  findAsset(id) {
    return this.assetIndex.assets.find((asset) => asset.id === id)
  }

  async getAssetContent(id, { previewOnly = false } = {}) {
    await this.assetReconcile
    const asset = this.findAsset(id)
    if (!asset) return null
    if (asset.kind === 'link') {
      return {
        id: asset.id,
        kind: 'text',
        name: `${asset.name}.url.txt`,
        mimeType: 'text/plain',
        size: asset.url.length,
        text: `Link: ${asset.url}`,
      }
    }
    const path = asset.storagePath || asset.filePath
    const info = await stat(path)
    const extension = extname(asset.name).toLowerCase()
    if (!previewOnly && info.size > MAX_CHAT_ASSET_BYTES)
      throw pisperError(
        'too_large',
        'file',
        'max 10 MB in chat; download it or read it from the workspace',
      )
    const knownText = ASSET_TEXT_EXTENSIONS.has(extension) || mimeMayContainText(asset.mimeType)
    if (knownText) {
      const buffer = await readFilePrefix(path, Math.min(info.size, 2 * 1024 * 1024))
      const text = decodeUtf8Text(buffer)
      if (text !== null)
        return {
          id: asset.id,
          kind: 'text',
          name: asset.name,
          mimeType: asset.mimeType,
          size: info.size,
          text: text.slice(0, MAX_EXTRACTED_CHARS),
          truncated: info.size > buffer.length || text.length > MAX_EXTRACTED_CHARS,
        }
    }
    if (!ASSET_DOCUMENT_EXTENSIONS.has(extension)) {
      const buffer = await readFilePrefix(path, Math.min(info.size, 2 * 1024 * 1024))
      const text = decodeUtf8Text(buffer)
      if (text !== null)
        return {
          id: asset.id,
          kind: 'text',
          name: asset.name,
          mimeType: mimeMayContainText(asset.mimeType) ? asset.mimeType : 'text/plain',
          size: info.size,
          text: text.slice(0, MAX_EXTRACTED_CHARS),
          truncated: info.size > buffer.length || text.length > MAX_EXTRACTED_CHARS,
        }
    }
    if (previewOnly)
      return {
        id: asset.id,
        kind: ASSET_DOCUMENT_EXTENSIONS.has(extension) ? 'document' : 'file',
        name: asset.name,
        mimeType: asset.mimeType,
        size: info.size,
      }
    const buffer = await readFile(path)
    if (asset.kind === 'image')
      return {
        id: asset.id,
        kind: 'image',
        name: asset.name,
        mimeType: asset.mimeType,
        size: buffer.length,
        data: buffer.toString('base64'),
      }
    if (ASSET_DOCUMENT_EXTENSIONS.has(extension))
      return {
        id: asset.id,
        kind: 'document',
        name: asset.name,
        mimeType: asset.mimeType,
        extension: extension.slice(1),
        size: buffer.length,
        data: buffer.toString('base64'),
      }
    return {
      id: asset.id,
      kind: 'text',
      name: `${asset.name}.path.txt`,
      mimeType: 'text/plain',
      size: path.length,
      text: asset.filePath
        ? `Local file path: ${asset.filePath}`
        : `Asset ${asset.name} is a binary file; work from its name and metadata.`,
    }
  }

  async getAssetDownload(id, { includeBuffer = true } = {}) {
    await this.assetReconcile
    const asset = this.findAsset(id)
    if (!asset || asset.kind === 'link') return null
    const path = asset.storagePath || asset.filePath
    const info = await stat(path)
    return {
      asset: this.publicAsset(asset),
      path,
      size: info.size,
      ...(includeBuffer ? { buffer: await readFile(path) } : {}),
    }
  }

  async deleteAsset(id) {
    await this.assetReconcile
    const index = this.assetIndex.assets.findIndex((asset) => asset.id === id)
    if (index < 0) return false
    const [asset] = this.assetIndex.assets.splice(index, 1)
    if (asset.storagePath) {
      const root = resolve(this.assetsDir)
      const target = resolve(asset.storagePath)
      if (target !== root && target.startsWith(`${root}${sep}`))
        await unlink(target).catch(() => {})
    }
    await this.saveAssetIndex()
    return true
  }

  async getOrCreateSession(id, signal) {
    this.sideChats?.assertAvailable(id)
    return this.sessionLifecycle.getOrCreateSession(id, { signal })
  }

  async getExistingSession(id) {
    this.sideChats?.assertAvailable(id)
    return this.sessionLifecycle.getExistingSession(id)
  }

  // 宿主先同步当前会话；组件请求只能使用该认证上下文，业务响应仍由组件解析。
  /** @param {unknown} sessionId @param {string} [contextKey] */
  selectSessionProvider(sessionId, contextKey) {
    return this.providerRequests.selectSession(sessionId, contextKey)
  }

  /** @param {string} componentId @param {string} sessionId @param {unknown} request @param {AbortSignal} [signal] @param {string} [contextKey] */
  async requestSessionProvider(componentId, sessionId, request, signal, contextKey) {
    return this.providerRequests.request(componentId, sessionId, request, signal, contextKey)
  }

  // 创建会话运行时（resident runtime）：为会话装配模型、工具、网关、权限与目标/计划/多 Agent 工具，
  // 并返回可运行的会话对象。这是“打开一个会话”的核心路径。
  async createSessionRuntime(sessionManager, name, signal) {
    signal?.throwIfAborted()
    // 首选模型解析：显式 model_change > 可解析的元数据 > 可解析的 assistant 回显。
    // 历史会话绑定解析失败时绝不静默换成默认模型：记录 blockedModel，
    // 由 streamPrompt 拒绝执行并提示用户重选，避免用错误模型消耗额度并污染会话绑定。
    const settings = this.settingsManager.getGlobalSettings()
    const runtimeSessionId = sessionManager.getSessionId()
    const preferredModelRef = boundSessionModelRef(
      sessionManager,
      this.modelRuntime,
      this.sessionMeta[runtimeSessionId],
    )
    // 公网目录仅补充展示元数据；会话使用已配置模型，不能等待公网可达。
    void this.modelMetadata
      .ensure(preferredModelRef?.modelId || settings.defaultModel)
      .catch(() => {})
    const preferredModel =
      preferredModelRef &&
      this.modelRuntime?.getModel?.(preferredModelRef.provider, preferredModelRef.modelId)
    const preferredModelHasAuth =
      !preferredModel ||
      !this.modelRuntime?.hasConfiguredAuth ||
      this.modelRuntime.hasConfiguredAuth(preferredModel.provider)
    const sessionModel = preferredModel && preferredModelHasAuth ? preferredModel : undefined
    const blockedModel =
      preferredModelRef && !sessionModel
        ? {
            provider: preferredModelRef.provider,
            modelId: preferredModelRef.modelId,
            reason: preferredModel ? 'missing-auth' : 'not-resolvable',
          }
        : null
    markRunStage('rt.open')
    const appConfig = await readJson(this.appConfigPath, { toolMode: 'full' })
    markRunStage('rt.appConfig')
    const effectiveCwd = await resolveSessionDirectory(this, sessionManager, runtimeSessionId)
    markRunStage('rt.cwd')
    const executionMode = this.getSessionExecutionMode(runtimeSessionId)
    // 远程会话（B6）：Bot 的电脑是执行节点时，文件与命令工具在那台电脑上、按那边的路径执行；
    // effectiveCwd 只是大脑这边的占位目录。
    const remoteExecutor =
      this.capabilities.features.bots || this.capabilities.features.remoteMachines
        ? normalizeRemoteExecutor(this.sessionMeta[runtimeSessionId]?.remoteExecutor)
        : null
    const toolCwd = remoteExecutor ? remoteExecutor.cwd : effectiveCwd
    // 并行准备资源加载器与 MCP 工具定义；MCP 工具按名称排序保证工具列表稳定（利于缓存命中）。
    const catalogToolNames = new Set(TOOL_CATALOG.map((tool) => tool.id))
    const supportedToolNames = new Set(this.capabilities.tools)
    const enabledTools = this.toolPlugins
      .enabledTools(appConfig)
      .filter((name) =>
        catalogToolNames.has(name)
          ? supportedToolNames.has(name)
          : this.capabilities.features.plugins,
      )
      .filter((name) => !remoteExecutor || REMOTE_EXECUTOR_TOOL_NAMES.includes(name))
    // Bot 的会话：系统提示追加它是谁与它的指令（改了指令时 Bot 设置会释放空闲的运行时，重建后生效）。
    const bot = this.botForSession?.(runtimeSessionId)
    // Bot 的对话（v2.1）：自己做快的事（读、查、小改、短命令），长的、要批准的交给子 agent；运行时保证它不阻塞
    // （新消息插进来、长命令转后台、不在对话里等批准）。执行节点上的 Bot 暂时还是一个会话自己干
    // （子 agent 还不能在执行节点上跑），没有多 Agent 能力时也一样。
    const conversationOnly = Boolean(
      bot && !remoteExecutor && this.capabilities.features.multiAgent,
    )
    const [resourceLoader, mcpTools] = await Promise.all([
      measureRunStage(
        'rt.resourceLoader',
        this.skills.createResourceLoader(
          effectiveCwd,
          bot
            ? {
                appendSystemPrompt: [
                  conversationOnly ? botConversationPrompt(bot) : botSystemPrompt(bot),
                  // 群里的席位：再加上群里的规矩（回复会贴到群里、@ 会叫醒人、@所有人 时可以跳过）。
                  this.roomSeatPromptFor?.(runtimeSessionId, bot) || '',
                ]
                  .filter(Boolean)
                  .join('\n\n'),
                // 对话自己也动手：它写的技能它自己也带着。
                ...(conversationOnly && this.botSkills
                  ? { extraSkillPaths: [this.botSkills.dir(bot.id)] }
                  : {}),
              }
            : remoteExecutor
              ? {
                  appendSystemPrompt: machineSystemPrompt(
                    this.machinePromptInfo(remoteExecutor.environmentId),
                    remoteExecutor.cwd,
                  ),
                }
              : undefined,
        ),
      ),
      this.capabilities.features.mcp && !remoteExecutor
        ? measureRunStage('rt.mcpTools', this.mcp.createToolDefinitions(signal))
        : [],
    ])
    signal?.throwIfAborted()
    markRunStage('rt.resources+mcp')
    const stableMcpTools = [...mcpTools].sort((left, right) =>
      String(left.name || '').localeCompare(String(right.name || '')),
    )
    // 与 MCP 工具一样按名称排序:启用顺序/文件顺序不该改变稳定前缀,
    // 否则同样的工具集也会因顺序变化而 prompt cache miss。
    const pluginTools = remoteExecutor
      ? []
      : [
          ...this.toolPlugins.createToolDefinitions({
            cwd: effectiveCwd,
            sessionId: runtimeSessionId,
            enabledTools,
          }),
        ].sort((left, right) => String(left.name || '').localeCompare(String(right.name || '')))
    // codemode 按场景自动激活：在默认 full 模式下，仅当会话连了 MCP 服务或未启用 bash 时自动激活；
    // custom 模式完全以插件页勾选为准；移动端与远程执行节点不具备本地 codemode 能力。
    const autoCodemode =
      this.capabilities.features.codemode &&
      !remoteExecutor &&
      appConfig?.toolMode !== 'custom' &&
      (stableMcpTools.length > 0 || !enabledTools.includes('bash'))
    const baseToolNames = [
      ...new Set([
        ...enabledTools,
        ...(autoCodemode ? ['codemode'] : []),
        ...stableMcpTools.map((tool) => tool.name),
        ...pluginTools.map((tool) => tool.name),
      ]),
    ].sort((left, right) => left.localeCompare(right))
    // 脚本里的等待：跟着 codemode 一起给，没有 codemode 的会话不注册；插件已有同名工具时让给插件。
    const scriptTools =
      baseToolNames.includes('codemode') && !baseToolNames.includes(SCRIPT_SLEEP_TOOL_NAME)
        ? [createScriptSleepTool()]
        : []
    const promotedToolNames = mergePromotedToolNames({
      availableToolNames: [
        ...baseToolNames,
        ...(this.capabilities.features.multiAgent ? MULTI_AGENT_TOOL_NAMES : []),
      ],
      promotedToolNames: this.sessionMeta[runtimeSessionId]?.promotedToolNames || [],
    })
    let runtimeValue = null
    let runtimeSession = null
    const goalTools = this.capabilities.features.goals
      ? schemaOnlyToolDefinitions(
          createGoalTools({
            getGoal: () => this.goals.get(runtimeSessionId),
            completeGoal: async () => {
              const currentGoal = this.goals.get(runtimeSessionId)
              if (currentGoal?.mode === 'team') {
                if (this.multiAgents.hasActive(runtimeSessionId))
                  throw new Error(
                    'Team members are still running; wait for all to finish, then do the final review.',
                  )
                await this.teamWorkflows.syncAgents(
                  runtimeSessionId,
                  this.multiAgents.list(runtimeSessionId),
                )
                const completion = this.teamWorkflows.canComplete(runtimeSessionId)
                if (!completion.ok) throw new Error(completion.reason)
              }
              const goal = await this.goals.complete(runtimeSessionId)
              try {
                if (currentGoal?.mode === 'team')
                  await this.teamWorkflows.markComplete(runtimeSessionId)
              } catch (error) {
                // Team 状态写入失败时回滚 Goal 完成状态，避免下次只剩半个终态。
                await this.goals.reopen(runtimeSessionId, { goalId: currentGoal?.id })
                throw error
              }
              if (runtimeValue) this.syncGoalTools(runtimeValue, goal)
              this.emitGoalUpdate(runtimeSessionId, goal)
              return goal
            },
          }),
        )
      : []
    const planTools = this.capabilities.features.plans
      ? createPlanTools({
          getPlan: () => this.plans.get(runtimeSessionId),
          updatePlan: async (items, options) => {
            const plan = await this.plans.replace(runtimeSessionId, items, options)
            this.emitPlanUpdate(runtimeSessionId, plan)
            return plan
          },
        })
      : []
    const planReader = planTools.find((tool) => tool.name === 'get_plan')
    // ask_user 只给主会话：子代理继承的工具里没有它；没人在场的运行（unattendedRun）由激活过滤与执行时双重拦下。
    const askUserTools = this.capabilities.features.askUser
      ? [
          createAskUserTool({
            isAvailable: () => !runtimeValue?.unattendedRun,
            requestAnswers: ({ toolCallId, questions, signal }) =>
              this.questions.request({
                sessionId: runtimeSession?.sessionId || runtimeSessionId,
                toolCallId,
                questions,
                signal,
              }),
          }),
        ]
      : []
    // Pi 引擎惰性持久化会话文件（首条助手消息时才写盘）。若对话在模型回复前被打断，
    // 磁盘上将没有文件；这里强制先落盘，保证会话在常驻运行时被释放后仍可寻址/恢复。
    await ensureSessionFilePersisted(sessionManager, name, effectiveCwd)
    markRunStage('rt.persist')
    const installSubagentPermissions = (subagentSession, { ownedFiles = [] } = {}) => {
      this.permissions.install(subagentSession, {
        sessionId: runtimeSession.sessionId,
        cwd: effectiveCwd,
      })
      this.permissions.installScoped(subagentSession, {
        sessionId: runtimeSession.sessionId,
        cwd: effectiveCwd,
        ownedFiles,
      })
      this.installWorkspaceAssetCapture(subagentSession, effectiveCwd, runtimeSession.sessionId)
    }
    const accountSubagentUsage = createSubagentUsageHandler({
      runtimeService: this,
      getRuntimeSession: () => runtimeSession,
      getRuntimeValue: () => runtimeValue,
      teamWorkflows: this.teamWorkflows,
      multiAgents: this.multiAgents,
    })
    const toolDiscovery = createToolDiscoveryTool({
      listTools: () => {
        if (!runtimeValue || !runtimeSession) return []
        const optionalToolNames = [...new Set(this.optionalToolNames(runtimeValue))]
        const staticHotToolNames = new Set(hotToolNames(optionalToolNames))
        const activeToolNames = new Set(runtimeSession.getActiveToolNames())
        // Bot 对话的工具常驻可见，也照样列出：模型没注意到它、来这里搜时得搜得到（结果标为直接调用）。
        return optionalToolNames
          .filter(
            (name) =>
              (!staticHotToolNames.has(name) || BOT_CONVERSATION_TOOL_NAMES.includes(name)) &&
              !PLAN_COMPATIBILITY_TOOL_NAMES.includes(name),
          )
          .map((name) => {
            const definition = runtimeSession.getToolDefinition(name)
            if (!definition) return null
            const description =
              String(definition.description || '')
                .split('\n')
                .map((line) => line.trim())
                .find(Boolean) || ''
            return {
              name,
              label: definition.label || name,
              description: description.slice(0, 320),
              active: activeToolNames.has(name),
              required: Array.isArray(definition.parameters?.required)
                ? definition.parameters.required
                : [],
              // 透传 schema,供 discover 结果生成参数签名
              parameters: definition.parameters,
            }
          })
          .filter(Boolean)
      },
    })
    const bashTool =
      !remoteExecutor &&
      this.capabilities.features.shell &&
      enabledTools.includes('bash') &&
      ['approval-required', 'workspace-write', 'full-access'].includes(executionMode)
        ? await createPisperBashTool(effectiveCwd)
        : null
    const executorTools = remoteExecutor
      ? await createExecutorTools(
          toolCwd,
          this.executorFor(remoteExecutor.environmentId),
          enabledTools.filter(
            (name) =>
              name !== 'bash' ||
              ['approval-required', 'workspace-write', 'full-access'].includes(executionMode),
          ),
        )
      : []
    const leanCodingTools = remoteExecutor ? [] : await createLeanCodingTools(effectiveCwd)
    const leanChildReadTool = remoteExecutor ? [] : [await createLeanReadTool(effectiveCwd)]
    const createInheritedCustomTools = (inheritedBashTool = bashTool) => [
      ...schemaOnlyToolDefinitions(
        createAppTools({
          cwd: effectiveCwd,
          enabledTools,
          memoryRuntime: this.memory,
          getUserMessage: () => runtimeValue?.pendingUserMessage || '',
          webSearchService: this.webSearch,
          browserAutomationService: this.browserAutomation,
          browserSessionId: runtimeSessionId,
          saveToolOutput: (input) => this.toolOutputs.save(runtimeSessionId, input),
          desktopComputerService: this.desktopComputer,
          visualGenerationService: this.visualGeneration,
          imageAssets: this.imageAssets,
          mobileOperationService: this.mobileOperations,
          mobileSessionId: runtimeSessionId,
          mobileCaptureDir: join(this.dataDir, 'mobile-captures'),
          waitForInitialization: this.memoryReady
            ? (service) => this.waitForInitialization(service)
            : null,
          skillsRuntime: this.skills,
          onSkillsChanged: () => this.invalidateSessionRuntimes(),
          pluginRuntime: this.toolPlugins,
          componentRuntime: this.customUi,
          sessionId: runtimeSessionId,
          executionMode,
          onPluginsChanged: () => this.invalidateSessionRuntimes(),
          onGeneratedFile: ({ path }) =>
            runtimeValue && runtimeSession
              ? this.recordGeneratedFile(runtimeSession.sessionId, runtimeValue, path)
              : undefined,
          // 代理建的定时任务记下会话，界面里标为“由代理创建”。
          scheduleRuntime: {
            list: () => this.schedules.getState(),
            create: (input) =>
              this.schedules.create(input, {
                createdBy: { kind: 'agent', sessionId: runtimeSessionId },
              }),
            update: (id, input) => this.schedules.update(id, input),
            remove: (id) => this.schedules.remove(id),
            runNow: (id) => this.schedules.runNow(id),
          },
          // 代理启动的工作流运行记下来源会话，便于在会话里追查。
          workflowRuntime: {
            list: () => this.workflows.getState(),
            start: (id, inputs) =>
              this.workflows.runNow(id, {
                inputs,
                trigger: 'manual',
                sourceSessionId: runtimeSessionId,
              }),
            stop: (runId) => this.workflows.stop(runId),
          },
          mcpRuntime: {
            list: (options) => this.getMcpDashboard(options),
            add: (input) => this.createMcpServer(input),
            update: (id, input) => this.updateMcpServer(id, input),
            remove: (id) => this.deleteMcpServer(id),
            test: (id, options) => this.mcp.test(id, options),
            setToolEnabled: (id, toolName, nextEnabled) =>
              this.setMcpToolEnabled(id, toolName, nextEnabled),
          },
        }),
      ),
      ...schemaOnlyToolDefinitions(stableMcpTools),
      ...schemaOnlyToolDefinitions(pluginTools),
      ...(inheritedBashTool ? [inheritedBashTool] : []),
    ]
    const multiAgentRuntime = this.capabilities.features.multiAgent
      ? createMultiAgentRuntime({
          getRuntimeSession: () => runtimeSession,
          multiAgents: this.multiAgents,
          teamWorkflows: this.teamWorkflows,
          effectiveCwd,
          executionMode,
          enabledTools,
          planReader,
          baseToolNames,
          // 子 Agent 也用精简说明的内置工具；不放进 createInheritedCustomTools，那份清单还是 call_tool 能调用的范围。
          createInheritedCustomTools: (childBashTool) => [
            ...leanChildReadTool,
            ...leanCodingTools,
            ...createInheritedCustomTools(childBashTool),
            // 子代理没有 call_tool：存档的大块输出直接用它取回，读的是子代理自己存的那份。
            createSavedOutputTool({ store: this.toolOutputs, sessionId: runtimeSessionId }),
            ...scriptTools,
          ],
          waitAgent: (timeoutMs, target) =>
            waitForAgentMailbox(this.multiAgents, runtimeSession.sessionId, timeoutMs, target),
          installSubagentPermissions,
          onCompleted: accountSubagentUsage,
          emitAgentUpdate: this.emitAgentUpdate.bind(this),
          // 派发时指定的档位：每次派生都按设置里此刻的映射解析，改了档位不必重开会话。
          resolveTierModel: (tier) => this.providerPreferences.resolveSubagentModel({ tier }),
          // 每次派生都重读定义文件，会话打开后新增或修改的定义也能按名字使用。
          resolveAgentProfile: async (name) => {
            const { profiles, errors } = await loadAgentProfiles({
              agentDir: this.dataDir,
              cwd: effectiveCwd,
            })
            const profile = profiles.find((item) => item.name === name)
            if (!profile) {
              // 同名文件没通过校验时把原因带上，父模型（或刚写完定义的代理）能据此改文件。
              const broken = errors.find(
                (item) => basename(item.file, extname(item.file)).toLowerCase() === name,
              )
              throw new Error(
                `Unknown agent definition: ${name}.${broken ? ` ${broken.file} is invalid: ${broken.message}` : ''}${profiles.length ? ` Available: ${profiles.map((item) => item.name).join(', ')}.` : ' No agent definitions exist for this workspace.'}`,
              )
            }
            return {
              profile,
              ...(await this.providerPreferences.resolveSubagentModel(profile)),
            }
          },
        })
      : null
    // 坏定义文件只影响自己：这里拿不到就当没有定义，设置页会列出具体原因。
    // 顺带解析一次各定义此刻实际会用的模型，写进工具说明；说明只在会话创建时生成，不影响提示缓存。
    const agentProfiles = multiAgentRuntime
      ? await loadAgentProfiles({ agentDir: this.dataDir, cwd: effectiveCwd })
          .then(({ profiles }) =>
            Promise.all(
              profiles.map(async (profile) => ({
                ...profile,
                selection: await this.providerPreferences
                  .resolveSubagentModel(profile)
                  .catch(() => null),
              })),
            ),
          )
          .catch(() => [])
      : []
    // 档位此刻对应的模型，写进工具说明供父模型挑选；实际派生时仍按当时的设置重新解析。
    const tierModels = multiAgentRuntime
      ? Object.fromEntries(
          await Promise.all(
            SUBAGENT_MODEL_TIERS.map(async (tier) => {
              const selection = await this.providerPreferences
                .resolveSubagentModel({ tier })
                .catch(() => null)
              const model = selection?.model
              return [tier, model ? `${model.provider}/${model.id}` : '']
            }),
          ),
        )
      : {}
    markRunStage('rt.agentProfiles')
    const multiAgentTools = multiAgentRuntime
      ? schemaOnlyToolDefinitions(
          createMultiAgentTools({ multiAgentRuntime, agentProfiles, tierModels }),
        )
      : []
    // Bot 的对话：命令超过 10 秒或这一步被新消息打断时转后台接着跑，不卡住对话（子 agent 用自己的 bash，不受影响）。
    const inheritedCustomTools = createInheritedCustomTools(
      conversationOnly && bashTool
        ? this.botCommands.wrap(bashTool, { sessionId: runtimeSessionId })
        : bashTool,
    )
    // Bot 对话当经理用的工具：派活、提问卡片、给自己定时、记忆、找别的 Bot、发通知（都立即返回）。
    const botTools = conversationOnly
      ? createBotConversationTools({ runtime: this.botConversationRuntime(runtimeSessionId) })
      : []
    // 同一文件夹里会话之间的协调（看谁在这里、给它留言）：可选工具，discover_tools 搜得到、call_tool 调得到，
    // 不常驻声明；写入被拒或收到隔壁提醒时，提示里会点名它。远程会话的文件不在这台电脑上，不给。
    const coordinationTools = remoteExecutor
      ? []
      : createSessionCoordinationTools({
          runtime: {
            list: () => this.listWorkspaceSessions(runtimeSessionId),
            send: (input) => this.sendSessionMessage(runtimeSessionId, input),
          },
        })
    // 存档的大块工具输出：主会话与子代理都常驻直接声明，截断后模型可直接回查，不必绕 call_tool 或重跑命令。
    const savedOutputTool = createSavedOutputTool({
      store: this.toolOutputs,
      sessionId: runtimeSessionId,
    })
    const savedOutputTools = [savedOutputTool]
    // 网关也认 Bot 工具与按需多 Agent 管理工具：即使经 call_tool 按名字调用也照常执行并经过权限校验。
    const multiAgentManagementTools = multiAgentTools.filter((tool) => tool.name !== 'spawn_agent')
    const callableTools = new Map(
      [
        ...inheritedCustomTools,
        ...botTools,
        ...coordinationTools,
        ...savedOutputTools,
        ...multiAgentManagementTools,
      ].map((tool) => [tool.name, tool]),
    )
    // 工具网关：集中管控工具调用（权限审批），
    // 让 Pi 会话通过单一 tool_gateway 工具间接调用应用工具。
    const botApprovalPolicy = conversationOnly
      ? {
          noWait: (toolName) => this.botApprovalRefusal(runtimeSessionId, toolName),
          approvalRun: () => runtimeValue?.approvalRun || '',
        }
      : {}
    const toolGateway = createRuntimeToolGateway({
      tools: callableTools,
      authorize: (input) =>
        this.permissions.authorize({ cwd: toolCwd, ...input, ...botApprovalPolicy }),
      sessionId: runtimeSessionId,
    })
    const sessionSettingsManager = createCompactionSettingsManager(
      this.settingsManager,
      () => runtimeSession?.model?.contextWindow,
      () => this.compactionThreshold,
    )
    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: toolCwd,
      agentDir: this.dataDir,
      modelRuntime: this.modelRuntime,
      settingsManager: sessionSettingsManager,
      resourceLoader,
      sessionManager,
      ...(sessionModel ? { model: sessionModel } : {}),
      tools: [
        ...baseToolNames,
        TOOL_DISCOVERY_NAME,
        TOOL_GATEWAY_NAME,
        SAVED_OUTPUT_TOOL_NAME,
        ...scriptTools.map((tool) => tool.name),
        ...(this.capabilities.features.goals ? GOAL_TOOL_NAMES : []),
        ...(this.capabilities.features.plans ? PLAN_ALL_TOOL_NAMES : []),
        ...(this.capabilities.features.multiAgent ? MULTI_AGENT_TOOL_NAMES : []),
        ...(this.capabilities.features.askUser ? [ASK_USER_TOOL_NAME] : []),
        ...(conversationOnly ? BOT_CONVERSATION_TOOL_NAMES : []),
      ],
      customTools: [
        ...(remoteExecutor
          ? executorTools
          : [leanToolDefinition(await createCompressedReadTool(effectiveCwd)), ...leanCodingTools]),
        ...inheritedCustomTools,
        toolDiscovery,
        toolGateway,
        ...goalTools,
        ...planTools,
        ...multiAgentTools,
        ...askUserTools,
        ...botTools,
        ...coordinationTools,
        ...savedOutputTools,
        ...scriptTools,
      ],
    })
    markRunStage('rt.agentSession')
    installTransientStreamRetry(session)
    // 备用模型：同一模型的重试用尽或额度耗尽时按设置顺序切换，并从失败处接着跑。
    installModelFallback(session, {
      resolveCandidates: () => this.providerPreferences.resolveFallbackModels(),
      switchModel: (model) =>
        this.providerPreferences.switchSessionModelForFallback(session, model),
      onFallback: (event) => this.recordModelFallback(session, event),
    })
    installTurnBoundaryCompaction(session)
    // 插队（立即发送）：只打断当前这一步，不结束整轮运行。
    installStepInterrupt(session)
    const now = new Date().toISOString()
    // 恢复旧会话沿用原时间；仅查看历史不会产生新的会话活动。
    const cached = this.sessionLifecycle.cachedStoredSession(runtimeSessionId)
    const value = {
      session,
      conversationOnly,
      modelFallbackMessage,
      ...(blockedModel ? { blockedModel } : {}),
      name:
        name ||
        this.sessionMeta[runtimeSessionId]?.name ||
        sessionManager.getSessionName() ||
        DEFAULT_SESSION_NAME,
      created: cached?.created.toISOString() || now,
      modified: cached?.modified.toISOString() || now,
      cwd: effectiveCwd,
      baseToolNames,
      enabledTools,
      // 远程会话：工具在哪台电脑、哪个目录；executorToolNames 之外的工具在激活与权限两层都拦下。
      ...(remoteExecutor
        ? { remoteExecutor, executorToolNames: [...REMOTE_EXECUTOR_TOOL_NAMES] }
        : {}),
      mcpTools: stableMcpTools.map((tool) => ({ name: tool.name, label: tool.label || '' })),
      promotedToolNames,
      requestedToolNames: [],
      runtimeVersion: this.sessionRuntimeVersion,
      lastAccessedAt: Date.now(),
    }
    runtimeValue = Object.assign(value, { multiAgentRuntime })
    runtimeSession = session
    if (multiAgentRuntime) await multiAgentRuntime.resume()
    markRunStage('rt.multiAgentResume')
    // 绑定模型不可用时 SDK 已经回退到默认模型；此时绝不能把回退结果写回元数据，
    // 否则用户显式选择的模型会被默认模型静默覆盖并在下次恢复时永久丢失。
    if (signal?.aborted) {
      session.dispose()
      signal.throwIfAborted()
    }
    if (session.model && !blockedModel) {
      const model = `${session.model.provider}/${session.model.id}`
      if (this.sessionMeta[session.sessionId]?.model !== model) {
        this.sessionMeta[session.sessionId] = {
          ...(this.sessionMeta[session.sessionId] || {}),
          model,
        }
        void this.saveSessionMeta()
      }
    }
    this.syncGoalTools(value, this.goals.get(session.sessionId))
    // Bot 的对话不在对话里等批准：要批准的操作直接退回，让它交给子 agent（子 agent 的审批另装，照常等）。
    this.permissions.install(session, {
      sessionId: session.sessionId,
      cwd: toolCwd,
      ...botApprovalPolicy,
    })
    // 捕获提示词缓存形态：对比形状变化以诊断 prompt cache 失效原因。
    value.promptCache = capturePromptCacheShape({
      systemPrompt: applyPisperSystemPrompt(session, session.model),
      tools: promptCacheTools(session),
      runtime: promptCacheRuntime(session),
    })
    this.sessions.set(session.sessionId, value)
    this.sessionLifecycle.syncStoredSessionSnapshot(session.sessionId, value)
    this.streamProjection.invalidate(session.sessionId)
    this.evictIdleSessionRuntimes(session.sessionId)
    return value
  }

  // 整理消息附件：归档附件并转成模型可理解的上下文片段（文本/图片/文档/本地路径）。
  async preparePromptAttachments(value, attachments = []) {
    const safeAttachments = Array.isArray(attachments) ? attachments.slice(0, 8) : []
    const archivedAttachments = await this.archiveAttachments(
      value.session.sessionId,
      value.name,
      safeAttachments,
    )
    const images = []
    const contexts = []
    for (const [attachmentIndex, attachment] of safeAttachments.entries()) {
      const name = safeAttachmentName(attachment.name)
      if (attachment.kind === 'path') {
        const path = normalizeWorkspacePath(attachment.path)
        if (!path || !isAbsolute(path))
          throw pisperError('invalid', 'path', `${name} is not an absolute local path`)
        contexts.push(
          `[Local path attachment] ${name}\nPath: ${path}\nThis attachment is a path reference only. Read it with available workspace tools when needed.`,
        )
      } else if (attachment.kind === 'image') {
        if (!this.capabilities.features.imageProcessing) {
          throw pisperError('unsupported', 'image', 'image attachments')
        }
        const data = String(attachment.data || '')
        const mimeType = String(attachment.mimeType || '')
        if (!mimeType.startsWith('image/') || !data)
          throw pisperError('invalid', 'image', `${name} is not an image`)
        if (data.length > 15_000_000) throw pisperError('too_large', 'image', name)
        images.push({ type: 'image', data, mimeType })
        const localPath = archivedAttachments[attachmentIndex]?.path
        contexts.push(
          `[Image attachment] ${name}${localPath ? `\nLocal path: ${localPath}\nTo edit this image, pass this path in generate_visual sourceImages.` : ''}`,
        )
      } else if (attachment.kind === 'text') {
        const text = String(attachment.text || '').slice(0, MAX_EXTRACTED_CHARS)
        contexts.push(
          `[Text attachment: ${name}]\n${text}${attachment.truncated ? '\n(Content truncated)' : ''}`,
        )
      } else if (attachment.kind === 'document') {
        const text = await extractDocumentText(attachment)
        contexts.push(`[Document attachment: ${name}]\n${text}`)
      }
    }
    return { images, contexts }
  }

  /**
   * 向父会话注入 Agent 完成通知（对用户隐藏）
   * 如果父会话正在运行，直接 steer；否则作为 pending 消息，下次用户消息时注入
   */
  injectAgentCompletion(agent) {
    const sessionId = agent.parentSessionId
    // Bot 派的活做完了：另起一次复盘（会反复做的写成技能），和下面的汇报互不影响。
    void this.botAgentFinished?.(agent)
    // Bot 的巡看结果另带一句“写成安静的建议、不开活”。
    this.injectParentNotice(
      sessionId,
      this.botCompletionPromptFor?.(agent) ||
        agentCompletionPrompt(agent, this.agentResultAccess(sessionId)),
    )
  }

  // 把一条内部通知（子 agent 做完、Bot 的后台命令跑完）交给父会话：在跑就 steer 进去，
  // 没在跑就排进待处理并唤醒一轮；Bot 的对话不在内存里时加载它再说进去。
  injectParentNotice(sessionId, prompt) {
    const value = this.sessions.get(sessionId)
    if (!value?.session) {
      if (this.botForSession?.(sessionId))
        void this.promptFromChannel({ sessionId, message: prompt, unattended: true }).catch(() =>
          console.warn('[bots] Could not return the result to the bot conversation.'),
        )
      return
    }

    // 如果会话正在运行，直接 steer 注入
    if (this.sessionRunIsActive(sessionId, value)) {
      void this.steerAgentNotification(value, prompt)
      return
    }

    // 会话未运行：存入 pending，并调度自动唤醒（防抖合并短时间内的多个完成）
    value.pendingAgentNotifications = value.pendingAgentNotifications || []
    value.pendingAgentNotifications.push(prompt)
    this.scheduleAgentWakeup(sessionId)
  }

  // 运行中切到了备用模型：会话绑定随之改为备用模型（会话文件里已有 model_change），
  // 并通知正在看这次运行的客户端更新模型显示。日志与事件不带对话内容。
  recordModelFallback(session, { from, to, errorMessage }) {
    const sessionId = session.sessionId
    const model = modelRef(to)
    this.sessionMeta[sessionId] = { ...(this.sessionMeta[sessionId] || {}), model }
    void this.saveSessionMeta().catch(() => {})
    this.streamProjection.invalidate(sessionId)
    this.runEmitters.get(sessionId)?.('model_fallback', {
      sessionId,
      from: modelRef(from),
      model,
      provider: to.provider,
      modelId: to.id,
      thinkingLevel: session.thinkingLevel,
      message: String(errorMessage || '').slice(0, 300),
    })
  }

  // 运行中注入 Agent 完成通知。注入失败时放回待处理队列，本轮结束后由唤醒补发，不静默丢失；
  // 这里不立即重试，避免运行期间反复失败形成热循环。日志不带通知内容。
  steerAgentNotification(value, note) {
    // 引擎这一轮已经说完、只剩收尾（运行标记还没放下）时 steer 送不到任何一轮：放回待处理队列，
    // 收尾放下运行标记后由唤醒补发。
    if (value.session && value.session.isStreaming === false) {
      value.pendingAgentNotifications = [...(value.pendingAgentNotifications || []), note]
      return Promise.resolve()
    }
    return Promise.resolve()
      .then(() => value.session.steer(note))
      .catch(() => {
        console.warn('Could not inject the agent completion note; it will be sent after this turn.')
        value.pendingAgentNotifications = [note, ...(value.pendingAgentNotifications || [])]
      })
  }

  scheduleAgentWakeup(sessionId) {
    if (this.agentWakeupTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.agentWakeupTimers.delete(sessionId)
      void this.runAgentWakeup(sessionId).catch(() => {})
    }, 500)
    timer.unref?.()
    this.agentWakeupTimers.set(sessionId, timer)
  }

  async runAgentWakeup(sessionId) {
    const value = this.sessions.get(sessionId)
    if (!value?.session) return
    const pending = (value.pendingAgentNotifications || []).splice(0)
    if (!pending.length) return
    const message = pending.join('\n\n')
    // 防抖窗口内会话恰好开始运行：改为 steer 注入，避免另起一轮
    if (this.sessionRunIsActive(sessionId, value)) {
      void this.steerAgentNotification(value, message)
      return
    }
    // 服务端自动唤醒：以内部消息发起一轮，让大模型立即感知完成结果。
    // 消息以 AGENT_COMPLETION_MARKER 开头，对用户隐藏；产生的助手回复正常显示。
    await this.streamPrompt({ sessionId, message, send: () => {} })
  }

  // 手动发起一轮会话运行：构造实时状态（live），订阅会话事件并桥接为
  // 前端 SSE 事件（文本增量、工具执行、压缩、用量、目标/计划/Agent 等）。
  async runSessionPrompt(
    value,
    {
      sessionId,
      message,
      attachments = [],
      requestedToolNames = [],
      goalMode = false,
      teamMode = false,
      goalTokenBudget = null,
      isolatedContext = false,
      mobileClient = false,
      unattended = false,
      allowedToolNames = null,
      runId = '',
      send,
      prepareAdmission = null,
      compactionQueueDelivery = null,
    },
  ) {
    // 没有人在场的运行（定时任务、工作流节点、外部 MCP 调用）：本轮不提供 ask_user（规格 8.4）。
    value.unattendedRun = Boolean(unattended)
    value.approvalRun = randomUUID()
    value.botTurnTrust = this.takeBotTurnTrust(value.session?.sessionId || sessionId, unattended)
    // Bot 的会话：不管这句话来自应用、聊天还是定时任务，每一轮都按 Bot 的设定跑——工具范围取 Bot 的
    // tools（null 为当前启用的全部），上下文隔离（不读其他会话；记忆走它自己的空间）。设定在 Bot 被删或
    // Bots 实验功能关掉后不再套用，会话照常可用。
    const bot = this.botForSession?.(value.session?.sessionId || sessionId)
    if (bot) {
      // Bot 的对话另带它当经理用的 bot_* 工具（不受 Bot 工具范围限制，范围只管它自己动手的工具）。
      allowedToolNames =
        value.conversationOnly && Array.isArray(bot.tools)
          ? [...bot.tools, ...BOT_CONVERSATION_TOOL_NAMES]
          : bot.tools
      isolatedContext = true
    }
    // 本轮的工具范围：每轮重设，普通会话不受限。
    value.allowedToolNames = Array.isArray(allowedToolNames) ? [...allowedToolNames] : null
    // 看板摘要只跟踪会出现在看板上的会话；侧聊不上看板，不占摘要缓存。
    // 每个流事件都会走到这里，判定结果在本轮内不变，只算一次。
    let cardId = null
    const boardCardId = () => {
      if (cardId !== null) return cardId
      const id = value.session?.sessionId || sessionId || ''
      cardId = id && !this.sideChats?.isSideChat(id) ? id : ''
      return cardId
    }
    const emit = (event, data) => {
      if (prepareAdmission?.controller.signal.aborted) return
      this.streamProjection.invalidate(data?.sessionId || sessionId || '')
      send(event, data)
      try {
        const id = boardCardId()
        if (id) this.sessionCards.observe(id, event, data)
        if (id) this.observeSeatEvent?.(id, event, data)
      } catch {
        // 卡片摘要是旁路统计，任何异常都不能打断 Agent 流。
      }
      try {
        const observedSessionId = data?.sessionId || sessionId || ''
        if (!this.sideChats?.isSideChat(observedSessionId))
          this.eventObserver?.({ event, data, sessionId: observedSessionId })
      } catch {
        // Desktop observers are best-effort and must never interrupt an Agent stream.
      }
    }
    if (isolatedContext) {
      value.isolatedContext = true
      value.blockedToolNames = value.conversationOnly
        ? [...ISOLATED_CONTEXT_BLOCKED_TOOLS, ...BOT_CONVERSATION_BLOCKED_TOOLS]
        : ISOLATED_CONTEXT_BLOCKED_TOOLS
    }
    const { session } = value
    const appConfig = await readJson(this.appConfigPath, {
      toolMode: 'full',
      disabledProviders: [],
    })
    prepareAdmission?.controller.signal.throwIfAborted()
    markRunStage('p.appConfig')
    // 前置校验：停用的 Provider、不可用模型都直接拒绝，避免发起注定失败的调用。
    if ((appConfig.disabledProviders || []).includes(session.model?.provider)) {
      throw pisperError('unavailable', 'provider', 'disabled; enable it or switch models')
    }
    if (!session.model || session.model.provider === 'unknown' || session.model.id === 'unknown') {
      throw pisperError('unavailable', 'model', 'set up a provider, model and API key in Settings')
    }
    // 记忆检索只依赖本条消息、工作目录和当前上下文：提前发起，与目标调度、标题落盘、附件归档并行，
    // 到组装提示词时再取结果。先挂一个空 catch，准备阶段提前抛错时不留下未处理的 rejection。
    const memoryInitialized =
      this.initialization?.memory !== 'failed' &&
      (!this.memoryReady || this.initialization.memory === 'ready')
    const memoryContextEnabled =
      memoryInitialized && !value.isolatedContext && value.enabledTools?.includes('memory_search')
    // Bot 的会话走它自己的空间（默认只读全局画像），不受普通会话的工具开关影响。
    const memoryContextPromise =
      memoryInitialized && bot
        ? Promise.resolve().then(() => {
            const userTexts = contextUserTexts(session.messages)
            return this.botMemory.turnContext(bot, {
              message,
              cwd: value.cwd,
              userTexts,
              excludeIds: injectedMemoryIds(userTexts),
            })
          })
        : memoryContextEnabled
          ? Promise.resolve().then(() =>
              this.memory.relevantContext(message, value.cwd, undefined, {
                sessionId: session.sessionId,
                excludeIds: injectedMemoryIds(contextUserTexts(session.messages)),
              }),
            )
          : Promise.resolve({ text: '', memories: [] })
    memoryContextPromise.catch(() => {})
    // 用量统计只依赖会话已有消息（长会话要扫一遍，可达上百毫秒）：与下面的准备步骤并行，建立 live 时再取。
    const sessionUsagePromise = measureRunStage(
      'p.sessionUsage',
      this.streamProjection.getSessionTokenUsage(session.sessionId),
    )
    sessionUsagePromise.catch(() => {})
    void measureRunStage('p.memoryContext', memoryContextPromise).catch(() => {})
    let goal = this.goals.get(session.sessionId)
    // 普通（Plan）消息不带 goal/team 标记：显式离开目标驱动，先暂停活动 Goal，
    // 否则隐藏延续与团队快照会继续挂在本轮与后续轮次。内部延续/唤醒消息除外。
    if (!goalMode && !teamMode && !isInternalParentMessage(message) && goal?.status === 'active') {
      await this.pauseSessionGoal(session.sessionId)
      goal = this.goals.get(session.sessionId)
    }
    if (goalMode || teamMode) {
      const requestedMode = teamMode ? 'team' : 'goal'
      if (goal?.status === 'paused') {
        if (goalTokenBudget != null) await this.goals.setBudget(session.sessionId, goalTokenBudget)
        goal = await this.goals.resume(session.sessionId, {
          mode: requestedMode,
          ...(goalTokenBudget != null ? { tokenBudget: goalTokenBudget } : {}),
        })
      } else if (goal?.status !== 'active' || goal.mode !== requestedMode) {
        goal = await this.goals.start(session.sessionId, {
          objective: message,
          tokenBudget: goalTokenBudget ?? undefined,
          mode: requestedMode,
        })
      }
    }
    prepareAdmission?.controller.signal.throwIfAborted()
    markRunStage('p.goals')
    if (goal?.mode === 'team' && goal.status === 'active') {
      await this.teamWorkflows.ensure(session.sessionId, {
        goalId: goal.id,
        objective: goal.objective,
        tokenBudget: goal.teamTokenBudget,
      })
      await value.multiAgentRuntime?.resume?.()
    } else if (this.teamWorkflows.isActive(session.sessionId)) {
      await this.teamWorkflows.pause(session.sessionId)
    }
    prepareAdmission?.controller.signal.throwIfAborted()
    await this.selectToolsForMessage(value, message, { requestedToolNames })
    prepareAdmission?.controller.signal.throwIfAborted()
    markRunStage('p.selectTools')
    value.promptCache = comparePromptCacheShapes(
      value.promptCache,
      capturePromptCacheShape({
        systemPrompt: applyPisperSystemPrompt(session, session.model),
        tools: promptCacheTools(session),
        runtime: promptCacheRuntime(session),
      }),
    )
    value.pendingUserMessage = String(message || '')
    // 上一轮的陈旧计划在无目标驱动时清空，避免残留计划误导本轮行为。
    // 内部唤醒轮（Agent 完成、目标延续、输出上限续跑）保留计划。
    const keepPlan = goal?.status === 'active' || isInternalParentMessage(message)
    if (!keepPlan) await this.plans.replace(session.sessionId, [])
    prepareAdmission?.controller.signal.throwIfAborted()
    markRunStage('p.plans')

    // 注入待处理的 Agent 完成通知（对用户隐藏）
    // steer 失败的通知改为随本条消息一起发出，不丢失。
    // 同一文件夹里别的会话留的言（会话页显示着、还没处理）：这一轮一起交给它，转录里标着来自谁。
    const sessionMessages = this.workspaceCoordination
      ? await this.workspaceCoordination.takeMessages(session.sessionId).catch(() => [])
      : []
    prepareAdmission?.controller.signal.throwIfAborted()
    const pendingAgentNotes = [
      ...(sessionMessages.length
        ? [sessionMessageContent(sessionMessages, ATTACHMENT_MARKER)]
        : []),
      ...(value.pendingAgentNotifications || []),
    ]
    value.pendingAgentNotifications = []
    const undeliveredAgentNotes = []
    for (const note of pendingAgentNotes) {
      try {
        await session.steer(note)
      } catch {
        undeliveredAgentNotes.push(note)
      }
    }

    markRunStage('p.agentNotes')
    // 准备阶段收到了停止或开跑超时：这一轮不再建立 live，模型请求也不会发出去。
    if (
      prepareAdmission?.aborted ||
      this.startingRuns.get(session.sessionId)?.aborted ||
      value.abortedAt
    )
      throw pisperError(prepareAdmission?.timedOut ? 'timeout' : 'cancelled', 'session')
    const startedAt = new Date().toISOString()
    value.modified = startedAt
    const attachTeam = shouldAttachTeamSnapshot({ goalMode, teamMode, goal })
    const live = createLiveRunState({
      startedAt,
      goal,
      plan: this.plans.get(session.sessionId),
      team: attachTeam ? this.getTeamProjection(session.sessionId, { compact: true }) : null,
      agents: this.multiAgents
        .summaries(session.sessionId)
        .filter((agent) => ['queued', 'starting', 'running'].includes(agent.status)),
      queuedInputs: queuedSessionInputs(session),
      contextUsage: this.compactionAwareContextUsage(session),
      sessionUsage: await sessionUsagePromise,
      promptCache: value.promptCache,
    })
    prepareAdmission?.controller.signal.throwIfAborted()
    finishRunStartTiming('p.usage+live')
    live.attachTeam = attachTeam
    live.queueRevision = sessionInputQueueRevision(session)
    // runId 由 HTTP 层登记（只有经 /api/chat 或 /retry 发起的运行才有）；渠道、工作流等内部运行没有。
    if (typeof runId === 'string' && /^run_[A-Za-z0-9_-]{1,64}$/.test(runId)) live.runId = runId
    if (boardCardId())
      this.sessionCards.beginRun(session.sessionId, { runId: live.runId, startedAt })
    this.liveSessions.set(session.sessionId, live)
    // 运行状态已建立：准备阶段标记交给 live 接管（同一次失效里切换，读者看不到“未运行”的空档）。
    this.startingRuns.delete(session.sessionId)
    this.streamProjection.invalidate(session.sessionId)
    this.goalEmitters.set(session.sessionId, emit)
    this.runEmitters.set(session.sessionId, emit)
    this.planEmitters.set(session.sessionId, emit)
    this.agentEmitters.set(session.sessionId, emit)
    live.sessionUsage.timing = sessionRequestTiming(this.sessionMeta, session.sessionId)
    // 首条用户消息自动命名（用户手动改过标题则跳过）。
    const firstTurn = !session.messages.some((item) => item.role === 'user')
    const sessionMeta = this.sessionMeta[session.sessionId]
    const mayAutoTitle = firstTurn && !sessionMeta?.manual
    const firstMessageTitle = mayAutoTitle ? sessionTitleFromFirstMessage(message, attachments) : ''
    if (firstMessageTitle && firstMessageTitle !== value.name) {
      session.setSessionName(firstMessageTitle)
      value.name = firstMessageTitle
      // 起名没存上不影响这一轮：live 已经建立而收尾的 try 还没开始，在这里抛出去会话就永远停在“运行中”。
      await this.markSessionTitle(session.sessionId, firstMessageTitle, false).catch(() =>
        console.warn('Could not save the session title.'),
      )
      emit('session_title', {
        sessionId: session.sessionId,
        name: firstMessageTitle,
        source: 'first_message',
      })
    }
    prepareAdmission?.controller.signal.throwIfAborted()
    if (mayAutoTitle) this.scheduleAuxiliaryTitle(session, value, message, value.name)

    emit('meta', {
      sessionId: session.sessionId,
      model: `${session.model.provider}/${session.model.id}`,
      thinkingLevel: session.thinkingLevel,
      cwd: value.cwd,
      permissionMode:
        this.sessionMeta[session.sessionId]?.permissionMode ||
        permissionModeForExecutionMode(this.getSessionExecutionMode(session.sessionId)),
      executionMode: this.getSessionExecutionMode(session.sessionId),
      runMode: this.sessionMeta[session.sessionId]?.runMode || 'plan',
      goal,
      plan: live.plan,
      team: live.team,
      agents: live.agents,
      currentActivity: live.currentActivity,
      activityFeed: live.activityFeed,
      lifecycle: live.lifecycle,
      sessionTreeRevision: live.sessionTreeRevision || 0,
      thinkingText: live.thinkingText,
      queuedInputs: live.queuedInputs,
      queueRevision: live.queueRevision,
      contextUsage: live.contextUsage,
      sessionUsage: live.sessionUsage,
      startedAt: live.startedAt,
      lastActivityAt: live.lastActivityAt,
    })
    let goalTurnId = '',
      goalTurnStartedAt = 0,
      continuationQueued = false,
      budgetSummaryQueued = false,
      pendingGoalAccounting = Promise.resolve()
    let thinkingPrefix = '',
      thinkingTurnText = ''
    // 流式文本/思考分块记账：多个并发内容块（如并行工具调用后的多段文本）需要独立跟踪。
    const activeTextBlocks = new Set(),
      activeThinkingBlocks = new Set()
    const requestTiming = createRequestTimingTracker()
    let completionWrite = Promise.resolve()
    // 思考文本以“增量补丁 + 行尾裁剪”的方式同步，减少前端渲染压力。
    const streamBlockIndex = (update) =>
      Number.isInteger(update?.contentIndex) ? update.contentIndex : 0
    const appendThinking = (delta) => {
      const deltaText = String(delta || '')
      // 补丁起点用算术求得，免掉每个 delta 对 6000 字尾巴的全量公共前缀扫描：
      // next 恒等于 tail(live.thinkingText + effective, MAX)——追加与头部裁剪
      // 都是已知量；本轮首段增量前需补回 join('\n\n') 在轮边界插入的分隔符。
      const needsSeparator = Boolean(thinkingPrefix) && !thinkingTurnText && deltaText.length > 0
      const effective = (needsSeparator ? '\n\n' : '') + deltaText
      thinkingTurnText = liveThinkingTail(thinkingTurnText + deltaText)
      const prev = live.thinkingText
      const combined = prev + effective
      const next = liveThinkingTail(combined)
      // 未裁剪时 prev 是 next 的完整前缀；发生头部裁剪时前缀必然错位，
      // 退化为整段替换（客户端按 start 截断拼接，应用结果一致）。
      const start = next.length === combined.length ? prev.length : 0
      live.thinkingText = next
      emit('thinking_patch', { start, text: next.slice(start) })
    }
    // 收尾：标记本轮结束、修正仍在 running 的工具状态，并把后台 Agent 活动带出来。
    // 工具执行中：更新输出与摘要消息；多 Agent 工具的 partialResult 带 Agent 信息。
    const applyToolUpdate = (event) => {
      const rawOutput = liveThinkingTail(textFromContent(event.partialResult?.content))
      const message = rawOutput.replace(/\s+/g, ' ').trim().slice(0, 180)
      const outputPatch = event.toolName === 'bash' ? { output: rawOutput } : {}
      const agent = multiAgentResultAgent(event.toolName, event.partialResult?.details)
      live.tools = live.tools.map((item) =>
        item.id === event.toolCallId
          ? {
              ...item,
              ...outputPatch,
              message: message || item.message || '',
              updatedAt: live.lastActivityAt,
              ...(agent ? { agent } : {}),
            }
          : item,
      )
      if (live.currentActivity?.id === event.toolCallId) {
        setLiveActivity(live, {
          ...live.currentActivity,
          ...outputPatch,
          message: message || live.currentActivity.message || '',
          updatedAt: live.lastActivityAt,
          ...(agent ? { agent } : {}),
        })
      }
      emit('tool_update', {
        id: event.toolCallId,
        name: event.toolName,
        message,
        ...outputPatch,
        updatedAt: live.lastActivityAt,
        ...(agent ? { agent } : {}),
      })
    }
    // 工具更新合并：bash 每次更新都带完整的输出尾部（最多 6KB），输出很快时一秒几十帧，
    // 每帧都要重建工具列表并发给每个客户端。同一工具调用最多每 TOOL_UPDATE_INTERVAL_MS 发一帧，
    // 取最新一帧；工具结束前先补发未发的那帧，运行收尾时丢弃。
    const pendingToolUpdates = new Map()
    const toolUpdateSentAt = new Map()
    let toolUpdateTimer = null
    const flushToolUpdates = () => {
      clearTimeout(toolUpdateTimer)
      toolUpdateTimer = null
      const pending = [...pendingToolUpdates.values()]
      pendingToolUpdates.clear()
      for (const event of pending) {
        toolUpdateSentAt.set(event.toolCallId, Date.now())
        applyToolUpdate(event)
      }
    }
    const queueToolUpdate = (event) => {
      const id = event.toolCallId
      if (
        !pendingToolUpdates.has(id) &&
        Date.now() - (toolUpdateSentAt.get(id) || 0) >= TOOL_UPDATE_INTERVAL_MS
      ) {
        toolUpdateSentAt.set(id, Date.now())
        applyToolUpdate(event)
        return
      }
      pendingToolUpdates.set(id, event)
      toolUpdateTimer ??= setTimeout(flushToolUpdates, TOOL_UPDATE_INTERVAL_MS)
    }
    const settleToolUpdate = (id) => {
      const pending = pendingToolUpdates.get(id)
      pendingToolUpdates.delete(id)
      toolUpdateSentAt.delete(id)
      if (pending) applyToolUpdate(pending)
    }
    const dropToolUpdates = () => {
      clearTimeout(toolUpdateTimer)
      toolUpdateTimer = null
      pendingToolUpdates.clear()
      toolUpdateSentAt.clear()
    }
    const finishLiveRun = (error = '') => {
      dropToolUpdates()
      const finishedAt = new Date().toISOString()
      live.streaming = false
      live.finishedAt = finishedAt
      live.lastActivityAt = finishedAt
      value.modified = finishedAt
      if (this.sessions.get(session.sessionId) === value)
        this.sessionLifecycle.syncStoredSessionSnapshot(session.sessionId, value)
      completionWrite = this.sessionLifecycle.recordSessionCompletion(
        session.sessionId,
        Boolean(error),
        finishedAt,
      )
      void completionWrite.catch(() => {})
      live.lifecycle = finishAgentLifecycle(live.lifecycle, error, finishedAt)
      live.tools = live.tools.map((tool) =>
        tool.status === 'running'
          ? {
              ...tool,
              status: error ? 'error' : 'done',
              message: error || tool.message || '',
              updatedAt: finishedAt,
              finishedAt,
            }
          : tool,
      )
      const backgroundAgents = this.multiAgents
        .summaries(session.sessionId)
        .filter((agent) => ['queued', 'starting', 'running'].includes(agent.status))
      const backgroundActivities = backgroundAgents.map((agent) => ({
        type: 'agent',
        agent,
        updatedAt: agent.lastActivityAt || finishedAt,
      }))
      live.agents = backgroundAgents
      live.currentActivity = backgroundActivities.at(-1) || null
      live.activityFeed = backgroundActivities.slice(-MAX_LIVE_ACTIVITY_ITEMS)
      return finishedAt
    }
    // 文件工具执行时已按所属会话归档；收尾补偿失败项，并发布本轮资产。
    const collectWorkspaceAssets = async () => {
      for (const asset of (await this.workspaceAssetTracker?.drain(session.sessionId)) || []) {
        const attachment = assetMessageAttachment(asset)
        live.assets = [...live.assets.filter((item) => item.id !== attachment.id), attachment]
        emit('generated_asset', attachment)
      }
    }
    // 完整的目标与团队规则已在当前上下文里时改发精简版，避免每轮延续重复写进历史。
    const teamPrompt = (currentGoal) => {
      const brief = briefContinuation(contextUserTexts(session.messages), currentGoal)
      const continuation = goalContinuationPrompt(currentGoal, { brief: brief.goal })
      if (currentGoal?.mode !== 'team') return continuation
      return `${continuation}\n\n${teamExecutionPrompt(
        currentGoal,
        this.multiAgents
          .summaries(session.sessionId)
          .filter((agent) => ['queued', 'starting', 'running'].includes(agent.status)),
        this.getTeamProjection(session.sessionId, { compact: true }),
        { brief: brief.team },
      )}`
    }
    let queueUpdateScheduled = false
    // 思考用时（A9）：本轮所有思考段的墙钟时长之和；思考开始计时，出现正文、工具调用或消息结束即停。
    let thinkingStartedAt = 0
    const endThinking = () => {
      if (!thinkingStartedAt) return
      live.thinkingMs = (live.thinkingMs || 0) + Math.max(0, Date.now() - thinkingStartedAt)
      thinkingStartedAt = 0
    }
    const unsubscribe = session.subscribe((event) => {
      if (prepareAdmission?.controller.signal.aborted) return
      live.lastActivityAt = new Date().toISOString()
      if (event.type === 'message_start' && event.message?.role === 'user') {
        compactionQueueDelivery?.accept()
        // 每条用户消息都是一个可回退的时间点：之后对每个文件的第一次修改重新记快照。
        this.turnCheckpoints?.markTurn(session.sessionId, event.message.timestamp)
        releaseConsumedSessionInput(event.message)
        const userText = textFromContent(event.message.content)
        if (!isInternalParentMessage(userText))
          value.pendingUserMessage = userText.split(ATTACHMENT_MARKER)[0]
      }
      if (event.type === 'message_start') requestTiming.onMessageStart(event.message?.role)
      bridgeAgentSessionEvent(event, live, emit)
      // 文本/思考流事件：维护分块状态并把增量转发给前端。
      if (event.type === 'message_update') {
        const update = event.assistantMessageEvent
        const blockIndex = streamBlockIndex(update)
        requestTiming.onStreamDelta(update.type)
        if (update.type === 'text_start' || update.type === 'toolcall_start') endThinking()
        if (update.type === 'text_start') beginTextBlock(activeTextBlocks, blockIndex, live, emit)
        if (update.type === 'text_delta') {
          endThinking()
          beginTextBlock(activeTextBlocks, blockIndex, live, emit)
          const delta = String(update.delta || '')
          live.text += delta
          setLiveActivity(live, {
            type: 'model',
            stage: 'responding',
            updatedAt: live.lastActivityAt,
          })
          if (delta) emit('text_delta', { delta })
        }
        if (update.type === 'text_end') {
          activeTextBlocks.delete(blockIndex)
          if (!activeTextBlocks.size) {
            emit('text_end', { text: live.text, updatedAt: live.lastActivityAt })
          }
        }
        if (update.type === 'thinking_start' || update.type === 'thinking_delta')
          thinkingStartedAt ||= Date.now()
        if (update.type === 'thinking_start') activeThinkingBlocks.add(blockIndex)
        if (update.type === 'thinking_delta') {
          activeThinkingBlocks.add(blockIndex)
          appendThinking(update.delta)
          setLiveActivity(live, {
            type: 'model',
            stage: 'thinking',
            updatedAt: live.lastActivityAt,
          })
        }
        if (update.type === 'thinking_end') {
          activeThinkingBlocks.delete(blockIndex)
          if (!activeThinkingBlocks.size) endThinking()
        }
      } else if (event.type === 'compaction_start') {
        // 上下文压缩开始/结束：同步 live 状态并广播。
        this.beginSessionCompaction(value, live, event.reason, live.lastActivityAt)
        setLiveActivity(live, {
          type: 'compaction',
          compaction: live.compaction,
          updatedAt: live.lastActivityAt,
        })
        emit('compaction_start', live.compaction)
        // 压缩前把这个会话没抽过的原文过一遍。不等它，压缩照常进行。
        if (
          !value.isolatedContext &&
          !this.sideChats?.isSideChat(session.sessionId) &&
          value.enabledTools?.includes('memory_remember') &&
          this.initialization?.memory === 'ready'
        ) {
          void this.memoryCapture
            .flushSessionBeforeCompaction(session.sessionId)
            .catch(() => this.memoryCapture.diagnose('flush_failed', session.sessionId))
        }
      } else if (event.type === 'compaction_end') {
        live.compaction = finishedCompaction(live.compaction, event, live.lastActivityAt)
        this.endSessionCompaction(value, live)
        live.contextUsage = this.compactionAwareContextUsage(session, live.compaction)
        emit('compaction_end', live.compaction)
        emit('context_usage', live.contextUsage)
      } else if (event.type === 'message_end') {
        if (event.message?.role === 'assistant') {
          if (event.message.usage) {
            addSessionUsage(live.sessionUsage, event.message.usage)
            // 结算本轮请求时序并累加进持久化统计；异常中止（无 usage）不计入。
            requestTiming.settleInto(live.sessionUsage.timing)
            emit('session_usage', live.sessionUsage)
          }
          activeTextBlocks.clear()
          activeThinkingBlocks.clear()
          endThinking()
          const finalMessage = ['stop', 'length'].includes(event.message.stopReason)
          if (finalMessage) {
            const completedText = textFromContent(event.message.content)
            if (completedText) live.text = completedText
          }
          emit('text_end', {
            text: live.text,
            final: finalMessage,
            updatedAt: live.lastActivityAt,
          })
        }
        live.contextUsage = this.compactionAwareContextUsage(session, live.compaction)
        emit('context_usage', live.contextUsage)
      } else if (event.type === 'queue_update') {
        // Pi 先广播展示队列再写执行队列；等本次同步入队结束后投影稳定 ID。
        if (!queueUpdateScheduled) {
          queueUpdateScheduled = true
          queueMicrotask(() => {
            queueUpdateScheduled = false
            if (this.liveSessions.get(session.sessionId) === live && live.streaming)
              this.publishSessionInputQueue(session.sessionId)
          })
        }
      } else if (event.type === 'tool_execution_start') {
        // 同审批：要问用户问题时先把主窗口还回来。
        if (event.toolName === ASK_USER_TOOL_NAME) this.desktopComputer.release(session.sessionId)
        // 工具执行开始：记录工具状态与活动项；bash 工具附带输出缓冲。
        activeTextBlocks.clear()
        activeThinkingBlocks.clear()
        const toolStartedAt = live.lastActivityAt
        const tool = {
          type: 'tool',
          id: event.toolCallId,
          name: event.toolName,
          args: event.args,
          status: 'running',
          startedAt: toolStartedAt,
          updatedAt: toolStartedAt,
          ...(event.toolName === 'bash' ? { output: '' } : {}),
        }
        live.tools.push(tool)
        if (live.tools.length > MAX_LIVE_ACTIVITY_ITEMS) {
          live.tools = live.tools.slice(-MAX_LIVE_ACTIVITY_ITEMS)
        }
        setLiveActivity(live, tool)
        emit('tool_start', {
          id: event.toolCallId,
          name: event.toolName,
          args: event.args,
          startedAt: toolStartedAt,
          ...(event.toolName === 'bash' ? { output: '' } : {}),
        })
      } else if (event.type === 'tool_execution_update') {
        queueToolUpdate(event)
      } else if (event.type === 'tool_execution_end') {
        settleToolUpdate(event.toolCallId)
        // 工具执行结束：生成的图片/可视化结果登记为资产，并推送 generated_asset。
        if (
          !event.isError &&
          ['generate_visual', 'browser_automation'].includes(event.toolName) &&
          event.result?.details?.path
        ) {
          const generatedPath = resolve(event.result.details.path)
          const asset = assetStorage.findAssetByFilePath(this.assetIndex.assets, generatedPath)
          if (asset) {
            const attachment = assetMessageAttachment(asset)
            live.assets = [
              ...live.assets.filter(
                (item) => attachmentIdentity(item) !== attachmentIdentity(attachment),
              ),
              attachment,
            ]
            emit('generated_asset', attachment)
          }
        }
        // 工具预览图：computer use / 浏览器截图等工具的图像随结果异步归档，
        // 归档完成后再以 tool_update 补发 previewImage，活动卡片即可实时渲染“实时窗口”。
        if (!event.isError && event.result) {
          this.attachToolPreviewImage({
            live,
            session,
            sessionName: value.name,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            result: event.result,
            emit,
          })
        }
        const resultOutput =
          event.toolName === 'bash' ? liveThinkingTail(textFromContent(event.result?.content)) : ''
        const resultMessage = event.isError
          ? resultOutput || textFromContent(event.result?.content) || 'Tool failed.'
          : ''
        const completedTool = live.tools.find((item) => item.id === event.toolCallId)
        const savedOutput = savedOutputIdIn(textFromContent(event.result?.content))
        const outputPatch = {
          ...(event.toolName === 'bash'
            ? { output: resultOutput || completedTool?.output || '' }
            : {}),
          // 结果太大、整份存了档：界面据此给“查看完整输出”。
          ...(savedOutput ? { savedOutput } : {}),
        }
        const resultDetails = event.result?.details
        const resultAgent = multiAgentResultAgent(event.toolName, resultDetails)
        const toolFinishedAt = live.lastActivityAt
        live.tools = live.tools.map((item) =>
          item.id === event.toolCallId
            ? {
                ...item,
                ...outputPatch,
                status: event.isError ? 'error' : 'done',
                message: resultMessage || item.message || '',
                updatedAt: toolFinishedAt,
                finishedAt: toolFinishedAt,
              }
            : item,
        )
        const finishedActivity = event.isError
          ? {
              ...(completedTool || {}),
              ...outputPatch,
              type: 'tool',
              status: 'error',
              message: resultMessage || completedTool?.message || '',
              updatedAt: toolFinishedAt,
              finishedAt: toolFinishedAt,
            }
          : resultAgent
            ? {
                type: 'agent',
                agent: resultAgent,
                updatedAt: resultAgent.lastActivityAt || toolFinishedAt,
              }
            : {
                ...(completedTool || {}),
                ...outputPatch,
                type: 'tool',
                status: 'done',
                message: completedTool?.message || '',
                updatedAt: toolFinishedAt,
                finishedAt: toolFinishedAt,
              }
        const preserveEvent =
          PLAN_ALL_TOOL_NAMES.includes(event.toolName) && live.currentActivity?.type === 'plan'
        if (event.isError || !preserveEvent)
          live.activityFeed = pushLiveActivity(live.activityFeed, finishedActivity)
        if (live.currentActivity?.id === event.toolCallId) live.currentActivity = finishedActivity
        emit('tool_end', {
          id: event.toolCallId,
          name: event.toolName,
          error: event.isError,
          message: resultMessage || completedTool?.message || '',
          ...outputPatch,
          finishedAt: toolFinishedAt,
          ...(resultAgent ? { agent: resultAgent } : {}),
        })
      } else if (event.type === 'turn_start') {
        // 新一轮开始：重置思考文本（保留前缀），并为目标用量归账准备计时。
        activeThinkingBlocks.clear()
        thinkingPrefix = live.thinkingText
        thinkingTurnText = ''
        live.thinkingText = thinkingPrefix
        setLiveActivity(live, {
          type: 'model',
          stage: 'thinking',
          updatedAt: live.lastActivityAt,
        })
        emit('thinking_reset', { thinkingText: thinkingPrefix, updatedAt: live.lastActivityAt })
        const activeGoal = this.goals.get(session.sessionId)
        goalTurnId = activeGoal?.status === 'active' ? activeGoal.id : ''
        goalTurnStartedAt = Date.now()
      } else if (event.type === 'turn_end') {
        // 一轮结束：把本轮的 token 用量与耗时计入目标预算。
        if (!goalTurnId) return
        const accounting = this.goals.account(session.sessionId, {
          goalId: goalTurnId,
          usage: event.message?.usage,
          elapsedSeconds: goalTurnStartedAt ? (Date.now() - goalTurnStartedAt) / 1000 : 0,
        })
        goalTurnId = ''
        goalTurnStartedAt = 0
        // 结算可能排入预算总结：登记到收尾屏障，Pi 判断是否继续前会等它完成。
        pendingGoalAccounting = this.settleBarrier.track(
          session.sessionId,
          accounting.then(async (updatedGoal) => {
            if (updatedGoal?.mode === 'team' && updatedGoal.status === 'budget_limited') {
              await this.teamWorkflows.markBudgetLimited(session.sessionId)
              this.multiAgents.abortParent(
                session.sessionId,
                'Team token budget was reached; remaining members were stopped.',
              )
            }
            this.syncGoalTools(value, updatedGoal)
            this.emitGoalUpdate(session.sessionId, updatedGoal)
            if (updatedGoal?.status === 'budget_limited' && !budgetSummaryQueued) {
              budgetSummaryQueued = true
              await session.followUp(goalBudgetPrompt(updatedGoal))
            }
          }),
        )
      } else if (event.type === 'agent_end') {
        // 模型忘了调 finish 也要把屏幕还给用户。
        this.desktopComputer.release(session.sessionId)
        // 目标模式下的多轮延续：正常结束时用延续提示再驱动一轮，直到目标完成/预算耗尽。
        if (event.willRetry) return
        const finalAssistant = [...(event.messages || [])]
          .reverse()
          .find((item) => item?.role === 'assistant')
        if (
          finalAssistant?.stopReason === 'error' ||
          finalAssistant?.stopReason === 'aborted' ||
          finalAssistant?.errorMessage
        )
          return
        if (continuationQueued || this.goals.get(session.sessionId)?.status !== 'active') return
        continuationQueued = true
        // 先等本轮用量结算：预算恰好耗尽时目标已转为 budget_limited，只发预算总结，不再排普通延续。
        // 整个入队登记到收尾屏障，Pi 判断是否继续之前一定能看到这条延续。
        void this.settleBarrier.track(
          session.sessionId,
          pendingGoalAccounting
            .then(async () => {
              const activeGoal = this.goals.get(session.sessionId)
              if (activeGoal?.status !== 'active') return
              // Team 目标延续前先调度：到期的可恢复失败任务与依赖就绪任务自动重排，
              // 避免 lead 对着 failed 任务反复撞完成屏障。
              if (activeGoal.mode === 'team')
                void value.multiAgentRuntime?.resume?.().catch(() => {})
              await session.followUp(teamPrompt(activeGoal))
            })
            .finally(() => {
              continuationQueued = false
            }),
        )
      } else if (event.type === 'auto_retry_start') {
        emit('retry', {
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          message: event.errorMessage,
        })
      }
    })
    this.permissions.attachEmitter(session.sessionId, emit)
    this.questions.attachEmitter(session.sessionId, emit)
    const detachMobileOperations = mobileClient
      ? this.mobileOperations.attach(session.sessionId, emit)
      : () => {}
    try {
      const preparedAttachments = await waitWithSignal(
        this.preparePromptAttachments(value, attachments),
        prepareAdmission?.controller.signal,
      )
      const images = preparedAttachments.images
      // 组装注入上下文：请求的可选工具、记忆检索结果、活动目标延续提示、附件上下文。
      const contexts = []
      if (value.requestedToolNames?.length) {
        contexts.push(
          `[Requested optional tool]\nCall ${value.requestedToolNames.join(', ')} through call_tool for this request.`,
        )
      }
      const sharedContextEnabled = !value.isolatedContext
      const memoryContext = await waitWithSignal(
        memoryContextPromise,
        prepareAdmission?.controller.signal,
      )
      if (memoryContextEnabled) {
        const profile = this.memoryProfileToInject(value.cwd, session.messages)
        if (profile) contexts.push(profile)
      }
      if (memoryContext.text) contexts.push(memoryContext.text)
      const activeGoal = sharedContextEnabled ? this.goals.get(session.sessionId) : null
      if (activeGoal?.status === 'active') contexts.push(teamPrompt(activeGoal))
      contexts.push(...preparedAttachments.contexts)
      contexts.push(...undeliveredAgentNotes)
      // Bot 的对话：每轮附上手上的子 agent 与进展（不显示给人看），问进度时它答得上来。
      if (value.conversationOnly)
        contexts.push(
          await waitWithSignal(
            this.botStateContext(session.sessionId),
            prepareAdmission?.controller.signal,
          ),
        )
      const prompt = contexts.length
        ? `${message}${ATTACHMENT_MARKER}${contexts.join('\n\n')}`
        : message
      applyPisperSystemPrompt(session, session.model)
      // 准备附件、检索记忆的这一会儿按了停止或准备超时：不再把请求发出去。不查的话界面已经显示停下，
      // 模型和工具却照跑，要等中止护栏到点才强制释放。
      if (value.abortedAt || prepareAdmission?.aborted)
        throw pisperError(prepareAdmission?.timedOut ? 'timeout' : 'cancelled', 'session')
      // 请求即将发出：开跑期限到此为止，长回复不再受准备阶段的上限约束。
      prepareAdmission?.markPromptStarted?.()
      await runPromptWithAbortGuard(value, () => session.prompt(prompt, { images }))
      await this.settleBarrier.settle(session.sessionId)
      const last = [...session.messages].reverse().find((item) => item.role === 'assistant')
      // 模型返回的最后一轮若带错误信息，视为本轮失败；看板卡片据 boardErrorKind 区分模型错误与运行时错误。
      if (last?.errorMessage)
        throw Object.assign(new Error(last.errorMessage), { boardErrorKind: 'model' })
      const assistantText = textFromContent(last?.content)
      live.text = assistantText || live.text
      // 团队总结只在 team 轮次回写；plan 轮（含刚暂停目标的轮次）不覆盖既有总结。
      if (attachTeam && goal?.mode === 'team' && assistantText)
        await this.teamWorkflows.setSummary(session.sessionId, assistantText)
      // 只有本轮确实以 goal/team 语境启动时才回填团队快照；plan 轮保留 null 清除信号。
      live.team = this.getLiveTeamProjection(session.sessionId)
      await collectWorkspaceAssets().catch(() => {})
      const finishedAt = finishLiveRun()
      live.contextUsage = this.compactionAwareContextUsage(session, live.compaction)
      // 回合边界条目随 done 直接下发：前端就地补全消息元数据，结束后不再整页重拉历史。
      const turnBoundaryEntryId = findLastMessageEntryId(session.sessionManager, 'assistant')
      if (boardCardId()) this.finishBoardCard(session.sessionId, value, live)
      endThinking()
      // 思考用时挂在这一轮最后一条助手消息上（按它的时间戳记），会话元数据随本轮收尾落盘。
      if (live.thinkingMs > 0 && last?.timestamp != null)
        recordThinkingDuration(this.sessionMeta, session.sessionId, last.timestamp, live.thinkingMs)
      emit('done', {
        thinkingMs: live.thinkingMs > 0 ? Math.round(live.thinkingMs) : undefined,
        turnBoundaryEntryId,
        queueRevision: sessionInputQueueRevision(session),
        sessionId: session.sessionId,
        text: live.text,
        tools: live.tools,
        assets: live.assets,
        approvals: [],
        goal: this.goals.get(session.sessionId),
        plan: this.plans.get(session.sessionId),
        team: live.team,
        agents: live.agents,
        currentActivity: live.currentActivity,
        activityFeed: live.activityFeed,
        lifecycle: live.lifecycle,
        sessionTreeRevision: live.sessionTreeRevision || 0,
        queuedInputs: live.queuedInputs,
        contextUsage: live.contextUsage,
        sessionUsage: live.sessionUsage,
        compaction: live.compaction,
        startedAt: live.startedAt,
        finishedAt,
      })
      if (
        !value.isolatedContext &&
        !this.sideChats?.isSideChat(session.sessionId) &&
        value.enabledTools?.includes('memory_remember')
      ) {
        // 非隔离上下文时，把本轮对话摘要写入长期记忆。
        void this.captureConversationMemory({
          sessionId: session.sessionId,
          cwd: value.cwd,
          model: session.model,
          user: message,
          assistant: assistantText,
          sourceTimestamp: live.startedAt,
        }).catch(() => this.memoryCapture.diagnose('capture_failed', session.sessionId))
      }
    } catch (error) {
      if (prepareAdmission?.controller.signal.aborted) throw error
      // 出错路径：清空排队输入、记录错误、暂停活动目标并广播 error 事件。
      // 出错前已生成的文件同样需要收录，避免失败轮次的产物从资产页丢失。
      await collectWorkspaceAssets().catch(() => {})
      if (prepareAdmission?.controller.signal.aborted) throw error
      if (compactionQueueDelivery?.pending()) {
        compactionQueueDelivery.restore(error)
        live.queuedInputs = queuedSessionInputs(session)
      } else {
        const queued = queuedSessionInputs(session)
        if (!value.abortedAt && queued.some((input) => value.compactionInputIds?.has(input.id))) {
          live.queuedInputs = queued
        } else {
          session.clearQueue?.()
          live.queuedInputs = []
        }
      }
      live.error = error instanceof Error ? error.message : String(error)
      const failedProviderId = session.model?.provider
      if (
        failedProviderId &&
        isOAuthExpiredError(error) &&
        this.modelRuntime?.isUsingOAuth?.(failedProviderId)
      ) {
        await markOAuthExpired(this.appConfigPath, failedProviderId, live.error).catch(() => {})
      }
      const finishedAt = live.streaming ? finishLiveRun(live.error) : live.finishedAt
      live.contextUsage = this.compactionAwareContextUsage(session, live.compaction)
      if (this.goals.get(session.sessionId)?.status === 'active')
        await this.pauseSessionGoal(session.sessionId)
      if (boardCardId()) this.finishBoardCard(session.sessionId, value, live, error)
      emit('error', {
        queueRevision: sessionInputQueueRevision(session),
        sessionId: session.sessionId,
        message: live.error,
        // PisperError 带 code/params，前端按界面语言翻译；模型或 Provider 的原始错误没有码，按原文显示。
        ...errorPayload(error),
        text: live.text,
        tools: live.tools,
        assets: live.assets,
        approvals: [],
        goal: this.goals.get(session.sessionId),
        plan: this.plans.get(session.sessionId),
        team: live.team,
        agents: live.agents,
        currentActivity: live.currentActivity,
        activityFeed: live.activityFeed,
        lifecycle: live.lifecycle,
        sessionTreeRevision: live.sessionTreeRevision || 0,
        queuedInputs: live.queuedInputs,
        contextUsage: live.contextUsage,
        sessionUsage: live.sessionUsage,
        compaction: live.compaction,
        startedAt: live.startedAt,
        finishedAt,
      })
      return
    } finally {
      // 无论成败：退订事件、清理发射器，并在 60 秒后移除 live 状态（延迟是为了
      // 让前端有足够时间消费完成事件后再从实时视图回落到历史视图）。
      unsubscribe()
      this.endSessionCompaction(value, live)
      dropToolUpdates()
      detachMobileOperations()
      this.permissions.detachEmitter(session.sessionId, emit)
      this.questions.detachEmitter(session.sessionId, emit)
      if (this.goalEmitters.get(session.sessionId) === emit)
        this.goalEmitters.delete(session.sessionId)
      if (this.runEmitters.get(session.sessionId) === emit)
        this.runEmitters.delete(session.sessionId)
      if (this.planEmitters.get(session.sessionId) === emit)
        this.planEmitters.delete(session.sessionId)
      if (this.agentEmitters.get(session.sessionId) === emit)
        this.agentEmitters.delete(session.sessionId)
      if (live.streaming) finishLiveRun(live.error)
      const timer = setTimeout(() => {
        if (this.liveSessions.get(session.sessionId) === live) {
          this.liveSessions.delete(session.sessionId)
          this.streamProjection.invalidate(session.sessionId, {
            transcript: false,
            activity: true,
            usage: false,
          })
        }
      }, 60_000)
      timer.unref?.()
      // 完成事件不等待磁盘，但本轮 Promise 必须覆盖统计写入，避免退出或清理时仍在落盘。
      await completionWrite.catch(() => {})
      await this.saveSessionMeta().catch(() => {})
    }
  }
  // L3 画像随用户消息进历史，保持提示缓存前缀稳定：当前上下文里还有就不重复，
  // 所以只在会话第一轮和压缩把它总结掉之后才注入。读不出来不能影响这一轮对话。
  memoryProfileToInject(cwd, messages) {
    if (hasInjectedProfile(contextUserTexts(messages))) return ''
    try {
      return this.memory.profileContext?.(this.memory.resolveSpaceIds?.({ cwd }) ?? []) || ''
    } catch {
      return ''
    }
  }

  // 每轮先存原文（L0），用户明确说“记住”时再立即抽取：设置了辅助模型就用它，免得多花主模型。
  // 内部注入的消息（目标延续、Agent 完成）不是用户说的话，两样都跳过；附件上下文也不算。
  async captureConversationMemory(input) {
    if (isInternalParentMessage(input.user)) return []
    return this.memoryCapture.capture({
      ...input,
      user: String(input.user || '').split(ATTACHMENT_MARKER)[0],
      recordTurn: true,
    })
  }

  // 首轮发送时，规则标题先顶上；设置了辅助模型的话，后台再让它起一个更像标题的名字。
  // 只在用户没手动改过、标题也还是那条规则标题时替换，运行中途完成也能直接改名。
  scheduleAuxiliaryTitle(session, value, message, placeholder) {
    const sessionId = session.sessionId
    void this.auxiliaryTitles.run(async (signal) => {
      const model = await this.resolveAuxiliaryModel()
      if (!model || signal.aborted) return
      const { text, usage } = await generateSessionTitle({
        modelRuntime: this.modelRuntime,
        model,
        message,
        signal,
      })
      if (usage) {
        await this.recordUsage(localDayKey(Date.now()), `title:${sessionId}`, usage).catch(() => {})
      }
      const title = cleanSessionTitle(text)
      if (!title || title === DEFAULT_SESSION_NAME || signal.aborted) return
      if (this.sessionMeta[sessionId]?.manual || value.name !== placeholder) return
      session.setSessionName(title)
      value.name = title
      await this.markSessionTitle(sessionId, title, false)
      this.runEmitters.get(sessionId)?.('session_title', {
        sessionId,
        name: title,
        source: 'auxiliary_model',
      })
      this.boardEvents?.catalogChanged()
    })
  }

  // 一轮运行收尾时记下看板卡片的结局。value.abortedAt 只由显式停止（POST /abort、渠道 /stop、
  // MCP abort）写入，且每轮开始时清空，所以能可靠地把“已停止”与正常完成 / 失败区分开。
  finishBoardCard(sessionId, value, live, error = null) {
    try {
      const failed = Boolean(error) && !value.abortedAt
      const persisted = this.sessionCards.finishRun(sessionId, {
        outcome: value.abortedAt ? 'stopped' : failed ? 'failed' : 'completed',
        finishedAt: live.finishedAt,
        error: failed
          ? { message: live.error, kind: error?.boardErrorKind === 'model' ? 'model' : 'runtime' }
          : null,
        text: live.text,
        contextPercent: live.contextUsage?.percent,
        totalTokens: live.sessionUsage?.totalTokens,
      })
      // 只改内存里的元数据，本轮 finally 的 saveSessionMeta 统一落盘。
      if (persisted) this.persistBoardCard(sessionId, persisted, false)
    } catch {
      console.warn('Could not record the board card summary.')
    }
    // Bot 的对话这一轮说完：收尾（把回话交给别的 Bot、回复发回聊天）。
    // 只记下“该收尾了”，等这一轮真正放下运行标记再排（streamPrompt 的收尾）：否则这时交回来的完成通知
    // 会 steer 进已经结束的这一轮。
    if (value.conversationOnly && !error && !value.abortedAt) value.botTurnDue = true
  }

  // 精简摘要写进会话元数据（pisper-sessions.json 的 boardCard），Runtime 重启后已落盘会话靠它出卡片。
  persistBoardCard(sessionId, card, save = false) {
    // 运行途中被删除的会话：收尾时不再写回只有 boardCard 的孤儿元数据。
    if (this.sessionCards?.isDeleted(sessionId)) return
    const meta = this.sessionMeta[sessionId]
    if (!meta && !this.sessions.has(sessionId) && !this.pendingSessions.has(sessionId)) return
    this.sessionMeta[sessionId] = { ...(meta || {}), boardCard: card }
    if (save)
      void this.saveSessionMeta().catch(() =>
        console.warn('Could not save the board card summary.'),
      )
  }
}
Object.assign(AgentRuntimeService.prototype, agentSessionMethods, roomMethods)
