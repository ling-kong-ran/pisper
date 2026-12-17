// 内置工具目录：Pi 引擎自带工具的元数据（风险等级/能力/来源），
// 供工具管理界面与权限审批展示。
export const BUILTIN_TOOL_CATALOG = [
  {
    id: 'read',
    name: 'Read',
    category: 'filesystem',
    risk: 'low',
    description: 'Read text, code, and image files in the workspace.',
    scope: 'Current chat workspace',
    capability: 'Read file contents without modifying files',
    source: 'builtin',
  },
  {
    id: 'ls',
    name: 'List',
    category: 'filesystem',
    risk: 'low',
    description: 'List directory structures and basic file information.',
    scope: 'Current chat workspace',
    capability: 'Browse directories without reading file contents',
    source: 'builtin',
  },
  {
    id: 'grep',
    name: 'Grep',
    category: 'search',
    risk: 'low',
    description: 'Run full-text and regular-expression searches across project files.',
    scope: 'Current chat workspace',
    capability: 'Search text without modifying files',
    source: 'builtin',
  },
  {
    id: 'find',
    name: 'Find',
    category: 'search',
    risk: 'low',
    description: 'Find project files by name and pattern.',
    scope: 'Current chat workspace',
    capability: 'Find paths without modifying files',
    source: 'builtin',
  },
  {
    id: 'edit',
    name: 'Edit',
    category: 'filesystem',
    risk: 'high',
    description: 'Apply precise local edits to existing files.',
    scope: 'Current chat workspace',
    capability: 'Modify existing files and produce diffs',
    source: 'builtin',
  },
  {
    id: 'write',
    name: 'Write',
    category: 'filesystem',
    risk: 'high',
    description: 'Create new files or overwrite file contents.',
    scope: 'Current chat workspace',
    capability: 'Create and overwrite files',
    source: 'builtin',
  },
  {
    id: 'bash',
    name: 'Shell',
    category: 'terminal',
    risk: 'high',
    description: 'Run terminal commands as the current operating-system user.',
    scope: 'Current operating-system user',
    capability: 'Run commands, builds, and tests',
    source: 'builtin',
  },
  // Pi 的 codemode：脚本本身在无文件、网络、Shell 的沙箱里运行，调用的每个工具照常逐次审批，
  // 因此按低风险登记并纳入默认预设（移动端因缺少 worker+wasm 能力自动隐藏，也可在插件页手动关闭）。
  {
    id: 'codemode',
    name: 'Code Mode',
    category: 'orchestration',
    risk: 'low',
    description:
      'Run a sandboxed JavaScript script that calls other enabled tools in parallel and returns only its output.',
    scope: 'Isolated script sandbox; each tool it calls keeps its own scope and approval',
    capability: 'Batch, filter, and combine tool calls without passing every result to the model',
    source: 'builtin',
  },
]

// 单一预设：默认全部内置工具开启（含 Shell）；细粒度开关走 custom（插件页逐工具管理）。
// 历史上的 workspace/full 双预设已合并为有 Shell 的全量预设。
export const TOOL_PRESETS = {
  full: [
    'read',
    'grep',
    'find',
    'ls',
    'edit',
    'write',
    'bash',
    'codemode',
    'skill_create',
    'plugin_create',
    'component_create',
    'web_search',
    'browser_automation',
    'computer_use',
    'generate_visual',
    'mobile_device',
    'memory_search',
    'memory_remember',
    'memory_open',
    'memory_confirm',
    'memory_forget',
    'mcp_list',
    'mcp_manage',
    'schedule_list',
    'schedule_manage',
    'workflow_list',
    'workflow_run',
  ],
}

// 历史配置中的 'workspace' 已随预设合并废弃，读取时归入 full。
export const TOOL_MODES = new Set(['full', 'custom'])

// 读取配置时将已删除（如 workspace）或未知模式按完整模式处理：Shell（bash）默认可用。
export function normalizeToolMode(value, fallback = 'full') {
  return TOOL_MODES.has(value) ? value : fallback
}
