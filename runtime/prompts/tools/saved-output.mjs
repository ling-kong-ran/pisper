// saved_output 的说明，以及大块工具输出存档后留在上下文里的提示。

const call = (id, offset) =>
  `call saved_output {"source":"${id}","queries":["..."]} to search or {"source":"${id}","offset":${offset}} to read lines`

export const SAVED_OUTPUT = Object.freeze({
  description:
    'Search or read truncated tool outputs saved as o1, o2, ... Pass queries to search, source+offset to read lines, or no args to list saved outputs.',
  params: {
    source: 'Saved output id (e.g. o1); omit to search all saved outputs',
    queries: 'Keywords or phrases to find best matching snippets',
    offset: '1-based start line to read from source',
    limit: 'Max lines to read or matches per query',
  },
  // 预览中间的省略说明。
  omittedSpan: ({ size, total, from, to }) =>
    to >= from
      ? `${to - from + 1} of ${total} lines omitted (lines ${from}-${to}, ${size} in all).`
      : `Long lines trimmed (${size} in all).`,
  // 放在截断输出最末尾的醒目引导：避免被尾部内容埋没，同时阻止模型重跑原命令。
  footer: ({ id, offset, lines, size }) => {
    const meta = [lines ? `${lines} lines` : '', size || ''].filter(Boolean).join(', ')
    const suffix = meta ? ` (${meta})` : ''
    return `Full output saved as ${id}${suffix}. Do not re-run the command — ${call(id, offset)}.`
  },
  // 兼容列表类工具与单段提示。
  savedAs: (id, offset) => `Full output saved as ${id}: Do not re-run — ${call(id, offset)}.`,
  // 网页文字太长，只给了开头。
  pageText: (id, shown, total) =>
    `Page text shows the first ${shown} of ${total} characters. The full page is saved as ${id}: ${call(id, 1)}.`,
  pageTextTrimmed: (shown, total) => `Page text shows the first ${shown} of ${total} characters.`,
  // 压缩后带回的存档清单。
  afterCompactionLead: 'Large tool outputs from earlier in this chat are saved',
  afterCompaction: (lines, total) =>
    [
      `Large tool outputs from earlier in this chat are saved and can still be searched or read with saved_output. Newest first${lines.length < total ? `, ${lines.length} of ${total}` : ''}:`,
      ...lines,
    ].join('\n'),
  none: 'No tool output has been saved in this chat yet.',
  missing: (id) =>
    `No saved output ${id} in this chat (saved outputs are deleted after 7 days). Call saved_output without arguments to list them.`,
  offsetNeedsSource: 'Give source together with offset.',
  listed: 'Saved tool outputs in this chat, oldest first:',
  noMatch: (query) => `No part matches "${query}".`,
  matches: (query, shown, total) => `Query "${query}": ${shown} of ${total} matching parts`,
  more: 'More matches were left out: narrow the query or give source.',
  continueAt: (offset) => `Use offset=${offset} to continue.`,
})
