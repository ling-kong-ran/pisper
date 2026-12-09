import { defineTool } from '../../runtime/pi-coding-agent.mjs'
import { Type } from 'typebox'
import { COMPUTER_USE } from '../../prompts/tools/computer-use.mjs'
import { DISCOVER_TOOLS } from '../../prompts/tools/tool-discovery.mjs'

// 工具发现工具：让模型按别名/关键词发现可选工具（discover_tools），
// 配合 call_tool 网关实现按需激活。
export const TOOL_DISCOVERY_NAME = 'discover_tools'

const TOOL_ALIASES = {
  web_search: [
    'web search',
    'internet search',
    'online search',
    '联网',
    '上网',
    '网络搜索',
    '网页搜索',
    '官网',
    '最新资料',
  ],
  browser_automation: [
    'browser',
    'browser automation',
    'browser use',
    'browser tab',
    'current webpage',
    'web page',
    '右侧浏览器',
    '当前页签',
    '网页',
    '网页表单',
    'screenshot',
    '浏览器',
    '打开网页',
    '点击网页',
    '网页截图',
    '页面操作',
    '自动化',
  ],
  generate_visual: [
    'visual generation',
    'image generation',
    'video generation',
    'image editing',
    '生图',
    '画图',
    '图片生成',
    '图像生成',
    '视频生成',
    '图片编辑',
    '视觉生成',
  ],
  computer_use: [
    'computer use',
    'computer-use',
    'desktop automation',
    'ui automation',
    'control computer',
    'screenshot',
    'screen',
    'click',
    'mouse',
    'keyboard',
    'desktop app',
    'file picker',
    'native dialog',
    'system dialog',
    '电脑操作',
    '控制电脑',
    '桌面自动化',
    '屏幕截图',
    '截屏',
    '点击',
    '鼠标',
    '键盘',
    '桌面应用',
    '文件选择器',
    '系统对话框',
  ],
  mobile_device: [
    'mobile device',
    'phone',
    'device status',
    'system information',
    'memory',
    'RAM',
    '移动设备',
    '手机',
    '手机设备',
    '设备状态',
    '设备信息',
    '系统信息',
    '系统内存',
    '内存',
  ],
  memory_search: ['memory search', 'recall', '记忆搜索', '搜索记忆', '回忆'],
  // Bot 对话的工具常驻可见，但模型没注意到时会来这里搜；搜得到才不会以为自己没有。
  bot_notify: [
    'notify',
    'notification',
    'push message',
    'send message',
    'qq',
    'telegram',
    'feishu',
    'wechat',
    'group',
    '通知',
    '推送',
    '发消息',
    '提醒我',
    '群聊',
    '飞书',
    '微信',
  ],
  bot_settings: [
    'bot settings',
    'self management',
    'proactive',
    'scheduled inspection',
    'periodic check',
    'daily brief',
    '自身设置',
    '管理自己',
    '巡检',
    '巡看',
    '定时巡检',
    '每日简报',
    '简报时间',
  ],
  bot_schedule: [
    'schedule',
    'reminder',
    'later',
    'every day',
    '定时',
    '提醒',
    '每天',
    '稍后',
    '暂停提醒',
    '恢复提醒',
    '修改时间',
    '暂停一周',
  ],
  bot_message: ['message another bot', 'other bot', '别的 bot', '找 bot'],
  // 写入被拒、收到隔壁提醒时提示里点名这两个工具；模型按“协调”“别的会话”来搜也要搜得到。
  list_sessions: [
    'other sessions',
    'list sessions',
    'who else',
    'same folder',
    'coordinate',
    '其他会话',
    '隔壁会话',
    '会话列表',
    '协调',
  ],
  session_message: [
    'message session',
    'message another session',
    'notify session',
    'coordinate',
    'tell the other session',
    '给会话留言',
    '通知隔壁',
    '隔壁会话',
    '协调',
  ],
  memory_open: ['open memory', 'memory evidence', 'memory history', '记忆证据', '记忆历史'],
  memory_confirm: ['confirm memory', '确认记忆'],
  memory_forget: ['forget', 'delete memory', '忘掉', '忘记', '删除记忆'],
  memory_remember: ['remember', 'save memory', '记住', '保存记忆', '写入记忆'],
  mcp_list: ['mcp', 'mcp services', 'mcp tools', 'mcp 服务', 'mcp 工具'],
  mcp_manage: ['mcp configuration', 'configure mcp', 'mcp 配置', '管理 mcp', '添加 mcp'],
  skill_create: [
    'skill',
    'create skill',
    'agent skill',
    'skill.md',
    '技能',
    '创建技能',
    '编写技能',
    '可复用能力',
  ],
  plugin_create: [
    'plugin',
    'create plugin',
    'agent tool',
    '插件',
    '创建插件',
    '创建工具',
    '生成工具',
    '可复用工具',
  ],
  component_create: [
    'component',
    'widget',
    'create component',
    'ui component',
    'card',
    '组件',
    '创建组件',
    '小组件',
    '卡片',
  ],
  spawn_agent: [
    'subagent',
    'delegate',
    'parallel agent',
    '子 agent',
    '子agent',
    '委派',
    '并行 agent',
  ],
  list_agents: ['agent status', 'subagent status', 'agent 状态', '子agent状态'],
  send_message: ['message agent', 'steer agent', '给 agent 发消息', '补充 agent 信息'],
  followup_task: ['agent followup', 'continue agent', 'agent 后续任务', '让 agent 继续'],
  wait_agent: ['wait agent', '等待 agent', '等待子agent'],
  interrupt_agent: ['stop agent', 'interrupt agent', '停止 agent', '中断 agent'],
}

const TOOL_DISCOVERY_PROFILES = {
  computer_use: {
    label: 'Computer Use',
    description: COMPUTER_USE.description,
  },
}

function discoveryProfile(tool) {
  return TOOL_DISCOVERY_PROFILES[tool?.name] || null
}

function discoveryAliases(tool) {
  return TOOL_ALIASES[tool?.name] || []
}
function normalized(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
function queryTerms(query) {
  return normalized(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length >= 2)
}

function characterOverlap(query, value) {
  const queryCharacters = new Set([...query].filter((character) => /[\p{L}\p{N}]/u.test(character)))
  if (queryCharacters.size < 2) return 0
  const valueCharacters = new Set([...value])
  let matches = 0
  for (const character of queryCharacters) if (valueCharacters.has(character)) matches += 1
  return matches / queryCharacters.size
}

// CJK 范围:平/片假名 +  ext-A + 统一表意文字 + 兼容表意文字
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

// 跳跃二元组:中文口语常插入虚字(「截个图」vs「截图」),
// 连续子串匹配会漏,有序字符对(允许跳过中间字)能兜住这类自然说法。
function skipBigrams(value, maxLength = 24) {
  const characters = [...value]
    .filter((character) => /[\p{L}\p{N}]/u.test(character))
    .slice(0, maxLength)
  const pairs = new Set()
  for (let i = 0; i < characters.length; i++)
    for (let j = i + 1; j < characters.length; j++) pairs.add(characters[i] + characters[j])
  return pairs
}

function toolSearchText(tool) {
  return normalized(
    [
      tool.name,
      tool.label,
      tool.description,
      discoveryProfile(tool)?.label,
      discoveryProfile(tool)?.description,
      ...discoveryAliases(tool),
    ]
      .filter(Boolean)
      .join(' '),
  )
}

// “鼠标点击网页”会同时命中电脑工具的“鼠标”和“点击”。按操作位置消歧。
function browserPageAction(query) {
  const page =
    /浏览器|网页|网站|页签|右侧标签|\b(?:browser|web\s?page|website|current tab|active tab)\b/u
  const action =
    /点击|点一下|打开|填写|输入|读取|截图|截个图|检查|\b(?:click|open|fill|type|inspect|read|screenshot)\b/u
  const desktop =
    /系统弹窗|系统对话框|文件选择|地址栏|桌面应用|电脑操作|\b(?:computer use|file (?:picker|chooser|dialog)|address bar|native dialog|system dialog)\b/u
  return page.test(query) && action.test(query) && !desktop.test(query)
}

function scoreTool(tool, query) {
  const normalizedQuery = normalized(query)
  const normalizedName = normalized(tool.name)
  const normalizedLabel = normalized(tool.label)
  const haystack = toolSearchText(tool)
  if (!normalizedQuery) return 1
  let score = 0
  if (tool.name === 'browser_automation' && browserPageAction(normalizedQuery)) score += 180
  if (normalizedQuery === normalizedName || normalizedQuery === normalizedLabel) score += 240
  if (normalizedName.includes(normalizedQuery) || normalizedLabel.includes(normalizedQuery))
    score += 120
  if (haystack.includes(normalizedQuery)) score += 80
  for (const alias of discoveryAliases(tool)) {
    const normalizedAlias = normalized(alias)
    if (
      normalizedAlias &&
      (normalizedQuery.includes(normalizedAlias) || normalizedAlias.includes(normalizedQuery))
    )
      score += 72
  }
  for (const term of queryTerms(normalizedQuery)) {
    if (normalizedName.includes(term)) score += 36
    else if (normalizedLabel.includes(term)) score += 30
    else if (haystack.includes(term)) score += 18
  }
  const overlap = characterOverlap(normalizedQuery, haystack)
  if (overlap >= 0.8) score += 24
  else if (overlap >= 0.6) score += 12
  // CJK 口语容错:只在大于等于一个 CJK 字符时启用,避免给英文查询引入噪声;
  // 得分封顶 56,保证它只能「兜底」,不能压过精确名/子串/别名命中。
  if (CJK_PATTERN.test(normalizedQuery)) {
    const compactHaystack = haystack.replace(/[^\p{L}\p{N}]+/gu, '')
    const pairs = skipBigrams(normalizedQuery)
    if (pairs.size) {
      let hits = 0
      for (const pair of pairs) if (compactHaystack.includes(pair)) hits += 1
      score += Math.round((hits / pairs.size) * 56)
    }
  }
  return score
}

export function searchOptionalTools(tools, query, limit = 3) {
  const boundedLimit = Math.max(1, Math.min(5, Number(limit) || 3))
  return (tools || [])
    .map((tool) => ({ ...tool, score: scoreTool(tool, query) }))
    .filter((tool) => tool.score > 0)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, boundedLimit)
    .map(({ score: _score, ...tool }) => tool)
}

// 紧凑参数签名:模型经 call_tool 调用前就能看到参数形状,
// 避免凭工具名盲猜参数导致的首轮调用失败。
function formatSchema(schema) {
  if (schema && Object.prototype.hasOwnProperty.call(schema, 'const')) {
    return JSON.stringify(schema.const)
  }
  if (Array.isArray(schema?.enum))
    return schema.enum.map((value) => JSON.stringify(value)).join(' | ')
  if (Array.isArray(schema?.anyOf)) {
    return schema.anyOf
      .map((item) => formatSchema(item))
      .filter(Boolean)
      .join(' | ')
  }
  return Array.isArray(schema?.type) ? schema.type.join('|') : schema?.type || 'any'
}

function formatSignature(tool) {
  const properties = tool.parameters?.properties
  if (!properties || typeof properties !== 'object') return ''
  const required = new Set(Array.isArray(tool.required) ? tool.required : [])
  const parts = []
  for (const [key, schema] of Object.entries(properties).slice(0, 8)) {
    parts.push(`${key}${required.has(key) ? '' : '?'}: ${formatSchema(schema)}`)
  }
  return parts.length ? `; params: ${parts.join(', ')}` : ''
}

function formatMatch(tool) {
  const invocation = tool.active
    ? '; active: call this tool directly'
    : `; inactive: call through call_tool with name ${JSON.stringify(tool.name)}`
  const profile = discoveryProfile(tool)
  const label = profile?.label || tool.label || tool.name
  const exactName = label === tool.name ? tool.name : `${label} [${tool.name}]`
  const description = profile?.description || tool.description || tool.label || 'Optional tool'
  return `- ${exactName}: ${description}${formatSignature(tool)}${invocation}`
}

export function createToolDiscoveryTool({ listTools }) {
  return defineTool({
    name: TOOL_DISCOVERY_NAME,
    label: 'Discover Tools',
    // 描述里直接枚举常见能力，避免模型不知道有哪些可选工具（如生图）可用。
    description: DISCOVER_TOOLS.description,
    promptGuidelines: DISCOVER_TOOLS.guidelines,
    parameters: Type.Object({
      query: Type.String({
        minLength: 1,
        maxLength: 240,
        description: DISCOVER_TOOLS.params.query,
      }),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 5,
          description: DISCOVER_TOOLS.params.limit,
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const tools = (await listTools?.()) || []
      const matches = searchOptionalTools(tools, params.query, params.limit || 3)
      if (!matches.length) {
        return {
          content: [{ type: 'text', text: `No optional tools matched: ${params.query}` }],
          details: { query: params.query, matches: [] },
        }
      }
      const text = [
        'Matching tools. Call active tools directly; call inactive tools through call_tool with their exact names:',
        ...matches.map((tool) => formatMatch(tool)),
      ].join('\n')
      return {
        content: [{ type: 'text', text }],
        details: { query: params.query, matches },
      }
    },
  })
}
