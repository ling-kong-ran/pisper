// 工具输出预算：工具结果原样留在上下文里直到压缩，是“每次增长”和接近窗口上限的主要来源。
// 这里在 tool_result 钩子里把交给模型的文字收紧，完整内容仍然拿得到：
// bash 保留开头和结尾，read 改写续读提示，grep / find / ls 提示缩小范围；
// 其他工具（MCP、子 agent 的结果等）超过 16KB 时整份存档，上下文里只留开头、结尾和存档编号，
// 模型用 saved_output 按关键词搜或按行读（存档见 services/tool-output-store.mjs）。
// 只改 content；details 与 structuredContent 原样透传，codemode 脚本仍拿得到结构化结果。
// 会话记录与界面显示的也是收紧后的 content，完整内容在存档或提示里给出的输出文件中。
import { randomBytes } from 'node:crypto'
import { open, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SAVED_OUTPUT } from '../prompts/tools/saved-output.mjs'
import { TOOL_OUTPUT_LIMITS } from '../services/tool-output-store.mjs'
import { SAVED_OUTPUT_TOOL_NAME } from './app/saved-output.mjs'

export const SHELL_OUTPUT_BUDGET = {
  maxBytes: 6 * 1024,
  maxLines: 160,
  headLines: 30,
  headBytes: 1536,
  tailLines: 80,
  tailBytes: 3 * 1024,
}
export const READ_OUTPUT_BUDGET = { maxLines: 300, maxBytes: 10 * 1024 }
// 显式传了 limit 时不再完全放任：允许比默认读取更宽，但防止超大 limit 单次灌爆上下文。
export const READ_EXPLICIT_LIMIT_BUDGET = { maxLines: 1000, maxBytes: 24 * 1024 }
export const LISTING_OUTPUT_BUDGET = { maxBytes: 6 * 1024, previewBytes: 3 * 1024 }
// 其他工具（MCP、子代理等）：超过 maxBytes 就存档，上下文里只留精简开头和结尾。
export const SAVED_OUTPUT_BUDGET = {
  maxBytes: 4 * 1024,
  headLines: 30,
  headBytes: 1536,
  tailLines: 10,
  tailBytes: 512,
}

const CODING_TOOLS = new Set(['bash', 'read', 'grep', 'find', 'ls'])
// 自己控制输出大小的工具不再存档：saved_output 本身，以及把长网页文字自行存档的浏览器工具。
const SELF_BUDGETED_TOOLS = new Set([SAVED_OUTPUT_TOOL_NAME, 'browser_automation'])

// 只读完整输出文件的开头：几百 MB 的日志也不整块读进内存。
const HEAD_READ_BYTES = 64 * 1024
const OUTPUT_FILE_MODE = 0o600

const SHELL_STATUS =
  /\n*(Command exited with code -?\d+|Command aborted|Command terminated without an exit code|Command timed out after [^\n]*)$/
const SHELL_TRUNCATION_NOTE =
  /\n\n\[Showing (lines (\d+)-(\d+) of (\d+)|last [^\]\n]*)[^\]\n]*?Full output: ([^\]\n]+)\]$/
const READ_CONTINUATION_NOTE =
  /\n\n\[Showing lines (\d+)-(\d+) of (\d+)[^\]\n]*\. Use offset=\d+ to continue\.\]$/
const LISTING_NOTE = /\n\n(\[[^\]\n]*\])$/

const byteLength = (text) => Buffer.byteLength(text, 'utf8')

function formatSize(bytes) {
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}KB`
}

// 取字节预算内的开头若干行；第一行就超预算时截成该行的前缀，至少给出一点内容。
function takeHead(lines, maxLines, maxBytes) {
  const kept = []
  let bytes = 0
  for (const line of lines) {
    if (kept.length >= maxLines) break
    const size = byteLength(line) + 1
    if (bytes + size > maxBytes) {
      if (!kept.length) kept.push(prefixWithinBytes(line, maxBytes))
      break
    }
    kept.push(line)
    bytes += size
  }
  return kept
}

function takeTail(lines, maxLines, maxBytes) {
  const kept = []
  let bytes = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (kept.length >= maxLines) break
    const line = lines[index]
    const size = byteLength(line) + 1
    if (bytes + size > maxBytes) {
      if (!kept.length) kept.push(suffixWithinBytes(line, maxBytes))
      break
    }
    kept.push(line)
    bytes += size
  }
  return kept.reverse()
}

function prefixWithinBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  // 去掉被切断的多字节字符留下的替换符。
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/�$/, '')
}

function suffixWithinBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  return buffer
    .subarray(buffer.length - maxBytes)
    .toString('utf8')
    .replace(/^�/, '')
}

async function readFileHead(path, maxBytes = HEAD_READ_BYTES) {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes)
    const { bytesRead } = await file.read(buffer, 0, maxBytes, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await file.close()
  }
}

// 与 Pi 的输出文件同一种写法：系统临时目录、随机文件名、仅本人可读、不跟随已有链接。
export async function writeShellOutputFile(text) {
  const path = join(tmpdir(), `pisper-bash-${randomBytes(8).toString('hex')}.log`)
  await writeFile(path, text, { mode: OUTPUT_FILE_MODE, flag: 'wx' })
  return path
}

/**
 * 收紧 shell 输出：超过 maxLines 行或 maxBytes 时只留开头和结尾，中间注明省略的行数和完整输出文件。
 * Pi 已经截断过的输出（只剩结尾）从它保存的完整输出文件里补开头；没截断的由这里把全文写进临时文件。
 * 返回 null 表示不需要改动。
 */
export async function compactShellOutput(
  text,
  {
    budget = SHELL_OUTPUT_BUDGET,
    readHead = readFileHead,
    writeOutputFile = writeShellOutputFile,
    // 给了就把完整输出存进会话存档（返回编号），失败时退回输出文件。
    saveOutput = null,
  } = {},
) {
  if (typeof text !== 'string' || !text) return null
  let body = text
  let status = ''
  const statusMatch = body.match(SHELL_STATUS)
  if (statusMatch) {
    status = statusMatch[1]
    body = body.slice(0, statusMatch.index)
  }
  const note = body.match(SHELL_TRUNCATION_NOTE)
  if (note) body = body.slice(0, note.index)
  const withStatus = (output) => (status ? `${output}\n\n${status}` : output)

  // Pi 按单行截断（一行就超过 50KB）：只保留该行结尾的预算部分，沿用它给出的完整输出文件。
  if (note && !note[2]) {
    if (byteLength(body) <= budget.maxBytes) return null
    const kept = suffixWithinBytes(body, budget.maxBytes)
    const rewritten = note[0].replace(
      /Showing last [^ ]+ of line/,
      `Showing last ${formatSize(byteLength(kept))} of line`,
    )
    return withStatus(`${kept}${rewritten}`)
  }

  const lines = body.split('\n')
  if (!note && lines.length <= budget.maxLines && byteLength(body) <= budget.maxBytes) return null

  const totalLines = note ? Number(note[4]) : lines.length
  let fullOutputPath = note ? note[5].trim() : ''
  let headSource = lines
  let savedId = null
  let fullText = note ? null : body
  if (note) {
    try {
      fullText = await readHead(
        fullOutputPath,
        saveOutput ? TOOL_OUTPUT_LIMITS.outputBytes : HEAD_READ_BYTES,
      )
      headSource = fullText.split('\n')
    } catch {
      // 完整输出文件读不到时不编造开头，只给结尾。
      headSource = []
    }
  }
  if (saveOutput && fullText !== null) {
    try {
      savedId = await saveOutput(fullText)
    } catch {
      savedId = null
    }
  }
  if (!savedId && !note) fullOutputPath = await writeOutputFile(body)
  const tail = takeTail(lines, budget.tailLines, budget.tailBytes)
  const tailStart = totalLines - tail.length + 1
  // 开头不能和结尾重叠：Pi 截断后的结尾可能很长，开头只取到结尾之前。
  const head = takeHead(
    headSource.slice(0, Math.max(0, tailStart - 1)),
    budget.headLines,
    budget.headBytes,
  )
  const omittedFrom = head.length + 1
  const omittedTo = tailStart - 1
  const omitted = Math.max(0, omittedTo - omittedFrom + 1)
  if (savedId) {
    const marker = omitted
      ? `[${omitted} lines omitted (lines ${omittedFrom}-${omittedTo} of ${totalLines}).]`
      : `[Long lines trimmed to ${formatSize(budget.maxBytes)}.]`
    const footer = `[${SAVED_OUTPUT.footer({
      id: savedId,
      offset: omitted ? omittedFrom : 1,
      lines: totalLines,
    })}]`
    const parts = [head.length ? head.join('\n') : '', marker, tail.join('\n')].filter(Boolean)
    return `${withStatus(parts.join('\n\n'))}\n\n${footer}`
  }
  const location = `Full output: ${fullOutputPath}. Use read with offset to see any part.`
  const marker = omitted
    ? `[${omitted} lines omitted (lines ${omittedFrom}-${omittedTo} of ${totalLines}). ${location}]`
    : `[Long lines trimmed to ${formatSize(budget.maxBytes)}. ${location}]`
  const parts = [head.length ? head.join('\n') : '', marker, tail.join('\n')].filter(Boolean)
  return withStatus(parts.join('\n\n'))
}

/**
 * 收紧 read 的默认读取量：没有显式 limit 时最多 maxLines 行、maxBytes 字节，并改写续读提示。
 * 显式给了 limit 的调用照用户的意思，不在这里截。返回 null 表示不需要改动。
 */
export function compactReadOutput(text, { offset, budget = READ_OUTPUT_BUDGET } = {}) {
  if (typeof text !== 'string' || !text) return null
  // 单行超长时 Pi 已改成提示用 bash 分段看，内容只有一行提示。
  if (/^\[Line \d+ is [^\]]+, exceeds [^\]]+\]$/.test(text)) return null
  let body = text
  const start = Math.max(1, Math.floor(Number(offset) || 1))
  let totalLines
  const note = body.match(READ_CONTINUATION_NOTE)
  if (note) {
    body = body.slice(0, note.index)
    totalLines = Number(note[3])
  }
  const lines = body.split('\n')
  if (lines.length <= budget.maxLines && byteLength(body) <= budget.maxBytes) return null
  // 与 Pi 的计数保持一致：文件以换行结尾时，末尾的空串也算一行。
  totalLines ??= start - 1 + lines.length
  const kept = takeHead(lines, budget.maxLines, budget.maxBytes)
  const end = start + kept.length - 1
  const reason = kept.length < budget.maxLines ? ` (${formatSize(budget.maxBytes)} limit)` : ''
  return `${kept.join('\n')}\n\n[Showing lines ${start}-${end} of ${totalLines}${reason}. Use offset=${end + 1} to continue.]`
}

/**
 * 收紧 grep / find / ls：超过 maxBytes 时保留开头结果行；提供了 saveOutput 时整份存档并压紧预览，
 * 模型可再用 saved_output 检索或按行续读；否则仅做字节截断并保留 Pi 原有提示。
 * 返回 null 表示不需要改动。
 */
export async function compactListingOutput(
  text,
  { budget = LISTING_OUTPUT_BUDGET, saveOutput = null } = {},
) {
  if (typeof text !== 'string' || byteLength(text) <= budget.maxBytes) return null
  let body = text
  const notices = []
  const note = body.match(LISTING_NOTE)
  if (note) {
    body = body.slice(0, note.index)
    notices.push(note[1].slice(1, -1))
  }
  const lines = body.split('\n')
  let savedId = null
  if (saveOutput) {
    try {
      savedId = await saveOutput(body)
    } catch {
      savedId = null
    }
  }
  const previewLimit = savedId ? (budget.previewBytes ?? budget.maxBytes) : budget.maxBytes
  const kept = takeHead(lines, lines.length, previewLimit)
  if (!savedId && kept.length >= lines.length) return null
  if (savedId) {
    notices.unshift(
      `Showing ${kept.length} of ${lines.length} lines (${formatSize(budget.maxBytes)} limit). ${SAVED_OUTPUT.savedAs(savedId, Math.min(lines.length, kept.length + 1))}`,
    )
  } else {
    notices.unshift(
      `Showing ${kept.length} of ${lines.length} lines (${formatSize(budget.maxBytes)} limit). Narrow the path or pattern, or lower limit`,
    )
  }
  return `${kept.join('\n')}\n\n[${notices.join('. ')}]`
}

// 一整行的 JSON 没法按行读和分块：能解析的先排版再存。
function readableText(text) {
  const trimmed = text.trim()
  if (!/^[[{]/.test(trimmed)) return text
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return text
  }
}

/**
 * 存档后留在上下文里的预览：开头和结尾若干行，中间写明省略了哪些行、存档编号和怎么取回。
 */
export function previewSavedOutput(text, id, budget = SAVED_OUTPUT_BUDGET) {
  const lines = text.split('\n')
  const tail = takeTail(lines, budget.tailLines, budget.tailBytes)
  const tailStart = lines.length - tail.length + 1
  const head = takeHead(
    lines.slice(0, Math.max(0, tailStart - 1)),
    budget.headLines,
    budget.headBytes,
  )
  const from = head.length + 1
  const to = tailStart - 1
  const size = formatSize(byteLength(text))
  const marker = SAVED_OUTPUT.omittedSpan({
    size,
    total: lines.length,
    from,
    to,
  })
  const footer = SAVED_OUTPUT.footer({
    id,
    offset: to >= from ? from : 1,
    lines: lines.length,
    size,
  })
  return [head.join('\n'), `[${marker}]`, tail.join('\n'), `[${footer}]`]
    .filter(Boolean)
    .join('\n\n')
}

// 存档清单里认出这份输出用的名字和说明。
function savedOutputSource(event) {
  const input = event.input && typeof event.input === 'object' ? event.input : {}
  if (event.toolName === 'bash') return { tool: 'bash', label: String(input.command || '') }
  if (event.toolName === 'grep' || event.toolName === 'find' || event.toolName === 'ls') {
    const label = [input.pattern, input.path].filter(Boolean).join(' ')
    return { tool: event.toolName, label }
  }
  if (event.toolName === 'call_tool')
    return {
      tool: String(input.name || 'call_tool'),
      label: JSON.stringify(input.arguments ?? {}).slice(0, 200),
    }
  return { tool: String(event.toolName || 'tool'), label: JSON.stringify(input).slice(0, 200) }
}

function singleText(content) {
  if (!Array.isArray(content) || content.length !== 1) return null
  const [part] = content
  return part?.type === 'text' && typeof part.text === 'string' ? part.text : null
}

/**
 * Pi 扩展：在 tool_result 钩子里应用上面的预算。
 * 跳过：codemode 脚本发起的嵌套调用（结果交给脚本，不直接进上下文）、带图片的结果；
 * 远程执行节点的会话不动 bash / read / grep / find / ls（Pi 的完整输出文件在远端），其他工具照常存档。
 * store 是会话存档（ToolOutputStore）；没有时其他工具的结果原样不动。
 */
export function pisperToolOutputBudgetExtension(
  pi,
  { isRemoteSession = () => false, store = null, ...options } = {},
) {
  pi.on('tool_result', async (event, context) => {
    if (event.parentToolCallId) return undefined
    const coding = CODING_TOOLS.has(event.toolName)
    // call_tool 按它实际调用的工具算。
    const called = event.toolName === 'call_tool' ? String(event.input?.name || '') : ''
    if (!coding && SELF_BUDGETED_TOOLS.has(called || event.toolName)) return undefined
    const text = singleText(event.content)
    if (text === null) return undefined
    if (!coding && byteLength(text) <= SAVED_OUTPUT_BUDGET.maxBytes) return undefined
    let sessionId = ''
    try {
      sessionId = context?.sessionManager?.getSessionId?.() || ''
    } catch {}
    const remote = Boolean(sessionId && isRemoteSession(sessionId))
    if (coding && remote) return undefined
    const save =
      store && sessionId
        ? async (body) =>
            (await store.save(sessionId, { ...savedOutputSource(event), text: body })).id
        : null
    let next = null
    try {
      if (!coding) {
        if (!save) return undefined
        const body = readableText(text)
        next = previewSavedOutput(body, await save(body))
      } else if (event.toolName === 'bash')
        next = await compactShellOutput(text, { ...options, saveOutput: save })
      else if (event.toolName === 'read') {
        const hasExplicitLimit = event.input?.limit !== undefined && event.input?.limit !== null
        next = compactReadOutput(text, {
          offset: event.input?.offset,
          budget: hasExplicitLimit ? READ_EXPLICIT_LIMIT_BUDGET : READ_OUTPUT_BUDGET,
        })
      } else next = await compactListingOutput(text, { saveOutput: save })
    } catch {
      // 收紧失败（例如临时目录不可写）时退回 Pi 的原始结果，不能让工具调用因此失败。
      return undefined
    }
    if (next === null || next === text) return undefined
    return {
      content: [{ type: 'text', text: next }],
      details: event.details,
      ...(event.structuredContent === undefined
        ? {}
        : { structuredContent: event.structuredContent }),
      isError: event.isError,
    }
  })
}
