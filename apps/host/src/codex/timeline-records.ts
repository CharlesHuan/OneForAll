import { createHash } from 'node:crypto'
import type { CodexTimelineRecord } from '@dsh-remote/protocol'
import { atOnce, type Steps } from '../event-loop.js'
import { askedIn, repliesIn } from './asked-questions.js'
import { shortenTexts } from './frame-size.js'
import { CONTENT_DETAIL_PREFIX, TOOL_DETAIL_BYTES, toolResultPreview } from './history-preview.js'
import { OPEN, OUTPUT, TASK_LIST, type LiveItem } from './live-turn.js'
import { turnEndReason } from './turn-end-reason.js'
import { codexTurnItems, itemEvents, type ProjectedNativeEvent } from './virtual-history.js'
import { array, isRecord, normalizeTime, record, string, type JsonRecord } from './virtual-values.js'

/** Above this size a record is shortened and says where its complete form can be read. */
const MAX_RECORD = 256 * 1024
/** The phone shows no more of one tool text. */
const MAX_TOOL_TEXT = 64_000

export interface TimelineTurn {
  id: string
  turn: JsonRecord
  items: readonly LiveItem[]
  running: boolean
}

export interface TimelineRecordContext {
  threadId: string
  /** For turns without a time of their own. */
  createdAt: number
  /** The numbers phones have given to the messages of this turn, in their order. Answers to questions have none. */
  promptIds: readonly (string | undefined)[]
  keep: (id: string, value: unknown, size: number) => void
  /** Records of items that have not changed stay the same objects. */
  cache?: TimelineRecordCache
}

export type TimelineRecordCache = WeakMap<JsonRecord, { promptId: string | undefined; records: CodexTimelineRecord[] }>

/** The history events of one turn. Their ids contain the turn, because CodeX numbers items again after a rollback. */
export const timelineRecords = (source: TimelineTurn, context: TimelineRecordContext): CodexTimelineRecord[] => atOnce(timelineRecordSteps(source, context))

/** The same, one item after the other: a turn can have thousands, and outputs of many megabytes. */
export function* timelineRecordSteps(source: TimelineTurn, context: TimelineRecordContext): Steps<CodexTimelineRecord[]> {
  const { id: turnId, turn } = source
  const startedAt = normalizeTime(turn.createdAt) || normalizeTime(turn.startedAt) || context.createdAt
  const event = (type: string, time: number, data: JsonRecord, view?: unknown): CodexTimelineRecord =>
    ({ type: 'event', event: { type, time, data }, ...(view === undefined ? {} : { view }) })
  let message = 0
  const recordsOf = ({ item, images, opener }: ReturnType<typeof codexTurnItems>[number]): CodexTimelineRecord[] => {
    const replies = repliesIn(item)
    const promptId = item.type === 'userMessage' && replies === undefined ? context.promptIds[message++] : undefined
    const known = images.length === 0 && !Reflect.get(item, OPEN) ? context.cache?.get(item) : undefined
    if (known !== undefined && known.promptId === promptId) return known.records
    const open = Reflect.get(item, OPEN) === true
    const time = normalizeTime(item.startedAtMs) || normalizeTime(item.createdAt) || startedAt
    const records = (item.type === TASK_LIST ? taskListEvents(item) : itemEvents(item, 0, 1, promptId, undefined, `codex:${context.threadId}`, images)).flatMap(projected => {
      if (open && projected.type === 'tool/result') return []
      const data = scopedData(record(projected.data), turnId)
      if (projected.type === 'user/message') Object.assign(data, { codexTurnId: turnId, codexTurnOpener: opener, ...(replies === undefined ? {} : { replies }) })
      if (projected.type === 'assistant/message') {
        const asked = askedIn(item)
        Object.assign(data, { codexTurnId: turnId, ...(open && source.running ? { streaming: true } : {}), ...(asked === undefined ? {} : { asked }) })
      }
      if (projected.type === 'tool/result' && Number.isInteger(item.exitCode)) data.exitCode = item.exitCode
      return [bounded(event(projected.type, time, data, viewWithOutput(projected, item)), context)]
    })
    if (images.length === 0 && !open) context.cache?.set(item, { promptId, records })
    return records
  }
  const records: CodexTimelineRecord[] = []
  for (const entry of codexTurnItems(source.items)) {
    records.push(...recordsOf(entry))
    yield
  }
  const identity = { turn: turnId, nativeTurnId: turnId }
  return [
    event('turn/start', startedAt, identity),
    ...records,
    ...(source.running ? [] : [event('turn/end', normalizeTime(turn.completedAt) || normalizeTime(turn.updatedAt) || startedAt, { ...identity, reason: turnEndReason(turn) })]),
  ]
}

/**
 * What a turn says, record by record, without ids and times, because CodeX numbers items again when it reads
 * them from the disk. Everything but the messages is a step.
 */
export function saidIn(records: readonly CodexTimelineRecord[]): Array<{ text: string; step: boolean }> {
  return records.flatMap(({ event: { type, data }, view }) => {
    const message = record(data.message)
    const callId = string(data.callId) ?? string(record(message.source).callId)
    // CodeX stores neither the task list nor the questions that stop it.
    if (type.startsWith('turn/') || callId?.endsWith(`:${TASK_LIST}`) || record(data.asked).blocking === true) return []
    const content = array(message.content ?? data.content).map(block => ({ ...record(block), toolCallId: undefined }))
    const rest = string(record(data.complete ?? data.remoteDetail).detailId) ?? ''
    if (type === 'user/message') return [{ text: JSON.stringify([type, content, rest]), step: false }]
    if (type === 'tool/call') return [{ text: JSON.stringify([type, data.name, data.arguments]), step: true }]
    if (type === 'tool/result') return [{ text: JSON.stringify([type, content, view, data.exitCode, rest]), step: true }]
    // This can still grow, so it has no end mark. Pictures of tools are shown with the last answer.
    const { type: kind, text } = record(content[0])
    return [{ text: `${String(kind)}:${String(text)}${rest}`, step: kind !== 'text' }]
  })
}

function taskListEvents(item: JsonRecord): ProjectedNativeEvent[] {
  const callId = string(item.id)!
  const content = [{ type: 'text', text: item.text }]
  return [
    { type: 'tool/call', data: { callId, name: 'codex.plan', arguments: '' }, view: { for: 'call', view: { card: 'generic', title: 'CodeX plan' } } },
    { type: 'tool/result', data: { message: { content: [{ type: 'tool-result', toolCallId: callId, content }], source: { kind: 'tool', callId } } }, view: { for: 'result', view: { card: 'generic', content } } },
  ]
}

function scopedData(data: JsonRecord, turnId: string): JsonRecord {
  const scoped = (value: unknown) => typeof value === 'string' ? { id: `${turnId}:${value}` } : {}
  const { step: _step, ...rest } = data
  const message = isRecord(data.message) ? data.message : undefined
  const source = record(message?.source)
  return {
    ...rest,
    ...scoped(data.id),
    ...(data.turn === undefined && data.callId === undefined && message === undefined ? {} : { turn: turnId }),
    ...(typeof data.callId === 'string' ? { callId: `${turnId}:${data.callId}` } : {}),
    ...(message === undefined ? {} : { message: {
      ...message,
      ...scoped(message.id),
      ...(source.kind === 'tool' ? {
        source: { ...source, callId: `${turnId}:${String(source.callId)}` },
        content: array(message.content).map(block => ({ ...record(block), toolCallId: `${turnId}:${String(source.callId)}` })),
      } : {}),
    } }),
  }
}

/** While a tool runs, its latest output is shown with the call. */
function viewWithOutput(projected: ProjectedNativeEvent, item: JsonRecord): unknown {
  const output = projected.type === 'tool/call' ? Reflect.get(item, OUTPUT) as string | undefined : undefined
  if (output === undefined || projected.view === undefined) return projected.view
  const { view } = projected.view
  return { ...projected.view, view: view.card === 'terminal' ? { ...view, output } : { ...view, content: [{ type: 'text', text: output }] } }
}

function bounded(value: CodexTimelineRecord, { threadId, keep }: TimelineRecordContext): CodexTimelineRecord {
  const size = JSON.stringify(value).length
  const { type, data } = value.event
  if (type === 'tool/result' && size >= TOOL_DETAIL_BYTES) {
    const detailId = keepDetail(value, size, keep)
    const preview = toolResultPreview(value, { threadId, detailId }) as unknown as CodexTimelineRecord
    return data.exitCode === undefined ? preview : withData(preview, { exitCode: data.exitCode })
  }
  if (size <= MAX_RECORD) return value
  if (type === 'tool/call') return shortenTexts(value, MAX_TOOL_TEXT) as CodexTimelineRecord
  let shortened = value
  // A message can consist of many texts, each below the limit.
  for (let limit = MAX_RECORD; limit >= 1024 && JSON.stringify(shortened).length > 2 * MAX_RECORD; limit /= 4) shortened = shortenTexts(value, limit) as CodexTimelineRecord
  if (shortened === value) return value
  return data.streaming === true ? shortened : withData(shortened, { complete: { threadId, detailId: keepDetail(value, size, keep) } })
}

const withData = (value: CodexTimelineRecord, more: JsonRecord): CodexTimelineRecord =>
  ({ ...value, event: { ...value.event, data: { ...value.event.data, ...more } } })

/** The id depends on the content only: CodeX gives an item another id when it is read from the disk. */
function keepDetail(value: CodexTimelineRecord, size: number, keep: TimelineRecordContext['keep']): string {
  const { data } = value.event
  const message = record(data.message)
  const content = array(message.content ?? data.content).map(block => ({ ...record(block), toolCallId: undefined }))
  const detailId = CONTENT_DETAIL_PREFIX + createHash('sha256').update(JSON.stringify([value.event.type, content, value.view])).digest('base64url')
  keep(detailId, value, size)
  return detailId
}
