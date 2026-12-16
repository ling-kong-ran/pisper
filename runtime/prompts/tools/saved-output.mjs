// saved_output 的说明，以及大块工具输出存档后留在上下文里的提示。

const call = (id, offset) =>
  `search it with saved_output {"source":"${id}","queries":["..."]} or read lines with {"source":"${id}","offset":${offset}} (through call_tool if saved_output is not listed)`

export const SAVED_OUTPUT = Object.freeze({
  description:
    'Search or read tool outputs that were too large for the conversation. Large results are saved whole as o1, o2, ... and only a preview stays in the conversation. Give queries for the most relevant parts, source with offset to read lines, or nothing to list what is saved.',
  params: {
    source: 'Saved output id such as o3; omit to search every saved output in this chat',
    queries: 'Words or phrases to find; each query returns its best matching parts',
    offset: 'First line to read from source',
    limit: 'Lines to read, or matches per query',
  },
  // 预览里省略了中间若干行。
  omitted: ({ id, size, total, from, to }) =>
    to >= from
      ? `${to - from + 1} of ${total} lines omitted (lines ${from}-${to}, ${size} in all). The full output is saved as ${id}: ${call(id, from)}.`
      : `Long lines trimmed (${size} in all). The full output is saved as ${id}: ${call(id, 1)}.`,
  // bash 的省略说明后面接这句。
  savedAs: (id, offset) => `Full output saved as ${id}: ${call(id, offset)}.`,
  // 网页文字太长，只给了开头。
  pageText: (id, shown, total) =>
    `Page text shows the first ${shown} of ${total} characters. The full page is saved as ${id}: ${call(id, 1)}.`,
  pageTextTrimmed: (shown, total) => `Page text shows the first ${shown} of ${total} characters.`,
  // 压缩后带回的存档清单。
  afterCompactionLead: 'Large tool outputs from earlier in this chat are saved',
  afterCompaction: (lines, total) =>
    [
      `Large tool outputs from earlier in this chat are saved and can still be searched or read with saved_output (through call_tool if it is not listed). Newest first${lines.length < total ? `, ${lines.length} of ${total}` : ''}:`,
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
