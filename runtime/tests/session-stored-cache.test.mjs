import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { sessionRuntimeRoutes } from '../http/routes/sessions-runtime.mjs'
import { AgentRuntimeService } from '../runtime/agent-runtime.mjs'
import { SessionManager } from '../runtime/pi-coding-agent.mjs'
import { ensureSessionFilePersisted } from '../runtime/session-file-persist.mjs'
import { isProjectlessDirectory, projectlessChatsRoot } from '../runtime/projectless-chats.mjs'

const renameRoute = sessionRuntimeRoutes.find(
  (route) => route.method === 'PATCH' && route.path === '/api/sessions/:sessionId',
)

async function patchSessionTitle(runtime, id, name) {
  assert.ok(renameRoute)
  let response
  await renameRoute.handler({
    runtime,
    params: { sessionId: id },
    body: async () => ({ name }),
    json: (status, body) => {
      assert.equal(status, 200)
      response = body
    },
  })
  return response
}

function freshRuntime(directory) {
  const runtime = new AgentRuntimeService({ cwd: directory, dataDir: directory })
  runtime.settingsManager = {
    getGlobalSettings: () => ({
      defaultProvider: 'openai',
      defaultModel: 'gpt-5.4',
      defaultThinkingLevel: 'medium',
    }),
  }
  return runtime
}

test('pre-persisted sessions remain writable when the first assistant message arrives', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-first-assistant-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)

  const created = await runtime.createSession('首条回复', directory)
  const pending = runtime.sessionLifecycle.pendingSessions.get(created.id)
  await ensureSessionFilePersisted(pending.manager, '首条回复', directory)

  pending.manager.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: '完成' }],
    timestamp: Date.now(),
  })

  const entries = (await readFile(pending.manager.sessionFile, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(entries.filter((entry) => entry.type === 'session').length, 1)
  assert.equal(entries.at(-1).message.role, 'assistant')
})

test('a fresh session stays addressable after resident eviction and workspace switch', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-stored-cache-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)

  // Prime the stored-session cache BEFORE the conversation exists, the way a
  // long-lived runtime keeps a snapshot from before a panel opened.
  await runtime.listStoredSessions()

  // Create the session and materialize it (the runtime writes the minimal
  // session file at materialization even before the first assistant reply).
  const created = await runtime.createSession('缓存会话', directory)
  assert.ok(created.id)
  const pending = runtime.sessionLifecycle.pendingSessions.get(created.id)
  assert.ok(pending, 'the fresh session should be pending before materialization')
  await ensureSessionFilePersisted(pending.manager, '缓存会话', directory)
  await runtime.listStoredSessions({ refresh: true })

  // The materialized conversation must be listed.
  const sessions = await runtime.listSessions()
  assert.ok(
    sessions.some((item) => item.id === created.id),
    'listSessions must include the materialized session',
  )

  // Simulate the reported bug: the resident runtime was released (forced
  // interruption / idle sweep) and the stored-session cache is stale from
  // before the session file existed.
  runtime.sessions.clear()
  runtime.pendingSessions.delete(created.id)
  runtime.storedSessionsCache = []
  runtime.storedSessionsPromise = null

  // findSessionInfo must fall back to a disk scan instead of reporting the
  // session as missing (the root of the "session not found" workspace error).
  const info = await runtime.findSessionInfo(created.id)
  assert.ok(info, 'findSessionInfo must fall back to a disk scan')
  assert.equal(info.id, created.id)
})

test('createSession updates the stored-session cache incrementally without a rescan', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-incremental-cache-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)

  // 预热缓存，模拟长驻进程的首次快照；包装 listStoredSessions 统计 refresh。
  await runtime.listStoredSessions()
  let rescans = 0
  const originalListStored = runtime.listStoredSessions.bind(runtime)
  runtime.listStoredSessions = (options) => {
    if (options?.refresh) rescans += 1
    return originalListStored(options)
  }
  runtime.createSessionRuntime = async (manager, name) => {
    const now = new Date().toISOString()
    return {
      manager,
      name,
      session: { messages: [], sessionFile: manager.getSessionFile() },
      cwd: directory,
      created: now,
      modified: now,
    }
  }

  const created = await runtime.createSession('增量缓存会话', directory)
  // 新建会话不得触发全量重扫。
  assert.equal(rescans, 0)
  const sessions = await runtime.listSessions()
  const listed = sessions.find((item) => item.id === created.id)
  assert.ok(listed, 'newly created session must be visible without a rescan')
  assert.equal(listed.name, '增量缓存会话')
  assert.equal(listed.messageCount, 0)

  // 物化（模拟第一次 prompt 写盘）后同样无需重扫，且仍可被列出。
  const pending = runtime.sessionLifecycle.pendingSessions.get(created.id)
  await ensureSessionFilePersisted(pending.manager, '增量缓存会话', directory)
  await runtime.getOrCreateSession(created.id)
  assert.equal(rescans, 0)
  const after = await runtime.listSessions()
  assert.ok(
    after.some((item) => item.id === created.id),
    'materialized session stays listed',
  )
})

for (const state of ['pending', 'resident', 'stored']) {
  test(`renaming a ${state} session updates the warm catalog and survives eviction`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pisper-rename-catalog-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const runtime = freshRuntime(directory)
    await runtime.listStoredSessions()
    const created = await runtime.createSession('原会话', directory)
    const pending = runtime.pendingSessions.get(created.id)
    await ensureSessionFilePersisted(pending.manager, '原会话', directory)
    if (state !== 'pending') runtime.pendingSessions.delete(created.id)
    if (state === 'resident') {
      runtime.sessions.set(created.id, {
        ...pending,
        session: {
          messages: [],
          sessionFile: pending.manager.getSessionFile(),
          setSessionName: (name) => pending.manager.appendSessionInfo(name),
        },
      })
    }
    assert.equal((await runtime.listSessions())[0].name, '原会话')
    const originalListStored = runtime.listStoredSessions.bind(runtime)
    let rescans = 0
    runtime.listStoredSessions = (options) => {
      if (options?.refresh) rescans += 1
      return originalListStored(options)
    }

    const firstTitle = '这是超过二十个字的完整会话标题，第一次修改为甲'
    const secondTitle = '这是超过二十个字的完整会话标题，第一次修改为乙'
    assert.equal(firstTitle.slice(0, 20), secondTitle.slice(0, 20))
    assert.equal((await patchSessionTitle(runtime, created.id, firstTitle)).name, firstTitle)
    assert.equal((await patchSessionTitle(runtime, created.id, secondTitle)).name, secondTitle)
    assert.equal((await runtime.listSessions())[0].name, secondTitle)
    assert.equal((await runtime.findSessionInfo(created.id)).name, secondTitle)
    assert.equal(
      runtime.openStoredSession(pending.manager.getSessionFile()).getSessionName(),
      secondTitle,
    )
    runtime.sessions.clear()
    runtime.pendingSessions.clear()
    assert.equal((await runtime.listSessions())[0].name, secondTitle)
    assert.equal(rescans, 0, 'renaming one session must not rescan every history file')

    const reloaded = freshRuntime(directory)
    reloaded.sessionMeta = JSON.parse(await readFile(runtime.sessionMetaPath, 'utf8'))
    assert.equal((await reloaded.listSessions())[0].name, secondTitle)
    assert.equal((await reloaded.findSessionInfo(created.id)).name, secondTitle)
    assert.equal(reloaded.sessionMeta[created.id].manual, true)
  })
}

test('manual session titles accept 120 characters and reject longer input without changing the name', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-rename-length-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)
  const created = await runtime.createSession('原会话', directory)
  const title = '长'.repeat(120)

  assert.equal((await runtime.renameSession(created.id, title)).name, title)
  await assert.rejects(() => runtime.renameSession(created.id, `${title}字`), /max 120 characters/)
  assert.equal((await runtime.listSessions())[0].name, title)
})

test('the catalog prefers a persisted title over a stale stored-session snapshot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-rename-stale-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)
  await runtime.listStoredSessions()
  const created = await runtime.createSession('缓存旧标题', directory)
  runtime.pendingSessions.clear()
  runtime.sessionMeta[created.id].name = '已经保存的新标题'
  await runtime.saveSessionMeta()

  assert.equal((await runtime.listSessions())[0].name, '已经保存的新标题')
})

test('createSession persists the workspace so idle eviction does not reset cwd', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-stored-cwd-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workspace = join(directory, 'workspace')
  await mkdir(workspace, { recursive: true })
  const runtime = freshRuntime(directory)

  const created = await runtime.createSession('工作目录会话', workspace)
  assert.equal(created.cwd, workspace)
  const pending = runtime.sessionLifecycle.pendingSessions.get(created.id)
  await ensureSessionFilePersisted(pending.manager, '工作目录会话', workspace)
  await runtime.listStoredSessions({ refresh: true })

  // After the resident runtime is released, listSessions must still report
  // the chosen workspace (from sessionMeta), not the launch default.
  runtime.sessions.clear()
  runtime.pendingSessions.delete(created.id)
  const sessions = await runtime.listSessions()
  const listed = sessions.find((item) => item.id === created.id)
  assert.ok(listed, 'the evicted session must remain listed')
  assert.equal(listed.cwd, workspace, 'cwd must survive resident eviction')
})

const createRoute = sessionRuntimeRoutes.find(
  (route) => route.method === 'POST' && route.path === '/api/sessions',
)

async function postSession(runtime, input) {
  assert.ok(createRoute)
  let response
  await createRoute.handler({
    runtime,
    body: async () => input,
    json: (status, body) => {
      assert.equal(status, 201)
      response = body
    },
  })
  return response
}

test('a projectless session gets its own empty folder and is flagged in listings', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-projectless-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)
  const project = join(directory, 'project')
  await mkdir(project)

  // 传入的 cwd 被忽略：无项目会话落在数据目录 chats/ 下各自的空文件夹里。
  const first = await postSession(runtime, { name: '', cwd: project, projectless: true })
  const second = await postSession(runtime, { name: '', projectless: true })
  const root = projectlessChatsRoot(directory)
  assert.equal(dirname(first.cwd), root)
  assert.equal(dirname(second.cwd), root)
  assert.notEqual(first.cwd, second.cwd)
  assert.deepEqual(await readdir(first.cwd), [])
  assert.equal(first.projectless, true)

  // 普通会话不带这个字段；只有字面量 true 才算无项目。
  const normal = await postSession(runtime, { name: '', cwd: project, projectless: 'yes' })
  assert.equal(normal.cwd, project)
  assert.equal('projectless' in normal, false)

  for (const created of [first, normal]) {
    const pending = runtime.sessionLifecycle.pendingSessions.get(created.id)
    await ensureSessionFilePersisted(pending.manager, '', created.cwd)
  }
  await runtime.listStoredSessions({ refresh: true })
  const listed = new Map((await runtime.listSessions()).map((item) => [item.id, item]))
  assert.equal(listed.get(first.id)?.projectless, true)
  assert.equal(listed.get(normal.id)?.projectless, undefined)
})

test('only direct children of the chats root count as projectless', () => {
  const root = '/data/chats'
  assert.equal(isProjectlessDirectory(root, '/data/chats/2026-11-01-abc'), true)
  assert.equal(isProjectlessDirectory(root, '/data/chats/2026-11-01-abc/'), true)
  assert.equal(isProjectlessDirectory(root, '/data/chats'), false)
  assert.equal(isProjectlessDirectory(root, '/data/chats/a/b'), false)
  assert.equal(isProjectlessDirectory(root, '/data/chats-other/a'), false)
  assert.equal(isProjectlessDirectory('', '/data/chats/a'), false)
  // Windows 路径不区分大小写、分隔符可混用。
  assert.equal(
    isProjectlessDirectory('C:\\Users\\me\\.pisper\\chats', 'c:/users/me/.pisper/chats/x', 'win32'),
    true,
  )
})

test('a session created while the folder is being rescanned stays listed after its runtime is released', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-rescan-race-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)
  await runtime.createSession('先有的', directory)
  // 全量重扫先读完目录，新会话在扫描结果回来之前才落盘：扫描结果里没有它。
  const listAll = SessionManager.listAll
  let finishScan
  const snapshot = await listAll.call(SessionManager, runtime.sessionDir)
  SessionManager.listAll = () => new Promise((resolve) => (finishScan = () => resolve(snapshot)))
  t.after(() => {
    SessionManager.listAll = listAll
  })
  const scan = runtime.listStoredSessions({ refresh: true })
  const created = await runtime.createSession('扫描中新建', directory)
  finishScan()
  await scan
  // 运行时释放后，列表只能靠存储缓存找到它。
  runtime.sessionLifecycle.pendingSessions.delete(created.id)
  const ids = (await runtime.listSessions()).map((session) => session.id)
  assert.ok(ids.includes(created.id), 'the new session must not drop out of the catalog')
})

test('multi-turn snapshots retain the automatic title, text blocks and finish time after idle eviction', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-turn-snapshot-'))
  const runtime = freshRuntime(directory)
  t.after(async () => {
    await runtime.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.listStoredSessions()
  const created = await runtime.createSession('', directory)
  const { id } = created
  const pending = runtime.pendingSessions.get(id)
  runtime.pendingSessions.delete(id)
  const session = {
    sessionId: id,
    sessionManager: pending.manager,
    sessionFile: pending.manager.getSessionFile(),
    messages: [],
    model: { provider: 'openai', id: 'fixture' },
    agent: { state: { systemPrompt: '' } },
    getActiveToolNames: () => [],
    setActiveToolsByName() {},
    setSessionName: (name) => pending.manager.appendSessionInfo(name),
    subscribe: () => () => {},
    async prompt() {
      this.messages.push(
        {
          role: 'user',
          content: this.messages.length
            ? '继续'
            : [
                { type: 'text', text: '检查' },
                { type: 'image', data: 'fixture' },
                { type: 'text', text: '目录' },
              ],
        },
        { role: 'assistant', content: [{ type: 'text', text: '完成' }] },
      )
    },
    dispose() {},
  }
  const value = { ...pending, session, baseToolNames: [] }
  runtime.sessions.set(id, value)
  runtime.memory.relevantContext = async () => ({ text: '' })
  runtime.captureConversationMemory = async () => []
  for (const message of ['检查目录', '继续']) {
    await runtime.streamPrompt({ sessionId: id, message, send() {} })
  }
  const finishedAt = runtime.liveSessions.get(id).finishedAt
  const snapshot = await runtime.findSessionInfo(id)
  assert.equal(snapshot.name, '检查目录')
  assert.equal(snapshot.messageCount, 4)
  assert.equal(snapshot.firstMessage, '检查 目录')
  assert.equal(snapshot.modified.toISOString(), finishedAt)
  assert.equal(value.modified, finishedAt)

  // 压缩后模型上下文只剩最后的回复；列表和回收快照仍应保留完整对话的摘要。
  for (const message of session.messages) pending.manager.appendMessage(message)
  pending.manager.appendCompaction('已压缩', pending.manager.getLeafId(), 100)
  session.messages = pending.manager.buildSessionContext().messages
  assert.equal(
    session.messages.some((message) => message.role === 'user'),
    false,
  )
  assert.equal((await runtime.listSessions())[0].messageCount, 4)

  value.lastAccessedAt = Date.now() - 600_000
  assert.equal(runtime.evictIdleSessionRuntimes(), 1)
  const [listed] = await runtime.listSessions()
  assert.equal(listed.id, id)
  assert.equal(listed.name, '检查目录')
  assert.equal(listed.messageCount, 4)
  assert.equal(listed.firstMessage, '检查 目录')
  assert.equal(listed.created, created.created)
  assert.equal(listed.modified, finishedAt)
})

test('direct creation registers the runtime before disposal without a disk rescan', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-direct-session-'))
  const runtime = new AgentRuntimeService({ cwd: directory, dataDir: directory })
  t.after(async () => {
    await runtime.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  runtime.modelMetadata.ensure = async () => {}
  await runtime.init()
  await runtime.listStoredSessions()
  const value = await runtime.sessionLifecycle.getOrCreateSession(undefined, {
    createIfMissing: true,
  })
  const id = value.session.sessionId
  assert.ok((await runtime.listStoredSessions()).some((item) => item.id === id))
  value.session.messages.push({ role: 'user', content: '最后一条现场消息' })
  value.modified = '2025-06-01T10:00:00.000Z'
  assert.equal(runtime.disposeSessionRuntime(id, value), true)
  const listed = (await runtime.listSessions()).find((item) => item.id === id)
  assert.equal(listed.firstMessage, '最后一条现场消息')
  assert.equal(listed.messageCount, 1)
  assert.equal(listed.modified, value.modified)
})

test('deletion wins over both a disk snapshot and an upsert during the same scan', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-delete-rescan-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = freshRuntime(directory)
  const created = await runtime.createSession('待删除', directory)
  const snapshot = [...(await runtime.listStoredSessions())]
  assert.ok(snapshot.some((entry) => entry.id === created.id))
  const deferred = Promise.withResolvers()
  t.mock.method(SessionManager, 'listAll', () => deferred.promise)
  const scan = runtime.listStoredSessions({ refresh: true })
  try {
    await runtime.renameSession(created.id, '扫描期间修改')
    assert.equal(await runtime.deleteSession(created.id), true)
  } finally {
    deferred.resolve(snapshot)
  }
  assert.equal(
    (await scan).some((entry) => entry.id === created.id),
    false,
  )
  assert.equal(
    (await runtime.listSessions()).some((entry) => entry.id === created.id),
    false,
  )
})
