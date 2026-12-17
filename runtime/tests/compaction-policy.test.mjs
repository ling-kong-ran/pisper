import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMPACTION_SUMMARY_RESERVE_TOKENS,
  DEFAULT_COMPACTION_THRESHOLD_PERCENT,
  MIN_COMPACTION_THRESHOLD_TOKENS,
  compactionTriggerTokens,
  createCompactionSettingsManager,
  dedupeKeptReads,
  effectiveCompactionSettings,
  foldAgedToolResults,
  installTurnBoundaryCompaction,
  normalizeCompactionThreshold,
  normalizeCompactionThresholdPercent,
  pisperCompactionExtension,
  projectContextMessages,
} from '../runtime/compaction-policy.mjs'
import {
  compactionThresholdClamped,
  compactionTriggerTokens as displayedTriggerTokens,
} from '../../src/features/chat/compaction-threshold.ts'

test('context windows use the configured percentage with a 90% default', () => {
  const base = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }
  assert.equal(DEFAULT_COMPACTION_THRESHOLD_PERCENT, 90)
  assert.deepEqual(effectiveCompactionSettings(base, 272_000), {
    ...base,
    reserveTokens: 27_200,
  })
  assert.equal(effectiveCompactionSettings(base, 128_000).reserveTokens, 12_800)
  assert.equal(effectiveCompactionSettings(base, 64_000).reserveTokens, 6_400)
  assert.equal(effectiveCompactionSettings(base, 1_000_000).reserveTokens, 100_000)
  assert.equal(effectiveCompactionSettings(base, 200_000, 75).reserveTokens, 50_000)
  assert.equal(effectiveCompactionSettings({ ...base, enabled: false }, 272_000).enabled, false)
  assert.equal(normalizeCompactionThresholdPercent(9), 10)
  assert.equal(normalizeCompactionThresholdPercent(49), 49)
  assert.equal(normalizeCompactionThresholdPercent(96), 95)
  assert.equal(normalizeCompactionThresholdPercent('invalid'), 90)
})

test('absolute token thresholds trigger at that count and clamp to the summary reserve', () => {
  const base = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }
  const tokens = { mode: 'tokens', percent: 90, tokens: 250_000 }
  // 窗口够大时按 250k 触发，不再按 90% 折算。
  assert.equal(compactionTriggerTokens(tokens, 1_000_000), 250_000)
  assert.equal(effectiveCompactionSettings(base, 1_000_000, tokens).reserveTokens, 750_000)
  assert.equal(compactionTriggerTokens(tokens, 272_000), 250_000)
  const custom = { ...tokens, tokens: 123_456 }
  assert.equal(compactionTriggerTokens(custom, 272_000), 123_456)
  assert.equal(compactionTriggerTokens(custom, 128_000), 111_616)
  // 窗口装不下 250k 加摘要预留时，收紧到「窗口 − 预留」，避免永远不触发或挤掉摘要。
  const smallWindow = 128_000
  const clamped = smallWindow - COMPACTION_SUMMARY_RESERVE_TOKENS
  assert.equal(compactionTriggerTokens(tokens, smallWindow), clamped)
  assert.equal(
    effectiveCompactionSettings(base, smallWindow, tokens).reserveTokens,
    COMPACTION_SUMMARY_RESERVE_TOKENS,
  )
  assert.equal(
    normalizeCompactionThreshold({ mode: 'tokens', tokens: 1_000 }).tokens,
    MIN_COMPACTION_THRESHOLD_TOKENS,
  )
  assert.equal(
    compactionTriggerTokens({ mode: 'tokens', tokens: 1_000 }, 1_000_000),
    MIN_COMPACTION_THRESHOLD_TOKENS,
  )
  // 只有旧的百分比数字时，触发线仍是窗口 × 百分比。
  assert.equal(normalizeCompactionThreshold(72).mode, 'percent')
  assert.equal(normalizeCompactionThreshold(72).percent, 72)
  assert.equal(compactionTriggerTokens(72, 200_000), 144_000)
  assert.equal(effectiveCompactionSettings(base, 200_000, 72).reserveTokens, 56_000)
  assert.equal(
    effectiveCompactionSettings(base, 200_000, { mode: 'percent', percent: 75, tokens: 250_000 })
      .reserveTokens,
    50_000,
  )
  for (const contextWindow of [128_000, 272_000, 1_000_000]) {
    const trigger = displayedTriggerTokens({
      mode: 'tokens',
      percent: 90,
      tokens: 250_000,
      contextWindow,
      summaryReserveTokens: COMPACTION_SUMMARY_RESERVE_TOKENS,
    })
    assert.equal(trigger, compactionTriggerTokens(tokens, contextWindow))
    assert.equal(
      compactionThresholdClamped({
        mode: 'tokens',
        tokens: 250_000,
        contextWindow,
        summaryReserveTokens: COMPACTION_SUMMARY_RESERVE_TOKENS,
      }),
      250_000 > contextWindow - COMPACTION_SUMMARY_RESERVE_TOKENS,
    )
  }
})

test('session settings manager exposes the adaptive threshold and preserves method bindings', () => {
  const manager = {
    marker: 'base',
    getCompactionSettings() {
      assert.equal(this, manager)
      return { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }
    },
    getMarker() {
      return this.marker
    },
  }
  let threshold = 80
  const wrapped = createCompactionSettingsManager(
    manager,
    () => 200_000,
    () => threshold,
  )
  assert.equal(wrapped.getCompactionSettings().reserveTokens, 40_000)
  threshold = 75
  assert.equal(wrapped.getCompactionSettings().reserveTokens, 50_000)
  assert.equal(wrapped.getMarker(), 'base')
})

test('retained context adapts to smaller windows and lower thresholds without enlarging a user limit', () => {
  const base = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }
  for (const [window, threshold] of [
    [8_192, 80],
    [16_000, 80],
    [32_000, 50],
    [128_000, 10],
  ]) {
    const settings = effectiveCompactionSettings(base, window, threshold)
    const trigger = window - settings.reserveTokens
    assert.ok(settings.keepRecentTokens <= trigger / 2)
    assert.ok(settings.keepRecentTokens > 0)
  }
  assert.equal(
    effectiveCompactionSettings({ ...base, keepRecentTokens: 100 }, 16_000).keepRecentTokens,
    100,
  )
  assert.equal(effectiveCompactionSettings(base, 0).keepRecentTokens, 20_000)
  assert.equal(base.keepRecentTokens, 20_000)
  let window = 128_000
  let threshold = 80
  const wrapped = createCompactionSettingsManager(
    { getCompactionSettings: () => base },
    () => window,
    () => threshold,
  )
  assert.equal(wrapped.getCompactionSettings().keepRecentTokens, 20_000)
  window = 16_000
  const smallWindow = wrapped.getCompactionSettings().keepRecentTokens
  assert.ok(smallWindow < 20_000)
  threshold = 10
  assert.ok(wrapped.getCompactionSettings().keepRecentTokens < smallWindow)
})

test('summary output and the kept tail leave room below the next compaction trigger', async () => {
  let handler
  let preparation
  pisperCompactionExtension(
    {
      on: (_event, callback) => {
        handler = callback
      },
    },
    {
      compactSession: async (value) => {
        preparation = value
        return { summary: 'summary' }
      },
    },
  )
  for (const [contextWindow, threshold] of [
    [8_192, 80],
    [32_000, 50],
    [128_000, 10],
    [128_000, 80],
  ]) {
    const settings = effectiveCompactionSettings({}, contextWindow, threshold)
    const event = { preparation: { settings }, signal: new AbortController().signal }
    await handler(event, {
      model: { contextWindow },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test' }) },
    })
    const worstCaseSummary =
      Math.floor(preparation.settings.reserveTokens * 0.8) +
      Math.floor(preparation.settings.reserveTokens * 0.5)
    assert.ok(worstCaseSummary + settings.keepRecentTokens < contextWindow - settings.reserveTokens)
    assert.equal(event.preparation.settings, settings)
    assert.ok(preparation.settings.reserveTokens <= COMPACTION_SUMMARY_RESERVE_TOKENS)
  }
})

test('tool turns compact before the next provider request and resume with rebuilt context', async () => {
  const originalContext = { systemPrompt: 'current', messages: ['before'], tools: ['read'] }
  const refreshedContext = { ...originalContext, systemPrompt: 'refreshed' }
  const compactedMessages = ['summary', 'recent-tool-result']
  const calls = []
  let leaf = 'tool-result'
  const session = {
    agent: {
      prepareNextTurnWithContext: async (turn, signal) => {
        calls.push(['previous', turn.message.model, signal.aborted])
        return { context: refreshedContext, model: 'refreshed-model' }
      },
    },
    sessionManager: {
      getLeafId: () => leaf,
      buildSessionContext: () => ({ messages: compactedMessages }),
    },
    async _checkCompaction(message) {
      calls.push(['compact', message.model])
      leaf = 'compaction'
      return false
    },
  }

  installTurnBoundaryCompaction(session)
  installTurnBoundaryCompaction(session)
  const result = await session.agent.prepareNextTurnWithContext(
    {
      message: { model: 'test-model' },
      toolResults: [{ role: 'toolResult' }],
      context: originalContext,
    },
    new AbortController().signal,
  )

  assert.deepEqual(calls, [
    ['previous', 'test-model', false],
    ['compact', 'test-model'],
  ])
  assert.deepEqual(result, {
    context: { ...refreshedContext, messages: compactedMessages },
    model: 'refreshed-model',
  })
})

test('turn boundary compaction leaves ordinary assistant turns unchanged', async () => {
  let checks = 0
  const session = {
    agent: {},
    sessionManager: {
      getLeafId: () => 'assistant',
      buildSessionContext: () => {
        throw new Error('context should not be rebuilt')
      },
    },
    async _checkCompaction() {
      checks += 1
      return false
    },
  }
  installTurnBoundaryCompaction(session)

  assert.equal(
    await session.agent.prepareNextTurnWithContext(
      { message: { model: 'test-model' }, toolResults: [], context: { messages: [] } },
      new AbortController().signal,
    ),
    undefined,
  )
  assert.equal(checks, 0)
})

test('Pisper compaction uses no reasoning and keeps the summary output budget bounded', async () => {
  let handler
  pisperCompactionExtension(
    {
      on(type, callback) {
        if (type === 'session_before_compact') handler = callback
      },
    },
    {
      compactSession: async (...args) => {
        const [
          preparation,
          model,
          apiKey,
          headers,
          instructions,
          signal,
          thinkingLevel,
          streamFn,
          env,
        ] = args
        assert.equal(preparation.settings.reserveTokens, COMPACTION_SUMMARY_RESERVE_TOKENS)
        assert.equal(model.id, 'reasoning-model')
        assert.equal(model.maxTokens, Math.floor(COMPACTION_SUMMARY_RESERVE_TOKENS * 0.8))
        assert.equal(apiKey, 'secret')
        assert.deepEqual(headers, { 'x-test': 'yes' })
        assert.equal(instructions, 'Preserve decisions')
        assert.equal(signal.aborted, false)
        assert.equal(thinkingLevel, 'off')
        assert.equal(streamFn, undefined)
        assert.deepEqual(env, { TEST_ENV: '1' })
        return {
          summary: 'compact',
          firstKeptEntryId: 'entry-2',
          tokensBefore: 210_000,
          details: {},
        }
      },
    },
  )

  const result = await handler(
    {
      preparation: {
        settings: { enabled: true, reserveTokens: 27_200, keepRecentTokens: 20_000 },
        firstKeptEntryId: 'entry-2',
        tokensBefore: 210_000,
      },
      customInstructions: 'Preserve decisions',
      signal: new AbortController().signal,
    },
    {
      model: { provider: 'openai', id: 'reasoning-model' },
      modelRegistry: {
        async getApiKeyAndHeaders() {
          return {
            ok: true,
            apiKey: 'secret',
            headers: { 'x-test': 'yes' },
            env: { TEST_ENV: '1' },
          }
        },
      },
    },
  )

  assert.equal(result.compaction.summary, 'compact')
})

test('Pisper compaction falls back to the SDK when extension auth is unavailable', async () => {
  let handler
  pisperCompactionExtension({
    on(type, callback) {
      if (type === 'session_before_compact') handler = callback
    },
  })
  const result = await handler(
    { preparation: { settings: {} } },
    {
      model: { provider: 'missing', id: 'model' },
      modelRegistry: {
        async getApiKeyAndHeaders() {
          return { ok: false, error: 'missing' }
        },
      },
    },
  )
  assert.equal(result, undefined)
})

// ---- 压缩保留段的读取去重 ----
const COMPACTED_AT = 10_000

function readCall(id, args, timestamp) {
  return {
    role: 'assistant',
    timestamp,
    content: [{ type: 'toolCall', id, name: 'read', arguments: args }],
  }
}

function readResult(id, text, timestamp, extra = {}) {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'read',
    isError: false,
    timestamp,
    content: [{ type: 'text', text }],
    ...extra,
  }
}

function summary() {
  return { role: 'compactionSummary', summary: 'earlier work', timestamp: COMPACTED_AT }
}

function keptConversation() {
  return [
    { role: 'user', content: 'old request', timestamp: 1_000 },
    summary(),
    readCall('a', { path: 'src/app.ts' }, 2_000),
    readResult('a', 'v1 of app', 2_001),
    readCall('b', { path: './src/app.ts' }, 3_000),
    readResult('b', 'v2 of app', 3_001),
  ]
}

test('kept reads superseded by a later full read become a placeholder', () => {
  const messages = keptConversation()
  const result = dedupeKeptReads(messages, { cwd: '/repo' })
  assert.notEqual(result, messages)
  assert.match(result[3].content[0].text, /^\[Earlier read of src\/app\.ts omitted/)
  assert.equal(result[5].content[0].text, 'v2 of app')
  // 不改原数组（会话文件里的消息保持原样）。
  assert.equal(messages[3].content[0].text, 'v1 of app')
  // 两次投影完全相同，前缀稳定。
  assert.deepEqual(dedupeKeptReads(keptConversation(), { cwd: '/repo' }), result)
})

test('messages after the compaction are never rewritten', () => {
  const messages = [
    summary(),
    readCall('a', { path: 'src/app.ts' }, 2_000),
    readResult('a', 'kept read', 2_001),
    { role: 'user', content: 'next', timestamp: COMPACTED_AT + 1 },
    readCall('b', { path: 'src/app.ts' }, COMPACTED_AT + 2),
    readResult('b', 'new read', COMPACTED_AT + 3),
    readCall('c', { path: 'src/app.ts' }, COMPACTED_AT + 4),
    readResult('c', 'newer read', COMPACTED_AT + 5),
  ]
  assert.equal(dedupeKeptReads(messages, { cwd: '/repo' }), messages)
})

test('partial or truncated later reads do not replace earlier ones', () => {
  const ranged = [
    summary(),
    readCall('a', { path: 'big.ts', offset: 1, limit: 100 }, 2_000),
    readResult('a', 'lines 1-100', 2_001),
    readCall('b', { path: 'big.ts', offset: 101, limit: 100 }, 3_000),
    readResult('b', 'lines 101-200', 3_001),
  ]
  assert.equal(dedupeKeptReads(ranged), ranged)

  const truncated = [
    summary(),
    readCall('a', { path: 'big.ts', offset: 3000 }, 2_000),
    readResult('a', 'tail of file', 2_001),
    readCall('b', { path: 'big.ts' }, 3_000),
    readResult('b', 'head\n\n[Showing lines 1-2000 of 4000. Use offset=2001 to continue.]', 3_001),
  ]
  assert.equal(dedupeKeptReads(truncated), truncated)

  const sameRange = [
    summary(),
    readCall('a', { path: 'big.ts', offset: 50, limit: 20 }, 2_000),
    readResult('a', 'old 50-69', 2_001),
    readCall('b', { path: 'big.ts', offset: 50, limit: 20 }, 3_000),
    readResult('b', 'new 50-69', 3_001),
  ]
  assert.match(dedupeKeptReads(sameRange)[2].content[0].text, /^\[Earlier read of big\.ts/)
})

test('failed reads, images and other files are left alone', () => {
  const messages = [
    summary(),
    readCall('a', { path: 'a.ts' }, 2_000),
    readResult('a', 'a.ts content', 2_001),
    readCall('b', { path: 'b.ts' }, 3_000),
    readResult('b', 'b.ts content', 3_001),
    readCall('c', { path: 'a.ts' }, 4_000),
    readResult('c', 'ENOENT', 4_001, { isError: true }),
    readCall('d', { path: 'shot.png' }, 5_000),
    {
      ...readResult('d', '', 5_001),
      content: [{ type: 'image', data: 'x', mimeType: 'image/png' }],
    },
    readCall('e', { path: 'shot.png' }, 6_000),
    {
      ...readResult('e', '', 6_001),
      content: [{ type: 'image', data: 'y', mimeType: 'image/png' }],
    },
  ]
  assert.equal(dedupeKeptReads(messages), messages)
})

test('conversations without a compaction pass through unchanged', () => {
  const messages = keptConversation().filter((message) => message.role !== 'compactionSummary')
  assert.equal(dedupeKeptReads(messages, { cwd: '/repo' }), messages)
})

test('the compaction extension projects deduped reads through the context hook', async () => {
  const handlers = new Map()
  pisperCompactionExtension({ on: (name, handler) => handlers.set(name, handler) })
  const contextHandler = handlers.get('context')
  assert.equal(typeof contextHandler, 'function')
  const deduped = await contextHandler({ messages: keptConversation() }, { cwd: '/repo' })
  assert.match(deduped.messages[3].content[0].text, /^\[Earlier read/)
  const untouched = await contextHandler(
    { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
    { cwd: '/repo' },
  )
  assert.equal(untouched, undefined)
})

test('aged tool results fold only inside the compacted segment so the live cache prefix never breaks', () => {
  const big = (tag) => `${tag} header\n${'x'.repeat(2400)}`
  const buildChain = (count, baseTimestamp = 100) => {
    const list = []
    for (let i = 1; i <= count; i += 1) {
      const id = `c${baseTimestamp}_${i}`
      const toolName = i === 1 ? 'bash' : i === 2 ? 'read' : 'grep'
      const args =
        i === 1
          ? { command: 'npm test' }
          : i === 2
            ? { path: 'src/app.ts' }
            : { pattern: `p${i}`, path: 'src' }
      list.push({
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: toolName, arguments: args }],
        timestamp: baseTimestamp + i * 100,
      })
      const text =
        i === 1
          ? `${big('bash')}\n[Full output saved as o1: search it with saved_output]`
          : i === 3
            ? 'short result'
            : big(`res-${i}`)
      list.push({
        role: 'toolResult',
        toolCallId: id,
        toolName,
        content: [{ type: 'text', text }],
        isError: false,
        timestamp: baseTimestamp + i * 100 + 1,
      })
    }
    return list
  }

  // 未压缩会话里无论累积多少工具结果，活跃前缀一字节不改，避免打碎 LLM Prompt Cache。
  const activeOnly = [{ role: 'user', content: 'work', timestamp: 1 }, ...buildChain(16)]
  assert.equal(foldAgedToolResults(activeOnly), activeOnly)

  // 压缩保留段内除最后 2 条外的大块工具结果被折叠；之后新增的活跃消息一律不动，前缀持续冻结。
  const compacted = [
    { role: 'compactionSummary', summary: 's', timestamp: 5_000 },
    ...buildChain(5, 100),
  ]
  const projected = projectContextMessages(compacted, { cwd: '/repo' })
  const withMoreActive = [
    ...compacted,
    { role: 'user', content: 'next', timestamp: 6_000 },
    ...buildChain(8, 7_000),
  ]
  const projectedLater = projectContextMessages(withMoreActive, { cwd: '/repo' })
  assert.deepEqual(projectedLater.slice(0, projected.length), projected)

  const resultsOf = (msgs) =>
    msgs.filter((m) => m.role === 'toolResult').map((m) => m.content[0].text)
  const keptResults = resultsOf(projected)
  assert.match(keptResults[0], /^\[Earlier bash output folded .*saved as o1:/)
  assert.match(keptResults[1], /^\[Earlier read of src\/app\.ts folded/)
  assert.equal(keptResults[2], 'short result', 'short results stay untouched')
  // 压缩保留段的最后 2 条完整保留。
  assert.match(keptResults[3], /^res-4 header/)
  assert.match(keptResults[4], /^res-5 header/)
  // 压缩之后新增的 8 条活跃工具结果全部原样保留，不改写前缀。
  const activeTail = resultsOf(projectedLater).slice(5)
  assert.equal(activeTail.length, 8)
  assert.match(activeTail[0], /^bash header/)
  assert.match(activeTail[1], /^res-2 header/)
})
