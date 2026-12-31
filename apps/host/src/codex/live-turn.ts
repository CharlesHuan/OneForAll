import { isToolItemType, itemText } from './virtual-history.js'
import { array, integer, isRecord, record, string, type JsonRecord } from './virtual-values.js'

/** CodeX still works on this item. Symbols are never sent. */
export const OPEN = Symbol('open')
/** What a running tool has reported so far. */
export const OUTPUT = Symbol('output')
/** Read from the disk while the turn was running. Nothing has been reported about it since. */
export const STORED = Symbol('stored')
/** The task list of a turn. CodeX reports it only live. */
export const TASK_LIST = 'turnPlan'

const MAX_OUTPUT = 4096

export interface LiveItem extends JsonRecord {
  [OPEN]?: true
  [OUTPUT]?: string
  [STORED]?: true
}

/** A turn in the form in which CodeX stores it, rebuilt from its live notifications. */
export interface LiveTurn {
  id: string
  /** The turn without its items. */
  turn: JsonRecord
  items: readonly LiveItem[]
  running: boolean
  /** Its start was reported after it had been read from the disk. */
  begun?: true
  /** Only if it was read from the disk: the stored ids of items by the ids under which CodeX reports them. */
  storedIds?: ReadonlyMap<string, string>
}

/** A turn that was already running when it was read. What CodeX reports from then on is added to it. */
export function storedLiveTurn(id: string, turn: JsonRecord, items: readonly JsonRecord[]): LiveTurn {
  return {
    id, turn, running: true, storedIds: new Map(),
    items: items.map(item => ({ ...item, [STORED]: true, ...(item.status === 'inProgress' ? { [OPEN]: true } : {}) })),
  }
}

/** Applies one notification. The turn stays the same object if nothing visible has changed. */
export function reduceLiveTurn(before: LiveTurn, method: string, reported: JsonRecord, receivedAt: number): LiveTurn {
  const { live, params } = withStoredId(before, method, reported)
  switch (method) {
    case 'turn/started':
    case 'turn/completed': {
      const running = method === 'turn/started'
      const { items, ...turn } = record(params.turn)
      const time = running ? 'startedAt' : 'completedAt'
      // CodeX repeats the items of a finished turn, or leaves them out. A stored turn is read again instead.
      const reported = array(items).filter(isRecord)
      const repeated = live.storedIds !== undefined ? live.items
        : running ? reported.reduce((next, item) => withItem(next, item, true, receivedAt), live.items)
          : completedItems(live.items, reported, receivedAt)
      return {
        ...live, running, ...(running ? { begun: true } : {}),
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

/**
 * CodeX numbers items again when it reads them from the disk. So the first notification about a stored item has
 * an id that is unknown here, and is recognized by its content: it continues the last item of its kind.
 */
function withStoredId(live: LiveTurn, method: string, params: JsonRecord): { live: LiveTurn; params: JsonRecord } {
  const item = isRecord(params.item) ? params.item : undefined
  const id = item?.id ?? params.itemId
  if (live.storedIds === undefined || typeof id !== 'string') return { live, params }
  const withId = (storedId: string) => item === undefined ? { ...params, itemId: storedId } : { ...params, item: { ...item, id: storedId } }
  const known = live.storedIds.get(id)
  if (known !== undefined) return { live, params: withId(known) }
  const last = live.items.findLast(other => other.type === method.split('/')[1])
  const stored = live.items.find(other => other.id === id)
    ?? (item === undefined ? last && !isToolItemType(string(last.type)) ? last : undefined
      : live.items.findLast(other => other[STORED] && other.type === item.type && continues(other, item, method === 'item/started', live.begun === true)))
  if (!stored?.[STORED]) return { live, params }
  const { [STORED]: _stored, ...rest } = stored
  const next: LiveItem = { ...rest, ...item, id: stored.id, [OPEN]: true }
  return {
    live: {
      ...live,
      items: live.items.map(other => other === stored ? next : other),
      storedIds: new Map(live.storedIds).set(id, String(stored.id)),
    },
    params: withId(String(stored.id)),
  }
}

/** Whether an item that is reported now is this stored one. A message with the same text can be another one. */
function continues(stored: LiveItem, item: JsonRecord, started: boolean, begun: boolean): boolean {
  const text = itemText(item) ?? ''
  if (stored.type === 'userMessage') return begun && text === itemText(stored)
  if (isToolItemType(string(stored.type))) return (!started || stored[OPEN] === true) && callOf(stored) === callOf(item)
  return (!started || text !== '') && text.startsWith(itemText(stored) ?? '')
}

const callOf = ({ command, server, tool, arguments: values, query, path }: JsonRecord): string => JSON.stringify([command, server, tool, values, query, path])

/**
 * A turn can close with items we did not get live. Follow the order Codex
 * reports, keeping live-only entries (e.g. a plan) beside their last known
 * neighbour. Matching by id keeps repeated messages with identical text.
 */
function completedItems(live: readonly LiveItem[], reported: JsonRecord[], receivedAt: number): readonly LiveItem[] {
  if (!reported.length) return live
  const final = new Map(reported.map(item => [item.id, item]))
  const extra = new Map<unknown, LiveItem[]>()
  const rows: LiveItem[] = []
  let tail = rows
  for (const previous of live) {
    const item = final.get(previous.id)
    if (!item) { tail.push(previous); continue }
    final.set(previous.id, { ...item, createdAt: item.createdAt ?? previous.createdAt })
    tail = []
    extra.set(previous.id, tail)
  }
  for (const item of final.values()) {
    rows.push({ ...item, createdAt: item.createdAt ?? receivedAt })
    for (const previous of extra.get(item.id) ?? []) rows.push(previous)
  }
  return rows
}

/** Replaces the item with this id at its place, or adds it. Every item keeps the time at which it began. */
export function withItem(items: readonly LiveItem[], incoming: JsonRecord, open: boolean, startedAt: number): LiveItem[] {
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
