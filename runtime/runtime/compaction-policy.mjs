// 压缩策略：包装 Pi 引擎的压缩设置与触发逻辑，加入 Pisper 侧的阈值/预留 token 策略，
// 并确保压缩发生在回合边界（工具结果落地之后），避免上下文被中途改写。
import { isAbsolute, resolve } from 'node:path'
import { FOLDED_TOOL_RESULT, SUPERSEDED_READ } from '../prompts/sessions.mjs'
import { compact } from './pi-coding-agent.mjs'
import { SAVED_OUTPUT } from '../prompts/tools/saved-output.mjs'
import { savedOutputIdIn } from '../services/tool-output-store.mjs'

export const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 90
// 下限 10：允许激进压缩策略（小窗口模型/长工具输出场景）；上限 95 保留，
// 再高会挤掉摘要响应所需的预留 token。
export const MIN_COMPACTION_THRESHOLD_PERCENT = 10
export const MAX_COMPACTION_THRESHOLD_PERCENT = 95
// 绝对值模式的默认与边界。下限 16k：再低会让短回合也触发压缩。
// 上限只约束存盘值；真正的触发线还会再按当前模型窗口收紧。
export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 250_000
export const MIN_COMPACTION_THRESHOLD_TOKENS = 16_000
export const MAX_COMPACTION_THRESHOLD_TOKENS = 10_000_000
// 摘要响应的预留 token：压缩时不能把上下文窗口全部占满，否则摘要无法生成。
export const COMPACTION_SUMMARY_RESERVE_TOKENS = 16_384

const PISPER_TURN_COMPACTION_PATCH = Symbol('pisper.turn-compaction-patch')

function tokenCount(value, fallback = 0) {
  const number = Math.floor(Number(value) || 0)
  return number > 0 ? number : fallback
}

// 把阈值限制到 [MIN, MAX] 区间，非法输入回退到默认值。
export function normalizeCompactionThresholdPercent(
  value,
  fallback = DEFAULT_COMPACTION_THRESHOLD_PERCENT,
) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(
    MAX_COMPACTION_THRESHOLD_PERCENT,
    Math.max(MIN_COMPACTION_THRESHOLD_PERCENT, Math.round(number)),
  )
}

export function normalizeCompactionThresholdTokens(
  value,
  fallback = DEFAULT_COMPACTION_THRESHOLD_TOKENS,
) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(
    MAX_COMPACTION_THRESHOLD_TOKENS,
    Math.max(MIN_COMPACTION_THRESHOLD_TOKENS, Math.round(number)),
  )
}

// 持久化与接口共用的阈值：百分比（旧配置只存一个数字）或绝对 token 数。
// 数字、数字字符串和缺省都按百分比，这样只写过 compactionThresholdPercent 的配置行为不变。
export function normalizeCompactionThreshold(
  value,
  fallbackPercent = DEFAULT_COMPACTION_THRESHOLD_PERCENT,
) {
  if (typeof value === 'number' || typeof value === 'string') {
    return {
      mode: 'percent',
      percent: normalizeCompactionThresholdPercent(value, fallbackPercent),
      tokens: DEFAULT_COMPACTION_THRESHOLD_TOKENS,
    }
  }
  const record = value && typeof value === 'object' ? value : {}
  const mode = record.mode === 'tokens' ? 'tokens' : 'percent'
  return {
    mode,
    percent: normalizeCompactionThresholdPercent(
      record.percent ?? record.thresholdPercent,
      fallbackPercent,
    ),
    tokens: normalizeCompactionThresholdTokens(record.tokens),
  }
}

// 这一窗口上的触发线。绝对值大于「窗口 − 摘要预留」时收紧到还能写下摘要的位置，
// 否则大窗口上设的 250k 换到小窗口模型会永远到不了、或一上来就撑满。
export function compactionTriggerTokens(threshold, contextWindow = 0) {
  const windowTokens = tokenCount(contextWindow)
  const normalized = normalizeCompactionThreshold(threshold)
  if (!windowTokens) return 0
  if (normalized.mode === 'tokens') {
    const cap = Math.max(1, windowTokens - COMPACTION_SUMMARY_RESERVE_TOKENS)
    return Math.min(normalized.tokens, cap)
  }
  return Math.floor((windowTokens * normalized.percent) / 100)
}

// 计算有效压缩设置：由触发线反推预留 token（窗口余量）。
// threshold 可以是百分比数字（旧调用）或 { mode, percent, tokens }。
export function effectiveCompactionSettings(
  settings = {},
  contextWindow = 0,
  threshold = DEFAULT_COMPACTION_THRESHOLD_PERCENT,
) {
  const windowTokens = tokenCount(contextWindow)
  const trigger = compactionTriggerTokens(threshold, windowTokens)
  const thresholdReserve = windowTokens ? Math.max(1, windowTokens - trigger) : 0
  const keepRecentTokens = tokenCount(settings.keepRecentTokens, 20_000)
  // 保留尾部不能反过来超过压缩触发线；至少留下一半给摘要、系统上下文和后续工作。
  const retainedLimit = windowTokens
    ? Math.max(1, Math.floor((windowTokens - thresholdReserve) / 2))
    : keepRecentTokens
  return {
    ...settings,
    enabled: settings.enabled !== false,
    reserveTokens:
      thresholdReserve || tokenCount(settings.reserveTokens, COMPACTION_SUMMARY_RESERVE_TOKENS),
    keepRecentTokens: Math.min(keepRecentTokens, retainedLimit),
  }
}

// 用 Proxy 覆盖 SettingsManager 的 getCompactionSettings：
// 让会话的压缩设置动态反映当前模型上下文窗口与全局阈值，无需每次手动传入。
export function createCompactionSettingsManager(
  settingsManager,
  getContextWindow = () => 0,
  getThreshold = () => DEFAULT_COMPACTION_THRESHOLD_PERCENT,
) {
  if (!settingsManager) return settingsManager
  return new Proxy(settingsManager, {
    get(target, property) {
      if (property === 'getCompactionSettings') {
        return () =>
          effectiveCompactionSettings(
            target.getCompactionSettings(),
            getContextWindow(),
            getThreshold(),
          )
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// 回合边界压缩补丁：在 prepareNextTurnWithContext（工具结果后的下一轮准备）时
// 先检查压缩；若发生了压缩（叶子节点变化），用压缩后的上下文替换本轮快照，
// 避免下一轮基于压缩前的旧上下文继续。
export function installTurnBoundaryCompaction(session) {
  if (
    !session?.agent ||
    session[PISPER_TURN_COMPACTION_PATCH] ||
    typeof session._checkCompaction !== 'function' ||
    typeof session.sessionManager?.buildSessionContext !== 'function'
  )
    return session

  const previousPrepareNextTurnWithContext = session.agent.prepareNextTurnWithContext
  session.agent.prepareNextTurnWithContext = async (turn, signal) => {
    const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal)
    if (!turn.toolResults?.length) return previousSnapshot

    const previousContext = previousSnapshot?.context ?? turn.context
    const leafBefore = session.sessionManager.getLeafId?.()
    await session._checkCompaction(turn.message)
    const leafAfter = session.sessionManager.getLeafId?.()
    if (leafBefore === leafAfter) return previousSnapshot

    return {
      ...previousSnapshot,
      context: {
        ...previousContext,
        messages: session.sessionManager.buildSessionContext().messages,
      },
    }
  }
  session[PISPER_TURN_COMPACTION_PATCH] = true
  return session
}

// 压缩扩展：让 Pi 引擎在 session_before_compact 钩子中使用 Pisper 的压缩实现，
// 并收紧预留 token——更早的压缩不应同时放大摘要响应的可用空间。
// 设置了辅助模型时先用它写摘要；取不到认证或生成失败（例如上下文装不下）再回到会话模型。
// 预留量与触发线始终按会话模型计算：压缩是为会话模型腾出空间。
export function pisperCompactionExtension(
  pi,
  {
    compactSession = compact,
    resolveAuxiliaryModel = async () => null,
    // 会话存档的大块工具输出清单（ToolOutputStore.note）：摘要末尾带上，压缩后模型还知道能搜什么。
    savedOutputs = async () => null,
  } = {},
) {
  // 发送前上下文投影：压缩保留段重复读取去重 + 旧轮次大块工具结果按固定水位线批量折叠，
  // 只在发给模型的上下文里投影，不改会话文件，且按批次冻结前缀以保护提示词缓存。
  pi.on('context', async (event, context) => {
    let cwd = ''
    try {
      cwd = String(context?.cwd || '')
    } catch {
      // 扩展上下文已失效时按相对路径原样比较，宁可少去重。
    }
    const messages = projectContextMessages(event.messages, { cwd })
    return messages === event.messages ? undefined : { messages }
  })
  pi.on('session_before_compact', async (event, context) => {
    const model = context.model
    if (!model) return undefined
    const reserveTokens = tokenCount(
      event.preparation.settings?.reserveTokens,
      COMPACTION_SUMMARY_RESERVE_TOKENS,
    )
    const contextWindow = tokenCount(model.contextWindow)
    // Pi 的分段压缩最多合并 0.8 + 0.5 倍预留量的两份摘要。
    // 按触发线的四分之一限制预留量，避免摘要与保留尾部再次填满触发线。
    const summaryReserveLimit = contextWindow
      ? Math.max(2, Math.floor(Math.max(1, contextWindow - reserveTokens) / 4))
      : COMPACTION_SUMMARY_RESERVE_TOKENS
    // 只有当前长回合的前缀时，Pi 会直接复制旧摘要再拼接新摘要。
    // 改为用该前缀更新旧摘要，保证切换模型后旧摘要也遵守当前输出预算。
    const summarizePreviousWithPrefix =
      event.preparation.isSplitTurn &&
      event.preparation.previousSummary &&
      event.preparation.messagesToSummarize.length === 0
    // 上一次摘要末尾的存档清单这次重新生成，不交给模型再抄一遍。
    const previousSummary = withoutSavedOutputs(event.preparation.previousSummary)
    const preparation = {
      ...event.preparation,
      ...(previousSummary === event.preparation.previousSummary ? {} : { previousSummary }),
      ...(summarizePreviousWithPrefix
        ? {
            isSplitTurn: false,
            messagesToSummarize: event.preparation.turnPrefixMessages,
            turnPrefixMessages: [],
          }
        : {}),
      settings: {
        ...event.preparation.settings,
        reserveTokens: Math.min(
          reserveTokens,
          COMPACTION_SUMMARY_RESERVE_TOKENS,
          summaryReserveLimit,
        ),
      },
    }
    // Pi 1.4 的摘要生成改用模型 maxTokens，不再读取 reserveTokens。
    // 只限制本次摘要的模型副本，保留旧版 80% 输出预算，不修改会话模型。
    let sessionId = ''
    try {
      sessionId = context?.sessionManager?.getSessionId?.() || ''
    } catch {}
    // 清单是确定的文字，不经模型：两次压缩之间摘要不变，不打断提示词缓存。
    const withSavedOutputs = async (compaction) => {
      const saved = sessionId
        ? await Promise.resolve(savedOutputs(sessionId)).catch(() => null)
        : null
      if (!compaction || !saved?.lines?.length) return compaction
      return {
        ...compaction,
        summary: `${compaction.summary}\n\n${SAVED_OUTPUT.afterCompaction(saved.lines, saved.total)}`,
      }
    }
    const summarize = async (summaryModelSource, auth) =>
      compactSession(
        preparation,
        {
          ...summaryModelSource,
          maxTokens: Math.min(
            tokenCount(summaryModelSource.maxTokens, Number.MAX_SAFE_INTEGER),
            Math.max(1, Math.floor(preparation.settings.reserveTokens * 0.8)),
          ),
        },
        auth.apiKey,
        auth.headers,
        event.customInstructions,
        event.signal,
        'off',
        undefined,
        auth.env,
      )
    const auxiliary = await Promise.resolve()
      .then(resolveAuxiliaryModel)
      .catch(() => null)
    if (auxiliary && !sameModel(auxiliary, model)) {
      const auxiliaryAuth = await context.modelRegistry
        .getApiKeyAndHeaders(auxiliary)
        .catch(() => null)
      if (auxiliaryAuth?.ok) {
        try {
          return { compaction: await withSavedOutputs(await summarize(auxiliary, auxiliaryAuth)) }
        } catch (error) {
          if (event.signal?.aborted) throw error
        }
      }
    }
    const auth = await context.modelRegistry.getApiKeyAndHeaders(model)
    if (!auth?.ok) return undefined
    return { compaction: await withSavedOutputs(await summarize(model, auth)) }
  })
}

function withoutSavedOutputs(summary) {
  if (typeof summary !== 'string') return summary
  const at = summary.lastIndexOf(`\n\n${SAVED_OUTPUT.afterCompactionLead}`)
  return at < 0 ? summary : summary.slice(0, at)
}

function sameModel(left, right) {
  return left?.provider === right?.provider && left?.id === right?.id
}

// ---- 压缩保留段的读取去重 ----
// 压缩后留下的最近一段对话里，同一文件常被读了好几次，早先那几份内容已经过时，
// 却和最新的一份一起占着上下文。这里把被后面读取完整覆盖的旧结果换成一行占位。
// 只动“压缩时保留下来”的那一段：摘要之后、时间戳不晚于压缩时刻的消息。
// 这一段在两次压缩之间固定不变，所以每次请求投影出的前缀完全相同，不打断提示词缓存；
// 压缩之后新产生的消息一律不动，否则每读一次文件，前面的历史就会变，整段缓存失效。

const READ_TOOL = 'read'
const CONTINUATION_MARKER = /Use offset=\d+ to continue/

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

// 读取范围：offset 从 1 开始，缺省为整文件开头；limit 缺省为不限。
function readRange(args) {
  const offset = finiteNumber(args?.offset)
  const limit = finiteNumber(args?.limit)
  return {
    offset: offset && offset > 1 ? Math.floor(offset) : 1,
    limit: limit && limit > 0 ? Math.floor(limit) : 0,
  }
}

function readPathKey(path, cwd) {
  const raw = typeof path === 'string' ? path.trim().replace(/^@/, '') : ''
  if (!raw) return ''
  if (isAbsolute(raw)) return resolve(raw)
  return cwd ? resolve(cwd, raw) : raw
}

function textOnly(content) {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((part) => part?.type === 'text' && typeof part.text === 'string')
  )
}

// 结果是否就是完整文件：没有指定范围，也没被截断（截断时 Pi 会提示用 offset 继续）。
function isCompleteRead(read) {
  return read.range.offset === 1 && !read.range.limit && !read.truncated
}

function covers(later, earlier) {
  if (isCompleteRead(later)) return true
  return later.range.offset === earlier.range.offset && later.range.limit === earlier.range.limit
}

/**
 * 压缩保留段里，把被同一文件后续读取覆盖的旧读取结果换成占位。纯函数：没有可替换的内容时
 * 原样返回同一个数组，便于调用方判断是否改动。
 * @param {any[]} messages 发给模型前的消息（含 compactionSummary）
 * @param {{ cwd?: string }} [options]
 */
export function dedupeKeptReads(messages, { cwd = '' } = {}) {
  if (!Array.isArray(messages)) return messages
  let summaryIndex = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'compactionSummary') {
      summaryIndex = index
      break
    }
  }
  if (summaryIndex < 0) return messages
  const compactedAt = finiteNumber(messages[summaryIndex].timestamp)
  if (compactedAt === undefined) return messages
  let end = summaryIndex + 1
  while (end < messages.length) {
    const timestamp = finiteNumber(messages[end]?.timestamp)
    if (timestamp === undefined || timestamp > compactedAt) break
    end += 1
  }

  const calls = new Map()
  const reads = []
  for (let index = summaryIndex + 1; index < end; index++) {
    const message = messages[index]
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall' && part.name === READ_TOOL && part.id)
          calls.set(part.id, part.arguments)
      }
      continue
    }
    if (message?.role !== 'toolResult' || message.toolName !== READ_TOOL || message.isError)
      continue
    if (!calls.has(message.toolCallId) || !textOnly(message.content)) continue
    const args = calls.get(message.toolCallId)
    const key = readPathKey(args?.path, cwd)
    if (!key) continue
    reads.push({
      index,
      key,
      path: String(args.path).trim(),
      range: readRange(args),
      truncated:
        message.details?.truncation?.truncated === true ||
        message.content.some((part) => CONTINUATION_MARKER.test(part.text)),
    })
  }

  const superseded = new Map()
  for (let position = 0; position < reads.length; position++) {
    const earlier = reads[position]
    for (let next = position + 1; next < reads.length; next++) {
      const later = reads[next]
      if (later.key === earlier.key && covers(later, earlier)) {
        superseded.set(earlier.index, earlier.path)
        break
      }
    }
  }
  if (!superseded.size) return messages
  return messages.map((message, index) =>
    superseded.has(index)
      ? {
          ...message,
          content: [{ type: 'text', text: SUPERSEDED_READ(superseded.get(index)) }],
        }
      : message,
  )
}

// ---- 压缩保留段的旧工具结果折叠（严格保护提示词缓存）----
// 仅作用于压缩断点之后保留下来的那一段（摘要之后、时间戳不晚于压缩时刻的消息），
// 与上面的 dedupeKeptReads 遵守同一条前缀缓存铁律：
// - 压缩本身就会重建缓存前缀，此时把保留段里除最近 2 条以外的大块历史工具结果折叠成单行占位；
// - 两次压缩之间该段完全固定，发给模型的历史前缀零变动，100% 保护 Prompt Cache；
// - 未压缩会话与压缩之后新产生的活跃消息一律不动，绝不中途改写历史前缀。

export const TOOL_FOLD_DEFAULTS = Object.freeze({
  keepInCompactedSegment: 2,
  minBytes: 1500,
  errorMinBytes: 3000,
})

function formatFoldSize(bytes) {
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}KB`
}

function foldTargetLabel(toolName, args) {
  if (!args || typeof args !== 'object') return ''
  if (toolName === 'read' || toolName === 'edit' || toolName === 'write')
    return String(args.path || '').trim()
  if (toolName === 'bash')
    return String(args.command || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
  if (toolName === 'call_tool') return String(args.name || '').trim()
  if (toolName === 'grep' || toolName === 'find' || toolName === 'ls')
    return [args.pattern, args.path]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
  return ''
}

function firstLinePreview(text) {
  for (const raw of text.split('\n')) {
    const clean = raw.replace(/\s+/g, ' ').trim()
    if (clean) return clean.length > 100 ? `${clean.slice(0, 100)}…` : clean
  }
  return ''
}

function foldedPlaceholder(message, call) {
  const fullText = message.content.map((part) => part.text).join('\n')
  const bytes = Buffer.byteLength(fullText, 'utf8')
  const lines = fullText.split('\n').length
  const size = formatFoldSize(bytes)
  const rawTool = String(message.toolName || call?.name || 'tool')
  const effectiveTool =
    rawTool === 'call_tool' && call?.arguments?.name ? String(call.arguments.name) : rawTool
  const savedId = savedOutputIdIn(fullText)
  if (savedId) return FOLDED_TOOL_RESULT.saved({ tool: effectiveTool, size, lines, savedId })
  const target = foldTargetLabel(rawTool, call?.arguments)
  if (rawTool === READ_TOOL && target) return FOLDED_TOOL_RESULT.read({ path: target, size, lines })
  return FOLDED_TOOL_RESULT.generic({
    tool: effectiveTool,
    target: rawTool === 'call_tool' ? '' : target,
    size,
    lines,
    preview: firstLinePreview(fullText),
  })
}

/**
 * 折叠压缩保留段内较早的大块工具结果（不改写压缩之后的活跃消息，零缓存前缀破坏）。
 * 纯函数：无可折叠项时原样返回同一个数组。
 * @param {any[]} messages
 * @param {{ keepInCompactedSegment?: number, minBytes?: number, errorMinBytes?: number }} [options]
 */
export function foldAgedToolResults(messages, options = {}) {
  if (!Array.isArray(messages) || !messages.length) return messages
  const keepInCompacted =
    options.keepInCompactedSegment ?? TOOL_FOLD_DEFAULTS.keepInCompactedSegment
  const minBytes = options.minBytes ?? TOOL_FOLD_DEFAULTS.minBytes
  const errorMinBytes = options.errorMinBytes ?? TOOL_FOLD_DEFAULTS.errorMinBytes

  let summaryIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'compactionSummary') {
      summaryIndex = index
      break
    }
  }
  if (summaryIndex < 0) return messages
  const compactedAt = finiteNumber(messages[summaryIndex].timestamp)
  if (compactedAt === undefined) return messages
  let compactedEnd = summaryIndex + 1
  while (compactedEnd < messages.length) {
    const timestamp = finiteNumber(messages[compactedEnd]?.timestamp)
    if (timestamp === undefined || timestamp > compactedAt) break
    compactedEnd += 1
  }

  const calls = new Map()
  const compactedResults = []
  for (let index = summaryIndex + 1; index < compactedEnd; index += 1) {
    const message = messages[index]
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall' && part.id)
          calls.set(part.id, { name: part.name, arguments: part.arguments })
      }
      continue
    }
    if (message?.role === 'toolResult') compactedResults.push(index)
  }

  if (compactedResults.length <= keepInCompacted) return messages
  const candidates = compactedResults.slice(0, compactedResults.length - keepInCompacted)

  const replacements = new Map()
  for (const index of candidates) {
    const message = messages[index]
    if (!textOnly(message.content)) continue
    const fullText = message.content.map((part) => part.text).join('\n')
    if (fullText.startsWith('[Earlier ')) continue
    const threshold = message.isError ? errorMinBytes : minBytes
    if (Buffer.byteLength(fullText, 'utf8') <= threshold) continue
    replacements.set(index, foldedPlaceholder(message, calls.get(message.toolCallId)))
  }
  if (!replacements.size) return messages
  return messages.map((message, index) =>
    replacements.has(index)
      ? { ...message, content: [{ type: 'text', text: replacements.get(index) }] }
      : message,
  )
}

/**
 * 发给模型前和上下文占比统计共用的消息投影：压缩保留段去重 + 旧工具结果折叠（不改写活跃前缀）。
 * @param {any[]} messages
 * @param {{ cwd?: string }} [options]
 */
export function projectContextMessages(messages, { cwd = '' } = {}) {
  return foldAgedToolResults(dedupeKeptReads(messages, { cwd }))
}
