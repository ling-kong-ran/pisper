import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canSplitHistorySessions,
  countHistoryProjects,
  countHistoryScopes,
  HISTORY_BATCH_SIZE,
  HISTORY_PROJECT_PREVIEW,
  selectHistoryProjects,
  selectHistorySessions,
} from '../../src/features/chat/history-list.ts'

test('history split actions follow Dock capability on compact and native mobile layouts', () => {
  assert.equal(canSplitHistorySessions(false, false), true)
  assert.equal(canSplitHistorySessions(true, false), false)
  assert.equal(canSplitHistorySessions(false, true), false)
  assert.equal(canSplitHistorySessions(true, true), false)
})

test('history searches the full catalog before rendering a bounded batch', () => {
  const sessions = Array.from({ length: 1_000 }, (_, index) => ({
    id: `session-${index}`,
    name: index === 999 ? 'Late match' : `Session ${index}`,
    cwd: index === 998 ? '/workspace/target' : '/workspace/other',
  }))
  const first = selectHistorySessions(sessions, '', HISTORY_BATCH_SIZE)
  assert.equal(first.total, 1_000)
  assert.equal(first.items.length, 50)
  assert.equal(first.items.at(-1)?.id, 'session-49')

  const second = selectHistorySessions(sessions, '', HISTORY_BATCH_SIZE * 2)
  assert.equal(second.items.length, 100)
  assert.equal(second.items.at(50)?.id, 'session-50')

  const titleMatch = selectHistorySessions(sessions, ' LATE MATCH ', HISTORY_BATCH_SIZE)
  assert.equal(titleMatch.total, 1)
  assert.equal(titleMatch.items[0]?.id, 'session-999')
  const workspaceMatch = selectHistorySessions(sessions, 'target', HISTORY_BATCH_SIZE)
  assert.equal(workspaceMatch.total, 1)
  assert.equal(workspaceMatch.items[0]?.id, 'session-998')
})

test('history separates archived chats but still searches both views and pins within the result', () => {
  const sessions = [
    { id: 'recent', name: 'Recent', modified: '2026-01-03T00:00:00Z' },
    { id: 'archived', name: 'Archived result', modified: '2026-01-04T00:00:00Z', archived: true },
    { id: 'pinned', name: 'Pinned', modified: '2026-01-01T00:00:00Z', pinned: true },
  ]
  assert.deepEqual(
    selectHistorySessions(sessions, '', 50, 'active').items.map((session) => session.id),
    ['pinned', 'recent'],
  )
  assert.deepEqual(
    selectHistorySessions(sessions, '', 50, 'archived').items.map((session) => session.id),
    ['archived'],
  )
  assert.deepEqual(
    selectHistorySessions(sessions, 'result', 50, 'active').items.map((session) => session.id),
    ['archived'],
  )
})

test('history groups by project when none is picked and filters to one project', () => {
  const sessions = [
    { id: 'a-old', cwd: '/work/a', modified: '2026-01-01T00:00:00Z' },
    { id: 'b-new', cwd: '/work/b', modified: '2026-01-05T00:00:00Z' },
    { id: 'a-pin', cwd: '/work/a', modified: '2025-12-01T00:00:00Z', pinned: true },
    { id: 'loose', cwd: '/tmp/x', projectless: true, modified: '2026-01-03T00:00:00Z' },
    { id: 'bot', cwd: '/tmp/wt', projectCwd: '/work/b', modified: '2026-01-02T00:00:00Z' },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `a-${index}`,
      cwd: '/work/a/',
      modified: `2026-01-0${index + 1}T01:00:00Z`,
    })),
  ]
  const grouped = selectHistoryProjects(sessions, '', 'active')
  assert.equal(grouped.total, sessions.length)
  // 最近有更新的项目在前；置顶只在项目内部靠前；无项目会话归成一组。
  assert.deepEqual(
    grouped.groups.map((group) => [group.key, group.count]),
    [
      ['/work/a', 8],
      ['/work/b', 2],
      ['\0', 1],
    ],
  )
  const a = grouped.groups[0]
  assert.equal(a.items.length, HISTORY_PROJECT_PREVIEW)
  assert.deepEqual(
    a.items.map((session) => session.id),
    ['a-pin', 'a-5', 'a-4', 'a-3', 'a-2'],
  )
  assert.deepEqual(
    grouped.groups[1].items.map((session) => session.id),
    ['b-new', 'bot'],
  )

  const onlyB = selectHistorySessions(sessions, '', 50, 'active', { project: '/work/b' })
  assert.deepEqual(
    onlyB.items.map((session) => session.id),
    ['b-new', 'bot'],
  )
  assert.equal(
    selectHistorySessions(sessions, '', 50, 'active', { project: '\0' }).items[0]?.id,
    'loose',
  )
})

test('history search also matches the last message summary', () => {
  const sessions = [
    { id: 'one', name: 'Fix', lastMessage: { role: 'assistant', text: 'Pushed the rebase' } },
    { id: 'two', name: 'Other' },
  ]
  assert.deepEqual(
    selectHistorySessions(sessions, 'rebase', 50).items.map((session) => session.id),
    ['one'],
  )
  assert.deepEqual(
    selectHistoryProjects(sessions, 'rebase').groups.map((group) => group.count),
    [1],
  )
})

test('tokens span project aliases, messages and metadata before batching both archive views', () => {
  const sessions = Array.from({ length: 63 }, (_, i) => ({
    id: String(i),
    name: 'Review',
    cwd: '/tmp/task',
    projectCwd: '/work/a',
    firstMessage: 'Build',
    lastMessage: { text: 'Release ready' },
    model: 'M42',
    archived: i % 2 === 0,
  }))
  sessions.push({ ...sessions[0], id: 'other', projectCwd: '/work/b' })
  const options = { projectLabels: new Map([['/work/a', 'Blue Team']]), scope: 'attention' }
  const query = ' TEAM  ready\tM42 review Build '
  for (const view of ['active', 'archived']) {
    const first = selectHistorySessions(sessions, query, 50, view, options)
    assert.deepEqual(
      [...countHistoryProjects(sessions, view, options.scope, query, options.projectLabels)],
      [['/work/a', 63]],
    )
    assert.equal(first.total, 63)
    assert.equal(first.items.length, 50)
    const full = selectHistorySessions(sessions, query, 100, view, options)
    assert.equal(full.items.length, 63)
    assert.ok(full.items.some((item) => item.archived) && full.items.some((item) => !item.archived))
    assert.equal(selectHistoryProjects(sessions, query, view, 5, options).total, 63)
    assert.equal(
      selectHistorySessions(sessions, query, 100, view, { ...options, project: '/work/b' }).total,
      0,
    )
  }
})

test('scope and project counts follow the same archive and workspace filters as the list', () => {
  const sessions = [
    { id: 'a', cwd: '/a', needsAttention: true, pinned: true },
    { id: 'b', cwd: '/tmp/task', projectCwd: '/a', streaming: true },
    { id: 'c', cwd: '/a', archived: true, needsAttention: true, streaming: true, pinned: true },
    { id: 'd', projectless: true, cwd: '/tmp', streaming: true },
  ]
  assert.deepEqual(countHistoryScopes(sessions), {
    active: 3,
    archived: 1,
    attention: 1,
    running: 2,
    pinned: 1,
  })
  assert.deepEqual(countHistoryScopes(sessions, '/a'), {
    active: 2,
    archived: 1,
    attention: 1,
    running: 1,
    pinned: 1,
  })
  for (const [scope, expected] of Object.entries({
    all: ['a', 'b', 'd'],
    attention: ['a'],
    running: ['b', 'd'],
    pinned: ['a'],
  })) {
    assert.deepEqual(
      selectHistorySessions(sessions, '', 50, 'active', { scope }).items.map((s) => s.id),
      expected,
    )
    assert.deepEqual(
      [...countHistoryProjects(sessions, 'active', scope)],
      scope === 'running'
        ? [
            ['/a', 1],
            ['\0', 1],
          ]
        : scope === 'all'
          ? [
              ['/a', 2],
              ['\0', 1],
            ]
          : [['/a', 1]],
    )
    assert.deepEqual([...countHistoryProjects(sessions, 'archived', scope)], [['/a', 1]])
    assert.equal(selectHistoryProjects(sessions, '', 'active', 5, { scope }).total, expected.length)
  }
})

test('sort dates determine timeline buckets, while title uses numeric order and puts empty titles last', () => {
  const today = new Date(2026, 0, 20, 12).toISOString()
  const week = new Date(2026, 0, 18, 12).toISOString()
  const old = new Date(2025, 0, 1, 12).toISOString()
  const sessions = [
    { id: 'one', name: ' Item 10', activityOrder: today, modified: old, created: week },
    { id: 'two', name: 'item 2', activityOrder: old, modified: today, created: old },
    { id: 'three', name: '  ', modified: week, created: today },
    { id: 'pin', pinned: true, modified: old },
  ]
  for (const [sort, expected] of Object.entries({
    activity: ['one', 'three', 'two'],
    modified: ['two', 'three', 'one'],
    created: ['three', 'one', 'two'],
    title: ['two', 'one', 'three'],
  })) {
    const list = selectHistorySessions(sessions, '', 50, 'active', { sort, now: Date.parse(today) })
    assert.deepEqual(
      list.items.map((s) => s.id),
      ['pin', ...expected],
    )
    assert.deepEqual(
      list.groups.map((g) => g.key),
      sort === 'title' || sort === 'activity'
        ? ['pinned', 'all']
        : ['pinned', 'today', 'week', 'earlier'],
    )
    assert.deepEqual(
      list.groups.flatMap((g) => g.items),
      list.items,
    )
  }
  const sequence = [
    { id: 'old', modified: today },
    { id: 'last', activityOrder: 12, modified: old },
    { id: 'tie', activityOrder: 12, modified: week },
  ]
  assert.deepEqual(
    selectHistorySessions(sequence, '', 50, 'active', { sort: 'activity' }).items.map((s) => s.id),
    ['tie', 'last', 'old'],
  )
})

test('remembered workspace order survives new activity and only expanded projects exceed the preview', () => {
  const sessions = [
    ...['/a', '/b', '/c'].flatMap((cwd, day) =>
      Array.from({ length: 8 }, (_, i) => ({
        id: cwd + i,
        name: 'Issue ' + (8 - i),
        cwd,
        modified: `2026-01-0${day + 1}`,
      })),
    ),
    { id: 'loose', projectless: true, modified: '2026-01-30' },
  ]
  const options = { projectOrder: ['/a'], sort: 'title', expandedProjects: new Set(['/a']) }
  const { groups } = selectHistoryProjects(sessions, '', 'active', 5, options)
  assert.deepEqual(
    groups.map((g) => [g.key, g.items.length]),
    [
      ['/a', 8],
      ['/c', 5],
      ['/b', 5],
      ['\0', 1],
    ],
  )
  assert.equal(groups[0].items[0].name, 'Issue 1')
  const reordered = selectHistoryProjects(sessions, '', 'active', 5, {
    ...options,
    projectOrder: ['\0', '/b', '/a'],
  })
  assert.deepEqual(
    reordered.groups.map((g) => g.key),
    ['\0', '/b', '/a', '/c'],
  )
})
