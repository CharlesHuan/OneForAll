import { codexTestExitCode } from '@dsh-remote/client-core'
import {
  applyCodexTimelineUpdate,
  CODEX_INTERACTIONS_CAPABILITY,
  CODEX_TIMELINE_CAPABILITY,
  codexTimelineCursor,
  createCodexTimelineJoiner,
  prependCodexTimelinePage,
  type CodexAskedQuestions,
  type CodexTimelineCursor,
  type CodexTimelinePage,
  type CodexTimelineRecord,
  type CodexTimelineTurn,
  type CodexTimelineUpdate,
  type CodexTimelineView,
} from '@dsh-remote/protocol'
import type { PendingPrompt } from '../lib/pending-prompts'
import { capText } from '../services/browse-memory'
import type { ChatItem, ChatMessage, HistoryEntry, QuestionActivity } from '../types'
import { foldHistory, settleTurnItems } from './event-reducer'
import { isSettledEphemeralInteraction, reuseUnchangedChatItems } from './message-helpers'
import { record, stringValue } from './session-state'

/** Every record has a number: its turn, and its place in the turn. */
const TURN_SEQ = 1_000_000

/** The row of the PC after which a row of this phone stands. `first` is the one after which it was added. */
interface Anchor { row: string; turn: string | undefined; index: number | undefined; first?: string | undefined }

export interface CodexChatStep {
  /** Turns that have ended according to this update. */
  ended: string[]
  /** The end of the turn that this phone took for the running one. */
  over?: { id: string; status: 'completed' | 'failed' }
}

export const supportsCodexTimeline = (connection: { capabilities?(): readonly string[] }): boolean =>
  connection.capabilities?.().includes(CODEX_TIMELINE_CAPABILITY) === true

/** The Host passes on everything that CodeX asks, and takes the answers. */
export const supportsCodexInteractions = (connection: { capabilities?(): readonly string[] }): boolean =>
  connection.capabilities?.().includes(CODEX_INTERACTIONS_CAPABILITY) === true

/**
 * One CodeX chat in the order of the PC. The phone adds only what the PC cannot know: prompts that are on their
 * way or have failed, and confirmations that CodeX waits for.
 */
export class CodexChat {
  private view?: CodexTimelineView
  private join = createCodexTimelineJoiner()
  /** The chat was opened, and its rows have not been shown since then. */
  private opened: 'no' | 'asked' | 'answered' = 'no'
  private readonly anchors = new Map<string, Anchor | undefined>()
  /** Pictures that were sent from this phone, by their place on the PC. They need not be loaded again. */
  private readonly pictures = new Map<string, string>()

  constructor(readonly sessionId: string) {}

  get loaded(): boolean { return this.view !== undefined }

  get activeTurnId(): string | undefined { return this.view?.activeTurnId ?? undefined }

  /** Where a new stream continues. Without a loaded part it begins with the latest one. */
  open(): CodexTimelineCursor | Record<string, never> {
    this.join = createCodexTimelineJoiner()
    this.opened = 'asked'
    return (this.view && codexTimelineCursor(this.view)) ?? {}
  }

  /** Applies an update. Undefined if it does not continue what is loaded: then the chat has to be opened again. */
  receive(params: unknown, runningTurnId: string | undefined): CodexChatStep | undefined {
    const before = this.view
    let changed: ReadonlySet<string>
    try {
      const update = this.join(params as CodexTimelineUpdate)
      if (update === undefined) return { ended: [] }
      changed = new Set(update.changes.map(({ turnId }) => turnId))
      this.view = applyCodexTimelineUpdate(before, update)
    } catch {
      this.view = undefined
    }
    if (this.view === undefined) return undefined
    if (this.opened === 'asked') this.opened = 'answered'
    const ends = this.view.turns.flatMap(turn => {
      const end = endOf(turn)
      return end === undefined ? [] : [{ id: turn.turnId, status: record(end.data.reason).kind === 'error' ? 'failed' as const : 'completed' as const }]
    })
    const over = runningTurnId === undefined || runningTurnId === this.view.activeTurnId ? undefined
      : ends.find(({ id }) => id === runningTurnId)
        // It was taken back altogether. A turn that was never seen has only just begun.
        ?? (runningTurnId === before?.activeTurnId ? { id: runningTurnId, status: 'completed' as const } : undefined)
    return { ended: ends.flatMap(({ id }) => changed.has(id) ? [id] : []), ...(over === undefined ? {} : { over }) }
  }

  /** The position before the loaded part, for reading the page that ends there. */
  before(): Pick<CodexTimelineCursor, 'epoch' | 'turnId' | 'at'> | undefined {
    const cursor = this.view && codexTimelineCursor(this.view)
    return cursor && { epoch: cursor.epoch, turnId: cursor.turnId, at: cursor.at }
  }

  /** False if the chat has changed there since the page was read. */
  prepend(page: CodexTimelinePage): boolean {
    const view = this.view && prependCodexTimelinePage(this.view, page)
    if (view !== undefined) this.view = view
    return view !== undefined
  }

  /** Whether everything up to this state of the PC has arrived. */
  isAt(state: { epoch?: unknown; revision?: unknown }): boolean {
    return this.view?.epoch === state.epoch && this.view!.revision >= Number(state.revision)
  }

  /** Puts the complete form of a shortened message in its place. */
  complete(detailId: string, whole: CodexTimelineRecord): void {
    if (this.view === undefined) return
    const isIt = ({ event }: CodexTimelineRecord) => record(event.data.complete).detailId === detailId
    const turns = this.view.turns.map(turn => !turn.records.some(isIt) ? turn : { ...turn, records: turn.records.map(old => {
      if (!isIt(old)) return old
      const { complete: _complete, ...data } = old.event.data
      // The same words can stand in several messages, so only the content is taken.
      const { message, content } = whole.event.data
      return { ...old, event: { ...old.event, data: data.message === undefined ? { ...data, content }
        : { ...data, message: { ...record(data.message), content: record(message).content } } } }
    }) })
    this.view = { ...this.view, turns }
  }

  page(): { historyHasMore: boolean; oldestLoadedSeq: number | undefined } {
    const first = this.view?.turns[0]
    return { historyHasMore: this.view?.hasMore ?? false, oldestLoadedSeq: first && first.index * TURN_SEQ + first.from }
  }

  /** The beginning of the first prompt, as a name for a new chat. */
  preview(): string | undefined {
    const first = this.view?.hasMore === false ? this.stored().find(isPrompt) : undefined
    return first?.text.replace(/\s+/gu, ' ').trim().slice(0, 160) || undefined
  }

  /** The numbers of all prompts that the PC has. */
  promptIds(): ReadonlySet<string> {
    return new Set(this.stored().flatMap(row => isPrompt(row) && row.requestRpcId !== undefined ? [row.requestRpcId] : []))
  }

  /** The rows to show. Of the rows shown before, only those of this phone are kept. `pending` has the prompts without an answer. */
  rows(shown: ChatItem[], pending: readonly PendingPrompt[] = []): ChatItem[] {
    if (this.view === undefined) return shown
    const stored = this.stored()
    const same = samePrompts(shown, stored, this.view.turns)
    const own = this.ownRows(shown, pending)
    this.anchorRows(shown, own)
    const places = new Map<number, ChatItem[]>()
    const echoed = new Set<string>()
    for (const row of own) {
      const found = row.kind === 'message' ? this.echoOf(row, stored, same, echoed) : undefined
      if (found !== undefined) {
        const { echo, isCertain } = found
        echoed.add(echo.id)
        if (isCertain) {
          same.set(echo.id, row as ChatMessage)
          this.rememberPictures(row as ChatMessage, echo)
        }
        continue
      }
      // The PC has said that it has this prompt, and nothing runs that could still take it up: it was taken back.
      if (row.kind === 'message' && isAdopted(row) && this.view.activeTurnId === null) continue
      const place = this.placeOf(row, stored)
      places.set(place, [...places.get(place) ?? [], row])
      // If it fails, it stays where it is now.
      if (isOnItsWay(row)) this.anchors.set(row.id, stored.length === 0 ? undefined : { ...anchorAt(stored.at(-1)!), first: this.anchors.get(row.id)?.first })
    }
    const enriched = this.withLocalParts(stored, same)
    const next = places.size === 0 ? enriched
      : [...places.get(-1) ?? [], ...enriched.flatMap((row, index) => [row, ...places.get(index) ?? []])]
    return reuseUnchangedChatItems(shown, next)
  }

  private stored(): ChatItem[] {
    const { turns, activeTurnId } = this.view ?? { turns: [], activeTurnId: null }
    return turns.flatMap(turn => rowsOfTurn(turn, this.sessionId, turn.turnId === activeTurnId))
  }

  private ownRows(shown: readonly ChatItem[], pending: readonly PendingPrompt[]): ChatItem[] {
    const opened = this.opened === 'answered'
    if (opened) this.opened = 'no'
    const loaded = new Map(this.view!.turns.map(turn => [turn.turnId, turn]))
    return shown.filter(isOwn).flatMap((row): ChatItem[] => {
      if (row.kind !== 'message') {
        if (opened && isSettledEphemeralInteraction(row)) return []
        // Only a running turn can wait for an answer.
        const turn = loaded.get(row.turn ?? '')
        const over = this.view!.activeTurnId === null || turn !== undefined && endOf(turn) !== undefined
        return [row.kind === 'approval' && row.outcome === undefined && over ? { ...row, outcome: 'unavailable' } : row]
      }
      if (!opened || row.sendState !== undefined) return [row]
      // The PC has it, but not in the loaded part, or it was taken back there.
      if (isConfirmed(row)) return row.codexTurnId !== undefined && loaded.has(row.codexTurnId) ? [row] : []
      // The app or the connection ended while it was on its way. Without a note about it the PC has it, or it was never sent.
      const state = pending.find(({ id }) => id === row.requestRpcId)?.state
      return state === undefined ? [] : [state === 'sending' ? row : { ...row, sendState: 'unconfirmed' }]
    })
  }

  /** Remembers where an own row was added. */
  private anchorRows(shown: readonly ChatItem[], own: readonly ChatItem[]): void {
    const kept = new Set(own.map(({ id }) => id))
    for (const id of this.anchors.keys()) if (!kept.has(id)) this.anchors.delete(id)
    let before: Anchor | undefined
    for (const row of shown) {
      if (!isOwn(row)) before = anchorAt(row, before)
      else if (kept.has(row.id) && !this.anchors.has(row.id)) this.anchors.set(row.id, before && { ...before, first: before.row })
    }
  }

  /** The row after which an own row stands; -1 is the beginning. */
  private placeOf(row: ChatItem, stored: readonly ChatItem[]): number {
    const lastOf = (turn: string | undefined) => turn === undefined ? -1 : stored.findLastIndex(item => turnOf(item) === turn)
    const last = lastOf(turnOf(row))
    const opens = row.kind === 'message' && row.codexTurnOpener !== false
    const call = row.kind === 'approval' ? stored.findIndex(({ id }) => id === row.callId) : -1
    if (call >= 0) return call
    // The beginning of the turn that a prompt has opened may not be loaded.
    if (last >= 0) return opens ? stored.findIndex(item => turnOf(item) === turnOf(row)) - 1 : last
    if (isOnItsWay(row)) return stored.length - 1
    const anchor = this.anchors.get(row.id)
    if (anchor === undefined) return -1
    // A prompt that opens a turn stands between two turns, anything else can stand within one.
    const exact = opens ? -1 : stored.findIndex(({ id }) => id === anchor.row)
    if (exact >= 0) return exact
    if (lastOf(anchor.turn) >= 0) return lastOf(anchor.turn)
    // The turn is not loaded, or it was taken back.
    const { index } = anchor
    return index === undefined ? -1 : stored.findLastIndex(({ nativeSeq }) => nativeSeq !== undefined && nativeSeq < (index + 1) * TURN_SEQ)
  }

  /** The PC's row for a prompt of this phone. If it is not certain, it could also be another one with the same words. */
  private echoOf(
    row: ChatMessage, stored: readonly ChatItem[], same: ReadonlyMap<string, ChatMessage>, echoed: ReadonlySet<string>,
  ): { echo: ChatMessage; isCertain: boolean } | undefined {
    const prompts = stored.filter(isPrompt)
    const known = prompts.find(({ requestRpcId }) => requestRpcId !== undefined && requestRpcId === row.requestRpcId)
      ?? prompts.find(({ id }) => same.get(id)?.id === row.id)
    if (known !== undefined) return { echo: known, isCertain: true }
    if (row.sendState !== undefined || !isConfirmed(row)) return undefined
    // The PC forgets the numbers when its program starts again. For a prompt that has arrived, its turn decides then, or the same text.
    const first = stored.findIndex(({ id }) => id === this.anchors.get(row.id)?.first)
    const others = prompts.filter(prompt => prompt.requestRpcId === undefined && stored.indexOf(prompt) > first
      && (prompt.codexTurnOpener ?? true) === (row.codexTurnOpener ?? true))
    const place = this.placeOf(row, stored)
    const possible = row.codexTurnId !== undefined
      ? others.filter(prompt => prompt.codexTurnId === row.codexTurnId && (row.codexTurnOpener !== false || haveSameText(row, prompt)))
      : others.filter(prompt => haveSameText(row, prompt) && stored.indexOf(prompt) > place)
    const echo = possible.find(({ id }) => !echoed.has(id))
    return echo && { echo, isCertain: row.codexTurnId === undefined && possible.length === 1 }
  }

  private rememberPictures(sent: ChatMessage, echo: ChatMessage): void {
    // A file from an earlier run of the app may not exist any more.
    if (!sent.promptImages?.length || sent.images?.length !== echo.images?.length) return
    echo.images?.forEach(({ attachmentId }, index) => {
      const uri = sent.images![index]!.uri
      if (attachmentId !== undefined && uri !== undefined) this.pictures.set(attachmentId, uri)
    })
  }

  /** Files and pictures that were picked on this phone. The PC names the files only in the text, and sends no pictures. */
  private withLocalParts(stored: readonly ChatItem[], same: ReadonlyMap<string, ChatMessage>): ChatItem[] {
    return stored.map(row => {
      if (!isPrompt(row)) return row
      const files = row.files ?? same.get(row.id)?.files
      const local = row.images?.some(({ attachmentId }) => this.pictures.has(attachmentId ?? '')) === true
      if (files === row.files && !local) return row
      return {
        ...row, ...(files === undefined ? {} : { files }),
        ...(!local ? {} : { images: row.images!.map(image => ({ ...image, uri: this.pictures.get(image.attachmentId ?? '') ?? image.uri })) }),
      }
    })
  }
}

const isOwn = (item: ChatItem): boolean => item.kind === 'approval' || item.id.startsWith('local:')
const isPrompt = (item: ChatItem): item is ChatMessage => item.kind === 'message' && item.role === 'user'
/** The PC said that it has the prompt when it was asked later. It does not know the turn then. */
const isAdopted = (row: ChatMessage): boolean => row.sendState === undefined && row.codexTurnId === undefined && row.queuedAdopted === true
/** The PC has the prompt: it named the turn, or it said so later. */
const isConfirmed = (row: ChatMessage): boolean => row.codexTurnId !== undefined || row.queuedAdopted === true
const isOnItsWay = (item: ChatItem): boolean => item.kind === 'message' && item.sendState === undefined && item.queuedAdopted !== true
const turnOf = (item: ChatItem): string | undefined => (item.kind === 'message' ? item.codexTurnId : undefined) ?? item.turn
/** The phone keeps only the first part of a long text on its disk. */
const haveSameText = (left: ChatMessage, right: ChatMessage): boolean => capText(left.text) === capText(right.text)

/**
 * The rows that were shown for the prompts of the PC, by the ids these have now. The id or the number of a prompt decides.
 * The PC can forget both when its program starts again. The same words can stand in several prompts of a turn, so then all
 * of them are compared in their order, one with one. Without certainty a prompt has no row: no files are better than wrong ones.
 */
function samePrompts(shown: readonly ChatItem[], stored: readonly ChatItem[], turns: readonly CodexTimelineTurn[]): Map<string, ChatMessage> {
  const before = shown.filter(isPrompt)
  const now = stored.filter(isPrompt)
  const known = new Map(before.flatMap(row => [[row.id, row], [row.requestRpcId, row]] as const))
  const same = new Map<string, ChatMessage>()
  for (const { id, requestRpcId } of now) {
    const row = known.get(requestRpcId ?? id) ?? known.get(id)
    if (row !== undefined) same.set(id, row)
  }
  const found = new Set(same.values())
  for (const turn of new Set(before.filter(row => !found.has(row)).map(turnOf))) {
    const prompts = now.filter(({ codexTurnId }) => codexTurnId === turn)
    // Where the beginning is not loaded, a prompt that was shown can be missing. An answer never counts as the beginning.
    if (prompts[0]?.codexTurnOpener !== true && turns.find(({ turnId }) => turnId === turn)?.from !== 0) continue
    const rows = before.filter(row => turnOf(row) === turn)
    // If the PC still knows one of them, it will also know those of this phone that it has not shown yet.
    const remembers = rows.some(row => found.has(row))
    const compared = rows.filter(row => !isOwn(row) || !remembers && row.sendState === undefined)
    const places = [...prompts.keys(), prompts.length].filter(place => compared.every((row, at) => {
      const prompt = prompts[place + at]
      // A prompt that was added may have got lost before CodeX took it up.
      if (prompt === undefined) return isOwn(row) && row.codexTurnOpener === false
      if (found.has(row) || same.has(prompt.id)) return same.get(prompt.id) === row
      return haveSameText(row, prompt) && (row.codexTurnOpener ?? prompt.codexTurnOpener) === prompt.codexTurnOpener
    }))
    if (places.length !== 1) continue
    for (const [at, row] of compared.entries()) {
      const prompt = prompts[places[0]! + at]
      if (prompt !== undefined) same.set(prompt.id, row)
    }
  }
  return same
}

const anchorAt = (row: ChatItem, before?: Anchor): Anchor =>
  ({ row: row.id, turn: turnOf(row), index: row.nativeSeq === undefined ? before?.index : Math.floor(row.nativeSeq / TURN_SEQ) })

const endOf = ({ records }: CodexTimelineTurn): CodexTimelineRecord['event'] | undefined => {
  const last = records.at(-1)?.event
  return last?.type === 'turn/end' ? last : undefined
}

const turnRows = new WeakMap<CodexTimelineTurn, { active: boolean; rows: ChatItem[] }>()
const recordRows = new WeakMap<CodexTimelineRecord, { seq: number; result: CodexTimelineRecord | undefined; rows: ChatItem[] }>()

/** Only what has changed is projected again: a long turn grows by one record or a few words at a time. */
function rowsOfTurn(turn: CodexTimelineTurn, sessionId: string, active: boolean): ChatItem[] {
  const known = turnRows.get(turn)
  if (known?.active === active) return known.rows
  const { records } = turn
  const end = endOf(turn)
  let rows: ChatItem[] = []
  for (let at = 0; at < records.length - (end === undefined ? 0 : 1); at += 1) {
    const first = records[at]!
    const seq = turn.index * TURN_SEQ + turn.from + at
    // A result follows its call, and both are one row.
    const next = records[at + 1]
    const result = first.event.type === 'tool/call' && next?.event.type === 'tool/result' ? next : undefined
    let group = recordRows.get(first)
    if (group?.seq !== seq || group.result !== result) {
      group = { seq, result, rows: rowsOfRecord(first, result, seq, sessionId) }
      recordRows.set(first, group)
    }
    rows.push(...group.rows)
    if (result !== undefined) at += 1
  }
  if (end !== undefined) rows = foldHistory([entryOf(records.at(-1)!, turn.index * TURN_SEQ + turn.from + records.length - 1)], sessionId, true, rows)
  else if (!active) rows = settleTurnItems(rows)
  turnRows.set(turn, { active, rows })
  return rows
}

function rowsOfRecord(first: CodexTimelineRecord, result: CodexTimelineRecord | undefined, seq: number, sessionId: string): ChatItem[] {
  const rows = foldHistory([entryOf(first, seq), ...(result === undefined ? [] : [entryOf(result, seq + 1)])], sessionId, true)
  const testExitCode = result && codexTestExitCode(stringValue(record(record(first.view).view).title), result.event.data.exitCode)
  const asked = first.event.data.asked as CodexAskedQuestions | undefined
  return rows.map(row => {
    if (row.kind === 'tool' && testExitCode !== undefined) return { ...row, testExitCode }
    if (row.kind === 'message' && asked !== undefined) return questionRow(row, asked)
    if (row.kind !== 'message' || first.event.data.streaming !== true) return row
    return { ...row, streaming: true, ...(row.text === '' && row.reasoning !== undefined ? { streamingPhase: 'reasoning' as const } : {}) }
  })
}

/** The text of such a message is only for an app that cannot show the questions. */
function questionRow({ id, sessionId, createdAt, nativeTime, nativeSeq, nativeOrderSeq, nativeRevisionSeq, turn }: ChatMessage, asked: CodexAskedQuestions): QuestionActivity {
  const { requestHandle, answers } = asked
  return {
    kind: 'question', id, sessionId, createdAt, nativeTime, nativeSeq, nativeOrderSeq, nativeRevisionSeq, turn,
    // The end of a turn does not decide about it. The PC says how it stands.
    callId: id,
    frameRpcId: requestHandle,
    questions: asked.questions.map(({ id, header, question, options, multiple }) => ({ id, header, question, options: [...options], multiSelect: multiple })),
    asked,
    outcome: requestHandle !== undefined ? undefined : answers === undefined ? 'unavailable' : answers.length === 0 ? 'cancelled' : 'answered',
  }
}

const entryOf = ({ event, view }: CodexTimelineRecord, seq: number): HistoryEntry =>
  ({ event: { ...event, seq }, ...(view === undefined ? {} : { view }) }) as HistoryEntry
