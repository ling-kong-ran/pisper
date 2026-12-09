// bot_schedule 与 bot_ask 的纯逻辑：把“给自己定时”的输入换成定时任务的字段（只能发给 Bot 自己），
// 把问题卡片的回答写成说回对话的一句话。
import { pisperError } from '../../../shared/errors.mjs'

const DEFAULT_TIMEZONE = 'Asia/Hong_Kong'

function localTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIMEZONE
  } catch {
    return DEFAULT_TIMEZONE
  }
}

// 某一刻在某时区的日期与时刻（YYYY-MM-DD、HH:MM）。
export function zonedDateTime(at, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(at))
      .map((part) => [part.type, part.value]),
  )
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  }
}

/**
 * @param {{ bot: { id: string, name: string }, input: Record<string, any>, now?: number, timezone?: string }} options
 */
export function botScheduleInput({ bot, input, now = Date.now(), timezone = localTimezone() }) {
  const message = String(input?.message || '').trim()
  if (!message)
    throw pisperError('invalid', 'schedule', 'message: say what to tell you when the time comes')
  const base = {
    targetType: 'bot',
    botId: bot.id,
    botMessage: message.slice(0, 4_000),
    name: `${bot.name}: ${message.slice(0, 40)}`,
    enabled: true,
    timezone,
  }
  if (input?.repeat === 'daily' || input?.repeat === 'weekly') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.time || '')))
      throw pisperError('invalid', 'schedule', 'a repeating schedule needs time (HH:MM)')
    return {
      ...base,
      frequency: input.repeat,
      time: input.time,
      ...(input.repeat === 'weekly' ? { dayOfWeek: Number(input.weekday ?? 1) } : {}),
    }
  }
  // 一次性：多少分钟后（向上取整到下一分钟），或者某天某时。
  if (Number.isInteger(input?.inMinutes) && input.inMinutes > 0) {
    const at = Math.ceil((now + input.inMinutes * 60_000) / 60_000) * 60_000
    return { ...base, frequency: 'once', ...zonedDateTime(at, timezone) }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(input?.date || '')) && input?.time)
    return { ...base, frequency: 'once', date: input.date, time: input.time }
  throw pisperError('invalid', 'schedule', 'say when: inMinutes, date + time, or repeat + time')
}

// 问题卡片的回答说回对话的那句话在 runtime/prompts/bots.mjs，这里按原名转出。
export { botAnswerText } from '../../prompts/bots.mjs'

// 局部更新保留消息、目标、时区、群和创建者。
export function botSchedulePatch(task, input, now = Date.now()) {
  const invalid = (detail) => {
    throw pisperError('invalid', 'schedule', detail)
  }
  if (input.action === 'resume') return { enabled: true }
  if (input.action === 'pause') {
    if (input.pauseDays == null) return { enabled: false, pausedUntil: null }
    if (
      task.frequency === 'once' ||
      !Number.isInteger(input.pauseDays) ||
      input.pauseDays < 1 ||
      input.pauseDays > 365
    )
      invalid('pauseDays requires a recurring task and 1 to 365 days')
    return { enabled: false, pausedUntil: new Date(now + input.pauseDays * 86400000).toISOString() }
  }
  if (
    input.action !== 'update' ||
    input.inMinutes != null ||
    input.repeat != null ||
    input.message != null ||
    input.pauseDays != null
  )
    invalid('update accepts time, date or weekday only')
  const patch = {}
  if (input.time != null) {
    if (
      task.frequency === 'interval' ||
      typeof input.time !== 'string' ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)
    )
      invalid('time requires a clock-based schedule and HH:MM')
    patch.time = input.time
  }
  if (input.date != null) {
    if (
      task.frequency !== 'once' ||
      typeof input.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.date) ||
      !Number.isFinite(Date.parse(input.date)) ||
      new Date(input.date).toISOString().slice(0, 10) !== input.date
    )
      invalid('date requires a one-time task and a valid YYYY-MM-DD date')
    patch.date = input.date
  }
  if (input.weekday != null) {
    if (
      task.frequency !== 'weekly' ||
      !Number.isInteger(input.weekday) ||
      input.weekday < 0 ||
      input.weekday > 6
    )
      invalid('weekday requires a weekly task and 0 to 6')
    patch.dayOfWeek = input.weekday
  }
  if (!Object.keys(patch).length) invalid('provide time, date or weekday')
  return patch
}

export function botScheduleSummary(task) {
  return {
    id: task.id,
    name: task.name,
    message: task.botMessage,
    enabled: task.enabled,
    frequency: task.frequency,
    timezone: task.timezone,
    nextRunAt: task.nextRunAt ?? null,
    pausedUntil: task.pausedUntil ?? null,
    ...(task.frequency === 'interval'
      ? { intervalValue: task.intervalValue, intervalUnit: task.intervalUnit }
      : { time: task.time }),
    ...(task.frequency === 'once' && { date: task.date }),
    ...(task.frequency === 'weekly' && { weekday: task.dayOfWeek }),
    ...(task.frequency === 'monthly' && { dayOfMonth: task.dayOfMonth }),
  }
}
