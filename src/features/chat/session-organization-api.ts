// @public 会话整理 API：Runtime 持有状态，界面只广播服务端确认后的字段。
import { apiJson } from '@/lib/api'
import { announceSessionsUpdated, type SessionOrganizationUpdate } from './events'

export type SessionOrganizationPatch = {
  pinned?: boolean
  archived?: boolean
  read?: boolean
  // 第 2 期 Runtime（能力 board.view）才接受：只清失败注意力，不改已读状态；只能为 true。
  dismissAttention?: true
  // 能力 sessionActivityOrder 才接受：打开了这个会话，入栈到“最近”最上面；只能为 true。
  opened?: true
}

export class SessionOrganizationProtocolError extends Error {
  readonly code = 'invalid_session_organization_response'
}

export function parseSessionOrganization(value: unknown): SessionOrganizationUpdate {
  if (!value || typeof value !== 'object') throw new SessionOrganizationProtocolError()
  const { id, pinned, archived, unread, needsAttention, attentionReason } = value as Record<
    string,
    unknown
  >
  if (
    typeof id !== 'string' ||
    !id ||
    typeof pinned !== 'boolean' ||
    typeof archived !== 'boolean' ||
    typeof unread !== 'boolean' ||
    typeof needsAttention !== 'boolean' ||
    (attentionReason !== null &&
      attentionReason !== 'approval' &&
      attentionReason !== 'question' &&
      attentionReason !== 'failure')
  )
    throw new SessionOrganizationProtocolError()
  return { id, pinned, archived, unread, needsAttention, attentionReason }
}

export function renameCatalogSession(id: string, name: string) {
  return apiJson<{ name: string }>(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
}

export type TrashedSession = {
  id: string
  name: string
  cwd: string
  deletedAt: number
  expiresAt: number
}

export function listSessionTrash() {
  return apiJson<{ sessions: TrashedSession[] }>('/api/session-trash')
}
export function moveCatalogSessionsToTrash(ids: string[]) {
  return apiJson<{ ids: string[] }>('/api/session-trash', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })
}
export function restoreCatalogSessions(ids: string[]) {
  return apiJson<{ ids: string[] }>('/api/session-trash/restore', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })
}

export async function updateSessionOrganization(
  id: string,
  patch: SessionOrganizationPatch,
): Promise<SessionOrganizationUpdate> {
  if (!id || !Object.keys(patch).length) throw new SessionOrganizationProtocolError()
  const response = await apiJson<unknown>(`/api/sessions/${encodeURIComponent(id)}/organization`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
  const update = parseSessionOrganization(response)
  if (update.id !== id) throw new SessionOrganizationProtocolError()
  announceSessionsUpdated(update)
  return update
}
