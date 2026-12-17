// 会话生命周期里交给模型的短句：审批因会话状态被结束时的理由、ask_user 被取消的理由、
// 只带附件时的默认提示。集中在这里，模块里只留调用；纯常量，无 I/O。

// 只发附件、不写文字时代替用户消息的提示（也显示为这条用户消息的文本）。
export const ATTACHMENTS_ONLY_PROMPT = 'Please analyze these attachments.'

// 待审批工具调用被会话状态结束时，工具结果里给模型的理由。
export const APPROVAL_SETTLED = Object.freeze({
  runtimeReleased: 'Session runtime was released; resend the message.',
  stopped: 'Session stopped; the tool did not run.',
  deleted: 'Session deleted; the tool did not run.',
  fullAccess: 'Switched to full access.',
  executionModeChanged: 'Execution mode changed; retry the tool call under the new permissions.',
  /** @param {string} mode */
  permissionMode: (mode) => `Permission mode switched to ${mode === 'ignore' ? 'ignore' : 'auto'}.`,
})

// ask_user 的问题被会话状态取消时给模型的理由。
export const QUESTION_CANCELLED = Object.freeze({
  runtimeReleased: 'Session runtime was released.',
  stopped: 'Run stopped.',
  deleted: 'Session deleted.',
})

// 压缩保留段里，同一文件较早的读取结果被后面的读取取代时，替换原正文的占位。
/** @param {string} path */
export const SUPERSEDED_READ = (path) =>
  `[Earlier read of ${path} omitted: a later read below shows the current content.]`

// 较早轮次的大块工具结果在发给模型前按批次折叠成一行占位，不修改持久化转录。
export const FOLDED_TOOL_RESULT = Object.freeze({
  /** @param {{ tool: string, size: string, lines: number, savedId: string }} info */
  saved: ({ tool, size, lines, savedId }) =>
    `[Earlier ${tool} output folded (${size}, ${lines} lines). Full output saved as ${savedId}: search it with saved_output {"source":"${savedId}","queries":["..."]} or read lines with {"source":"${savedId}","offset":1} (through call_tool if saved_output is not listed).]`,
  /** @param {{ path: string, size: string, lines: number }} info */
  read: ({ path, size, lines }) =>
    `[Earlier read of ${path} folded (${size}, ${lines} lines). Call read on ${path} again if needed.]`,
  /** @param {{ tool: string, target: string, size: string, lines: number, preview: string }} info */
  generic: ({ tool, target, size, lines, preview }) => {
    const label = target ? `${tool} (${target})` : tool
    const snippet = preview ? ` Preview: ${preview}` : ''
    return `[Earlier ${label} result folded (${size}, ${lines} lines).${snippet} Re-run if needed.]`
  },
})
