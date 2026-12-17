// 工具激活辅助：热门工具集合与 schema-only 工具定义清洗。
import { PLAN_TOOL_NAMES } from './app/plan-tool-names.mjs'
import { BOT_CONVERSATION_TOOL_NAMES } from './app/bot-conversation-tool-names.mjs'

const HOT_TOOL_SET = new Set([
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
  ...PLAN_TOOL_NAMES,
  'discover_tools',
  'call_tool',
  // 只常驻派生入口；wait_agent / send_message 等后续管理工具在会话实际派生子代理或进入 Team 模式后自动激活。
  'spawn_agent',
  // ask_user 常驻可见：代理需要在分歧时直接问，而不是先 discover_tools。
  'ask_user',
  // saved_output 常驻可见：输出被截断存档后模型可直接调用检索或按行续读，避免绕 call_tool 或重跑命令。
  'saved_output',
  // codemode 在按场景自动激活（连 MCP / 无 bash）或插件页手动开启后进入可用工具，随后直接声明。
  'codemode',
  // Bot 对话的经理工具常驻可见（只在 Bot 的对话里可用）。
  ...BOT_CONVERSATION_TOOL_NAMES,
])

export function schemaOnlyToolDefinition(tool) {
  const description = String(tool?.description || '').trim()
  const guidelines = Array.isArray(tool?.promptGuidelines)
    ? tool.promptGuidelines.map((item) => String(item || '').trim()).filter(Boolean)
    : []
  if (HOT_TOOL_SET.has(tool?.name)) {
    return {
      ...tool,
      description,
      promptSnippet: String(tool?.promptSnippet || '').trim() || undefined,
      promptGuidelines: guidelines,
    }
  }
  return {
    ...tool,
    description: [description, ...guidelines].filter(Boolean).join('\n'),
    promptSnippet: undefined,
    promptGuidelines: [],
  }
}

export function schemaOnlyToolDefinitions(tools = []) {
  return tools.map(schemaOnlyToolDefinition)
}

export function hotToolNames(availableToolNames = []) {
  return availableToolNames.filter((name) => HOT_TOOL_SET.has(name))
}

export function mergePromotedToolNames({
  availableToolNames = [],
  promotedToolNames = [],
  requestedToolNames = [],
} = {}) {
  const available = new Set(availableToolNames)
  return [...new Set([...promotedToolNames, ...requestedToolNames])].filter(
    (name) => available.has(name) && !HOT_TOOL_SET.has(name),
  )
}

export function selectedToolNames({
  availableToolNames = [],
  promotedToolNames = [],
  requestedToolNames = [],
  goalToolNames = [],
  goalActive = false,
  multiAgentToolNames = [],
  multiAgentActive = false,
} = {}) {
  const available = new Set(availableToolNames)
  const names = new Set(hotToolNames(availableToolNames))
  for (const name of promotedToolNames) if (available.has(name)) names.add(name)
  for (const name of requestedToolNames) if (available.has(name)) names.add(name)
  if (goalActive) for (const name of goalToolNames) if (available.has(name)) names.add(name)
  if (multiAgentActive)
    for (const name of multiAgentToolNames) if (available.has(name)) names.add(name)
  return [...names]
}
