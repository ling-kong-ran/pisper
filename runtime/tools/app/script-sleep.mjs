// sleep：给 codemode 脚本补上等待能力（沙箱里没有任何计时设施）。
// 只有脚本调得到：exposure 为 codemode，不声明给模型，也不进 discover_tools；说明随 codemode 小节给出。
// 等待发生在宿主这边，脚本的 timeout_ms 照常走表，超时、中止时信号会取消它。
import { Type } from 'typebox'
import { defineTool } from '../../runtime/pi-coding-agent.mjs'
import { SCRIPT_SLEEP } from '../../prompts/tools/script-sleep.mjs'

export const SCRIPT_SLEEP_TOOL_NAME = 'sleep'

export const SCRIPT_SLEEP_LIMITS = Object.freeze({
  callMs: 15_000,
  // 所有会话共用 2 个 codemode worker，睡着的脚本一直占着一个，别的脚本最多排队 60 秒就失败：
  // 只限单次挡不住循环等待，总量也要限，而且要明显短于那 60 秒。
  scriptMs: 30_000,
})

// 只需要记住还在跑的脚本，留一点余量即可。
const TRACKED_SCRIPTS = 32

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      reject(new Error(SCRIPT_SLEEP.aborted))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
  })
}

export function createScriptSleepTool({ limits = SCRIPT_SLEEP_LIMITS } = {}) {
  // 脚本（发起它的 codemode 调用 id）→ 已经用掉的等待时间。
  const used = new Map()
  return defineTool({
    name: SCRIPT_SLEEP_TOOL_NAME,
    label: 'Sleep',
    exposure: 'codemode',
    description: SCRIPT_SLEEP.description(limits),
    parameters: Type.Object({
      ms: Type.Integer({
        minimum: 0,
        maximum: limits.callMs,
        description: SCRIPT_SLEEP.params.ms,
      }),
    }),
    async execute(toolCallId, { ms }, signal) {
      // 嵌套调用的 id 是 <脚本的调用 id>/<序号>。
      const script = String(toolCallId || '').replace(/\/\d+$/, '')
      const remainingMs = limits.scriptMs - (used.get(script) || 0)
      if (ms > remainingMs)
        throw new Error(SCRIPT_SLEEP.exhausted({ remainingMs, scriptMs: limits.scriptMs }))
      // 先记账再等：并行的几次等待也算在同一份总量里。
      const total = (used.get(script) || 0) + ms
      used.delete(script)
      used.set(script, total)
      while (used.size > TRACKED_SCRIPTS) used.delete(used.keys().next().value)
      await wait(ms, signal)
      return { content: [{ type: 'text', text: SCRIPT_SLEEP.done(ms) }], details: { ms } }
    },
  })
}
