// 会话权限审批服务：按工具风险与权限模式（ask/auto/ignore）决定工具调用是否需人工审批，
// 管理待审批队列与已决审批缓存，并为文件修改类工具生成变更预览。
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readJson, writeJsonAtomic } from '../storage/json-file.mjs'
import { PLAN_ALL_TOOL_NAMES } from '../tools/app/plan-tool-names.mjs'
import { BOT_CONVERSATION_TOOL_NAMES } from '../tools/app/bot-conversation-tool-names.mjs'
import { SESSION_COORDINATION_TOOL_NAMES } from '../tools/app/session-coordination-tool-names.mjs'
import { TOOL_CATALOG } from '../tools/registry.mjs'
import { createFileChangePreview, sameFileChangeSource } from './file-change-preview.mjs'
import { guardCommand } from '../tools/command-guard.mjs'
import { deriveApprovalSeverity } from '../../shared/session-board-status.mjs'
import {
  ARGS_PLACEHOLDER,
  PERMISSION_REASON,
  PERMISSION_RESULT,
} from '../prompts/permissions-session.mjs'

export const PERMISSION_MODES = new Set(['ask', 'auto', 'ignore'])
export const DEFAULT_PERMISSION_MODE = 'auto'
export const RESOLVED_APPROVAL_TTL_MS = 5 * 60_000
export const MAX_RESOLVED_APPROVALS = 256

// 工具风险元数据：插件目录 + 多 Agent 内部工具（不在目录中但同样需要风险分级）。
const TOOL_RISKS = new Map([
  ...TOOL_CATALOG.map((tool) => [tool.id, tool.risk]),
  // Internal multi-agent tools are not listed in the plugins catalog, but still need risk metadata.
  ['spawn_agent', 'medium'],
  ['list_agents', 'low'],
  ['send_message', 'low'],
  ['followup_task', 'medium'],
  ['wait_agent', 'low'],
  ['interrupt_agent', 'medium'],
  ['update_team_task', 'medium'],
  ['run_team_workflow', 'medium'],
  ['send_team_message', 'low'],
  ['list_team_members', 'low'],
  // codemode 脚本里的等待，不读不写。
  ['sleep', 'low'],
])
// 旧插件清单里的风险可能还是中文“中风险 / 高风险”，用正则一并认。
const SENSITIVE_RISK = /^(?:medium|high|中风险|高风险)$/
const SCHEDULE_ESCALATING_ACTIONS = new Set(['create', 'update', 'resume', 'run_now'])
// ask_user 不是权限：问题本身就是等用户决定，再叠一层审批只会让用户点两次（规格 8.4）。
// Bot 对话的经理工具只是派活、提问、定时、记忆与传话：真正的动手各自走子 agent 与定时任务自己的权限。
// 会话之间的协调工具只是看看谁在同一文件夹、给它留言：不给对方任何权限。
// saved_output 只读这个会话自己存档的工具输出，那些输出当初已经过审批。
const INTERNAL_SAFE_TOOLS = new Set([
  'saved_output',
  'get_goal',
  'update_goal',
  'ask_user',
  ...PLAN_ALL_TOOL_NAMES,
  ...BOT_CONVERSATION_TOOL_NAMES,
  ...SESSION_COORDINATION_TOOL_NAMES,
])

// Bot 的对话不停下来等批准：要批准的操作退回给它，让它改派子 agent。
export const NO_WAIT_APPROVAL_REASON =
  'Not run: this step needs the user’s approval, and a bot conversation never stops to wait for approval. Hand it to a sub-agent with bot_job_start (its approval card appears in the conversation and waiting only holds up that job), then carry on.'

// 子 agent 也做不了、这一轮又没人能批准：只能告诉用户，等用户在场时再做。
export const NO_ONE_TO_APPROVE_REASON =
  'Not run: this step needs the user’s approval, nobody can approve it during this turn, and a sub-agent cannot do it. Tell the user what you wanted to do so they can ask for it when they are here.'

function stableValue(value) {
  if (Array.isArray(value)) return value.map((item) => stableValue(item))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stableValue(child)]),
    )
  return value
}

// 审批键：对 bash 只按命令文本记忆审批，相同命令换超时仍复用用户之前的决定。
function approvalKey({ sessionId, cwd, toolName, args }) {
  // Computer Use 一个任务要点几十次，每次都问没法用，批准一次管这个会话。
  if (toolName === 'computer_use')
    return createHash('sha256')
      .update(JSON.stringify([resolve(cwd), toolName, String(sessionId || '')]))
      .digest('hex')
  // For bash, remember the approval on the command text only, so an identical
  // command with a different timeout still reuses the user's earlier approval.
  const normalizedArgs =
    toolName === 'bash' && args && typeof args === 'object'
      ? { command: String(args.command || '') }
      : args
  return createHash('sha256')
    .update(JSON.stringify([resolve(cwd), toolName, stableValue(normalizedArgs)]))
    .digest('hex')
}

// 文件修改类工具（edit/write）附带变更预览需求。
function isPreviewedFileChange(toolName, requirement) {
  return Boolean(requirement && ['edit', 'write'].includes(toolName))
}

function publicFileChange(change) {
  if (!change) return undefined
  return { path: change.path, diff: change.diff, truncated: change.truncated }
}

function safeArgs(value, depth = 0, key = '') {
  if (depth > 3) return ARGS_PLACEHOLDER.omitted
  if (/api.?key|password|passwd|secret|token/i.test(key)) return ARGS_PLACEHOLDER.redacted
  if (typeof value === 'string') {
    if (/^(?:data|image|content)$/i.test(key) && value.length > 500)
      return ARGS_PLACEHOLDER.omittedChars(value.length)
    return value.length > 800 ? `${value.slice(0, 800)}…` : value
  }
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => safeArgs(item, depth + 1, key))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 30)
        .map(([childKey, child]) => [childKey, safeArgs(child, depth + 1, childKey)]),
    )
  return value
}

function canonicalPath(input) {
  let target = resolve(input)
  const suffix = []
  while (!existsSync(target)) {
    const parent = dirname(target)
    if (parent === target) break
    suffix.unshift(target.slice(parent.length).replace(/^[/\\]+/, ''))
    target = parent
  }
  try {
    target = realpathSync.native(target)
  } catch {}
  return suffix.reduce((current, part) => join(current, part), target)
}

function pathOutsideWorkspace(cwd, input) {
  const rawPath = String(input || '').trim()
  if (!rawPath) return false
  const root = canonicalPath(cwd)
  const unresolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const target = canonicalPath(unresolved)
  const result = relative(root, target)
  return result === '..' || result.startsWith(`..${sep}`) || isAbsolute(result)
}

// Team 文件所有权是写操作边界：只允许任务声明范围内的 edit/write 继续执行。
// 注册时防止并行任务声明重叠，工具执行前再做一次强制校验，避免只靠提示约束子 Agent。
export function teamFileOwnershipRequirement({ cwd, toolName, args, ownedFiles = [] }) {
  if (!['edit', 'write'].includes(toolName)) return null
  const scopes = (Array.isArray(ownedFiles) ? ownedFiles : [])
    .map((entry) =>
      String(entry || '')
        .trim()
        .replaceAll('\\', '/')
        .replace(/^\.\//, '')
        .replace(/\/+$/, ''),
    )
    .filter(Boolean)
  if (!scopes.length) return null
  const rawPath = String(args?.path || args?.file_path || '').trim()
  if (!rawPath) {
    return {
      block: true,
      risk: 'high',
      reason: PERMISSION_REASON.teamNoPath(toolName),
    }
  }
  const root = canonicalPath(cwd)
  const target = canonicalPath(isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath))
  const workspaceRelative = relative(root, target).replaceAll('\\', '/')
  const owned = scopes.some((scope) => {
    const targetScope = canonicalPath(isAbsolute(scope) ? resolve(scope) : resolve(root, scope))
    const scopeRelative = relative(root, targetScope).replaceAll('\\', '/')
    return (
      workspaceRelative === scopeRelative ||
      scopeRelative === '' ||
      workspaceRelative.startsWith(`${scopeRelative}/`)
    )
  })
  if (owned) return null
  return {
    block: true,
    risk: 'high',
    reason: PERMISSION_REASON.teamOutside(toolName, scopes, workspaceRelative || rawPath),
  }
}

export function permissionRequirement({
  mode,
  executionMode,
  cwd,
  toolName,
  args,
  toolRisk,
  thirdPartyTool = false,
  // 工作目录围栏：普通会话的文件工具不出工作目录。Bot 的会话不围：工作目录只是它开始干活的地方，
  // 整台电脑都是它的（执行节点自己的 --root 仍由节点强制）；改文件、跑命令要不要问照常按模式判定。
  fenced = true,
  // 要读的是这个会话自己的子代理写的长结果：运行时存的，内容本来就是交给它的，在工作目录之外也不用问。
  ownAgentReport = false,
}) {
  if (executionMode === 'full-access') return null
  if (INTERNAL_SAFE_TOOLS.has(toolName)) return null
  // 经 call_tool 调这些内部工具同样放行，否则 ask 模式下每次都要为 call_tool 本身点批准；
  // 调别的工具时网关还会按被调的工具再判一次。
  if (toolName === 'call_tool' && INTERNAL_SAFE_TOOLS.has(String(args?.name || ''))) return null
  // 手机端会在原生桥和系统权限层执行能力控制，避免再叠加一次通用 Agent 审批。
  if (toolName === 'mobile_device') return null
  const risk = toolRisk || TOOL_RISKS.get(toolName) || 'high'
  const filePath = args?.path || args?.file_path
  // 执行模式只决定是否逐次确认，不决定能不能用：全局技能与工作区之外的文件在非完全访问模式下
  // 都是“确认后执行”，不是直接拒绝（与 bash 批准后可访问工作区之外一致）。
  if (toolName === 'skill_create' && args?.scope === 'global') {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.globalSkill,
    }
  }
  if (toolName === 'plugin_create') {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.pluginCreate,
    }
  }
  if (
    fenced &&
    !(toolName === 'read' && ownAgentReport) &&
    ['read', 'ls', 'grep', 'find', 'edit', 'write'].includes(toolName) &&
    pathOutsideWorkspace(cwd, filePath)
  ) {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.outsideWorkspace(toolName),
    }
  }
  if (['read', 'ls', 'grep', 'find'].includes(toolName)) return null
  // 定时任务之后会在无人值守时以完全访问权限运行：非完全访问会话里新建、修改、恢复与立即运行
  // 等于提权，任何模式都逐次确认，持久允许规则也不能代替（guarded）。暂停与删除只会停掉工作，按普通高风险处理。
  if (
    toolName === 'schedule_manage' &&
    SCHEDULE_ESCALATING_ACTIONS.has(String(args?.action || ''))
  ) {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.schedule,
      guarded: true,
    }
  }
  if (toolName === 'workflow_run' && String(args?.action || '') === 'start') {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.workflowStart,
      guarded: true,
    }
  }
  if (toolName === 'bash') {
    const decision = guardCommand(String(args?.command || ''))
    if (decision.blocked) {
      if (decision.severity === 'block')
        return { block: true, risk: 'high', reason: PERMISSION_REASON.guard(decision.reason) }
      // guarded：守卫标出的危险命令，持久允许规则不能替用户确认。
      return {
        risk: 'high',
        reason: PERMISSION_REASON.guardConfirm(decision.reason),
        guarded: true,
      }
    }
  }
  if (mode === 'auto') {
    // 能看整个屏幕、能操作任何应用，自动模式下也要用户点头（同一会话只问一次，见 approvalKey）。
    if (toolName === 'computer_use') {
      return { risk: 'high', reason: PERMISSION_REASON.computerUse }
    }
    if (
      toolName === 'browser_automation' &&
      ['click', 'type'].includes(String(args?.action || ''))
    ) {
      return { risk: 'high', reason: PERMISSION_REASON.browserInteraction }
    }
    // 第三方插件工具在所有模式下都可用，代价是工作区写模式下也逐次确认：
    // 插件代码以当前系统用户权限运行，不像 bash 那样有命令守卫。
    if (thirdPartyTool) {
      return {
        risk: 'high',
        reason: PERMISSION_REASON.thirdParty(toolName),
      }
    }
    return null
  }
  if (['edit', 'write', 'skill_create', 'plugin_create'].includes(toolName)) {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.workspaceWrite(toolName),
    }
  }
  // 组件写入按普通写文件处理（负责人决定，规格 5.2）：auto / full-access 直接放行（上面已返回），
  // ask 模式审批一次；不进 plugin_create 的无条件确认，也不按“工作区之外”阻断——组件目录本来就在数据目录。
  // 理由文案不带真实路径（AGENTS：不输出完整个人路径），id 不合法时不回显原文。
  if (toolName === 'component_create') {
    const id =
      typeof args?.id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(args.id)
        ? args.id
        : PERMISSION_REASON.invalidComponentId
    return {
      risk: 'high',
      reason: PERMISSION_REASON.componentCreate(id),
    }
  }
  if (toolName === 'bash') {
    return {
      risk: 'high',
      reason: PERMISSION_REASON.shell,
    }
  }
  if (mode === 'ignore') return null
  if (mode === 'ask' && SENSITIVE_RISK.test(String(risk))) {
    return { risk, reason: PERMISSION_REASON.riskTool(toolName, risk) }
  }
  if (mode !== 'auto') return null
  if (toolName === 'browser_automation' && ['click', 'type'].includes(String(args?.action || ''))) {
    return { risk: 'high', reason: PERMISSION_REASON.browserInteraction }
  }
  return null
}

export class SessionPermissionService {
  constructor({
    getMode,
    getExecutionMode,
    onApprovalRequested,
    getToolRisk,
    isThirdPartyTool,
    // 本轮不可用的工具（隔离上下文、无人值守、Bot 的工具范围）：执行前直接拦下，任何模式与允许规则都不放行。
    isToolBlocked,
    // 不受工作目录围栏限制的会话（Bot 的会话）。
    isUnfenced,
    // (sessionId, path) → 是不是这个会话自己的子代理写的长结果文件。
    isAgentReport,
    skipFileChangePreview,
    approvalPath,
    getFileChangePreview = createFileChangePreview,
    timeoutMs = 10 * 60_000,
    rules = null,
    onEvent,
  } = {}) {
    // 持久权限规则（permission-rules.mjs）：禁止规则先于一切判定，允许规则只替代普通审批。
    this.rules = rules
    this.getMode = getMode || (() => DEFAULT_PERMISSION_MODE)
    this.getExecutionMode = getExecutionMode || (() => '')
    this.getToolRisk = getToolRisk || (() => null)
    this.isThirdPartyTool = isThirdPartyTool || (() => false)
    this.isToolBlocked = isToolBlocked || (() => false)
    this.isUnfenced = isUnfenced || (() => false)
    this.isAgentReport = isAgentReport || (() => false)
    this.skipFileChangePreview = skipFileChangePreview || (() => false)
    this.getFileChangePreview = getFileChangePreview
    this.timeoutMs = timeoutMs
    this.onApprovalRequested = onApprovalRequested
    this.approvalPath = approvalPath
    this.approvalWrite = Promise.resolve()
    this.pending = new Map()
    this.resolved = new Map()
    this.remembered = new Map()
    // Bot 的对话里 Computer Use 批准过的那一轮：会话 → 运行标识。
    this.runApprovals = new Map()
    this.emitters = new Map()
    // 审批事件观察者（看板事件流）：不依赖本轮运行是否挂着 emitter，后台子代理的审批也能上看板。
    this.onEvent = typeof onEvent === 'function' ? onEvent : null
    this.installedSessions = new WeakSet()
  }

  pruneResolutions() {
    const cutoff = Date.now() - RESOLVED_APPROVAL_TTL_MS
    for (const [id, value] of this.resolved) {
      if (new Date(value.resolvedAt).getTime() < cutoff) this.resolved.delete(id)
    }
  }

  rememberResolution(resolution) {
    this.pruneResolutions()
    this.resolved.set(resolution.id, resolution)
    while (this.resolved.size > MAX_RESOLVED_APPROVALS)
      this.resolved.delete(this.resolved.keys().next().value)
  }

  attachEmitter(sessionId, emit) {
    if (emit) this.emitters.set(sessionId, emit)
  }

  detachEmitter(sessionId, emit) {
    if (!emit || this.emitters.get(sessionId) === emit) this.emitters.delete(sessionId)
  }

  emit(sessionId, event, data) {
    try {
      this.emitters.get(sessionId)?.(event, data)
    } catch {}
    try {
      this.onEvent?.(sessionId, event, data)
    } catch {}
  }

  // noWait：这个会话不停下来等批准（Bot 的对话）——要批准的操作直接退回并说明原因。可以是函数，按工具返回退回的原因，
  // 空串表示这个工具照常等。approvalRun：Computer Use 的批准只管这一轮（见 authorize）。
  install(session, { sessionId, cwd, noWait = false, approvalRun }) {
    if (!session?.agent || this.installedSessions.has(session)) return
    this.installedSessions.add(session)
    const upstream = session.agent.beforeToolCall
    session.agent.beforeToolCall = async (context, signal) => {
      const upstreamResult = await upstream?.(context, signal)
      if (upstreamResult?.block) return upstreamResult
      return this.authorize({
        sessionId,
        cwd,
        toolName: context.toolCall.name,
        toolCallId: context.toolCall.id,
        args: context.args,
        signal,
        noWait,
        approvalRun,
      })
    }
  }

  // 为 Team 子 Agent 额外包裹一次权限钩：先做任务文件范围硬拦截，再进入普通审批。
  installScoped(session, { sessionId, cwd, ownedFiles = [] }) {
    if (!session?.agent) return
    const upstream = session.agent.beforeToolCall
    session.agent.beforeToolCall = async (context, signal) => {
      const scopeRequirement = teamFileOwnershipRequirement({
        cwd,
        toolName: context.toolCall.name,
        args: context.args,
        ownedFiles,
      })
      if (scopeRequirement) return { block: true, reason: scopeRequirement.reason }
      const upstreamResult = await upstream?.(context, signal)
      if (upstreamResult?.block) return upstreamResult
      return this.authorize({
        sessionId,
        cwd,
        toolName: context.toolCall.name,
        toolCallId: context.toolCall.id,
        args: context.args,
        signal,
      })
    }
  }

  async hasRememberedApproval(key) {
    if (!this.approvalPath) return this.remembered.has(key)
    const store = await readJson(this.approvalPath, { version: 1, approvals: {} })
    return Boolean(store.approvals?.[key])
  }

  rememberApproval(key, resolution) {
    if (!this.approvalPath) {
      this.remembered.set(key, resolution)
      return Promise.resolve()
    }
    this.approvalWrite = this.approvalWrite
      .catch(() => {})
      .then(async () => {
        const store = await readJson(this.approvalPath, { version: 1, approvals: {} })
        const approvals = {
          ...(store.approvals && typeof store.approvals === 'object' ? store.approvals : {}),
          [key]: {
            approvedAt: resolution.resolvedAt,
            toolName: resolution.toolName,
            cwd: resolution.cwd,
            command: resolution.command,
            args: resolution.args,
          },
        }
        await writeJsonAtomic(this.approvalPath, { version: 1, approvals })
      })
    return this.approvalWrite
  }

  // Computer Use 敏感关卡喂入：agent-runtime 在工具结果事件处调用，
  async authorize({
    sessionId,
    cwd,
    toolName,
    toolCallId,
    args,
    signal,
    noWait = false,
    approvalRun,
  }) {
    if (this.isToolBlocked(sessionId, toolName))
      return { block: true, reason: PERMISSION_RESULT.toolOutOfScope(toolName) }
    const mode = PERMISSION_MODES.has(this.getMode(sessionId))
      ? this.getMode(sessionId)
      : DEFAULT_PERMISSION_MODE
    const executionMode = this.getExecutionMode(sessionId)
    const rule = this.rules
      ? await this.rules.evaluate({ cwd, toolName, args }).catch(() => null)
      : null
    if (rule?.effect === 'deny')
      return { block: true, reason: PERMISSION_RESULT.denyRule(rule.pattern) }
    const requirement = permissionRequirement({
      mode,
      executionMode,
      cwd,
      toolName,
      args,
      toolRisk: this.getToolRisk(toolName),
      thirdPartyTool: Boolean(this.isThirdPartyTool(toolName)),
      fenced: !this.isUnfenced(sessionId),
      ownAgentReport:
        toolName === 'read' && this.isAgentReport(sessionId, args?.path || args?.file_path),
    })
    if (!requirement) return undefined
    if (requirement.block) return { block: true, reason: requirement.reason }
    if (rule?.effect === 'allow' && !requirement.guarded && !requirement.skipRemember)
      return undefined
    const previewedFileChange =
      isPreviewedFileChange(toolName, requirement) && !this.skipFileChangePreview(sessionId)
    let fileChange
    if (previewedFileChange) {
      try {
        fileChange = await this.getFileChangePreview({ cwd, toolName, args })
      } catch (error) {
        return {
          block: true,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }
    const rememberedKey = approvalKey({ sessionId, cwd, toolName, args })
    // Computer Use 的批准平时管一个会话，还会落盘。Bot 的对话不会结束，那样批准一次就永远有效，
    // 之后聊天软件里的一句话也能直接操作电脑，所以只记在内存里，下一轮重新问。
    const run = toolName === 'computer_use' ? approvalRun?.() || '' : ''
    const remembered = run
      ? this.runApprovals.get(sessionId) === run
      : !requirement.skipRemember &&
        !previewedFileChange &&
        (await this.hasRememberedApproval(rememberedKey))
    if (remembered) return undefined
    const refusal =
      typeof noWait === 'function' ? noWait(toolName) : noWait ? NO_WAIT_APPROVAL_REASON : ''
    if (refusal) return { block: true, reason: refusal }
    const approval = await this.requestApproval({
      sessionId,
      toolName,
      toolCallId,
      args,
      mode,
      fileChange,
      ...requirement,
      signal,
    })
    if (approval.approved) {
      if (fileChange) {
        try {
          const currentFileChange = await this.getFileChangePreview({ cwd, toolName, args })
          if (!sameFileChangeSource(fileChange, currentFileChange)) {
            return {
              block: true,
              reason: PERMISSION_RESULT.fileChangedDuringReview,
            }
          }
        } catch (error) {
          return {
            block: true,
            reason: error instanceof Error ? error.message : String(error),
          }
        }
      } else if (run) {
        this.runApprovals.set(sessionId, run)
      } else if (!requirement.skipRemember) {
        await this.rememberApproval(rememberedKey, {
          resolvedAt: new Date().toISOString(),
          toolName,
          cwd: resolve(cwd),
          command: toolName === 'bash' ? String(args?.command || '') : '',
          args: toolName === 'bash' ? undefined : safeArgs(args),
        })
      }
      return undefined
    }
    return { block: true, reason: approval.reason || PERMISSION_RESULT.userDeniedTool(toolName) }
  }

  requestApproval({
    sessionId,
    toolName,
    toolCallId,
    args,
    mode,
    risk,
    reason,
    fileChange,
    signal,
  }) {
    this.onApprovalRequested?.(sessionId)
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    const publicApproval = {
      id,
      sessionId,
      toolName,
      toolCallId,
      args: safeArgs(args),
      mode,
      risk,
      // 危险等级与前端降级判断共用 shared/session-board-status.mjs 的同一张规则表（规格 3.5）：
      // critical 在任何入口都不能一步批准；旧客户端忽略这个字段。
      severity: deriveApprovalSeverity({ toolName, args, reason }),
      reason,
      createdAt,
      ...(fileChange ? { fileChange: publicFileChange(fileChange) } : {}),
    }
    return new Promise((resolveApproval) => {
      let settled = false
      const settle = (approved, resolutionReason) => {
        if (settled) return this.resolved.get(id)
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.pending.delete(id)
        const resolution = {
          id,
          sessionId,
          approved: Boolean(approved),
          reason: resolutionReason || '',
          resolvedAt: new Date().toISOString(),
        }
        this.rememberResolution(resolution)
        this.emit(sessionId, 'permission_resolved', resolution)
        resolveApproval({ approved: resolution.approved, reason: resolution.reason })
        return resolution
      }
      const abort = () => settle(false, PERMISSION_RESULT.stopped)
      const timer = setTimeout(() => settle(false, PERMISSION_RESULT.timedOut), this.timeoutMs)
      timer.unref?.()
      if (signal?.aborted) {
        abort()
        return
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.set(id, { ...publicApproval, settle })
      this.emit(sessionId, 'permission_request', publicApproval)
    })
  }

  resolve(sessionId, approvalId, approved) {
    const approval = this.pending.get(approvalId)
    if (approval?.sessionId === sessionId) {
      const resolution = approval.settle(
        Boolean(approved),
        approved ? PERMISSION_RESULT.approved : PERMISSION_RESULT.denied,
      )
      return { found: true, alreadyResolved: false, ...resolution }
    }
    this.pruneResolutions()
    const previous = this.resolved.get(approvalId)
    if (previous?.sessionId === sessionId)
      return { found: true, alreadyResolved: true, ...previous }
    return { found: false, alreadyResolved: false, id: approvalId, sessionId }
  }

  resolveSession(sessionId, approved, reason = '') {
    let count = 0
    for (const approval of [...this.pending.values()]) {
      if (approval.sessionId !== sessionId) continue
      approval.settle(
        Boolean(approved),
        reason || (approved ? PERMISSION_RESULT.modeAllowed : PERMISSION_RESULT.sessionStopped),
      )
      count += 1
    }
    return count
  }

  getPending(sessionId) {
    return [...this.pending.values()]
      .filter((approval) => approval.sessionId === sessionId)
      .map(({ settle: _settle, ...approval }) => approval)
  }

  dispose() {
    for (const approval of [...this.pending.values()])
      approval.settle(false, PERMISSION_RESULT.appClosing)
    this.emitters.clear()
    this.resolved.clear()
    this.remembered.clear()
  }
}
