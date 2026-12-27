import { createHash, randomUUID } from 'node:crypto'
import type {
  CodexTimelineChange,
  CodexTimelineCursor,
  CodexTimelinePage,
  CodexTimelineRecord,
  CodexTimelineUpdate,
} from '@dsh-remote/protocol'
import { RpcError } from '../safe-error.js'
import { reduceLiveTurn, type LiveItem, type LiveTurn } from './live-turn.js'
import type { CodexPayloadStore } from './payload-store.js'
import { CodexTimelineFollower, sizeOfChange, sizeOfRecord, type CodexFrame, type FollowerOptions } from './timeline-follower.js'
import { timelineRecords, type TimelineTurn } from './timeline-records.js'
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
  /** The turn as it was reported live from its beginning. It wins over the stored form, which has other item ids. */
  live?: LiveTurn
  /** The stored form until it is projected, and what it looked like. */
  source?: TimelineTurn
  fingerprint?: string
  endedAt?: number
  running: boolean
  records: readonly CodexTimelineRecord[]
  /** For every record the revision in which it last changed. */
  marks: readonly number[]
  revision: number
  readonly cache: WeakMap<JsonRecord, { promptId: string | undefined; records: CodexTimelineRecord[] }>
}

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
        if (!opener) { prompt.turnId = turnId; return }
        // CodeX names the turn, so this is certain even if the message has not been reported yet.
        this.forgetPrompt(threadId, prompt)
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
      const claimed = this.expected.get(threadId)?.find(prompt =>
        prompt.opener === opener && (prompt.turnId ?? turnId) === turnId && prompt.text === text)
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
  private missedEnd?: ReturnType<typeof setTimeout>
  private read?: () => Promise<JsonRecord>
  private reading?: Promise<void>
  private nextReading?: Promise<void>

  constructor(private readonly threadId: string, private readonly owner: CodexTimelines) {}

  inUse(): boolean {
    return this.followers.size > 0 || this.reading !== undefined || this.turns.some(turn => turn.live?.running === true)
  }

  observe(method: string, params: JsonRecord, receivedAt: number): void {
    if (method === 'thread/closed') return this.endMissed('interrupted')
    if (method === 'thread/status/changed') {
      const type = string(record(params.status).type)
      if (type === 'active') clearTimeout(this.missedEnd)
      else if (type !== undefined) this.endSoon(type === 'systemError' ? 'failed' : 'completed')
      return
    }
    const turnId = string(params.turnId) ?? string(record(params.turn).id)
    if (turnId === undefined) return
    let turn = this.turns.findLast(({ id }) => id === turnId)
    if (method === 'turn/started' || method === 'turn/completed') clearTimeout(this.missedEnd)
    if (method === 'turn/started' && turn?.live === undefined && !turn?.records.some(isAnswer)) {
      // CodeX runs one turn at a time.
      this.endMissed('completed')
      if (turn === undefined) this.turns.push(turn = emptyTurn(turnId))
      turn.live = { id: turnId, turn: {}, items: [], running: true }
    }
    if (turn?.live === undefined) {
      // Its beginning was not reported here, so only the disk has all of it.
      if ((turn === undefined || method === 'turn/completed' || method === 'item/completed') && this.followers.size > 0) this.refreshInBackground()
      return
    }
    const live = reduceLiveTurn(turn.live, method, this.owner.payloads.withoutPictures(this.threadId, turnId, params) as JsonRecord, receivedAt)
    if (live === turn.live) return
    turn.live = live
    if (method === 'turn/completed') turn.endedAt = Date.now()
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
    clearTimeout(this.missedEnd)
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

  /** The running turn has ended elsewhere already. Its own end is probably still on the way and says more. */
  private endSoon(status: string): void {
    clearTimeout(this.missedEnd)
    this.missedEnd = setTimeout(() => this.endMissed(status), this.owner.settleMs)
    this.missedEnd.unref?.()
  }

  /** Some turns end without a notification, for example when their thread is closed. */
  private endMissed(status: string): void {
    clearTimeout(this.missedEnd)
    for (const turn of this.turns) {
      if (turn.live?.running !== true) continue
      turn.endedAt = Date.now()
      turn.live = { ...turn.live, running: false, turn: { completedAt: turn.endedAt, ...turn.live.turn, status } }
      this.touch(turn.id, true)
      if (this.followers.size > 0) this.refreshInBackground()
    }
  }

  private refreshInBackground(read?: () => Promise<JsonRecord>): void {
    void this.refresh(read).catch(() => undefined)
  }

  private applyStored(thread: JsonRecord, readAt: number): void {
    const before = this.turns.map(({ id }) => id)
    const known = new Map(this.turns.map(turn => [turn.id, turn]))
    this.createdAt = normalizeTime(thread.createdAt)
    const stored = array(thread.turns).filter(isRecord).map((raw, index) => {
      const { items, ...rest } = raw
      const id = string(raw.id) ?? `turn-${index}`
      const turn = known.get(id) ?? emptyTurn(id)
      known.delete(id)
      if (turn.live?.running && !isRunning(raw)) this.endSoon(string(raw.status) ?? 'completed')
      if (turn.live !== undefined && keepsLive(turn.live, raw)) return turn
      const source: TimelineTurn = {
        id, turn: rest, running: isRunning(raw),
        items: this.owner.payloads.withoutPictures(this.threadId, id, items ?? []) as LiveItem[],
      }
      const fingerprint = createHash('sha256').update(JSON.stringify([source, this.owner.promptIds(this.threadId, id), this.createdAt])).digest('base64')
      if (turn.live === undefined && turn.fingerprint === fingerprint) return turn
      Object.assign(turn, { live: undefined, source, fingerprint })
      this.changed.add(turn)
      return turn
    })
    // CodeX may not have stored the last turn yet. Any other that is missing was taken back.
    const unstored = [...known.values()].filter(({ live, endedAt = 0 }) => live?.running || endedAt + this.owner.settleMs > readAt)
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

  /** Projects the turns that have changed and numbers the change. */
  private project(): void {
    const revision = this.revision + 1
    for (const turn of this.changed) {
      const source = turn.live ?? turn.source
      if (source === undefined) continue
      const records = timelineRecords(source, {
        threadId: this.threadId,
        createdAt: this.createdAt,
        promptIds: this.owner.promptIds(this.threadId, turn.id),
        cache: turn.cache,
        keep: (id, value, size) => this.owner.payloads.keep(this.threadId, turn.id, id, value, size),
      }).map((value, at) => {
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

const isAnswer = ({ event }: CodexTimelineRecord): boolean => event.type !== 'turn/start' && event.type !== 'user/message'
const isRunning = (turn: JsonRecord): boolean => turn.status === 'inProgress' || turn.status === 'running'

/** The live form is the better one, unless it turns out in the end that messages were missed. */
function keepsLive(live: LiveTurn, stored: JsonRecord): boolean {
  if (live.running) return true
  const messages = (items: readonly unknown[]) => items.filter(item => ['userMessage', 'agentMessage'].includes(String(record(item).type))).length
  return messages(live.items) >= messages(array(stored.items))
}

function messageText(content: unknown): string {
  return array(content).flatMap(part => string(record(part).text) ?? []).join('\n').trim()
}
