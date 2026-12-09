import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  calculateNextRun,
  DEFAULT_SCHEDULE_EXECUTION_MODE,
  ScheduleService,
} from '../services/schedule-service.mjs'

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs)
      throw new Error('Timed out waiting for scheduled task execution.')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('service startup reconciles stale running runs with interrupted tasks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedule-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'schedules.json')
  const startedAt = '2026-08-09T01:00:12.043Z'
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 'task-1',
          name: 'Interrupted task',
          prompt: 'test',
          enabled: false,
          lastStatus: 'interrupted',
          lastRunAt: startedAt,
        },
        {
          id: 'task-2',
          name: 'Running task without history',
          prompt: 'test',
          enabled: false,
          lastStatus: 'running',
          lastRunAt: startedAt,
        },
      ],
      runs: [
        {
          id: 'run-1',
          taskId: 'task-1',
          trigger: 'scheduled',
          status: 'running',
          startedAt,
          finishedAt: null,
          durationMs: 0,
          summary: '',
          error: '',
          sessionId: '',
        },
      ],
    }),
  )
  const service = new ScheduleService({
    path,
    cwd: directory,
    tickMs: 60_000,
    agent: { validateDirectory: async () => directory, prompt: async () => ({ text: 'done' }) },
    notifications: { notify: async () => {} },
  })
  await service.init()
  t.after(() => service.dispose())

  const state = service.getState()
  assert.equal(state.tasks[0].targetType, 'prompt')
  assert.equal(state.tasks[0].workflowId, '')
  assert.deepEqual(state.tasks[0].workflowInputs, {})
  assert.equal(state.tasks[0].lastStatus, 'interrupted')
  assert.match(state.tasks[0].lastError, /Pisper restarted/)
  assert.equal(state.tasks[1].lastStatus, 'interrupted')
  assert.match(state.tasks[1].lastError, /Pisper restarted/)
  assert.equal(state.runs[0].status, 'interrupted')
  assert.match(state.runs[0].error, /Pisper restarted/)
  assert.ok(state.runs[0].finishedAt)
  assert.ok(state.runs[0].durationMs > 0)

  const persisted = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(persisted.tasks[0].lastStatus, 'interrupted')
  assert.equal(persisted.tasks[1].lastStatus, 'interrupted')
  assert.equal(persisted.runs[0].status, 'interrupted')
  assert.equal(persisted.runs[0].finishedAt, state.runs[0].finishedAt)
})

test('scheduled task records notification delivery failures without changing the run result', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedule-notification-failure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: { validateDirectory: async () => directory, prompt: async () => ({ text: 'done' }) },
    notifications: {
      notify: async () => {
        throw new Error('通知发送失败：weixin: prepare failed')
      },
    },
  })
  await service.init()
  t.after(() => service.dispose())
  const task = await service.create({
    name: 'daily',
    prompt: 'test',
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
    notifications: ['weixin'],
    notifyOn: 'always',
  })
  await service.runNow(task.id)
  await waitFor(() => Boolean(service.getState().runs[0]?.notificationError))
  await waitFor(() => service.executions.size === 0)
  const state = service.getState()
  assert.equal(state.runs[0].status, 'completed')
  assert.match(state.runs[0].notificationError, /weixin: prepare failed/)
  assert.match(state.tasks[0].lastNotificationError, /weixin: prepare failed/)
})

test('timed bot pauses survive restarts and expire without replaying missed runs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-bot-pause-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const options = {
    path: join(directory, 'schedules.json'),
    cwd: directory,
    bots: { enabled: () => true, get: () => ({}) },
  }
  const service = new ScheduleService(options)
  const task = await service.create({
    targetType: 'bot',
    botId: 'b1',
    botMessage: 'test',
    name: 'check',
    frequency: 'daily',
    time: '08:12',
    timezone: 'UTC',
  })
  const pausedUntil = new Date(Date.now() + 86400000).toISOString()
  await service.update(task.id, { enabled: false, pausedUntil })
  await service.update(task.id, { time: '15:22' })
  await service.dispose()
  const restored = new ScheduleService(options)
  await restored.init()
  t.after(() => restored.dispose())
  assert.equal(restored.state.tasks[0].pausedUntil, pausedUntil)
  assert.equal(restored.state.tasks[0].nextRunAt, null)
  restored.state.tasks[0].pausedUntil = new Date(Date.now() - 1).toISOString()
  await restored.tick()
  const current = restored.getState().tasks[0]
  assert.equal(current.enabled, true)
  assert.equal(current.pausedUntil, undefined)
  assert.equal(current.nextRunAt.slice(11, 16), '15:22')
  assert.equal(restored.state.runs.length, 0)
  await restored.update(task.id, { enabled: false, pausedUntil })
  assert.equal((await restored.update(task.id, { enabled: true })).pausedUntil, undefined)
})

test('pausing a running bot task retains the completion and the new schedule', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-bot-busy-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const reply = Promise.withResolvers()
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    bots: {
      enabled: () => true,
      get: () => ({ enabled: true, name: 'Bot' }),
      message: () => reply.promise,
    },
  })
  const task = await service.create({
    name: 'check',
    targetType: 'bot',
    botId: 'b1',
    botMessage: 'check',
    frequency: 'daily',
  })
  await service.runNow(task.id)
  await service.update(task.id, { enabled: false, time: '11:22' })
  reply.resolve({ sessionId: 's', status: 'started' })
  await Promise.all([...service.executions])
  const saved = service.getState().tasks[0]
  assert.equal(saved.lastStatus, 'completed')
  assert.equal(saved.enabled, false)
  assert.equal(saved.nextRunAt, null)
  assert.equal(saved.time, '11:22')
  await service.dispose()
})

test('next run calculation supports daily, weekly and monthly schedules', () => {
  const from = new Date('2026-07-18T10:00:00.000Z')
  assert.equal(
    calculateNextRun({ frequency: 'interval', intervalValue: 30, intervalUnit: 'minutes' }, from),
    '2026-07-18T10:30:00.000Z',
  )
  assert.equal(
    calculateNextRun({ frequency: 'interval', intervalValue: 6, intervalUnit: 'hours' }, from),
    '2026-07-18T16:00:00.000Z',
  )
  assert.equal(
    calculateNextRun({ frequency: 'daily', time: '09:00', timezone: 'UTC' }, from),
    '2026-07-19T09:00:00.000Z',
  )
  assert.equal(
    calculateNextRun({ frequency: 'weekly', dayOfWeek: 0, time: '09:00', timezone: 'UTC' }, from),
    '2026-07-19T09:00:00.000Z',
  )
  assert.equal(
    calculateNextRun({ frequency: 'monthly', dayOfMonth: 1, time: '09:00', timezone: 'UTC' }, from),
    '2026-08-01T09:00:00.000Z',
  )
})

test('scheduled tasks persist, execute with the selected model and notify multiple targets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const prompts = []
  const notifications = []
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: {
      validateDirectory: async (cwd) => cwd || directory,
      prompt: async (input) => {
        prompts.push(input)
        return { sessionId: 'session-1', text: '检查完成，没有发现失败测试。' }
      },
    },
    notifications: {
      notify: async (...args) => {
        notifications.push(args)
      },
    },
  })
  await service.init()
  t.after(() => service.dispose())
  const task = await service.create({
    name: '每日检查',
    prompt: '运行测试',
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
    cwd: directory,
    model: { provider: 'openai', model: 'gpt-5.4' },
    notifications: ['browser', 'feishu', 'weixin'],
    notifyOn: 'always',
  })
  await service.runNow(task.id)
  await waitFor(() => notifications.length === 1)
  await waitFor(() => service.executions.size === 0)
  const state = service.getState()
  assert.equal(state.tasks[0].lastStatus, 'completed')
  assert.equal(state.runs[0].status, 'completed')
  assert.equal(state.tasks[0].executionMode, DEFAULT_SCHEDULE_EXECUTION_MODE)
  assert.equal(prompts[0].cwd, directory)
  assert.equal(prompts[0].executionMode, 'full-access')
  assert.equal(prompts[0].isolatedContext, true)
  assert.deepEqual(prompts[0].model, { provider: 'openai', model: 'gpt-5.4' })
  assert.deepEqual(notifications[0][2], { platforms: ['browser', 'feishu', 'weixin'] })
  assert.equal(notifications[0][0], 'schedule.completed')
  assert.match(notifications[0][1].task.summary, /检查完成/)
})

test('scheduled tasks run published workflows with structured inputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-workflow-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workflowCalls = []
  const workflows = [
    {
      id: 'workflow-1',
      name: 'Release checks',
      status: 'published',
      inputs: [{ name: 'branch', type: 'string', required: true, defaultValue: '' }],
    },
  ]
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: { validateDirectory: async () => directory, prompt: async () => ({ text: 'unused' }) },
    workflows: {
      list: () => workflows,
      run: async (id, options) => {
        workflowCalls.push([id, options])
        return { id: 'workflow-run-1', status: 'running' }
      },
      getRun: () => ({
        id: 'workflow-run-1',
        status: 'completed',
        summary: 'Release checks passed.',
        sessionId: 'hidden-workflow-session',
      }),
    },
    notifications: { notify: async () => {} },
  })
  await service.init()
  t.after(() => service.dispose())

  const task = await service.create({
    name: 'Nightly release checks',
    targetType: 'workflow',
    workflowId: 'workflow-1',
    workflowInputs: { branch: 'release', retries: 2 },
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
  })
  await service.runNow(task.id)
  await waitFor(() => service.executions.size === 0)

  const state = service.getState()
  assert.equal(state.tasks[0].targetType, 'workflow')
  assert.equal(state.tasks[0].workflowId, 'workflow-1')
  assert.deepEqual(state.tasks[0].workflowInputs, { branch: 'release', retries: 2 })
  assert.deepEqual(workflowCalls, [
    [
      'workflow-1',
      {
        trigger: 'schedule',
        sourceMessage: 'Nightly release checks',
        inputs: { branch: 'release', retries: 2 },
      },
    ],
  ])
  assert.equal(state.runs[0].status, 'completed')
  assert.equal(state.runs[0].workflowRunId, 'workflow-run-1')
  assert.equal(state.runs[0].sessionId, 'hidden-workflow-session')
  assert.equal(state.runs[0].summary, 'Release checks passed.')
})

test('scheduled workflow failures propagate to the schedule run', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-workflow-failure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: { validateDirectory: async () => directory, prompt: async () => ({ text: 'unused' }) },
    workflows: {
      list: () => [{ id: 'workflow-1', name: 'Failure', status: 'published', inputs: [] }],
      run: async () => ({ id: 'workflow-run-failed', status: 'running' }),
      getRun: () => ({
        id: 'workflow-run-failed',
        status: 'failed',
        error: 'Workflow node failed.',
      }),
    },
    notifications: { notify: async () => {} },
  })
  await service.init()
  t.after(() => service.dispose())
  const task = await service.create({
    name: 'Failing workflow',
    targetType: 'workflow',
    workflowId: 'workflow-1',
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
  })
  await service.runNow(task.id)
  await waitFor(() => service.executions.size === 0)

  const state = service.getState()
  assert.equal(state.tasks[0].lastStatus, 'failed')
  assert.equal(state.tasks[0].lastError, 'Workflow node failed.')
  assert.equal(state.runs[0].workflowRunId, 'workflow-run-failed')
  assert.equal(state.runs[0].status, 'failed')
  assert.equal(state.runs[0].error, 'Workflow node failed.')
})

test('disposing scheduled workflow polling interrupts the schedule run', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-workflow-dispose-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: { validateDirectory: async () => directory, prompt: async () => ({ text: 'unused' }) },
    workflows: {
      list: () => [{ id: 'workflow-1', name: 'Approval', status: 'published', inputs: [] }],
      run: async () => ({ id: 'workflow-run-1', status: 'running' }),
      getRun: () => ({ id: 'workflow-run-1', status: 'waiting_approval' }),
    },
    notifications: { notify: async () => {} },
  })
  await service.init()
  const task = await service.create({
    name: 'Approval workflow',
    targetType: 'workflow',
    workflowId: 'workflow-1',
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
  })
  await service.runNow(task.id)
  await service.dispose()

  const state = service.getState()
  assert.equal(state.tasks[0].lastStatus, 'interrupted')
  assert.match(state.tasks[0].lastError, /Pisper closed/)
  assert.equal(state.runs[0].workflowRunId, 'workflow-run-1')
  assert.equal(state.runs[0].status, 'interrupted')
})

test('scheduled workflow targets must exist and remain published', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-workflow-validation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workflows = [{ id: 'draft-1', name: 'Draft', status: 'draft' }]
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: { validateDirectory: async () => directory, prompt: async () => ({ text: 'unused' }) },
    workflows: {
      list: () => workflows,
      run: async () => null,
      getRun: () => null,
    },
    notifications: { notify: async () => {} },
  })
  await service.init()
  t.after(() => service.dispose())

  await assert.rejects(
    service.create({
      name: 'Missing workflow',
      targetType: 'workflow',
      workflowId: 'missing',
      frequency: 'daily',
      time: '09:00',
      timezone: 'UTC',
    }),
    { code: 'not_found', params: { subject: 'workflow' } },
  )
  await assert.rejects(
    service.create({
      name: 'Draft workflow',
      targetType: 'workflow',
      workflowId: 'draft-1',
      frequency: 'daily',
      time: '09:00',
      timezone: 'UTC',
    }),
    /only published workflows/,
  )
  workflows.push({
    id: 'published-1',
    name: 'Published',
    status: 'published',
    inputs: [{ name: 'branch', label: 'Branch', required: true, defaultValue: '' }],
  })
  await assert.rejects(
    service.create({
      name: 'Missing input',
      targetType: 'workflow',
      workflowId: 'published-1',
      workflowInputs: {},
      frequency: 'daily',
      time: '09:00',
      timezone: 'UTC',
    }),
    /Branch is required/,
  )
})

test('scheduled tasks normalize removed execution modes to full-access', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-execution-mode-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'schedules.json')
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 'legacy-task',
          name: '历史任务',
          prompt: 'test',
          frequency: 'daily',
          time: '09:00',
          timezone: 'UTC',
          executionMode: 'read-only',
        },
      ],
      runs: [],
    }),
  )
  const prompts = []
  const service = new ScheduleService({
    path,
    cwd: directory,
    tickMs: 60_000,
    agent: {
      validateDirectory: async () => directory,
      prompt: async (input) => {
        prompts.push(input)
        return { text: 'ok' }
      },
    },
    notifications: { notify: async () => {} },
  })
  await service.init()
  t.after(() => service.dispose())
  await service.runNow('legacy-task')
  await waitFor(() => service.executions.size === 0)
  assert.equal(service.getState().tasks[0].executionMode, 'full-access')
  assert.equal(prompts[0].executionMode, 'full-access')
  const persisted = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(persisted.tasks[0].executionMode, 'full-access')
})

test('failure-only tasks suppress success notifications and send failure templates', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedules-failure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const notifications = []
  let shouldFail = false
  const service = new ScheduleService({
    path: join(directory, 'schedules.json'),
    cwd: directory,
    tickMs: 60_000,
    agent: {
      validateDirectory: async () => directory,
      prompt: async () => {
        if (shouldFail) throw new Error('测试超时')
        return { text: 'ok' }
      },
    },
    notifications: {
      notify: async (...args) => {
        notifications.push(args)
      },
    },
  })
  await service.init()
  t.after(() => service.dispose())
  const task = await service.create({
    name: '失败通知',
    prompt: 'test',
    frequency: 'daily',
    time: '09:00',
    timezone: 'UTC',
    notifications: ['browser'],
    notifyOn: 'failure',
  })
  await service.runNow(task.id)
  await waitFor(() => service.getState().tasks[0].lastStatus === 'completed')
  assert.equal(notifications.length, 0)
  shouldFail = true
  await service.runNow(task.id)
  await waitFor(() => notifications.length === 1)
  await waitFor(() => service.executions.size === 0)
  assert.equal(notifications[0][0], 'schedule.failed')
  assert.equal(notifications[0][1].task.error, '测试超时')
})

// —— 一次性任务 ——

// 以 UTC 表示的“现在 + 偏移”日期与时间，用于构造将来 / 过去的一次性任务。
function utcParts(offsetMs) {
  const at = new Date(Date.now() + offsetMs)
  return {
    date: at.toISOString().slice(0, 10),
    time: at.toISOString().slice(11, 16),
  }
}

async function onceService(t, { stored, prompts = [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pisper-schedule-once-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'schedules.json')
  if (stored) await writeFile(path, JSON.stringify(stored))
  const service = new ScheduleService({
    path,
    cwd: directory,
    tickMs: 60_000,
    agent: {
      validateDirectory: async () => directory,
      prompt: async (input) => {
        prompts.push(input)
        return { text: 'done' }
      },
    },
    notifications: { notify: async () => {} },
  })
  await service.init()
  t.after(() => service.dispose())
  return { service, path, prompts }
}

test('one-time tasks resolve to a single instant in their timezone and then stop', () => {
  const task = { frequency: 'once', date: '2026-11-04', time: '09:30', timezone: 'Asia/Shanghai' }
  assert.equal(calculateNextRun(task, new Date('2026-11-03T00:00:00Z')), '2026-11-04T01:30:00.000Z')
  assert.equal(calculateNextRun(task, new Date('2026-11-04T01:30:00Z')), null)
  assert.equal(calculateNextRun({ ...task, date: '2026-02-30' }, new Date('2026-01-01')), null)
  assert.equal(calculateNextRun({ ...task, date: '' }, new Date('2026-01-01')), null)
})

test('one-time tasks need a future date', async (t) => {
  const { service } = await onceService(t)
  const base = { name: '一次', prompt: 'test', frequency: 'once', timezone: 'UTC' }
  await assert.rejects(service.create({ ...base, ...utcParts(-60 * 60_000) }), /time has passed/)
  await assert.rejects(service.create({ ...base, time: '09:00' }), /date is required/)
  const task = await service.create({ ...base, ...utcParts(2 * 60 * 60_000) })
  assert.equal(task.enabled, true)
  assert.ok(task.nextRunAt)
})

test('a one-time task runs once at its time and then disables itself', async (t) => {
  const { service, prompts } = await onceService(t)
  const task = await service.create({
    name: '提醒',
    prompt: 'remind me',
    frequency: 'once',
    timezone: 'UTC',
    ...utcParts(2 * 60 * 60_000),
  })
  // 手动立即运行不影响原计划。
  await service.runNow(task.id)
  await waitFor(() => service.executions.size === 0 && prompts.length === 1)
  assert.equal(service.getState().tasks[0].enabled, true)
  assert.equal(service.getState().tasks[0].nextRunAt, task.nextRunAt)
  // 到点：把下次运行拨到过去，再走一次调度。
  service.state.tasks[0].nextRunAt = new Date(Date.now() - 1000).toISOString()
  await service.tick()
  await waitFor(() => service.executions.size === 0 && prompts.length === 2)
  const after = service.getState().tasks[0]
  assert.equal(after.enabled, false)
  assert.equal(after.nextRunAt, null)
  assert.equal(after.lastStatus, 'completed')
  await service.tick()
  assert.equal(prompts.length, 2)
  // 停用后再启用时，时间已过会被拒绝。
  await assert.rejects(
    service.update(task.id, { enabled: true, ...utcParts(-60 * 60_000) }),
    /time has passed/,
  )
})

test('a one-time task missed while Pisper was off is marked missed and not run', async (t) => {
  const prompts = []
  const { service } = await onceService(t, {
    prompts,
    stored: {
      version: 1,
      tasks: [
        {
          id: 'missed',
          name: '错过的任务',
          prompt: 'publish',
          enabled: true,
          frequency: 'once',
          timezone: 'UTC',
          ...utcParts(-3 * 60 * 60_000),
        },
        {
          id: 'future',
          name: '将来的任务',
          prompt: 'later',
          enabled: true,
          frequency: 'once',
          timezone: 'UTC',
          ...utcParts(3 * 60 * 60_000),
        },
      ],
      runs: [],
    },
  })
  const [missed, future] = service.getState().tasks
  assert.equal(missed.enabled, false)
  assert.equal(missed.lastStatus, 'missed')
  assert.match(missed.lastError, /Pisper was not running/)
  assert.equal(future.enabled, true)
  assert.ok(future.nextRunAt)
  await service.tick()
  assert.equal(prompts.length, 0)
})

test('only the caller decides who created a task; edits keep it', async (t) => {
  const { service } = await onceService(t)
  const base = {
    name: '日报',
    prompt: 'report',
    frequency: 'daily',
    time: '18:00',
    timezone: 'UTC',
  }
  // 请求体里伪造的 createdBy 不生效。
  const byUser = await service.create({ ...base, createdBy: { kind: 'agent', sessionId: 'x' } })
  assert.deepEqual(byUser.createdBy, { kind: 'user' })
  const byAgent = await service.create(base, { createdBy: { kind: 'agent', sessionId: 's-1' } })
  assert.deepEqual(byAgent.createdBy, { kind: 'agent', sessionId: 's-1' })
  const edited = await service.update(byAgent.id, { name: '晚报', createdBy: { kind: 'user' } })
  assert.deepEqual(edited.createdBy, { kind: 'agent', sessionId: 's-1' })
})
