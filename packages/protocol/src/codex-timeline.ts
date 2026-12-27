/**
 * The PC keeps the order of a CodeX chat. A phone receives a part of it once, the snapshot, and then only
 * what has changed. Every change has a number, the revision: after a gap the phone names the last one it
 * has and receives the rest. The phone never joins its own copy with a history page.
 */
export const CODEX_TIMELINE_CAPABILITY = 'ofa.codex.timeline.v1'
/** Reads the records before a position, or lets the PC look again at what CodeX has stored. */
export const CODEX_TIMELINE_METHOD = 'dsh/timeline'

/** One history event. Its place in the turn gives it its number. */
export interface CodexTimelineRecord {
  type: 'event'
  event: { type: string; time: number; data: Record<string, unknown> }
  view?: unknown
}

export interface CodexTimelineTurn {
  turnId: string
  /** The place of the turn in the chat. */
  index: number
  /** How many records of the turn come before these and are not loaded. */
  from: number
  records: readonly CodexTimelineRecord[]
}

export interface CodexTimelineChange {
  turnId: string
  index: number
  /** The number of records in the turn after the change. */
  length: number
  /** The place of the first changed record in the turn. */
  at: number
  records?: readonly CodexTimelineRecord[]
  /** Instead of records: more text for the message at this place, whose text had `length` characters. */
  append?: { length: number; text: string }
}

export interface CodexTimelineUpdate {
  /** Changes when the order itself has changed, for example after a rollback or a restart of the PC program. */
  epoch: string
  /** The revision that is continued. Without it the update is a snapshot and replaces everything. */
  base?: number
  revision: number
  activeTurnId: string | null
  /** In a snapshot: whether the chat has more before it. */
  hasMore?: boolean
  changes: readonly CodexTimelineChange[]
  /** A large update arrives in several frames and counts only as a whole. */
  part?: { index: number; count: number }
}

export interface CodexTimelinePage {
  epoch: string
  revision: number
  hasMore: boolean
  turns: readonly CodexTimelineTurn[]
}

/** What the phone has: the last revision and its first loaded record. */
export interface CodexTimelineCursor {
  epoch: string
  revision: number
  turnId: string
  at: number
}

export interface CodexTimelineView {
  epoch: string
  revision: number
  activeTurnId: string | null
  hasMore: boolean
  /** Without gaps, oldest first. Only the first turn can have records that are not loaded. */
  turns: readonly CodexTimelineTurn[]
  /** The last revision that changed something before the loaded part. A page read earlier is out of date. */
  olderRevision: number
}

export function codexTimelineCursor(view: CodexTimelineView): CodexTimelineCursor | undefined {
  const first = view.turns[0]
  return first && { epoch: view.epoch, revision: view.revision, turnId: first.turnId, at: first.from }
}

/** Joins the frames of a large update. Returns it with the last frame, and forgets one that was interrupted. */
export function createCodexTimelineJoiner(): (update: CodexTimelineUpdate) => CodexTimelineUpdate | undefined {
  let parts: CodexTimelineUpdate[] = []
  return update => {
    if (update.part === undefined) { parts = []; return update }
    if (update.part.index === 0) parts = []
    const first = parts[0] ?? update
    if (update.part.index !== parts.length || first.revision !== update.revision || first.epoch !== update.epoch) { parts = []; return undefined }
    parts.push(update)
    if (parts.length < update.part.count) return undefined
    const { part: _part, ...complete } = { ...update, changes: parts.flatMap(({ changes }) => changes) }
    parts = []
    return complete
  }
}

/** The view after a complete update. Undefined if the update does not continue it: then a new snapshot is needed. */
export function applyCodexTimelineUpdate(view: CodexTimelineView | undefined, update: CodexTimelineUpdate): CodexTimelineView | undefined {
  const { epoch, base, revision, activeTurnId } = update
  const start = base === undefined ? { hasMore: update.hasMore === true, turns: [], olderRevision: 0 }
    : view?.epoch === epoch && view.revision === base ? view : undefined
  if (start === undefined) return undefined
  const turns = [...start.turns]
  let olderRevision = start.olderRevision
  for (const change of update.changes) {
    const place = turns.length === 0 ? 0 : change.index - turns[0]!.index
    if (place < 0) { olderRevision = revision; continue }
    if (place > turns.length) return undefined
    const turn = turns[place] ?? { turnId: change.turnId, index: change.index, from: change.at, records: [] }
    if (turn.turnId !== change.turnId || turn.index !== change.index) return undefined
    const records = changedRecords(turn, change)
    if (records === undefined) return undefined
    if (change.at < turn.from) olderRevision = revision
    turns[place] = { ...turn, records }
  }
  // A record can span several changes, so the length counts only at the end.
  for (const { index, length } of update.changes) {
    const turn = turns[index - (turns[0]?.index ?? 0)]
    if (turn !== undefined && turn.index === index && turn.from + turn.records.length !== length) return undefined
  }
  return { epoch, revision, activeTurnId, hasMore: start.hasMore, turns, olderRevision }
}

function changedRecords(turn: CodexTimelineTurn, change: CodexTimelineChange): readonly CodexTimelineRecord[] | undefined {
  const kept = turn.records.slice(0, Math.max(0, change.length - turn.from))
  const at = change.at - turn.from
  if (change.append !== undefined) {
    if (at < 0) return kept
    const record = kept[at] && withMoreText(kept[at], change.append)
    return record && [...kept.slice(0, at), record, ...kept.slice(at + 1)]
  }
  // What lies before the loaded part is read with its page.
  const records = (change.records ?? []).slice(Math.max(0, -at))
  const first = Math.max(0, at)
  if (first > kept.length) return undefined
  return [...kept.slice(0, first), ...records, ...kept.slice(first + records.length)]
}

function withMoreText(record: CodexTimelineRecord, { length, text }: { length: number; text: string }): CodexTimelineRecord | undefined {
  const message = record.event.data.message as { content?: Array<{ text?: unknown }> } | undefined
  const [block, ...rest] = message?.content ?? []
  if (typeof block?.text !== 'string' || block.text.length !== length) return undefined
  const content = [{ ...block, text: block.text + text }, ...rest]
  return { ...record, event: { ...record.event, data: { ...record.event.data, message: { ...message, content } } } }
}

/** The view with a page before it. Undefined if they do not belong together any more: then the page is read again. */
export function prependCodexTimelinePage(view: CodexTimelineView, page: CodexTimelinePage): CodexTimelineView | undefined {
  if (page.epoch !== view.epoch || page.revision < view.olderRevision) return undefined
  const [first, ...later] = view.turns
  const last = page.turns.at(-1)
  if (first === undefined || last === undefined) return page.turns.length === 0 ? { ...view, hasMore: page.hasMore } : undefined
  if (last.index === first.index) {
    if (last.turnId !== first.turnId || last.from + last.records.length !== first.from) return undefined
    const joined = { ...first, from: last.from, records: [...last.records, ...first.records] }
    return { ...view, hasMore: page.hasMore, turns: [...page.turns.slice(0, -1), joined, ...later] }
  }
  return last.index === first.index - 1 && first.from === 0
    ? { ...view, hasMore: page.hasMore, turns: [...page.turns, ...view.turns] } : undefined
}
