// sleep：只给 codemode 脚本用的等待工具的说明与报错。

export const SCRIPT_SLEEP = Object.freeze({
  /** @param {{ callMs: number, scriptMs: number }} limits */
  description: ({ callMs, scriptMs }) =>
    `Wait inside a script, for example between two checks of a result that is not ready. At most ${callMs} ms per call and ${scriptMs} ms per script in total; for longer waits, return and check again in a later script.`,
  params: { ms: 'Milliseconds to wait' },
  /** @param {number} ms */
  done: (ms) => `Waited ${ms} ms.`,
  /** @param {{ remainingMs: number, scriptMs: number }} limits */
  exhausted: ({ remainingMs, scriptMs }) =>
    `A script can sleep ${scriptMs} ms in total and this one has ${remainingMs} ms left. Return what you have and check again in a later script.`,
  aborted: 'The script stopped while it was waiting.',
})
