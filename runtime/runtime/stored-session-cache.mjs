/**
 * 存储会话缓存（storedSessionsCache）的增量更新工具。
 *
 * listStoredSessions 的缓存是整个会话数组；新建/物化单个会话时如果触发
 * 全量重扫（refresh: true），SessionManager.listAll 会逐行读完目录下每个
 * .jsonl 文件，会话多、文件大时代价很高。这里提供单条会话的增量插入，
 * 让新会话立即可见而无需重扫磁盘。
 */
function byModifiedDescending(left, right) {
  return new Date(right.modified).getTime() - new Date(left.modified).getTime()
}

export function upsertStoredSessionCache(cache, info) {
  if (!cache) return
  const index = cache.findIndex((session) => session?.id === info.id)
  if (index >= 0) cache.splice(index, 1, info)
  else cache.push(info)
  cache.sort(byModifiedDescending)
  return cache
}

/** 扫描期间改过的快照优先；已删除的 ID 同时从磁盘结果和增量更新中排除。 */
export function mergeStoredSessionScan(sessions, upserts, deletes) {
  if (!upserts.size && !deletes.size) return sessions
  const merged = sessions.filter((info) => !upserts.has(info.id) && !deletes.has(info.id))
  for (const info of upserts.values()) {
    if (!deletes.has(info.id)) merged.push(info)
  }
  return upserts.size ? merged.sort(byModifiedDescending) : merged
}
