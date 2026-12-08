// 自动压缩触发线的展示折算，与 runtime/runtime/compaction-policy.mjs 的
// compactionTriggerTokens 同一条规则：绝对值不超过「窗口 − 摘要预留」，否则按窗口下调。

export type CompactionThresholdMode = 'percent' | 'tokens'

export type CompactionPreference = {
  mode: CompactionThresholdMode
  percent: number
  tokens: number
  thresholdPercent: number
  minPercent: number
  maxPercent: number
  minTokens: number
  maxTokens: number
  summaryReserveTokens: number
}

export type CompactionPreferenceInput = {
  mode?: CompactionThresholdMode
  percent?: number
  tokens?: number
  thresholdPercent?: number
}

export function compactionTriggerTokens({
  mode,
  percent,
  tokens,
  contextWindow,
  summaryReserveTokens,
}: {
  mode: CompactionThresholdMode
  percent: number
  tokens: number
  contextWindow: number
  summaryReserveTokens: number
}) {
  const windowTokens = Math.floor(Number(contextWindow) || 0)
  if (windowTokens <= 0) return 0
  if (mode === 'tokens') {
    const cap = Math.max(1, windowTokens - Math.floor(Number(summaryReserveTokens) || 0))
    return Math.min(Math.max(0, Math.floor(Number(tokens) || 0)), cap)
  }
  return Math.floor((windowTokens * Math.floor(Number(percent) || 0)) / 100)
}

export function compactionThresholdClamped({
  mode,
  tokens,
  contextWindow,
  summaryReserveTokens,
}: {
  mode: CompactionThresholdMode
  tokens: number
  contextWindow: number
  summaryReserveTokens: number
}) {
  const windowTokens = Math.floor(Number(contextWindow) || 0)
  if (mode !== 'tokens' || windowTokens <= 0) return false
  const cap = Math.max(1, windowTokens - Math.floor(Number(summaryReserveTokens) || 0))
  return Math.floor(Number(tokens) || 0) > cap
}
