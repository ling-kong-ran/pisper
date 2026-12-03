// @public 全部会话与命令面板共用同一套关键词和活动排序，保证两个入口能找到相同的会话。
type SearchableSession = {
  name?: string
  firstMessage?: string
  lastMessage?: { text?: string } | null
  cwd?: string
  projectCwd?: string
  model?: string
}

export function sessionSearchTokens(query: string) {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

export function matchesSessionTokens(
  session: SearchableSession,
  tokens: readonly string[],
  projectLabel = '',
) {
  if (!tokens.length) return true
  const text = [
    session.name,
    session.firstMessage,
    session.lastMessage?.text,
    session.cwd,
    session.projectCwd,
    projectLabel,
    session.model,
  ]
    .join(' ')
    .toLowerCase()
  return tokens.every((token) => text.includes(token))
}

type SessionActivity = { activityOrder?: number | string; modified?: string }

function activitySequence(value: SessionActivity['activityOrder']) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function activityTimestamp(session: SessionActivity) {
  return (
    (typeof session.activityOrder === 'string' && Date.parse(session.activityOrder)) ||
    Date.parse(session.modified || '') ||
    0
  )
}

export function compareSessionActivity(left: SessionActivity, right: SessionActivity) {
  // Runtime 的入栈序号只表示先后，不能当作日期；未入栈的旧会话按时间回退。
  return (
    activitySequence(right.activityOrder) - activitySequence(left.activityOrder) ||
    activityTimestamp(right) - activityTimestamp(left) ||
    (Date.parse(right.modified || '') || 0) - (Date.parse(left.modified || '') || 0)
  )
}
