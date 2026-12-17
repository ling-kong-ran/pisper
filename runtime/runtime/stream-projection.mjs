// 流投影：把会话的引擎内部状态（消息、工具、用量、压缩、生命周期）投影成前端可消费的
// 视图（transcript 消息、实时快照、上下文用量、历史消息页）。带多级缓存（投影缓存/历史
// 消息缓存/上下文用量缓存），并在源数据未变时直接命中缓存避免重复序列化。
import { attachThinkingDurations } from '../services/thinking-durations.mjs'
import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { calculateContextTokens, estimateTokens } from './pi-coding-agent.mjs'
import {
  MULTI_AGENT_TOOL_NAMES,
  isAgentCompletionMessage,
} from '../services/multi-agent-service.mjs'
import { isGoalContinuationMessage } from '../services/goal-service.mjs'
import { parseBotMessageTag } from '../services/bots/bot-links.mjs'
import { parseSessionMessageTag } from '../services/workspace-coordination.mjs'
import { isBotBriefMessage } from '../services/bots/bot-proactive.mjs'
import { isBotCommandResultMessage } from './bot-background-commands.mjs'
import { isOutputLimitContinuationMessage } from './output-limit-continuation.mjs'
import { savedOutputIdIn } from '../services/tool-output-store.mjs'
import { projectStoredTeam } from '../services/team-workflow.mjs'
import { PLAN_ALL_TOOL_NAMES } from '../tools/app/plan.mjs'
import { attachGeneratedAssets } from '../services/session-assets.mjs'
import { assetHasSource, generatedAssetsForSession } from '../services/asset-storage.mjs'
import { permissionModeForExecutionMode } from '../security/execution-mode.mjs'
import { effectiveCompactionSettings } from './compaction-policy.mjs'
import { isCompletedTurnBoundaryMessage } from './session-derivation.mjs'
import { sessionInputQueueSnapshot, sessionInputQueueRevision } from './session-input-queue.mjs'
import { buildContextBreakdown } from './context-breakdown.mjs'
import { projectContextMessages } from './compaction-policy.mjs'

// 活动流长度/思考文本上限：限制实时视图的内存与传输量。
export const MAX_LIVE_ACTIVITY_ITEMS = 6
export const MAX_LIVE_THINKING_CHARS = 6_000
const DEFAULT_MESSAGE_PAGE_SIZE = 40
const MAX_MESSAGE_PAGE_SIZE = 100
const LIVE_MESSAGE_PAGE_SIZE = 60
const SESSION_HISTORY_READ_CHUNK_BYTES = 1024 * 1024
const MAX_SESSION_HISTORY_CACHE_ENTRIES = 4
const MAX_SESSION_HISTORY_CACHE_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_SESSION_HISTORY_CACHE_ESTIMATED_BYTES = 48 * 1024 * 1024
const SESSION_HISTORY_CACHE_MEMORY_MULTIPLIER = 4
const MAX_PROJECTION_CACHE_ENTRIES = 8
const MAX_PROJECTION_CACHE_BYTES = 24 * 1024 * 1024
// 冷会话上下文用量缓存上限：条目很小且纯派生，驱逐不参与会话存在性判断
// （findSessionInfo 已在查缓存前执行）。
const MAX_SESSION_CONTEXT_USAGE_CACHE_ENTRIES = 64
export const ATTACHMENT_MARKER = '\n\n---\nAttachment context (injected by Pisper):\n'

// 内部注入消息（目标延续、输出上限续跑、Agent 完成）不展示给用户，也不进入排队列表。
export function isInternalParentMessage(content) {
  return (
    isGoalContinuationMessage(content) ||
    isOutputLimitContinuationMessage(content) ||
    isAgentCompletionMessage(content) ||
    isBotBriefMessage(content) ||
    isBotCommandResultMessage(content)
  )
}

// 从消息内容（字符串或内容块数组）中提取纯文本。
export function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text || '')
    .join('')
}

// 思考文本只保留尾部（流式场景下旧内容对用户已无意义），降低传输与渲染成本。
export function liveThinkingTail(value) {
  return String(value || '').slice(-MAX_LIVE_THINKING_CHARS)
}

// 新文本块开始时清空 live.text（旧块内容已由 text_end 提交）。
export function beginTextBlock(activeBlocks, blockIndex, live, emit) {
  if (activeBlocks.has(blockIndex)) return
  activeBlocks.add(blockIndex)
  if (live.text) emit('text_patch', { start: 0, text: '', updatedAt: live.lastActivityAt })
  live.text = ''
}

// 活动去重键：同类型同对象的活动合并，避免重复条目堆积。
function liveActivityKey(activity) {
  if (!activity?.type) return ''
  if (activity.type === 'tool') return `tool:${activity.id || activity.name || ''}`
  if (activity.type === 'agent')
    return `agent:${activity.agent?.id || activity.agent?.canonicalName || ''}`
  if (activity.type === 'plan')
    return `plan:${activity.updatedAt || activity.plan?.updatedAt || ''}`
  if (activity.type === 'model') return `model:${activity.stage || ''}`
  if (activity.type === 'compaction')
    return `compaction:${activity.compaction?.status || activity.compaction?.active || ''}`
  return `${activity.type}:${activity.id || activity.updatedAt || ''}`
}

// 活动流追加：计划/Agent 事件会替换同名的工具条目（工具本身不再重复展示），
// 并按活动键去重、只保留最近 N 条。
export function pushLiveActivity(feed, activity) {
  const current = Array.isArray(feed) ? feed : []
  if (!['tool', 'plan', 'agent'].includes(activity?.type)) return current
  let next = [...current]
  if (activity.type === 'plan') {
    next = next.filter((item) => item?.type !== 'tool' || !PLAN_ALL_TOOL_NAMES.includes(item.name))
  }
  if (activity.type === 'agent') {
    next = next.filter(
      (item) => item?.type !== 'tool' || !MULTI_AGENT_TOOL_NAMES.includes(item.name),
    )
  }
  const key = liveActivityKey(activity)
  const existingIndex = next.findIndex((item) => liveActivityKey(item) === key)
  if (existingIndex >= 0) next[existingIndex] = { ...next[existingIndex], ...activity }
  else next.push(activity)
  return next.slice(-MAX_LIVE_ACTIVITY_ITEMS)
}

export function setLiveActivity(live, activity) {
  if (!live) return
  live.currentActivity = activity || null
  live.activityFeed = activity ? pushLiveActivity(live.activityFeed, activity) : []
}

// 计算计划项变化摘要（新增/更新/移除），供前端展示计划变更。
export function livePlanChanges(previous, next) {
  const previousItems = new Map((previous?.items || []).map((item) => [item.id, item]))
  const nextItems = new Map((next?.items || []).map((item) => [item.id, item]))
  const changes = []
  for (const item of nextItems.values()) {
    const before = previousItems.get(item.id)
    if (!before)
      changes.push({ id: item.id, title: item.title, status: item.status, kind: 'added' })
    else if (
      before.status !== item.status ||
      before.title !== item.title ||
      before.note !== item.note ||
      before.assignee !== item.assignee ||
      JSON.stringify(before.dependsOn || []) !== JSON.stringify(item.dependsOn || [])
    ) {
      changes.push({
        id: item.id,
        title: item.title,
        status: item.status,
        previousStatus: before.status,
        kind: 'updated',
      })
    }
  }
  for (const item of previousItems.values()) {
    if (!nextItems.has(item.id)) {
      changes.push({ id: item.id, title: item.title, status: item.status, kind: 'removed' })
    }
  }
  return changes
}

// 排队中的会话输入（steer/followUp），过滤内部消息并去掉附件注入标记。
export function queuedSessionInputs(session) {
  return sessionInputQueueSnapshot(session)
    .inputs.filter((item) => !isInternalParentMessage(item.text))
    .map((item) => ({ ...item, text: item.text.split(ATTACHMENT_MARKER)[0] }))
}

// 单条消息 → 前端消息结构；用户消息剥离注入的附件上下文，助手消息带错误信息。
function serializeMessage(message, index, resolveImageUrl = null) {
  if (!message || !['user', 'assistant'].includes(message.role)) return null
  const rawText = textFromContent(message.content)
  if (message.role === 'user' && isInternalParentMessage(rawText)) return null
  const text = message.role === 'user' ? rawText.split(ATTACHMENT_MARKER)[0] : rawText
  if (!text) return null
  // 别的 Bot 说进来的话：来源标记只认附件上下文里的（用户正文里写的不算），界面据此显示它的头像与名字。
  const markerAt = message.role === 'user' ? rawText.indexOf(ATTACHMENT_MARKER) : -1
  const fromBot = markerAt >= 0 ? parseBotMessageTag(rawText.slice(markerAt))?.from : ''
  // 同一文件夹里别的会话留的言：同样只认附件上下文里的标记。
  const fromSessions = markerAt >= 0 ? parseSessionMessageTag(rawText.slice(markerAt)) : null
  const attachments = Array.isArray(message.content)
    ? message.content
        .filter((part) => part?.type === 'image')
        .map((part, attachmentIndex) => {
          const attachment = {
            id: `image-${index}-${attachmentIndex}`,
            kind: 'image',
            name: `image-${attachmentIndex + 1}`,
            mimeType: part.mimeType,
          }
          const url = resolveImageUrl?.(part)
          if (url) attachment.url = url
          else attachment.data = part.data
          return attachment
        })
    : []
  return {
    id: `${message.role}-${message.timestamp || index}-${index}`,
    role: message.role === 'assistant' ? 'agent' : 'user',
    text,
    timestamp: message.timestamp || null,
    error: message.role === 'assistant' ? message.errorMessage || null : null,
    attachments,
    // 被“立即发送”打断的回复（step-interrupt 记的标记）：历史里同样标“已打断”。只增字段。
    ...(message.role === 'assistant' && message.pisperInterrupted === true
      ? { interrupted: true }
      : {}),
    ...(fromBot ? { fromBot } : {}),
    ...(fromSessions ? { fromSessions } : {}),
  }
}

function serializedTimestamp(value) {
  if (value == null || value === '') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

// 整个会话消息流 → 前端 transcript：把工具调用/思考/文本块归并为带 runActivity 的消息，
// 附带回合边界（turnBoundaryEntryId）供会话树定位。
export function serializeTranscriptMessages(messages, resolveImageUrl = null, entryIds = []) {
  const result = []
  let thinkingParts = []
  let tools = new Map()
  let startedAt = null
  let lastActivityAt = null
  let lastActivityMessage = null
  let runResultIndex = null
  let pendingRunItem = null

  const hasActivity = () => thinkingParts.length > 0 || tools.size > 0
  const resetRun = () => {
    thinkingParts = []
    tools = new Map()
    startedAt = null
    lastActivityAt = null
    lastActivityMessage = null
    runResultIndex = null
    pendingRunItem = null
  }
  const finishRun = ({ terminal = false } = {}) => {
    if (!hasActivity()) return
    let item = runResultIndex == null ? null : result[runResultIndex]
    if (!item && pendingRunItem) {
      item = pendingRunItem
      result.push(item)
      runResultIndex = result.length - 1
    }
    if (!item) {
      const { message, index } = lastActivityMessage || { message: {}, index: result.length }
      item = {
        id: `assistant-${message.timestamp || index}-${index}`,
        role: 'agent',
        text: '',
        timestamp: message.timestamp || null,
        error: message.errorMessage || null,
        attachments: [],
      }
      result.push(item)
    }
    const unresolvedMessage = String(
      item.error || (!terminal ? 'Tool call has no recorded result.' : ''),
    ).trim()
    const activityTools = [...tools.values()].slice(-MAX_LIVE_ACTIVITY_ITEMS).map((tool) =>
      tool.status === 'running'
        ? {
            ...tool,
            status: unresolvedMessage ? 'error' : 'done',
            message: unresolvedMessage || tool.message || '',
            updatedAt: lastActivityAt || tool.updatedAt,
            finishedAt: lastActivityAt || tool.updatedAt || tool.startedAt,
          }
        : tool,
    )
    item.runActivity = {
      thinkingText: thinkingParts.join('\n\n').slice(-MAX_LIVE_THINKING_CHARS),
      tools: activityTools,
      activityFeed: activityTools,
      startedAt,
      lastActivityAt,
      finishedAt: lastActivityAt,
    }
  }

  for (const [index, message] of (messages || []).entries()) {
    if (message?.role === 'toolResult') {
      const tool = tools.get(message.toolCallId)
      if (!tool) continue
      const finishedAt = serializedTimestamp(message.timestamp)
      const fullText = textFromContent(message.content)
      const output = fullText.slice(-MAX_LIVE_THINKING_CHARS)
      const savedOutput = savedOutputIdIn(fullText)
      Object.assign(tool, {
        status: message.isError ? 'error' : 'done',
        message: message.isError ? output.replace(/\s+/g, ' ').trim().slice(0, 180) : '',
        updatedAt: finishedAt || tool.updatedAt,
        finishedAt,
        ...(tool.name === 'bash' ? { output } : {}),
        // 结果太大、整份存了档：界面据此给“查看完整输出”。
        ...(savedOutput ? { savedOutput } : {}),
      })
      lastActivityAt = finishedAt || lastActivityAt
      continue
    }

    if (message?.role === 'assistant') {
      const timestamp = serializedTimestamp(message.timestamp)
      const content = Array.isArray(message.content) ? message.content : []
      const thinking = content
        .filter((part) => part?.type === 'thinking')
        .map((part) => String(part.thinking || ''))
        .filter(Boolean)
      if (thinking.length) thinkingParts.push(...thinking)
      const toolCalls = content.filter((part) => part?.type === 'toolCall')
      for (const call of toolCalls) {
        const activity = {
          type: 'tool',
          id: call.id,
          name: call.name,
          args: call.arguments || {},
          status: 'running',
          startedAt: timestamp,
          updatedAt: timestamp,
          ...(call.name === 'bash' ? { output: '' } : {}),
        }
        tools.set(call.id, activity)
      }
      if (thinking.length || toolCalls.length) {
        if (!startedAt) startedAt = timestamp
        lastActivityAt = timestamp || lastActivityAt
        lastActivityMessage = { message, index }
      }

      const serialized = serializeMessage(message, index, resolveImageUrl)
      const terminal = message.stopReason
        ? message.stopReason !== 'toolUse'
        : toolCalls.length === 0
      // Pi 每个模型回合持久化一条 assistant 消息，工具回合会包含多段评论文本块，
      // 而实时 UI 有意用同一响应体替换每个块；因此只保留最新非终态块作为候选，
      // 在回合到达终态响应时输出一条 ChatMessage。
      if (!terminal && serialized && hasActivity()) {
        pendingRunItem = serialized
      } else if (serialized || (terminal && hasActivity())) {
        const item = serialized || {
          id: `${message.role}-${message.timestamp || index}-${index}`,
          role: 'agent',
          text: pendingRunItem?.text || '',
          timestamp: message.timestamp || null,
          error: message.errorMessage || null,
          attachments: pendingRunItem?.attachments || [],
        }
        const boundaryEntryId = String(entryIds[index] || '')
        if (boundaryEntryId && isCompletedTurnBoundaryMessage(message)) {
          item.turnBoundaryEntryId = boundaryEntryId
        }
        result.push(item)
        runResultIndex = result.length - 1
      }
      if (terminal) {
        finishRun({ terminal: true })
        resetRun()
      }
      continue
    }

    const serialized = serializeMessage(message, index, resolveImageUrl)
    if (serialized) result.push(serialized)
  }

  finishRun()
  return result
}

export function optionalTokenCount(value) {
  const tokens = Number(value)
  return Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : null
}

function usageTokenCount(value) {
  const tokens = Number(value)
  return Number.isFinite(tokens) ? Math.max(0, tokens) : 0
}

// 判断上游是否真的上报过缓存用量字段：部分第三方中转只回传 input/output，
// 把缺失当成 0 会让界面显示「0% 命中」，与「确实没命中」无法区分。
// 判断上游是否真的上报过「有效」缓存用量：字段缺失是明确的未知情形
//（部分第三方中转只回传 input/output），而固定回传 0 的中转同样无法与
//「真实未命中」区分——两者都会让界面误显示「0% 命中」。因此只有出现过
// 非零的 cacheRead/cacheWrite 才认为缓存统计可信，命中率才参与计算。
function reportsCacheUsage(usage) {
  return usageTokenCount(usage?.cacheRead) > 0 || usageTokenCount(usage?.cacheWrite) > 0
}

export function emptySessionUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 0,
    processedTokens: 0,
    requests: 0,
    promptTokens: 0,
    cacheReported: false,
    cacheHitRate: null,
  }
}

export function addSessionUsage(target, usage) {
  if (!usage) return target
  const input = usageTokenCount(usage.input)
  const output = usageTokenCount(usage.output)
  const cacheRead = usageTokenCount(usage.cacheRead)
  const cacheWrite = usageTokenCount(usage.cacheWrite)
  const reasoning = usageTokenCount(usage.reasoning)
  const reportedTotal = usageTokenCount(usage.totalTokens ?? usage.total)
  target.input += input
  target.output += output
  target.cacheRead += cacheRead
  target.cacheWrite += cacheWrite
  target.reasoning += reasoning
  // 推理 token 属于输出的一部分，若再加一次会重复计算生成量。
  target.totalTokens += reportedTotal || input + output + cacheRead + cacheWrite
  target.processedTokens += input + output + cacheWrite
  target.requests += 1
  target.promptTokens = target.input + target.cacheRead + target.cacheWrite
  if (reportsCacheUsage(usage)) target.cacheReported = true
  // 上游从未上报缓存字段时命中率不可知，保持 null 让界面显示「—」而非 0%。
  target.cacheHitRate =
    target.cacheReported && target.promptTokens
      ? (target.cacheRead / target.promptTokens) * 100
      : null
  return target
}

// 汇总一组消息的用量（只统计带 usage 的 assistant 消息）。
export function summarizeSessionUsage(messages = []) {
  const total = emptySessionUsage()
  for (const message of messages) {
    if (message?.role === 'assistant' && message.usage) addSessionUsage(total, message.usage)
  }
  return total
}

// 压缩开始状态构造。
export function startedCompaction(reason, startedAt) {
  return {
    active: true,
    status: 'running',
    reason: ['manual', 'threshold', 'overflow'].includes(reason) ? reason : 'threshold',
    startedAt,
    finishedAt: null,
    tokensBefore: null,
    estimatedTokensAfter: null,
    tokensSaved: null,
    aborted: false,
    willRetry: false,
    error: '',
  }
}

// 有效助手用量：跳过中止/出错消息。
function validAssistantUsage(message) {
  if (
    message?.role !== 'assistant' ||
    message.stopReason === 'aborted' ||
    message.stopReason === 'error' ||
    !message.usage
  )
    return null
  return calculateContextTokens(message.usage) > 0 ? message.usage : null
}

// 估算消息上下文 token：以最近的 valid usage 为锚点（锚点前用 calculateContextTokens），
// 锚点后逐条 estimateTokens，兼顾精度与成本。
function estimateMessageContextTokens(messages = []) {
  let usageIndex = -1
  let tokens = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const usage = validAssistantUsage(messages[index])
    if (!usage) continue
    usageIndex = index
    tokens = calculateContextTokens(usage)
    break
  }
  const start = usageIndex >= 0 ? usageIndex + 1 : 0
  for (let index = start; index < messages.length; index += 1) {
    tokens += estimateTokens(messages[index])
  }
  return Math.max(0, Math.round(tokens))
}

function persistedContextUsage(manager, contextWindow) {
  if (!manager || !contextWindow) return undefined
  const branch = manager.getBranch()
  const latestCompactionIndex = branch.findLastIndex((entry) => entry?.type === 'compaction')
  if (latestCompactionIndex >= 0) {
    const hasPostCompactionUsage = branch
      .slice(latestCompactionIndex + 1)
      .some((entry) => entry?.type === 'message' && validAssistantUsage(entry.message))
    if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null }
  }
  const tokens = estimateMessageContextTokens(manager.buildSessionContext().messages)
  return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 }
}

// 压缩完成状态：合并结果字段并计算节省的 token。
export function finishedCompaction(previous, event, finishedAt) {
  const tokensBefore = optionalTokenCount(event.result?.tokensBefore)
  const estimatedTokensAfter = optionalTokenCount(event.result?.estimatedTokensAfter)
  return {
    ...(previous || startedCompaction(event.reason, finishedAt)),
    active: false,
    status: event.errorMessage
      ? 'failed'
      : event.aborted
        ? 'aborted'
        : event.result
          ? 'completed'
          : 'failed',
    reason: ['manual', 'threshold', 'overflow'].includes(event.reason)
      ? event.reason
      : previous?.reason || 'threshold',
    finishedAt,
    tokensBefore,
    estimatedTokensAfter,
    tokensSaved:
      tokensBefore != null && estimatedTokensAfter != null
        ? Math.max(0, tokensBefore - estimatedTokensAfter)
        : null,
    aborted: Boolean(event.aborted),
    willRetry: Boolean(event.willRetry),
    error: String(event.errorMessage || ''),
  }
}

function sameToken(left, right) {
  return left?.length === right?.length && left.every((value, index) => value === right[index])
}

// 消息指纹：用于判断消息序列是否变化（变化则缓存失效）。
function messageToken(messages) {
  const last = messages?.at?.(-1)
  return [
    messages,
    messages?.length || 0,
    last,
    last?.content,
    last?.usage,
    last?.stopReason,
    last?.errorMessage,
  ]
}

function estimateProjectionBytes(value, seen = new Set()) {
  if (value == null) return 8
  if (typeof value === 'string') return value.length * 2
  if (typeof value !== 'object') return 8
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (value instanceof ArrayBuffer) return value.byteLength
  if (seen.has(value)) return 0
  seen.add(value)
  if (Array.isArray(value))
    return 24 + value.reduce((total, item) => total + estimateProjectionBytes(item, seen), 0)
  return (
    32 +
    Object.entries(value).reduce(
      (total, [key, item]) => total + key.length * 2 + estimateProjectionBytes(item, seen),
      0,
    )
  )
}

// 投影缓存：按 key + 内容指纹缓存 transcript/用量/实时快照，
// 带条目数与估算字节上限，LRU 驱逐。
export class ProjectionCache {
  constructor({
    maxEntries = MAX_PROJECTION_CACHE_ENTRIES,
    maxBytes = MAX_PROJECTION_CACHE_BYTES,
  } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || MAX_PROJECTION_CACHE_ENTRIES)
    this.maxBytes = Math.max(1, Number(maxBytes) || MAX_PROJECTION_CACHE_BYTES)
    this.transcripts = new Map()
    this.assetTranscripts = new Map()
    this.contextUsages = new Map()
    this.liveSnapshots = new Map()
  }

  get(map, key, token) {
    // 指纹不一致视为缓存失效；命中时刷新 touch 时间供 LRU 使用。
    const cached = map.get(key)
    if (!cached || !sameToken(cached.token, token)) return { hit: false, value: null }
    cached.touchedAt = Date.now()
    return { hit: true, value: cached.value }
  }

  set(map, key, token, value) {
    map.delete(key)
    const entry = { token, value, bytes: estimateProjectionBytes(value), touchedAt: Date.now() }
    if (entry.bytes > this.maxBytes) return value
    map.set(key, entry)
    this.trim(map)
    return value
  }

  trim(map) {
    const entries = () =>
      [...map.entries()].sort((left, right) => left[1].touchedAt - right[1].touchedAt)
    const totalBytes = () => [...map.values()].reduce((total, entry) => total + entry.bytes, 0)
    while (map.size > this.maxEntries || totalBytes() > this.maxBytes) {
      const oldest = entries()[0]?.[0]
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  stats() {
    const describe = (map) => ({
      entries: map.size,
      estimatedBytes: [...map.values()].reduce((total, entry) => total + entry.bytes, 0),
    })
    return {
      maxEntries: this.maxEntries,
      maxEstimatedBytes: this.maxBytes,
      transcripts: describe(this.transcripts),
      assetTranscripts: describe(this.assetTranscripts),
      contextUsages: describe(this.contextUsages),
      liveSnapshots: describe(this.liveSnapshots),
    }
  }

  transcript(key, messages, build) {
    const token = messageToken(messages)
    const cached = this.get(this.transcripts, key, token)
    if (cached.hit) return cached.value
    return this.set(this.transcripts, key, token, build())
  }

  transcriptWithAssets(key, transcript, assetRevision, build) {
    const token = [transcript, assetRevision]
    const cached = this.get(this.assetTranscripts, key, token)
    if (cached.hit) return cached.value
    return this.set(this.assetTranscripts, key, token, build())
  }

  contextUsage(key, token, build) {
    const cached = this.get(this.contextUsages, key, token)
    if (cached.hit) return cached.value
    return this.set(this.contextUsages, key, token, build())
  }

  liveSnapshot(key, token) {
    return this.get(this.liveSnapshots, key, token)
  }

  storeLiveSnapshot(key, token, value) {
    return this.set(this.liveSnapshots, key, token, value)
  }

  // 失效：可按范围（transcript/activity/usage）选择性清除。
  invalidate(key, { transcript = true, activity = true, usage = true } = {}) {
    if (transcript) {
      this.transcripts.delete(key)
      this.assetTranscripts.delete(key)
    }
    if (usage) this.contextUsages.delete(key)
    if (transcript || activity || usage) this.liveSnapshots.delete(key)
  }

  invalidateAssets() {
    this.assetTranscripts.clear()
    this.liveSnapshots.clear()
  }

  invalidateAllUsage() {
    this.contextUsages.clear()
    this.liveSnapshots.clear()
  }

  delete(key) {
    this.transcripts.delete(key)
    this.assetTranscripts.delete(key)
    this.contextUsages.delete(key)
    this.liveSnapshots.delete(key)
  }
}

// StreamProjection：会话视图投影服务——把引擎会话状态投影为前端可读的结构，
// 并统一处理历史消息读取（增量缓存）、上下文用量、实时快照与消息分页。
export class StreamProjection {
  constructor({
    cwd,
    sessions,
    liveSessions,
    startingRuns = () => new Map(),
    sessionMeta,
    assetIndex,
    getAssetRevision,
    getExecutionMode,
    goals,
    plans,
    teamWorkflows,
    multiAgents,
    permissions,
    questions,
    coordination,
    settingsManager,
    modelRuntime,
    compactionThreshold,
    compactionThresholdPercent,
    findSessionInfo,
    openStoredSession,
    touchSessionRuntime,
    saveSessionMeta,
    history,
    onInvalidate,
  }) {
    // 投影失效即“这个会话的可见状态变了”：看板事件流借这一处收口感知所有变化，只记脏标记。
    this.onInvalidate = typeof onInvalidate === 'function' ? onInvalidate : null
    this.cwd = cwd
    this.sessions = sessions
    this.liveSessions = liveSessions
    this.startingRuns = startingRuns
    this.sessionMeta = sessionMeta
    this.assetIndex = assetIndex
    this.getAssetRevision = getAssetRevision
    this.getExecutionMode = getExecutionMode
    this.goals = goals
    this.plans = plans
    this.teamWorkflows = teamWorkflows
    this.multiAgents = multiAgents
    this.permissions = permissions
    // ask_user 的待回答问题；旧装配（测试）没有传时视为没有问题。
    this.questions = questions || { getPending: () => [] }
    // 会话之间的协作（谁在同一文件夹改文件、留言箱）；旧装配（测试）没有传时视为没有。
    this.coordination = coordination || { revision: () => 0, projection: () => null }
    this.settingsManager = settingsManager
    this.modelRuntime = modelRuntime
    this.compactionThreshold = compactionThreshold
    this.compactionThresholdPercent = compactionThresholdPercent
    this.findSessionInfo = findSessionInfo
    this.openStoredSession = openStoredSession
    this.touchSessionRuntime = touchSessionRuntime
    this.saveSessionMeta = saveSessionMeta
    this.history = history
    this.cache = new ProjectionCache()
  }

  // 记住会话模型：写入内存元数据；仅冷历史恢复时持久化（热路径避免与流结束写竞争）。
  rememberSessionModel(id, model, { persist = false } = {}) {
    const next = String(model || '').trim()
    if (!id || !next || /(^|\/)unknown$/i.test(next)) return next
    const meta = this.sessionMeta()
    if (meta[id]?.model === next) return next
    meta[id] = { ...(meta[id] || {}), model: next }
    // Only persist when recovering model from cold history. Hot live paths keep this
    // in-memory to avoid racing session metadata writes during stream teardown.
    if (persist) void this.saveSessionMeta?.()?.catch?.(() => {})
    return next
  }

  // 解析会话模型：活动运行时 > 元数据 > 磁盘会话上下文（并持久化结果）。
  async resolveSessionModel(id) {
    const active = this.sessions().get(id)
    // 绑定模型不可用时运行时里是 SDK 回退的默认模型；展示必须继续用用户绑定，
    // 否则选择器会“自动跳到默认模型”，也不能把默认模型记进元数据。
    if (active?.blockedModel)
      return `${active.blockedModel.provider}/${active.blockedModel.modelId}`
    if (active?.session?.model?.provider && active.session.model.id) {
      return this.rememberSessionModel(
        id,
        `${active.session.model.provider}/${active.session.model.id}`,
      )
    }
    const cached = String(this.sessionMeta()[id]?.model || '').trim()
    if (cached && !/(^|\/)unknown$/i.test(cached)) return cached
    const info = await this.findSessionInfo(id)
    if (!info?.path) return cached
    try {
      const context = this.openStoredSession(info.path).buildSessionContext()
      if (context?.model?.provider && context.model.modelId) {
        return this.rememberSessionModel(id, `${context.model.provider}/${context.model.modelId}`, {
          persist: true,
        })
      }
    } catch {
      // Historical files can be missing or mid-write; fall back to cached metadata.
    }
    return cached
  }

  invalidate(sessionId, scopes) {
    this.cache.invalidate(sessionId, scopes)
    if (sessionId && this.onInvalidate) {
      try {
        this.onInvalidate(sessionId)
      } catch {
        // 观察者只做通知，失败不能影响投影缓存与 Agent 流。
      }
    }
  }

  invalidateAssets() {
    this.cache.invalidateAssets()
  }

  invalidateAllUsage() {
    this.cache.invalidateAllUsage()
  }

  delete(sessionId) {
    this.cache.delete(sessionId)
  }

  generatedAssets(sessionId) {
    return generatedAssetsForSession(this.assetIndex().assets, sessionId)
  }

  // 思考用时不进转录缓存：它在本轮收尾时才写入元数据，贴回这一步每次都按最新元数据做。
  withThinkingDurations(sessionId, messages) {
    return attachThinkingDurations(messages, this.sessionMeta()[sessionId]?.thinkingDurations)
  }

  withGeneratedAssets(sessionId, messages) {
    const revision = this.getAssetRevision()
    return this.cache.transcriptWithAssets(sessionId, messages, revision, () =>
      attachGeneratedAssets(messages, this.generatedAssets(sessionId)),
    )
  }

  // 会话消息（transcript）：活动运行时直接序列化，否则从磁盘打开会话重建。
  async getSessionMessages(id) {
    const active = this.sessions().get(id)
    let messages
    if (active) {
      this.touchSessionRuntime(active)
      const source = active.session.messages
      messages = this.cache.transcript(id, source, () => {
        const entryIdByMessage = new Map(
          (active.session.sessionManager?.getBranch?.() || [])
            .filter((entry) => entry?.type === 'message')
            .map((entry) => [entry.message, entry.id]),
        )
        return serializeTranscriptMessages(
          source,
          null,
          source.map((message) => entryIdByMessage.get(message) || ''),
        )
      })
    } else {
      const info = await this.findSessionInfo(id)
      if (!info) return []
      const manager = this.openStoredSession(info.path)
      const source = manager.buildSessionContext().messages
      const entryIdByMessage = new Map(
        manager
          .getBranch()
          .filter((entry) => entry?.type === 'message')
          .map((entry) => [entry.message, entry.id]),
      )
      messages = this.cache.transcript(id, source, () =>
        serializeTranscriptMessages(
          source,
          null,
          source.map((message) => entryIdByMessage.get(message) || ''),
        ),
      )
    }
    return this.withThinkingDurations(id, this.withGeneratedAssets(id, messages))
  }

  // 历史消息缓存修剪（按条目数与估算字节）。
  trimSessionHistoryCache(protectedPath = '') {
    const history = this.history()
    const maximumEntries = Math.max(
      1,
      Number(history.maxEntries) || MAX_SESSION_HISTORY_CACHE_ENTRIES,
    )
    const maximumBytes = Math.max(
      1,
      Number(history.maxEstimatedBytes) || MAX_SESSION_HISTORY_CACHE_ESTIMATED_BYTES,
    )
    const estimatedBytes = () =>
      [...history.cache.values()].reduce(
        (total, entry) => total + entry.size * SESSION_HISTORY_CACHE_MEMORY_MULTIPLIER,
        0,
      )
    const candidates = () =>
      [...history.cache.entries()]
        .filter(([path]) => path !== protectedPath)
        .sort((left, right) => left[1].touchedAt - right[1].touchedAt)
    while (history.cache.size > maximumEntries || estimatedBytes() > maximumBytes) {
      const oldest = candidates()[0]?.[0]
      if (!oldest) break
      history.cache.delete(oldest)
    }
  }

  trimSessionContextUsageCache(protectedId = '') {
    const history = this.history()
    const maximum = MAX_SESSION_CONTEXT_USAGE_CACHE_ENTRIES
    const cache = history.contextUsageCache
    const candidates = () =>
      [...cache.entries()]
        .filter(([id]) => id !== protectedId)
        .sort((left, right) => (left[1].touchedAt || 0) - (right[1].touchedAt || 0))
    while (cache.size > maximum) {
      const oldest = candidates()[0]?.[0]
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  // 增量读取会话历史文件：从上次读到的位置继续，按换行对齐切分逐条解析；
  // 文件变小/被重写（mtime 变化）时从头重建。
  async readSessionHistoryEntries(path) {
    const file = await stat(path)
    const history = this.history()
    let cached = history.cache.get(path)
    if (
      !cached ||
      file.size < cached.size ||
      (file.size === cached.size && file.mtimeMs !== cached.mtimeMs)
    ) {
      cached = {
        size: 0,
        mtimeMs: 0,
        remainder: Buffer.alloc(0),
        entries: [],
        byId: new Map(),
        serializedSize: -1,
        serializedMessages: null,
        touchedAt: Date.now(),
      }
    }
    if (file.size > cached.size) {
      const handle = await open(path, 'r')
      try {
        let position = cached.size
        const maximumChunkBytes = Math.max(
          1,
          Number(history.readChunkBytes) || SESSION_HISTORY_READ_CHUNK_BYTES,
        )
        const readBuffer = Buffer.allocUnsafe(Math.min(maximumChunkBytes, file.size - position))
        while (position < file.size) {
          const length = Math.min(readBuffer.length, file.size - position)
          const { bytesRead } = await handle.read(readBuffer, 0, length, position)
          if (!bytesRead) break
          position += bytesRead
          const chunk = readBuffer.subarray(0, bytesRead)
          const combined = cached.remainder.length
            ? Buffer.concat([cached.remainder, chunk])
            : chunk
          const newline = combined.lastIndexOf(0x0a)
          const complete = newline >= 0 ? combined.subarray(0, newline).toString('utf8') : ''
          cached.remainder =
            newline >= 0 ? Buffer.from(combined.subarray(newline + 1)) : Buffer.from(combined)
          for (const line of complete.split('\n')) {
            if (!line.trim()) continue
            try {
              const entry = JSON.parse(line.trimEnd())
              cached.entries.push(entry)
              if (entry?.id) cached.byId.set(entry.id, entry)
            } catch {
              // Ignore one malformed history line without hiding the remaining session.
            }
          }
        }
      } finally {
        await handle.close()
      }
    }
    cached.size = file.size
    cached.mtimeMs = file.mtimeMs
    cached.touchedAt = Date.now()
    const maximumSourceBytes = Math.max(
      1,
      Number(history.maxSourceBytes) || MAX_SESSION_HISTORY_CACHE_SOURCE_BYTES,
    )
    if (file.size <= maximumSourceBytes) {
      history.cache.set(path, cached)
      this.trimSessionHistoryCache(path)
    } else {
      history.cache.delete(path)
    }
    return cached
  }

  // 会话累计 token 用量：优先读历史文件（增量），缺失时回退到内存消息。
  // 附带 sessionMeta 上持久化的请求时序（首字耗时/响应时长），供前端统计弹窗展示。
  async getSessionTokenUsage(id) {
    const active = this.sessions().get(id)
    const activePath = active?.session.sessionFile
    const historyState = this.history()
    let path = activePath || historyState.paths.get(id)
    if (!path) {
      path = (await this.findSessionInfo(id))?.path
      if (path) historyState.paths.set(id, path)
    }
    const timing = this.sessionMeta()?.[id]?.timing || null
    if (path) {
      try {
        const history = await this.readSessionHistoryEntries(path)
        // 累计值跟着增量读取走：只把上次之后新读到的条目加进去。每一轮开跑都要这个数，
        // 长会话里每次从头扫一遍全部历史要上百毫秒。文件被重写时缓存对象整个换新，这里随之从零算。
        if (!history.usageTotal || history.usageCount > history.entries.length) {
          history.usageTotal = emptySessionUsage()
          history.usageCount = 0
        }
        for (; history.usageCount < history.entries.length; history.usageCount += 1) {
          const entry = history.entries[history.usageCount]
          if (
            entry?.type === 'message' &&
            entry.message?.role === 'assistant' &&
            entry.message.usage
          )
            addSessionUsage(history.usageTotal, entry.message.usage)
        }
        return Object.assign(structuredClone(history.usageTotal), { timing })
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    return Object.assign(summarizeSessionUsage(active?.session?.messages || []), { timing })
  }

  // 历史消息：从会话文件重建当前分支（沿 parentId 回溯），图片附件按哈希映射到资产 URL。
  async getSessionHistoryMessages(id) {
    const active = this.sessions().get(id)
    const activePath = active?.session.sessionFile
    const historyState = this.history()
    let path = activePath || historyState.paths.get(id)
    if (!path) {
      path = (await this.findSessionInfo(id))?.path
      if (path) historyState.paths.set(id, path)
    }
    if (!path) return this.getSessionMessages(id)
    let history
    try {
      history = await this.readSessionHistoryEntries(path)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      historyState.paths.delete(id)
      historyState.cache.delete(path)
      return active ? this.getSessionMessages(id) : []
    }
    let cursor = history.entries.findLast((entry) => entry?.id)
    const branch = []
    const visited = new Set()
    while (cursor?.id && !visited.has(cursor.id)) {
      visited.add(cursor.id)
      branch.push(cursor)
      cursor = cursor.parentId ? history.byId.get(cursor.parentId) : null
    }
    branch.reverse()
    let assetUrlByHash = null
    const resolveImageUrl = (part) => {
      if (!part?.data) return null
      if (!assetUrlByHash) {
        assetUrlByHash = new Map()
        for (const asset of this.assetIndex().assets) {
          if (assetHasSource(asset, 'attachment') && asset.hash) {
            assetUrlByHash.set(
              asset.hash,
              `/api/assets/${encodeURIComponent(asset.id)}/download?inline=1`,
            )
          }
        }
      }
      try {
        const hash = createHash('sha256')
          .update(Buffer.from(String(part.data), 'base64'))
          .digest('hex')
        return assetUrlByHash.get(hash) || null
      } catch {
        return null
      }
    }
    let messages = history.serializedSize === history.size ? history.serializedMessages : null
    if (!messages) {
      const messageEntries = branch.filter((entry) => entry?.type === 'message')
      messages = serializeTranscriptMessages(
        messageEntries.map((entry) => entry.message),
        resolveImageUrl,
        messageEntries.map((entry) => entry.id),
      )
      history.serializedSize = history.size
      history.serializedMessages = messages
    }
    return this.withThinkingDurations(id, this.withGeneratedAssets(id, messages))
  }

  // 新装配传完整阈值（百分比或绝对 token）；旧测试只传百分比 getter。
  compactionSettingsThreshold() {
    return this.compactionThreshold?.() ?? this.compactionThresholdPercent?.()
  }

  // 上下文用量装饰：补充压缩阈值、压缩触发点等前端展示字段。
  decorateContextUsage(raw, compaction = null) {
    const contextWindow = optionalTokenCount(raw?.contextWindow)
    if (!contextWindow) return undefined
    let tokens = raw?.tokens == null ? null : optionalTokenCount(raw.tokens)
    let estimated = false
    if (
      tokens == null &&
      compaction?.status === 'completed' &&
      compaction.estimatedTokensAfter != null
    ) {
      tokens = optionalTokenCount(compaction.estimatedTokensAfter)
      estimated = tokens != null
    }
    const settings = effectiveCompactionSettings(
      this.settingsManager()?.getCompactionSettings?.() || {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
      },
      contextWindow,
      this.compactionSettingsThreshold(),
    )
    const compactAtTokens = settings.enabled
      ? Math.max(0, contextWindow - Math.max(0, Number(settings.reserveTokens) || 0))
      : null
    return {
      tokens,
      contextWindow,
      percent: tokens == null ? null : (tokens / contextWindow) * 100,
      estimated,
      autoCompactEnabled: Boolean(settings.enabled),
      compactAtTokens,
      compactAtPercent: compactAtTokens == null ? null : (compactAtTokens / contextWindow) * 100,
    }
  }

  compactionAwareContextUsage(session, compaction = null) {
    if (!session?.model) return undefined
    const messages = session.messages || []
    const key = session.sessionId || session
    const token = [
      session,
      session.model,
      compaction,
      this.compactionSettingsThreshold(),
      ...messageToken(messages),
    ]
    return this.cache.contextUsage(key, token, () => {
      const contextWindow = optionalTokenCount(session.model.contextWindow)
      const raw =
        typeof session.getContextUsage === 'function'
          ? session.getContextUsage()
          : contextWindow
            ? (() => {
                const tokens = estimateMessageContextTokens(messages)
                return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 }
              })()
            : undefined
      return this.decorateContextUsage(raw, compaction)
    })
  }

  // 冷会话上下文用量：带 (path, size, mtime) 缓存，未变化不重读。
  async getSessionContextUsage(id, compaction = null) {
    const active = this.sessions().get(id)
    if (active) {
      this.touchSessionRuntime(active)
      return this.compactionAwareContextUsage(
        active.session,
        compaction || this.liveSessions().get(id)?.compaction,
      )
    }
    const info = await this.findSessionInfo(id)
    if (!info) return undefined
    const fileStat = await stat(info.path).catch(() => null)
    const historyState = this.history()
    const cached = historyState.contextUsageCache.get(id)
    if (
      fileStat &&
      cached?.path === info.path &&
      cached.size === fileStat.size &&
      cached.mtimeMs === fileStat.mtimeMs
    ) {
      cached.touchedAt = Date.now()
      return cached.value
    }
    const manager = this.openStoredSession(info.path)
    const context = manager.buildSessionContext()
    const globalSettings = this.settingsManager()?.getGlobalSettings?.() || {}
    const provider = context.model?.provider || globalSettings.defaultProvider
    const modelId = context.model?.modelId || globalSettings.defaultModel
    const model = provider && modelId ? this.modelRuntime()?.getModel?.(provider, modelId) : null
    const value = this.decorateContextUsage(
      persistedContextUsage(manager, model?.contextWindow || 0),
      compaction,
    )
    historyState.contextUsageCache.set(id, {
      path: info.path,
      size: fileStat?.size || 0,
      mtimeMs: fileStat?.mtimeMs || 0,
      value,
      touchedAt: Date.now(),
    })
    this.trimSessionContextUsageCache(id)
    return value
  }

  // 上下文各部分的占比：弹层打开时才算。驻留会话不存在时读转录，不为看一眼就把运行时建起来。
  // 只有模型真实上报过非零用量时才用 usage.tokens 做等比校准；否则保留投影后的本地估算，
  // 避免 Pi 未折叠估算或工具 grammar 元数据把各分类比例拉偏。
  async getSessionContextBreakdown(id, { mcpAvailable = [] } = {}) {
    const reportedUsage = (messages, usage) => {
      if (!usage) return usage
      let start = 0
      for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === 'compactionSummary') {
          start = index + 1
          break
        }
      }
      const hasReported = (messages ?? []).slice(start).some((message) => {
        if (message?.role !== 'assistant' || !message.usage) return false
        const u = message.usage
        return (
          Number(u.totalTokens) > 0 ||
          Number(u.input) > 0 ||
          Number(u.output) > 0 ||
          Number(u.cacheRead) > 0 ||
          Number(u.cacheWrite) > 0
        )
      })
      return hasReported ? usage : { ...usage, tokens: null }
    }
    const active = this.sessions().get(id)
    if (active) {
      const { session } = active
      const usage = await this.getSessionContextUsage(id)
      const activeNames = new Set(session.getActiveToolNames?.() ?? [])
      return buildContextBreakdown({
        messages: projectContextMessages(session.messages, { cwd: active.cwd || '' }),
        systemPrompt: session.systemPrompt,
        activeTools: (session.getAllTools?.() ?? []).filter((tool) => activeNames.has(tool.name)),
        usage: reportedUsage(session.messages, usage),
        mcpAvailable,
      })
    }
    const info = await this.findSessionInfo(id)
    if (!info) return null
    const usage = await this.getSessionContextUsage(id)
    const storedMessages = this.openStoredSession(info.path).buildSessionContext().messages
    return buildContextBreakdown({
      messages: projectContextMessages(storedMessages, { cwd: info.cwd || '' }),
      usage: reportedUsage(storedMessages, usage),
      mcpAvailable,
    })
  }

  // 消息分页（向后翻页）：before 为游标（已加载条数）。
  async getSessionMessagePage(id, { before, limit = DEFAULT_MESSAGE_PAGE_SIZE } = {}) {
    const messages = await this.getSessionHistoryMessages(id)
    const pageSize = Math.min(
      MAX_MESSAGE_PAGE_SIZE,
      Math.max(1, Number.parseInt(limit, 10) || DEFAULT_MESSAGE_PAGE_SIZE),
    )
    const requestedEnd =
      before == null || before === '' ? messages.length : Number.parseInt(before, 10)
    const end = Number.isFinite(requestedEnd)
      ? Math.min(messages.length, Math.max(0, requestedEnd))
      : messages.length
    const start = Math.max(0, end - pageSize)
    // 最新一页带上同一文件夹里的协作提示：没在跑的会话只读页、不读 /live，留言要在这里就看得到。
    const latest = before == null || before === ''
    const workspace = latest
      ? this.coordination.projection(
          id,
          this.sessions().get(id)?.cwd || this.sessionMeta()[id]?.cwd || this.cwd,
        )
      : null
    return {
      messages: messages.slice(start, end),
      ...(latest ? { workspace } : {}),
      // 页读不带实时内容，只告诉客户端这一轮还在跑：别处发起的运行（看板派发、另一台设备、TUI）
      // 由客户端据此改读 /live 并轮询，否则打开后只看到当时的历史、不再更新。
      streaming: this.sessionStreaming(id),
      model: await this.resolveSessionModel(id),
      contextUsage: await this.getSessionContextUsage(id),
      sessionUsage: await this.getSessionTokenUsage(id),
      pageInfo: {
        start,
        end,
        total: messages.length,
        hasMore: start > 0,
        nextCursor: start > 0 ? String(start) : null,
      },
    }
  }

  // 与 /live 相同的运行判断：显式停止后即视为不在运行。
  sessionStreaming(id) {
    const active = this.sessions().get(id)
    const live = this.liveSessions().get(id)
    return (
      this.runPreparing(id) ||
      Boolean(!active?.abortedAt && (active?.session?.isStreaming || live?.streaming))
    )
  }

  // 已受理、还在准备（装配运行时等）且没被停止：对外就算运行中。不受上一轮遗留的 abortedAt 影响，
  // 那个标记要等准备阶段拿到运行时之后才清除。
  runPreparing(id) {
    const starting = this.startingRuns().get(id)
    return Boolean(starting && !starting.aborted)
  }

  liveToken(id, active, live, approvals, questions = []) {
    const messages = active?.session?.messages || []
    return [
      active,
      active?.runActive,
      active?.abortedAt,
      active?.session?.isStreaming,
      active?.session?.model,
      active?.blockedModel,
      sessionInputQueueRevision(active?.session),
      ...messageToken(messages),
      live,
      live?.streaming,
      this.startingRuns().get(id),
      this.startingRuns().get(id)?.aborted,
      this.sessionMeta()[id],
      approvals,
      approvals.length,
      approvals.at(-1),
      questions.length,
      questions.at(-1),
      this.coordination.revision(),
    ]
  }

  // 实时快照：活动运行中把 live 状态合入消息流（流式中的最后一条 assistant 消息），
  // 供前端轮询/SSE 后全量刷新。
  async getSessionLive(id) {
    const active = this.sessions().get(id)
    if (active) this.touchSessionRuntime(active)
    // 准备阶段只在这里判断一次：读页要 await，期间可能已交接给 live，前后两次判断会拼出“未运行”的快照。
    // 准备阶段还没有本轮的 live：留着的是上一轮的（文本、工具、错误），不能当成本轮投影出去。
    const starting = this.startingRuns().get(id)
    const preparing = Boolean(starting && !starting.aborted)
    const live = preparing ? undefined : this.liveSessions().get(id)
    const approvals = this.permissions.getPending(id)
    const questions = this.questions.getPending(id)
    // 历史读取期间可能继续入队；队列内容与修订号必须来自同一次同步快照。
    const queuedInputs = queuedSessionInputs(active?.session)
    const queueRevision = sessionInputQueueRevision(active?.session)
    const token = this.liveToken(id, active, live, approvals, questions)
    if (active || live) {
      const cached = this.cache.liveSnapshot(id, token)
      if (cached.hit) return cached.value
    }
    const persisted = active ? null : await this.findSessionInfo(id)
    const page = await this.getSessionMessagePage(id, { limit: LIVE_MESSAGE_PAGE_SIZE })
    // 准备阶段刚发出的消息还没写进会话：先投影出来，开跑后由真实记录替换（内部消息不投影）。
    const messages =
      preparing && starting.message
        ? [
            ...page.messages,
            {
              id: `pending-${id}`,
              role: 'user',
              text: starting.message,
              timestamp: starting.acceptedAt,
            },
          ]
        : page.messages
    // Abort 先写入 abortedAt，避免引擎的异步 abort 尚未结束时继续向客户端投影运行中。
    const streaming =
      preparing || Boolean(!active?.abortedAt && (active?.session.isStreaming || live?.streaming))
    // 停止请求会立即清除可见流，但 Pi 的异步 abort 仍可能尚未退出。
    // 模型和思考等级写入应等待与运行时校验相同的空闲条件。
    const configurationBusy = Boolean(
      preparing || active?.runActive || active?.session?.isStreaming || live?.streaming,
    )
    if (streaming && live) {
      const lastUserIndex = messages.findLastIndex((message) => message.role === 'user')
      const assistantIndex = messages.findIndex(
        (message, index) => index > lastUserIndex && message.role === 'agent',
      )
      const liveMessage = {
        id: `live-${id}`,
        role: 'agent',
        text: live.text,
        streaming: true,
        attachments: live.assets,
      }
      if (assistantIndex >= 0) {
        messages[assistantIndex] = {
          ...messages[assistantIndex],
          ...liveMessage,
          text: liveMessage.text || messages[assistantIndex].text,
          attachments: live.assets.length ? live.assets : messages[assistantIndex].attachments,
        }
      } else messages.push(liveMessage)
    }
    const meta = this.sessionMeta()
    const executionMode = this.getExecutionMode(id)
    const sessionCwd = active?.cwd || meta[id]?.cwd || persisted?.cwd || this.cwd
    const workspace = this.coordination.projection(id, sessionCwd)
    const value = {
      id,
      streaming,
      configurationBusy,
      // 只增不改：经 HTTP 发起的运行带 runId，其它客户端可用 /api/runs/:runId/events 挂接真正的流。
      runId: typeof live?.runId === 'string' && live.runId ? live.runId : null,
      messages,
      tools: live?.tools || [],
      error: live?.error || '',
      // 准备阶段还没有 live：用受理时间当活动时钟，长时间无进展才能被看出来。
      startedAt: live?.startedAt || (preparing ? starting.acceptedAt : null),
      lastActivityAt: live?.lastActivityAt || (preparing ? starting.acceptedAt : null),
      finishedAt: live?.finishedAt || null,
      model: active?.blockedModel
        ? `${active.blockedModel.provider}/${active.blockedModel.modelId}`
        : active?.session.model
          ? this.rememberSessionModel(
              id,
              `${active.session.model.provider}/${active.session.model.id}`,
            )
          : page.model || meta[id]?.model || '',
      cwd: sessionCwd,
      permissionMode: meta[id]?.permissionMode || permissionModeForExecutionMode(executionMode),
      executionMode,
      runMode: meta[id]?.runMode || 'plan',
      goal: live?.goal ?? this.goals.get(id),
      plan: live?.plan ?? this.plans.get(id),
      // live.team 的 null 是清除信号，必须优先于回退值；
      // 无 live 状态时同样只投影仍活跃目标的团队，避免已完成团队随轮询回灌。
      team:
        live && Object.hasOwn(live, 'team')
          ? live.team
          : projectStoredTeam(this.goals.get(id), this.teamWorkflows.get(id)),
      agents:
        live?.agents ??
        this.multiAgents
          .summaries(id)
          .filter((agent) => ['queued', 'starting', 'running'].includes(agent.status)),
      currentActivity: live?.currentActivity || null,
      activityFeed: live?.activityFeed || [],
      lifecycle: live?.lifecycle || null,
      sessionTreeRevision: Number(live?.sessionTreeRevision || 0),
      thinkingText: live?.thinkingText || '',
      queuedInputs,
      queueRevision,
      contextUsage:
        this.compactionAwareContextUsage(active?.session, live?.compaction) || page.contextUsage,
      sessionUsage: live?.sessionUsage || page.sessionUsage,
      promptCache: live?.promptCache || active?.promptCache || null,
      compaction: live?.compaction || null,
      approvals,
      // 没有问题时也带空数组：客户端靠它清掉已经结束（取消、Runtime 重启）却没收到 question_resolved 的问题卡。
      questions,
      // 只做加法：同一文件夹里最近有别的会话改文件、或有留言时才带。
      ...(workspace ? { workspace } : {}),
      pageInfo: page.pageInfo,
    }
    return active || live ? this.cache.storeLiveSnapshot(id, token, value) : value
  }
}
