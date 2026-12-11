import { pisperError } from '../../shared/errors.mjs'

// 强制中断会话的宽限期：正常停止信号超时后仍不退出时，直接 dispose 会话。
const ABORT_FORCE_TIMEOUT_MS = 10_000
// 中止护栏：运行或压缩未在 abortForceTimeoutMs 内响应停止时强制销毁会话，避免卡在“已请求停止却仍运行”。
// 平时不占定时器：abortSession 写入 abortedAt 后经 value.armAbortGuard 通知，这时才按截止时间挂一个定时器。
export async function runPromptWithAbortGuard(value, run) {
  const timeoutMs = Number(value?.abortForceTimeoutMs) || ABORT_FORCE_TIMEOUT_MS
  let timer = null
  let forceSettle = () => {}
  const forced = new Promise((_resolve, reject) => {
    forceSettle = reject
  })
  const arm = () => {
    const abortedAt = value?.abortedAt
    if (timer || !abortedAt) return
    timer = setTimeout(
      () => {
        const session = value?.session
        if (session && typeof session.dispose === 'function') {
          try {
            session.dispose()
          } catch {}
          value.forceDisposed = true
        }
        forceSettle(
          pisperError('timeout', 'agent', 'did not stop in time; the run was force-stopped'),
        )
      },
      Math.max(0, abortedAt + timeoutMs - Date.now()),
    )
  }
  if (value) value.armAbortGuard = arm
  // 运行开始前就已请求停止（极少见）：立即按原截止时间计时。
  arm()
  try {
    return await Promise.race([Promise.resolve().then(run), forced])
  } finally {
    clearTimeout(timer)
    if (value?.armAbortGuard === arm) delete value.armAbortGuard
  }
}
