import { createHash, randomUUID } from 'node:crypto'
import type {
  CodexTimelineChange,
  CodexTimelineCursor,
  CodexTimelinePage,
  CodexTimelineRecord,
  CodexTimelineUpdate,
} from '@dsh-remote/protocol'
import { RpcError } from '../safe-error.js'
import { OPEN, reduceLiveTurn, STORED, storedLiveTurn, type LiveItem, type LiveTurn } from './live-turn.js'
import type { CodexPayloadStore } from './payload-store.js'
import { CodexTimelineFollower, sizeOfChange, sizeOfRecord, type CodexFrame, type FollowerOptions } from './timeline-follower.js'
import { saidIn, timelineRecords, type TimelineTurn } from './timeline-records.js'
import { turnEndReason } from './turn-end-reason.js'
import { array, isRecord, normalizeTime, record, string, type JsonRecord } from './virtual-values.js'

type Size = { messages: number; bytes: number }
type Position = { index: number; at: number }

const SNAPSHOT: Size = { messages: 16, bytes: 256 * 1024 }
const PAGE: Size = { messages: 60, bytes: 256 * 1024 }
/** A phone that comes back keeps the part it had loaded, unless that has become too much. */
const RESUME: Size = { messages: 400, bytes: 1024 * 1024 }
const MAX_TIMELINES = 8
const MAX_NUMBERED_TURNS = 500
const MAX_EXPECTED_PROMPTS = 16

interface Turn {
  readonly id: string
  /** The turn as it was reported. A running turn that was read from the disk is continued from there. */
  live?: LiveTurn
  /** What was read, if the turn was already running then. The disk alone counts until something is reported. */
  adopted?: LiveTurn
  /** The stored form until it is projected, and what it looked like when it was last compared. */
  source?: TimelineTurn
  fingerprint?: string
  /** The end was noticed, by the disk or only by the state of the thread, but has not been reported yet. */
  ending?: { since: number; stored: boolean; timer: ReturnType<typeof setTimeout> }
  /** When the end was reported or noticed. */
  endedAt?: number
  running: boolean
  records: readonly CodexTimelineRecord[]
  /** For every record the revision in which it last changed. */
  marks: readonly number[]
  revision: number
  readonly cache: WeakMap<JsonRecord, { promptId: string | undefined; records: CodexTimelineRecord[] }>
}

/** `turnId` is the turn that CodeX has named for the prompt. */
interface ExpectedPrompt { promptId: string; opener: boolean; text: string; turnId?: string }

/** The chats that are open or run, in the order in which the PC has them. */
export class CodexTimelines {
  /** Changes in between are sent together. */
  updateIntervalMs = 80
  /**
   * For so long what CodeX reports and what it has stored may differ. It reports an idle thread before the end of
   * the turn; if that does not follow, the turn has ended without it.
   */
  settleMs = 2_000
  private readonly timelines = new Map<string, CodexTimeline>()
  private readonly numbers = new Map<string, Array<string | undefined>>()
  private readonly expected = new Map<string, ExpectedPrompt[]>()

  constructor(readonly payloads: CodexPayloadStore) {}

  get(threadId: string): CodexTimeline {
    const timeline = this.timelines.get(threadId) ?? new CodexTimeline(threadId, this)
    this.timelines.delete(threadId)
    this.timelines.set(threadId, timeline)
    for (const [id, candidate] of this.timelines) {
      if (this.timelines.size <= MAX_TIMELINES) break
      if (candidate !== timeline && !candidate.inUse()) this.timelines.delete(id)
    }
    return timeline
  }

  observe(threadId: string, { method, params }: CodexFrame, receivedAt: number): void {
    if (!isRecord(params)) return
    const timeline = method === 'turn/started' ? this.get(threadId) : this.timelines.get(threadId)
    timeline?.observe(method, params, receivedAt)
  }

  /** The app server has ended or changed. What is on the disk counts from now on. */
  clear(): void {
    for (const timeline of this.timelines.values()) timeline.close()
    this.timelines.clear()
    this.expected.clear()
  }

  /**
   * A phone numbers the prompts it sends. The message that CodeX reports for a prompt gets this number, so that
   * the phone replaces exactly the row it has shown while sending, also among messages with the same text.
   */
  expectPrompt(threadId: string, promptId: string, opener: boolean, input: unknown): { accepted(turnId?: string): void; failed(): void } {
    const prompt: ExpectedPrompt = { promptId, opener, text: messageText(input) }
    this.expected.set(threadId, [...this.expected.get(threadId) ?? [], prompt].slice(-MAX_EXPECTED_PROMPTS))
    return {
      accepted: turnId => {
        if (turnId === undefined) return
        prompt.turnId = turnId
        if (!opener) return
        // CodeX names the turn, so this is certain even if the message has not been reported yet.
        const numbers = this.promptIds(threadId, turnId)
        if (numbers[0] === promptId) return
        this.setPromptIds(threadId, turnId, [promptId, ...numbers.slice(1)])
        this.timelines.get(threadId)?.touch(turnId)
      },
      failed: () => this.forgetPrompt(threadId, prompt),
    }
  }

  /** Numbers the messages of a running turn that have been reported since the last time. */
  claimPrompts(threadId: string, turnId: string, items: readonly LiveItem[]): void {
    const messages = items.filter(item => item.type === 'userMessage')
    const numbers = [...this.promptIds(threadId, turnId)]
    if (messages.length <= numbers.length) return
    for (const message of messages.slice(numbers.length)) {
      const opener = numbers.length === 0
      const text = messageText(message.content)
      const expected = message[STORED] ? [] : (this.expected.get(threadId) ?? []).filter(prompt => prompt.text === text)
      const claimed = expected.find(prompt => prompt.opener === opener && (prompt.turnId ?? turnId) === turnId)
        // If a turn runs already, CodeX adds the prompt to it. Then the new turn that it names never comes.
        ?? (opener ? undefined : expected.find(prompt => prompt.opener && !this.timelines.get(threadId)?.has(prompt.turnId)))
      numbers.push(claimed?.promptId)
      this.forgetPrompt(threadId, claimed)
    }
    this.setPromptIds(threadId, turnId, numbers)
  }

  promptIds(threadId: string, turnId: string): readonly (string | undefined)[] {
    return this.numbers.get(JSON.stringify([threadId, turnId])) ?? []
  }

  private setPromptIds(threadId: string, turnId: string, promptIds: Array<string | undefined>): void {
    const key = JSON.stringify([threadId, turnId])
    this.numbers.delete(key)
    this.numbers.set(key, promptIds)
    if (this.numbers.size > MAX_NUMBERED_TURNS) this.numbers.delete(this.numbers.keys().next().value!)
  }

  private forgetPrompt(threadId: string, prompt: ExpectedPrompt | undefined): void {
    const rest = this.expected.get(threadId)?.filter(entry => entry !== prompt) ?? []
    if (rest.length > 0) this.expected.set(threadId, rest)
    else this.expected.delete(threadId)
  }
}

/** One chat: its turns in order and a number for every change. */
export class CodexTimeline {
  epoch = randomUUID()
  revision = 0
  private turns: Turn[] = []
  private createdAt = 0
  private loaded = false
  private readonly changed = new Set<Turn>()
  private readonly followers = new Set<CodexTimelineFollower>()
  private again?: ReturnType<typeof setTimeout>
  private read?: () => Promise<JsonRecord>
  private reading?: Promise<void>
  private nextReading?: Promise<void>

  constructor(private readonly threadId: string, private readonly owner: CodexTimelines) {}

  has(turnId: string | undefined): boolean {
    return this.turns.some(({ id }) => id === turnId)
  }

  inUse(): boolean {
    return this.followers.size > 0 || this.reading !== undefined || this.turns.some(turn => turn.live?.running === true && turn.adopted === undefined)
  }

  observe(method: string, params: JsonRecord, receivedAt: number): void {
    if (method === 'thread/closed' || method === 'thread/status/changed') {
      const state = method === 'thread/closed' ? 'closed' : string(record(params.status).type)
      for (const turn of this.turns) {
        if (state === 'closed') this.end(turn, 'interrupted')
        else if (state !== 'active') this.endSoon(turn, state === 'systemError' ? 'failed' : 'completed')
        else if (turn.ending?.stored === false) this.goesOn(turn)
      }
      // What is being read can be older than this.
      if (this.reading !== undefined) this.refreshInBackground()
      return
    }
    const turnId = string(params.turnId) ?? string(record(params.turn).id)
    if (turnId === undefined) return
    let turn = this.turns.findLast(({ id }) => id === turnId)
    if (method === 'turn/started') {
      // CodeX runs one turn at a time.
      for (const other of this.turns) if (other !== turn) this.end(other, 'completed')
      if (turn === undefined) this.turns.push(turn = { ...emptyTurn(turnId), live: { id: turnId, turn: {}, items: [], running: true } })
    }
    if (turn?.live === undefined) {
      // Only the disk has this turn, and what is being read can be older than this.
      if ((turn === undefined || method === 'turn/completed' || method === 'item/completed')
        && (this.followers.size > 0 || this.reading !== undefined)) this.refreshInBackground()
      return
    }
    const live = reduceLiveTurn(turn.live, method, this.owner.payloads.withoutPictures(this.threadId, turnId, params) as JsonRecord, receivedAt)
    if (live === turn.live) return
    turn.live = live
    if (method === 'turn/completed') {
      this.goesOn(turn)
      turn.endedAt = Date.now()
      // Then something was not reported, or the turn was stopped.
      if (turn.adopted !== undefined || live.items.some(item => item[OPEN])) this.lookAgain()
    }
    this.owner.claimPrompts(this.threadId, turnId, live.items)
    this.touch(turnId, method === 'turn/started' || method === 'turn/completed' || method === 'item/started')
  }

  /** The turn is projected again before the next update. */
  touch(turnId: string, urgent = false): void {
    const turn = this.turns.findLast(({ id }) => id === turnId)
    if (turn?.live === undefined) return
    this.changed.add(turn)
    for (const follower of this.followers) follower.changed(urgent)
  }

  /** Looks again at what CodeX has stored: another program may have continued the chat or taken turns back. */
  refresh(read = this.read): Promise<void> {
    if (read === undefined) return Promise.resolve()
    this.read = read
    if (this.reading !== undefined) {
      // It may have begun before the change that is looked for.
      return this.nextReading ??= this.reading.catch(() => undefined).then(() => {
        this.nextReading = undefined
        return this.refresh()
      })
    }
    const readAt = Date.now()
    return this.reading = read().then(thread => this.applyStored(thread, readAt)).finally(() => { this.reading = undefined })
  }

  async follow(cursor: CodexTimelineCursor | undefined, read: () => Promise<JsonRecord>, options: FollowerOptions): Promise<CodexTimelineFollower> {
    // What is known is sent at once. The disk only adds what other programs have changed.
    if (this.loaded) this.refreshInBackground(read)
    else await this.refresh(read)
    const follower: CodexTimelineFollower = new CodexTimelineFollower(this, options, this.owner.updateIntervalMs, () => this.followers.delete(follower))
    this.followers.add(follower)
    try {
      await follower.start(cursor)
      return follower
    } catch (error) {
      follower.close()
      throw error
    }
  }

  page(before: { epoch: string; turnId: string; at: number }): CodexTimelinePage {
    this.project()
    const index = this.turns.findIndex(turn => turn.id === before.turnId)
    if (before.epoch !== this.epoch || index < 0 || before.at > this.turns[index]!.records.length) {
      throw new RpcError('REQUEST_CONFLICT', 'The CodeX chat has changed. Load it again.')
    }
    const start = this.startBefore({ index, at: before.at }, PAGE)
    const turns = this.turns.slice(start.index, index + 1).flatMap((turn, offset) => {
      const place = start.index + offset
      const from = offset === 0 ? start.at : 0
      const records = turn.records.slice(from, place === index ? before.at : undefined)
      return records.length === 0 ? [] : [{ turnId: turn.id, index: place, from, records }]
    })
    return { epoch: this.epoch, revision: this.revision, hasMore: start.index > 0 || start.at > 0, turns }
  }

  close(): void {
    for (const turn of this.turns) this.goesOn(turn)
    clearTimeout(this.again)
    for (const follower of this.followers) follower.close()
  }

  /** The first update of a phone: what it lacks, or a snapshot if it has nothing that can be continued. */
  updateFor(cursor: CodexTimelineCursor | undefined): CodexTimelineUpdate {
    this.project()
    const known = this.turns.findIndex(turn => turn.id === cursor?.turnId)
    if (cursor !== undefined && known >= 0 && cursor.epoch === this.epoch && cursor.revision <= this.revision) {
      const update = this.updateSince(cursor.revision)
      if (update.changes.reduce((sum, change) => sum + sizeOfChange(change), 0) <= RESUME.bytes) return update
    }
    const end = { index: this.turns.length - 1, at: this.turns.at(-1)?.records.length ?? 0 }
    let start = this.startBefore(end, SNAPSHOT)
    if (known >= 0 && known < start.index) {
      const furthest = this.startBefore(end, RESUME)
      start = known > furthest.index ? { index: known, at: 0 } : furthest
    }
    return {
      epoch: this.epoch,
      revision: this.revision,
      activeTurnId: this.activeTurnId(),
      hasMore: start.index > 0 || start.at > 0,
      changes: this.turns.slice(start.index).map(({ id: turnId, records }, offset) => {
        const at = offset === 0 ? start.at : 0
        return { turnId, index: start.index + offset, length: records.length, at, records: records.slice(at) }
      }),
    }
  }

  updateSince(revision: number): CodexTimelineUpdate {
    this.project()
    const changes = this.turns.flatMap((turn, index): CodexTimelineChange[] => {
      if (turn.revision <= revision) return []
      const { id: turnId, records, marks } = turn
      const place = { turnId, index, length: records.length }
      const runs: CodexTimelineChange[] = []
      for (let at = 0; at < records.length; at += 1) {
        if (marks[at]! <= revision) continue
        const first = at
        while (at + 1 < records.length && marks[at + 1]! > revision) at += 1
        runs.push({ ...place, at: first, records: records.slice(first, at + 1) })
      }
      // Without one the turn has only become shorter.
      return runs.length > 0 ? runs : [{ ...place, at: records.length, records: [] }]
    })
    return { epoch: this.epoch, base: revision, revision: this.revision, activeTurnId: this.activeTurnId(), changes }
  }

  /** Some turns end without a notification. But probably it is still on the way, and it says more. */
  private endSoon(turn: Turn, status: string, stored = false): void {
    if (turn.live?.running !== true) return
    if (turn.ending !== undefined) {
      turn.ending.stored ||= stored
      return
    }
    const timer = setTimeout(() => this.end(turn, status), this.owner.settleMs)
    timer.unref?.()
    turn.ending = { since: Date.now(), stored, timer }
  }

  private goesOn(turn: Turn): void {
    clearTimeout(turn.ending?.timer)
    turn.ending = undefined
  }

  private end(turn: Turn, status: string): void {
    const endedAt = turn.ending?.since ?? Date.now()
    this.goesOn(turn)
    if (turn.live?.running !== true) return
    turn.endedAt = endedAt
    turn.live = { ...turn.live, running: false, turn: { completedAt: endedAt, ...turn.live.turn, status } }
    this.touch(turn.id, true)
    if (this.followers.size > 0) this.refreshInBackground()
  }

  /** CodeX may not have written everything yet. An open chat is compared with the disk once more when it had the time. */
  private lookAgain(): void {
    clearTimeout(this.again)
    this.again = setTimeout(() => { if (this.followers.size > 0) this.refreshInBackground() }, this.owner.settleMs)
    this.again.unref?.()
  }

  private refreshInBackground(read?: () => Promise<JsonRecord>): void {
    void this.refresh(read).catch(() => undefined)
  }

  private applyStored(thread: JsonRecord, readAt: number): void {
    this.project()
    const before = this.turns.map(({ id }) => id)
    const known = new Map(this.turns.map(turn => [turn.id, turn]))
    this.createdAt = normalizeTime(thread.createdAt)
    const stored = array(thread.turns).filter(isRecord).map((raw, index, all) => {
      const { items, ...rest } = raw
      const id = string(raw.id) ?? `turn-${index}`
      const turn = known.get(id) ?? emptyTurn(id)
      known.delete(id)
      // CodeX runs one turn at a time. The end of an earlier one was never written.
      const running = isRunning(raw) && index === all.length - 1 && ![...known.values()].some(isUnwritten)
      if (isRunning(raw) && !running) rest.status = 'interrupted'
      this.applyStoredTurn(turn, {
        id, turn: rest, running,
        items: this.owner.payloads.withoutPictures(this.threadId, id, items ?? []) as LiveItem[],
      }, readAt)
      return turn
    })
    // CodeX may not have stored the last turn yet. Any other that is missing was taken back.
    const unstored = [...known.values()].filter(turn =>
      isUnwritten(turn) || turn.adopted === undefined && turn.live !== undefined && this.mayBeUnwritten(turn.endedAt, readAt))
    if (unstored.some(({ live }) => !live!.running)) this.lookAgain()
    const status = string(record(thread.status).type)
    if (status !== undefined && status !== 'active') {
      // Nothing runs there, so this was taken back. But a turn that has only just begun can be newer than the status.
      for (const turn of unstored) if (normalizeTime(turn.live!.turn.startedAt) + this.owner.settleMs < readAt) this.endSoon(turn, 'completed')
    }
    this.turns = [...stored, ...unstored]
    this.loaded = true
    this.project()
    if (before.some((id, index) => this.turns[index]?.id !== id)) {
      // Turns were taken back or stand elsewhere: phones start again with a snapshot.
      this.epoch = randomUUID()
      this.revision = 1
      for (const turn of this.turns) Object.assign(turn, { revision: 1, marks: turn.records.map(() => 1) })
    }
    for (const follower of this.followers) follower.changed(true)
  }

  /** While CodeX writes, what was reported is ahead of the disk. When it had the time for it, the disk counts. */
  private applyStoredTurn(turn: Turn, source: TimelineTurn, readAt: number): void {
    const fingerprint = createHash('sha256').update(JSON.stringify([source, this.owner.promptIds(this.threadId, turn.id), this.createdAt])).digest('base64')
    if (turn.fingerprint === fingerprint) return
    const { live } = turn
    if (live !== undefined && live !== turn.adopted) {
      if (!source.running) this.endSoon(turn, string(source.turn.status) ?? 'completed', true)
      const reported = saidIn(turn.records)
      const stored = saidIn(this.recordsOf(turn, source))
      const [allReported, allStored] = [includes(stored, reported), includes(reported, stored)]
      if (live.running || source.running || this.mayBeUnwritten(turn.endedAt, readAt)) {
        // Only what was missed is taken from the disk now.
        if (!allReported || allStored) {
          if (!live.running && this.mayBeUnwritten(turn.endedAt, readAt) && !(allReported && allStored)) this.lookAgain()
          return
        }
      } else if (allStored && sameMessages(stored, reported) && sameEnd(live.turn, source.turn)) {
        // Not every version of CodeX stores all steps, and the ids need not change.
        turn.fingerprint = fingerprint
        return
      }
    }
    turn.fingerprint = fingerprint
    turn.adopted = undefined
    if (source.running) {
      const read = storedLiveTurn(source.id, source.turn, source.items)
      // An end that was reported stays.
      turn.live = live?.running === false ? { ...live, items: read.items, storedIds: read.storedIds } : turn.adopted = read
    } else {
      turn.live = undefined
      turn.source = source
    }
    this.changed.add(turn)
  }

  private mayBeUnwritten(endedAt: number | undefined, readAt: number): boolean {
    return endedAt !== undefined && readAt < endedAt + this.owner.settleMs
  }

  private recordsOf(turn: Turn, source: TimelineTurn): CodexTimelineRecord[] {
    return timelineRecords(source, {
      threadId: this.threadId,
      createdAt: this.createdAt,
      promptIds: this.owner.promptIds(this.threadId, turn.id),
      cache: turn.cache,
      keep: (id, value, size) => this.owner.payloads.keep(this.threadId, turn.id, id, value, size),
    })
  }

  /** Projects the turns that have changed and numbers the change. */
  private project(): void {
    const revision = this.revision + 1
    for (const turn of this.changed) {
      const source = turn.live ?? turn.source
      if (source === undefined) continue
      const records = this.recordsOf(turn, source).map((value, at) => {
        const old = turn.records[at]
        return old !== undefined && old !== value && JSON.stringify(old) === JSON.stringify(value) ? old : value
      })
      const marks = records.map((value, at) => value === turn.records[at] ? turn.marks[at]! : revision)
      if (marks.includes(revision) || records.length !== turn.records.length || turn.running !== source.running) {
        Object.assign(turn, { records, marks, revision })
        this.revision = revision
      }
      Object.assign(turn, { running: source.running, source: undefined })
    }
    this.changed.clear()
  }

  private activeTurnId(): string | null {
    return this.turns.findLast(turn => turn.running)?.id ?? null
  }

  /** Where a part begins that ends at a position: whole turns, unless a turn alone is too large. */
  private startBefore(end: Position, size: Size): Position {
    let messages = 0
    let bytes = 0
    for (let index = end.index; index >= 0; index -= 1) {
      const { records } = this.turns[index]!
      for (let at = (index === end.index ? end.at : records.length) - 1; at >= 0; at -= 1) {
        const value = records[at]!
        bytes += sizeOfRecord(value)
        if (value.event.type === 'user/message' || value.event.type === 'assistant/message') messages += 1
        // A result stays together with its call.
        if (bytes >= size.bytes && value.event.type !== 'tool/result') return { index, at }
      }
      if (messages >= size.messages) return { index, at: 0 }
    }
    return { index: 0, at: 0 }
  }
}

function emptyTurn(id: string): Turn {
  return { id, running: false, records: [], marks: [], revision: 0, cache: new WeakMap() }
}

const isRunning = (turn: JsonRecord): boolean => turn.status === 'inProgress' || turn.status === 'running'
/** It runs according to CodeX, and was not read from the disk. */
const isUnwritten = ({ live, adopted }: Turn): boolean => adopted === undefined && live?.running === true

type Said = ReturnType<typeof saidIn>

/** Whether everything in the part is also said in the whole, in this order. There a text can be longer. */
function includes(whole: Said, part: Said): boolean {
  let at = 0
  return part.every(({ text }) => {
    while (at < whole.length) if (whole[at++]!.text.startsWith(text)) return true
    return false
  })
}

function sameMessages(left: Said, right: Said): boolean {
  const messages = (said: Said) => JSON.stringify(said.filter(({ step }) => !step))
  return messages(left) === messages(right)
}

const sameEnd = (left: JsonRecord, right: JsonRecord): boolean => JSON.stringify(turnEndReason(left)) === JSON.stringify(turnEndReason(right))

function messageText(content: unknown): string {
  return array(content).flatMap(part => string(record(part).text) ?? []).join('\n').trim()
}
