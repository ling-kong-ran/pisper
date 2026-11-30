import { lazyStream } from '@earendil-works/pi-ai'
import { waitWithSignal } from '../services/wait-with-signal.mjs'

// 每次模型调用独立计时，连接、等首帧和后续静默都受限，工具执行与持续产出的长回答不占用这段时间。
export function streamWithProgressDeadline(model, start, parentSignal, requestTimeoutMs) {
  const idleMs = requestTimeoutMs > 0 ? Math.min(requestTimeoutMs, 180_000) : 180_000
  async function* events() {
    const deadline = new AbortController()
    const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal
    const timer = setTimeout(
      () => deadline.abort(new Error('Provider response timed out waiting for progress.')),
      idleMs,
    )
    let iterator
    try {
      signal.throwIfAborted()
      iterator = start(signal)[Symbol.asyncIterator]()
      while (true) {
        const next = await waitWithSignal(iterator.next(), signal)
        if (next.done) throw new Error('Provider response ended without a terminal event.')
        timer.refresh()
        yield next.value
        if (next.value.type === 'done' || next.value.type === 'error') return
      }
    } finally {
      clearTimeout(timer)
      // 失联的适配器可能仍卡在 next；不能等它收尾才把超时交给引擎。
      void iterator?.return?.().catch(() => {})
    }
  }
  return lazyStream(model, async () => events(), undefined, parentSignal)
}
