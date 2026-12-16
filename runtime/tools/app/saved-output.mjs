// saved_output：搜索或按行读取存档的大块工具输出（见 services/tool-output-store.mjs）。
// 只读这个会话自己的存档，不经审批。主会话里不常驻声明：存档提示里点名它，discover_tools 搜得到、
// call_tool 调得到；子代理没有这两个工具，直接拿到它。读哪份存档看实际调用它的会话。
import { Type } from 'typebox'
import { defineTool } from '../../runtime/pi-coding-agent.mjs'
import { SAVED_OUTPUT } from '../../prompts/tools/saved-output.mjs'
import { TOOL_OUTPUT_LIMITS, isSavedOutputId } from '../../services/tool-output-store.mjs'

export const SAVED_OUTPUT_TOOL_NAME = 'saved_output'

const byteLength = (text) => Buffer.byteLength(text, 'utf8')

function formatSize(bytes) {
  return bytes < 1024 ? `${bytes}B` : `${Math.round(bytes / 1024)}KB`
}

function describe(entry) {
  return `${entry.tool}${entry.label ? `: ${entry.label}` : ''}`
}

// 按块拼回复，超过 maxBytes 就停，并说明还有没放下的。
function joinWithin(blocks, maxBytes, overflowNote) {
  const kept = []
  let size = 0
  for (const block of blocks) {
    const next = byteLength(block) + 2
    if (kept.length && size + next > maxBytes) {
      kept.push(overflowNote)
      break
    }
    kept.push(block)
    size += next
  }
  return kept.join('\n\n')
}

export async function savedOutputText(store, sessionId, params = {}) {
  const limits = store.limits || TOOL_OUTPUT_LIMITS
  const source = typeof params.source === 'string' ? params.source.trim() : ''
  const queries = (Array.isArray(params.queries) ? params.queries : [])
    .map((query) => String(query || '').trim())
    .filter(Boolean)
    .slice(0, 5)
  if (source && !(await store.entry(sessionId, source)))
    throw new Error(SAVED_OUTPUT.missing(isSavedOutputId(source) ? source : source.slice(0, 20)))

  if (queries.length) {
    const limit = Math.min(10, Math.max(1, Math.floor(Number(params.limit) || 5)))
    const results = await store.search(sessionId, { queries, source: source || undefined, limit })
    const blocks = results.flatMap(({ query, hits, total }) =>
      hits.length
        ? [
            SAVED_OUTPUT.matches(query, hits.length, total),
            ...hits.map(
              (hit) =>
                `--- ${hit.id} lines ${hit.start}-${hit.end} (${describe(hit)})${hit.heading ? ` · ${hit.heading}` : ''}\n${hit.text}`,
            ),
          ]
        : [SAVED_OUTPUT.noMatch(query)],
    )
    return joinWithin(blocks, limits.replyBytes, SAVED_OUTPUT.more)
  }

  if (params.offset !== undefined && !source) throw new Error(SAVED_OUTPUT.offsetNeedsSource)
  if (source) {
    const read = await store.read(sessionId, source, { offset: params.offset, limit: params.limit })
    const header = `${source} lines ${read.start}-${read.end} of ${read.entry.lines} (${describe(read.entry)})`
    const more = read.end < read.entry.lines ? `\n\n[${SAVED_OUTPUT.continueAt(read.end + 1)}]` : ''
    return `${header}\n${read.text}${more}`
  }

  const outputs = await store.list(sessionId)
  if (!outputs.length) return SAVED_OUTPUT.none
  const lines = outputs.map(
    (entry) =>
      `${entry.id} ${describe(entry)} (${entry.lines} lines, ${formatSize(entry.bytes)}${entry.truncated ? ', first part only' : ''})`,
  )
  // 清单太长时留最近的。
  const kept = []
  let size = byteLength(SAVED_OUTPUT.listed)
  for (const line of lines.reverse()) {
    if (size + byteLength(line) + 1 > limits.replyBytes) break
    kept.unshift(line)
    size += byteLength(line) + 1
  }
  return [SAVED_OUTPUT.listed, ...kept].join('\n')
}

export function createSavedOutputTool({ store, sessionId }) {
  return defineTool({
    name: SAVED_OUTPUT_TOOL_NAME,
    label: 'Saved tool output',
    description: SAVED_OUTPUT.description,
    parameters: Type.Object({
      source: Type.Optional(
        Type.String({ maxLength: 12, description: SAVED_OUTPUT.params.source }),
      ),
      queries: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
          minItems: 1,
          maxItems: 5,
          description: SAVED_OUTPUT.params.queries,
        }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 1, description: SAVED_OUTPUT.params.offset })),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 400, description: SAVED_OUTPUT.params.limit }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, context) {
      let caller = ''
      try {
        caller = context?.sessionManager?.getSessionId?.() || ''
      } catch {}
      const text = await savedOutputText(store, caller || sessionId, params)
      return { content: [{ type: 'text', text }], details: {} }
    },
  })
}
