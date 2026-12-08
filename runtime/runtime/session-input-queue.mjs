import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { pisperError } from '../../shared/errors.mjs'

const inputContext = new AsyncLocalStorage()
const inputMetadata = new WeakMap()
const observedAgents = new WeakSet()
const queueSnapshots = new WeakMap()
let lastRevision = Date.now()

function messageText(message) {
  if (message?.role !== 'user') return ''
  if (typeof message.content === 'string') return message.content
  return (message.content || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

// Pi 目前没有单条撤回 API。私有队列访问集中在此处，并由真实 SDK 合同测试约束；
// 必须检查执行队列，不能把已经出队、尚未广播 message_start 的输入误判为可撤回。
function engineQueues(session) {
  const steering = session?.agent?.steeringQueue
  const followUp = session?.agent?.followUpQueue
  if (!Array.isArray(steering?.messages) || !Array.isArray(followUp?.messages)) return null
  return [
    { behavior: 'steer', queue: steering, display: session.getSteeringMessages?.() },
    { behavior: 'followUp', queue: followUp, display: session.getFollowUpMessages?.() },
  ]
}

function metadataFor(message) {
  let metadata = inputMetadata.get(message)
  if (!metadata) {
    metadata = { id: randomUUID() }
    inputMetadata.set(message, metadata)
  }
  return metadata
}

function observeQueuedInputs(session) {
  const agent = session.agent
  if (!agent || observedAgents.has(agent)) return
  for (const behavior of ['steer', 'followUp']) {
    const enqueue = agent[behavior]
    if (typeof enqueue !== 'function') continue
    agent[behavior] = function (message) {
      const context = inputContext.getStore()
      if (context?.session === session && context.behavior === behavior && !context.inputId) {
        const metadata = metadataFor(message)
        metadata.original = context.original
        context.inputId = metadata.id
      }
      return enqueue.call(this, message)
    }
  }
  observedAgents.add(agent)
}

// 使用异步调用上下文关联原始附件，避免并发入队或扩展转换文本时串到另一条消息。
export async function captureQueuedSessionInput(session, behavior, original, prompt) {
  observeQueuedInputs(session)
  const context = { session, behavior, original, inputId: null }
  await inputContext.run(context, prompt)
  return context.inputId
}

export function sessionInputQueueSnapshot(session) {
  if (!session) return { inputs: [], queueRevision: lastRevision }
  const queues = engineQueues(session)
  const inputs = queues
    ? queues.flatMap(({ behavior, queue }) =>
        queue.messages
          .filter((message) => message.role === 'user')
          .map((message) => ({
            id: metadataFor(message).id,
            behavior,
            text: messageText(message),
          })),
      )
    : [
        ...(session.getSteeringMessages?.() || []).map((text) => ({ behavior: 'steer', text })),
        ...(session.getFollowUpMessages?.() || []).map((text) => ({ behavior: 'followUp', text })),
      ]
  const signature = JSON.stringify(inputs)
  let snapshot = queueSnapshots.get(session)
  if (!snapshot || snapshot.signature !== signature) {
    lastRevision = Math.max(lastRevision + 1, Date.now())
    snapshot = { signature, inputs, queueRevision: lastRevision }
    queueSnapshots.set(session, snapshot)
  }
  return { inputs: snapshot.inputs, queueRevision: snapshot.queueRevision }
}

export function sessionInputQueueRevision(session) {
  return sessionInputQueueSnapshot(session).queueRevision
}

export function releaseConsumedSessionInput(message) {
  const metadata = inputMetadata.get(message)
  // 消费后无需再恢复上传附件，避免历史消息对象长期保留原始文档数据。
  if (metadata) delete metadata.original
}

// 在 Pi 的两条队列里找到一条待发送输入及其展示记账位置（展示队列按文本匹配消费，见 withdraw）。
function locateQueuedSessionInput(session, inputId, unsupported) {
  const queues = engineQueues(session)
  if (!queues || typeof session._emitQueueUpdate !== 'function')
    throw pisperError('unsupported', 'message', unsupported)
  for (const { behavior, queue, display } of queues) {
    const index = queue.messages.findIndex((message) => inputMetadata.get(message)?.id === inputId)
    if (index < 0) continue
    const message = queue.messages[index]
    const text = messageText(message)
    const currentDisplay =
      behavior === 'steer' ? session.getSteeringMessages() : session.getFollowUpMessages()
    if (!Array.isArray(display) || display !== currentDisplay)
      throw pisperError('failed', 'message', 'queue state is incompatible; nothing changed')
    // 展示队列可能还包含已出队的同文输入；从尾部按剩余同文条数定位，保留其消费记账。
    let laterMatches = queue.messages
      .slice(index + 1)
      .filter((item) => messageText(item) === text).length
    let displayIndex = display.length - 1
    while (displayIndex >= 0) {
      if (display[displayIndex] === text && laterMatches-- === 0) break
      displayIndex -= 1
    }
    if (displayIndex < 0)
      throw pisperError('failed', 'message', 'queue state is inconsistent; nothing changed')
    return { queues, behavior, queue, display, index, displayIndex, message, text }
  }
  return null
}

export function takeQueuedSessionInput(session, inputId) {
  const found = locateQueuedSessionInput(
    session,
    inputId,
    'this engine cannot withdraw single queued messages',
  )
  if (!found) return null
  const { queue, display, index, displayIndex, message, text } = found
  const metadata = inputMetadata.get(message)
  queue.messages.splice(index, 1)
  display.splice(displayIndex, 1)
  session._emitQueueUpdate()
  return {
    input: metadata.original || { text, attachments: [] },
    restore() {
      // 保留原消息对象、输入 ID、附件和顺序，调用方仅在引擎接收之前恢复。
      queue.messages.splice(index, 0, message)
      display.splice(displayIndex, 0, text)
      session._emitQueueUpdate()
    },
  }
}

export function withdrawQueuedSessionInput(session, inputId) {
  return takeQueuedSessionInput(session, inputId)?.input ?? null
}

// 立即发送（排队列表里的一条）：挪到 steering 队列最前面，下一步第一个送达；调用方随后打断当前这一步。
// Pi 的 steering 默认一次只送一条（one-at-a-time），所以必须排到队首，不能只改行为标记。
export function promoteQueuedSessionInput(session, inputId) {
  const found = locateQueuedSessionInput(
    session,
    inputId,
    'this engine cannot send queued messages now',
  )
  if (!found) return false
  const { queues, behavior, queue, display, index, displayIndex, message, text } = found
  if (behavior === 'steer' && index === 0) return true
  const steering = queues.find((item) => item.behavior === 'steer')
  queue.messages.splice(index, 1)
  display.splice(displayIndex, 1)
  steering.queue.messages.unshift(message)
  steering.display.unshift(text)
  session._emitQueueUpdate()
  return true
}
