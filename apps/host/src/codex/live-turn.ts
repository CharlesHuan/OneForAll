import { array, integer, isRecord, record, string, type JsonRecord } from './virtual-values.js'

/** CodeX still works on this item. Symbols are never sent. */
export const OPEN = Symbol('open')
/** What a running tool has reported so far. */
export const OUTPUT = Symbol('output')
/** The task list of a turn. CodeX reports it only live. */
export const TASK_LIST = 'turnPlan'

const MAX_OUTPUT = 4096

export interface LiveItem extends JsonRecord {
  [OPEN]?: true
  [OUTPUT]?: string
}

/** A turn in the form in which CodeX stores it, rebuilt from its live notifications. */
export interface LiveTurn {
  id: string
  /** The turn without its items. */
  turn: JsonRecord
  items: readonly LiveItem[]
  running: boolean
}

/** Applies one notification. The turn stays the same object if nothing visible has changed. */
export function reduceLiveTurn(live: LiveTurn, method: string, params: JsonRecord, receivedAt: number): LiveTurn {
  switch (method) {
    case 'turn/started':
    case 'turn/completed': {
      const running = method === 'turn/started'
      const { items, ...turn } = record(params.turn)
      const time = running ? 'startedAt' : 'completedAt'
      // CodeX repeats the items of a finished turn, or leaves them out.
      const repeated = array(items).filter(isRecord).reduce((next, item) => withItem(next, item, running, receivedAt), live.items)
      return {
        ...live, running,
        turn: { ...live.turn, ...turn, [time]: turn[time] ?? receivedAt },
        items: repeated,
      }
    }
    case 'item/started':
    case 'item/completed': {
      if (!isRecord(params.item)) return live
      return { ...live, items: withItem(live.items, params.item, method === 'item/started', integer(params.startedAtMs) ?? receivedAt) }
    }
    case 'item/agentMessage/delta': return grown(live, params, 'agentMessage', receivedAt, (item, delta) => ({ text: (string(item.text) ?? '') + delta }))
    case 'item/plan/delta': return grown(live, params, 'plan', receivedAt, (item, delta) => ({ text: (string(item.text) ?? '') + delta }))
    case 'item/reasoning/summaryTextDelta': return grown(live, params, 'reasoning', receivedAt, (item, delta) => ({ summary: withPart(item.summary, params.summaryIndex, delta) }))
    case 'item/reasoning/textDelta': return grown(live, params, 'reasoning', receivedAt, (item, delta) => ({ content: withPart(item.content, params.contentIndex, delta) }))
    case 'item/commandExecution/outputDelta': return grown(live, params, 'commandExecution', receivedAt, withOutput)
    case 'item/fileChange/outputDelta': return grown(live, params, 'fileChange', receivedAt, withOutput)
    case 'item/mcpToolCall/progress': return grown(live, { ...params, delta: params.message }, 'mcpToolCall', receivedAt, (item, delta) => withOutput(item, `${delta}\n`))
    case 'item/fileChange/patchUpdated':
      return Array.isArray(params.changes) ? grown(live, { ...params, delta: '' }, 'fileChange', receivedAt, () => ({ changes: params.changes })) : live
    case 'turn/plan/updated': {
      const text = array(params.plan).flatMap(value => {
        const { step, status } = record(value)
        return typeof step === 'string' ? [`${status === 'completed' ? '[x]' : status === 'inProgress' ? '[~]' : '[ ]'} ${step}`] : []
      }).join('\n')
      return text === '' ? live : { ...live, items: withItem(live.items, { id: TASK_LIST, type: TASK_LIST, text }, false, receivedAt) }
    }
    default: return live
  }
}

/** Replaces the item with this id at its place, or adds it. Every item keeps the time at which it began. */
function withItem(items: readonly LiveItem[], incoming: JsonRecord, open: boolean, startedAt: number): LiveItem[] {
  const index = items.findIndex(item => item.id === incoming.id)
  const known = items[index]
  const item: LiveItem = { ...incoming, createdAt: incoming.createdAt ?? known?.createdAt ?? startedAt }
  if (known === undefined) return [...items, open ? { ...item, [OPEN]: true } : item]
  // CodeX reports unfinished items again after a thread was resumed. What has already arrived stays.
  return items.map((value, place) => place !== index ? value : !open ? item : known[OPEN] ? { ...item, ...known } : known)
}

function grown(live: LiveTurn, params: JsonRecord, type: string, receivedAt: number, grow: (item: LiveItem, delta: string) => LiveItem): LiveTurn {
  const { itemId, delta } = params
  if (typeof itemId !== 'string' || typeof delta !== 'string') return live
  const known = live.items.some(item => item.id === itemId)
  // A text can begin without a notification of its own, a tool cannot.
  if (!known && !['agentMessage', 'reasoning', 'plan'].includes(type)) return live
  const items = known ? live.items : withItem(live.items, { id: itemId, type }, true, receivedAt)
  // A late notification must not reopen what is complete.
  return { ...live, items: items.map(item => item.id === itemId && item[OPEN] ? { ...item, ...grow(item, delta) } : item) }
}

function withPart(value: unknown, index: unknown, delta: string): string[] {
  const parts = array(value).map(part => string(part) ?? '')
  const place = Math.min(integer(index) ?? 0, 256)
  while (parts.length <= place) parts.push('')
  parts[place] += delta
  return parts
}

function withOutput(item: LiveItem, delta: string): LiveItem {
  return { [OUTPUT]: ((item[OUTPUT] ?? '') + delta).slice(-MAX_OUTPUT) }
}
