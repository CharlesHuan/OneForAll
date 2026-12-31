import { createHash, randomUUID } from 'node:crypto'
import type {
  CodexAskedQuestions,
  CodexQuestion,
  CodexTimelineChange,
  CodexTimelineCursor,
  CodexTimelinePage,
  CodexTimelineRecord,
  CodexTimelineUpdate,
} from '@dsh-remote/protocol'
import { inSlices, type Steps } from '../event-loop.js'
import { RpcError } from '../safe-error.js'
import {
  addReply, askedIn, askedNow, AskedQuestions, blockingQuestionsItem, repliesIn, withQuestions, type QuestionReply, type QuestionsInChat, type WaitingQuestions,
} from './asked-questions.js'
import { isRefused, newestAgain, type HistoryPage, type HistoryPlace } from './history-reader.js'
import { OPEN, reduceLiveTurn, STORED, storedLiveTurn, withItem, type LiveItem, type LiveTurn } from './live-turn.js'
import type { CodexPayloadStore, PayloadSource } from './payload-store.js'
import { CodexTimelineFollower, sizeOfChange, sizeOfRecord, type CodexFrame, type FollowerOptions } from './timeline-follower.js'
import { saidIn, timelineRecords, timelineRecordSteps, type TimelineRecordCache, type TimelineRecordContext, type TimelineTurn } from './timeline-records.js'
import { turnEndReason } from './turn-end-reason.js'
import { array, isRecord, normalizeTime, record, string, type JsonRecord } from './virtual-values.js'

type Size = { messages: number; bytes: number }
type Position = { index: number; at: number }

const SNAPSHOT: Size = { messages: 16, bytes: 256 * 1024 }
const PAGE: Size = { messages: 60, bytes: 256 * 1024 }
/** A phone that comes back keeps the part it had loaded, unless that has become too much. */
const RESUME: Size = { messages: 400, bytes: 1024 * 1024 }
/** For so long that part is looked for before the phone gets what is there. */
const RESUME_MS = 5_000
/** The number of the first turn that is loaded, as long as nobody knows how many come before it. */
const FAR = 1_000_000
/** After so many pages without a known turn the chat is loaded anew. */
const MAX_STRANGE_PAGES = 3
const PAGE_ATTEMPTS = 3
const MAX_TIMELINES = 8
const MAX_NUMBERED_TURNS = 500
const MAX_EXPECTED_PROMPTS = 16

type TimelinePage = HistoryPage & { lateQuestions?: Promise<HistoryPage['turns']> }

/** Reads a chat from the newest turns back. */
export interface TimelineHistory {
  /** What CodeX says about the chat now. Fails if it may not be read. */
  thread(): Promise<JsonRecord>
  /** The turns at a place or the newest ones, with references in the place of their pictures. */
  page(place?: HistoryPlace): Promise<TimelinePage>
}

/** A turn as it was read. What takes time has been done, so that it can be taken over in one step. */
interface StoredTurn extends TimelineTurn {
  digest: string
  /** Keep the last complete rendering until its optional historical questions have arrived. */
  pendingFingerprint?: string
  pendingRead?: symbol
  source: PayloadSource
  /** If it was running then: the turn that is continued. */
  live?: LiveTurn
}

interface Turn {
  readonly id: string
  /** The turn as it was reported. A running turn that was read from the disk is continued from there. */
  live?: LiveTurn
  /** What was read, if the turn was already running then. The disk alone counts until something is reported. */
  adopted?: LiveTurn
  /** The stored form until it is projected. */
  source?: StoredTurn
  /** What the disk had when this turn was compared with it. Missing if more was reported since. */
  fingerprint?: string
  /** Only the most recently installed page may supplement this turn. */
  pendingRead?: symbol
  /** The end was noticed, by the disk or only by the state of the thread, but has not been reported yet. */
  ending?: { since: number; stored: boolean; timer: ReturnType<typeof setTimeout> }
  /** When the end was reported or noticed. */
  endedAt?: number
  running: boolean
  records: readonly CodexTimelineRecord[]
  /** For every record the revision in which it last changed. */
  marks: readonly number[]
  revision: number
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
  readonly questions = new AskedQuestions()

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

  /** The questions with this handle, if they still take an answer after everything that was reported until now. */
  waitingQuestions(handle: string): WaitingQuestions | undefined {
    const asked = this.questions.get(handle)
    if (asked !== undefined) this.timelines.get(asked.threadId)?.settleQuestions()
    return this.questions.get(handle)
  }

  /** What CodeX has reported about something that it is working on. */
  runningItem(threadId: string, itemId: unknown): JsonRecord | undefined {
    return this.timelines.get(threadId)?.runningItem(itemId)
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
    this.questions.clear()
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

  /** Numbers the messages of a running turn that have been reported since the last time. Answers to questions have no number. */
  claimPrompts(threadId: string, turnId: string, items: readonly LiveItem[]): void {
    const said = items.filter(item => item.type === 'userMessage')
    const messages = said.filter(item => repliesIn(item) === undefined)
    const numbers = [...this.promptIds(threadId, turnId)]
    if (messages.length <= numbers.length) return
    for (const message of messages.slice(numbers.length)) {
      const opener = message === said[0]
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

/** One chat: its turns in order and a number for every change. Only its end is loaded until a phone wants more. */
export class CodexTimeline {
  epoch = randomUUID()
  revision = 0
  private turns: Turn[] = []
  /** The number of the first of them. */
  private first = 0
  /** Where the turns before them are read. */
  private older?: HistoryPlace
  /** How the newest ones are best read again. */
  private newest?: HistoryPlace
  private createdAt = 0
  private loaded = false
  /** When the last reading of what is stored has begun. */
  private readAt = 0
  private readonly cache: TimelineRecordCache = new WeakMap()
  private readonly changed = new Set<Turn>()
  /** Turns that were loaded since the last projection. No phone has them. */
  private readonly unsent = new Set<Turn>()
  private readonly followers = new Set<CodexTimelineFollower>()
  private again?: ReturnType<typeof setTimeout>
  private history?: TimelineHistory
  private reading?: Promise<void>
  private nextReading?: Promise<void>
  private readingOlder?: Promise<void>

  constructor(private readonly threadId: string, private readonly owner: CodexTimelines) {}

  has(turnId: string | undefined): boolean {
    return this.turns.some(({ id }) => id === turnId)
  }

  inUse(): boolean {
    return this.followers.size > 0 || this.reading !== undefined || this.readingOlder !== undefined || this.turns.some(turn => turn.live?.running === true && turn.adopted === undefined)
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
    Object.assign(turn, { live, fingerprint: undefined })
    if (method === 'turn/completed') {
      this.goesOn(turn)
      turn.endedAt = Date.now()
      // Then something was not reported, or the turn was stopped.
      if (turn.adopted !== undefined || live.items.some(item => item[OPEN])) this.lookAgain()
    }
    this.owner.claimPrompts(this.threadId, turnId, live.items)
    const item = record(params.item)
    const asked = live.running && live.begun && item.delivery === 'async' ? askedIn(item) : undefined
    if (asked !== undefined && typeof item.id === 'string') this.owner.questions.ask(this.threadId, turnId, item.id, asked.questions)
    this.touch(turnId, method === 'turn/started' || method === 'turn/completed' || method === 'item/started')
    if (method === 'turn/completed') this.settleQuestions()
  }

  /** The turn is projected again before the next update. */
  touch(turnId: string, urgent = false): void {
    const turn = this.turns.findLast(({ id }) => id === turnId)
    if (turn?.live === undefined) return
    this.changed.add(turn)
    for (const follower of this.followers) follower.changed(urgent)
  }

  /** The turn that CodeX runs for this PC program. Another program can run one too. */
  ownTurnId(): string | undefined {
    return this.turns.findLast(({ live }) => live?.running && live.begun)?.id
  }

  runningItem(itemId: unknown): JsonRecord | undefined {
    return this.turns.findLast(({ live }) => live?.running)?.live?.items.find(({ id }) => id !== undefined && id === itemId)
  }

  /**
   * CodeX waits for these answers. The chat shows the questions as a message of the turn that asks them. `open` is
   * only there until what is returned was called: when CodeX no longer waits. Undefined if the turn does not run here.
   */
  showQuestions(
    turnId: string | undefined, id: string, asked: CodexAskedQuestions, open: Pick<CodexAskedQuestions, 'requestHandle' | 'endsAt'>,
  ): ((answers?: CodexAskedQuestions['answers']) => void) | undefined {
    const turn = this.turns.findLast(({ id: known, live }) => live?.running === true && known === (turnId ?? this.ownTurnId()))
    if (turn === undefined) return undefined
    const show = (now: CodexAskedQuestions): void => {
      if (turn.live === undefined) return
      const items = withItem(turn.live.items, blockingQuestionsItem(id, now), false, Date.now())
      Object.assign(turn, { live: { ...turn.live, items }, fingerprint: undefined })
      this.touch(turn.id, true)
    }
    show({ ...asked, ...open })
    return (answers = []) => show({ ...asked, answers })
  }

  /** Questions can be over with a turn. That counts at once, also if no phone has the chat open. */
  settleQuestions(): void {
    if (this.owner.questions.in(this.threadId).length > 0) this.project()
  }

  /** Something was answered that CodeX has not reported yet. */
  questionsChanged(): void {
    for (const follower of this.followers) follower.changed(true)
  }

  /** Looks again at what CodeX has stored: another program may have continued the chat or taken turns back. */
  refresh(history = this.history): Promise<void> {
    if (history === undefined) return Promise.resolve()
    this.history = history
    if (this.reading !== undefined) {
      // It may have begun before the change that is looked for.
      return this.nextReading ??= this.reading.catch(() => undefined).then(() => {
        this.nextReading = undefined
        return this.refresh()
      })
    }
    return this.reading = this.readEnd(history).finally(() => { this.reading = undefined })
  }

  async follow(cursor: CodexTimelineCursor | undefined, history: TimelineHistory, options: FollowerOptions): Promise<CodexTimelineFollower> {
    // Somebody may have given up waiting for this chat. What is being read for them is enough to begin with.
    if (!this.loaded) await this.reading?.catch(() => undefined)
    // What is known is sent at once. The disk only adds what other programs have changed.
    if (this.loaded) this.refreshInBackground(history)
    else await this.refresh(history)
    if (cursor !== undefined) await this.loadBackTo(cursor.turnId, history)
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

  /** The records before a position. If there are few, the page of the chat before them is read first. */
  async page(before: { epoch: string; turnId: string; at: number }, history: TimelineHistory): Promise<CodexTimelinePage> {
    for (let attempts = PAGE_ATTEMPTS; ; attempts -= 1) {
      this.project()
      const index = this.turns.findIndex(turn => turn.id === before.turnId)
      if (before.epoch !== this.epoch || index < 0 || before.at > this.turns[index]!.records.length) {
        throw new RpcError('REQUEST_CONFLICT', 'The CodeX chat has changed. Load it again.')
      }
      const start = this.startBefore({ index, at: before.at }, PAGE)
      if (attempts > 0 && this.older !== undefined && start.index === 0 && start.at === 0) {
        const first = this.turns[0]
        try {
          await this.loadOlder(history)
          // One page is enough. But it was read in vain if what is loaded has changed meanwhile.
          if (this.turns[0] !== first) attempts = 0
        } catch (error) {
          // The turns there may have been taken back.
          if (attempts > 1 && isRefused(error)) await this.refresh(history)
          else if (index === 0 && before.at === 0) throw error
          else attempts = 0
        }
        continue
      }
      const turns = this.turns.slice(start.index, index + 1).flatMap((turn, offset) => {
        const place = start.index + offset
        const from = offset === 0 ? start.at : 0
        const records = turn.records.slice(from, place === index ? before.at : undefined)
        return records.length === 0 ? [] : [{ turnId: turn.id, index: this.first + place, from, records }]
      })
      return { epoch: this.epoch, revision: this.revision, hasMore: this.hasMoreBefore(start), turns }
    }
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
    const end = this.bottom()
    let start = this.startBefore(end, SNAPSHOT)
    if (known >= 0 && known < start.index) {
      const furthest = this.startBefore(end, RESUME)
      start = known > furthest.index ? { index: known, at: 0 } : furthest
    }
    return {
      epoch: this.epoch,
      revision: this.revision,
      activeTurnId: this.activeTurnId(),
      hasMore: this.hasMoreBefore(start),
      changes: this.turns.slice(start.index).map(({ id: turnId, records }, offset) => {
        const at = offset === 0 ? start.at : 0
        return { turnId, index: this.first + start.index + offset, length: records.length, at, records: records.slice(at) }
      }),
    }
  }

  updateSince(revision: number): CodexTimelineUpdate {
    this.project()
    const changes = this.turns.flatMap((turn, index): CodexTimelineChange[] => {
      if (turn.revision <= revision) return []
      const { id: turnId, records, marks } = turn
      const place = { turnId, index: this.first + index, length: records.length }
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
    Object.assign(turn, { endedAt, fingerprint: undefined })
    turn.live = { ...turn.live, running: false, turn: { completedAt: endedAt, ...turn.live.turn, status } }
    this.touch(turn.id, true)
    this.settleQuestions()
    if (this.followers.size > 0) this.refreshInBackground()
  }

  /** CodeX may not have written everything yet. An open chat is compared with the disk once more when it had the time. */
  private lookAgain(): void {
    clearTimeout(this.again)
    this.again = setTimeout(() => { if (this.followers.size > 0) this.refreshInBackground() }, this.owner.settleMs)
    this.again.unref?.()
  }

  private refreshInBackground(history?: TimelineHistory): void {
    void this.refresh(history).catch(() => undefined)
  }

  /** Reads the newest turns, and as many before them as may have changed. */
  private async readEnd(history: TimelineHistory): Promise<void> {
    const readAt = Date.now()
    const thread = await history.thread()
    const createdAt = normalizeTime(thread.createdAt)
    const read: StoredTurn[] = []
    let place = this.newest
    for (let strange = 0; strange < MAX_STRANGE_PAGES;) {
      const page = await history.page(place)
      const turns = await inSlices(this.prepare(page, createdAt, read.length === 0))
      if (read.length === 0) this.newest = newestAgain(page)
      read.unshift(...turns)
      place = page.before
      if (place === undefined || !this.loaded || this.turns.length === 0) break
      // CodeX only adds turns and takes the last ones back. So nothing has changed before a finished turn that is still the same.
      const unread = this.turns.findIndex(({ fingerprint }) => fingerprint === undefined)
      const compared = unread < 0 ? this.turns.length : unread
      const known = turns.map(source => ({ source, index: this.turns.findIndex(({ id }) => id === source.id) })).filter(({ index }) => index >= 0)
      if (known.some(({ source, index }) => index === 0
        || index < compared && !source.running && this.turns[index]!.fingerprint === this.fingerprint(source, false, createdAt))) break
      strange = known.length > 0 ? 0 : strange + 1
    }
    this.applyStored(thread, read, place, readAt)
  }

  /** Reads the turns before the loaded ones. Who wants them meanwhile waits for the same page. */
  private loadOlder(history: TimelineHistory): Promise<void> {
    return this.readingOlder ??= this.readOlder(history).finally(() => { this.readingOlder = undefined })
  }

  private async readOlder(history: TimelineHistory): Promise<void> {
    const { epoch, older } = this
    const page = await history.page(older)
    const read = await inSlices(this.prepare(page, this.createdAt, false))
    // What is loaded may have changed or grown meanwhile.
    if (this.epoch !== epoch || this.older !== older) return
    const ids = new Set(read.map(({ id }) => id))
    const loaded = this.turns.filter(({ id }) => !ids.has(id))
    const moved = loaded.length < this.turns.length
    this.turns = [...read.map(source => this.olderTurn(source)), ...loaded]
    this.first -= read.length
    this.older = page.before
    // A turn that had been taken for a newer one stands here.
    if (moved) this.startAgain()
  }

  /** A phone that comes back has more of the chat than its end. */
  private async loadBackTo(turnId: string, history: TimelineHistory): Promise<void> {
    const until = Date.now() + RESUME_MS
    try {
      while (!this.has(turnId) && this.older !== undefined && Date.now() < until) {
        this.project()
        const start = this.startBefore(this.bottom(), RESUME)
        if (start.index > 0 || start.at > 0) return
        await this.loadOlder(history)
      }
    } catch { /* It gets what is there. */ }
  }

  /**
   * Compares the turns of a page and projects those that have changed, in steps. The records are only put
   * into the cache here; they count when the whole reading is applied.
   */
  private *prepare({ turns, place, lateQuestions }: TimelinePage, createdAt: number, newest: boolean): Steps<StoredTurn[]> {
    const prepared: StoredTurn[] = []
    const pendingRead = lateQuestions && Symbol()
    for (const { items, ...turn } of turns) {
      const { id } = turn
      const hash = createHash('sha256').update(JSON.stringify(turn))
      for (const item of items) {
        hash.update(JSON.stringify(item))
        yield
      }
      const running = isRunning(turn) && newest && prepared.length === turns.length - 1
      // CodeX runs one turn at a time. The end of an earlier one was never written.
      if (isRunning(turn) && !running) turn.status = 'interrupted'
      const stored: StoredTurn = { id, turn, items, running, pendingRead, digest: hash.digest('base64'), source: { turnId: id, place } }
      const known = this.turns.findLast(other => other.id === id)
      if (lateQuestions && !running && !known?.live && known?.fingerprint && this.createdAt === createdAt
        && known.records.some(({ event }) => event.data.asked !== undefined)) {
        // The server omits historical questions. Do not briefly remove them on each slow refresh.
        stored.pendingFingerprint = known.fingerprint
      }
      if (known?.fingerprint !== this.fingerprint(stored, running, createdAt)) {
        if (running && (known?.live === undefined || known.live === known.adopted)) stored.live = storedLiveTurn(id, turn, items)
        yield* timelineRecordSteps(stored.live ?? stored, this.contextOf(id, stored.source, createdAt))
      }
      prepared.push(stored)
    }
    if (lateQuestions) {
      // Let this page finish installing before applying its questions. Re-reading the end would miss older
      // pages and can loop indefinitely on a slow drive. A late page must never bring changed turns back.
      void Promise.all([lateQuestions, this.reading, this.readingOlder]).then(async ([restored]) => {
        const changed = restored.filter((turn, index) => turn !== turns[index] || prepared[index]?.pendingFingerprint !== undefined)
        if (changed.length === 0 || this.createdAt !== createdAt) return
        const latest = newest && changed.at(-1) === restored.at(-1)
        const enriched = await inSlices(this.prepare({ turns: changed, place }, createdAt, latest))
        let updated = false
        for (const source of enriched) {
          const before = prepared.find(turn => turn.id === source.id)
          const turn = this.turns.find(turn => turn.id === source.id)
          if (!before || !turn || turn.pendingRead !== pendingRead || turn.fingerprint !== this.fingerprint(before, before.running, createdAt)) continue
          this.applyStoredTurn(turn, source, this.readAt)
          updated = true
        }
        if (updated) {
          this.project()
          for (const follower of this.followers) follower.changed(true)
        }
      }).catch(() => undefined)
    }
    return prepared
  }

  private fingerprint({ id, digest, pendingFingerprint }: StoredTurn, running: boolean, createdAt: number): string {
    return pendingFingerprint ?? JSON.stringify([digest, running, createdAt, this.owner.promptIds(this.threadId, id)])
  }

  /** Takes over the end of the chat as it was read. `before` is where the reading stopped. */
  private applyStored(thread: JsonRecord, read: readonly StoredTurn[], before: HistoryPlace | undefined, readAt: number): void {
    this.project()
    const earlier = this.turns
    const known = new Map(earlier.map(turn => [turn.id, turn]))
    this.createdAt = normalizeTime(thread.createdAt)
    this.readAt = readAt
    const met = read.findIndex(({ id }) => known.has(id))
    const place = met < 0 ? -1 : earlier.indexOf(known.get(read[met]!.id)!)
    // What stands before the part that was read stays, if the chat was loaded there. That part can also reach further back.
    const unread = before !== undefined && met === 0 ? earlier.slice(0, place) : []
    for (const { id } of unread) known.delete(id)
    const kept = this.loaded ? unread : []
    const older = this.loaded && this.older !== undefined && place === 0 ? read.slice(0, met).map(source => this.olderTurn(source)) : []
    const stored = read.slice(older.length).map(source => {
      const turn = known.get(source.id) ?? emptyTurn(source.id)
      known.delete(source.id)
      // CodeX runs one turn at a time, and this one is older than the one that was reported.
      const over = source.running && [...known.values()].some(isUnwritten)
      this.applyStoredTurn(turn, over ? { ...source, running: false, live: undefined, turn: { ...source.turn, status: 'interrupted' } } : source, readAt)
      return turn
    })
    // CodeX may not have stored the last turn yet. Any other that is missing was taken back, or comes before the part that was read.
    // Stored turns can be without a time, so the last one that is known counts.
    const newest = read.reduce((known, { turn }) => normalizeTime(turn.startedAt) || known, 0)
    const unstored = [...known.values()].filter(turn => turn.live !== undefined && normalizeTime(turn.live.turn.startedAt) >= newest
      && (isUnwritten(turn) || turn.adopted === undefined && this.mayBeUnwritten(turn.endedAt, readAt)))
    if (unstored.some(({ live }) => !live!.running)) this.lookAgain()
    const status = string(record(thread.status).type)
    if (status !== undefined && status !== 'active') {
      // Nothing runs there, so this was taken back. But a turn that has only just begun can be newer than the status.
      for (const turn of unstored) if (normalizeTime(turn.live!.turn.startedAt) + this.owner.settleMs < readAt) this.endSoon(turn, 'completed')
    }
    this.turns = [...older, ...kept, ...stored, ...unstored]
    // A question goes with its turn.
    for (const asked of this.owner.questions.in(this.threadId)) {
      if (earlier.some(({ id }) => id === asked.turnId) && !this.has(asked.turnId)) this.owner.questions.close(asked)
    }
    // The same if there is something before what was the beginning of the chat.
    const moved = earlier.some(({ id }, index) => this.turns[older.length + index]?.id !== id)
      || this.loaded && kept.length === 0 && this.older === undefined && before !== undefined
    if (kept.length === 0) this.older = before
    this.first = this.loaded && !moved ? this.first - older.length : before === undefined ? 0 : FAR
    this.loaded = true
    this.project()
    if (moved) this.startAgain()
    else for (const follower of this.followers) follower.changed(true)
  }

  /** Turns were taken back or stand elsewhere: phones start again with a snapshot. */
  private startAgain(): void {
    this.epoch = randomUUID()
    this.revision = 1
    for (const turn of this.turns) Object.assign(turn, { revision: 1, marks: turn.records.map(() => 1) })
    for (const follower of this.followers) follower.changed(true)
  }

  /** A finished turn from before the loaded part. No phone has it, so it is not a change. */
  private olderTurn(source: StoredTurn): Turn {
    const turn = emptyTurn(source.id)
    const records = this.recordsOf(turn, source)
    Object.assign(turn, { records, marks: records.map(() => 0), pendingRead: source.pendingRead, fingerprint: this.fingerprint(source, false, this.createdAt) })
    this.unsent.add(turn)
    return turn
  }

  /** While CodeX writes, what was reported is ahead of the disk. When it had the time for it, the disk counts. */
  private applyStoredTurn(turn: Turn, read: StoredTurn, readAt: number): void {
    turn.pendingRead = read.pendingRead
    const fingerprint = this.fingerprint(read, read.running, this.createdAt)
    if (turn.fingerprint === fingerprint) return
    const { live } = turn
    const source = live === undefined ? read : { ...read, items: withQuestions(read.items, live.items) }
    if (live !== undefined && read.live !== undefined) source.live = { ...read.live, items: withQuestions(read.live.items, live.items) }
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
      const running = source.live ?? storedLiveTurn(source.id, source.turn, source.items)
      // An end that was reported stays.
      turn.live = live?.running === false ? { ...live, items: running.items, storedIds: running.storedIds } : turn.adopted = running
    } else {
      turn.live = undefined
      turn.source = source
    }
    this.changed.add(turn)
  }

  private mayBeUnwritten(endedAt: number | undefined, readAt: number): boolean {
    return endedAt !== undefined && readAt < endedAt + this.owner.settleMs
  }

  private recordsOf(turn: Turn, source: LiveTurn | StoredTurn): CodexTimelineRecord[] {
    return timelineRecords(source, this.contextOf(turn.id, 'digest' in source ? source.source : { turnId: turn.id }, this.createdAt))
  }

  private contextOf(turnId: string, source: PayloadSource, createdAt: number): TimelineRecordContext {
    return {
      threadId: this.threadId,
      createdAt,
      promptIds: this.owner.promptIds(this.threadId, turnId),
      cache: this.cache,
      keep: (id, value, size) => this.owner.payloads.keep(this.threadId, source, id, value, size),
    }
  }

  /**
   * Says with every question what has been answered, and whether the PC still takes an answer. It does so for what
   * CodeX has asked since the PC program runs, until a turn is stopped or fails or the user begins another one with
   * something else. If nothing runs, an answer begins a new turn, and the question says so.
   * Returns the turns that were projected or whose questions have changed.
   */
  private withAnswers(projected: ReadonlyMap<Turn, readonly CodexTimelineRecord[]>): Map<Turn, readonly CodexTimelineRecord[]> {
    const next = new Map(projected)
    const recordsOf = (turn: Turn) => next.get(turn) ?? turn.records
    const say = (turn: Turn, at: number, now: CodexAskedQuestions): void => {
      const records = recordsOf(turn)
      const { event } = records[at]!
      if (JSON.stringify(now) === JSON.stringify(event.data.asked)) return
      next.set(turn, records.with(at, { ...records[at]!, event: { ...event, data: { ...event.data, asked: now } } }))
    }
    const asked: Array<QuestionsInChat & { turn: Turn; at: number; over?: true }> = []
    for (const turn of this.turns) {
      const isRunning = (projected.has(turn) ? turn.live ?? turn.source! : turn).running
      for (const { at, itemId, questions, replies, waiting, isStop } of dialogIn(turn.id, recordsOf(turn))) {
        // Nothing waits in a turn that is over, even if CodeX did not say so.
        if (waiting !== undefined) { if (!isRunning) say(turn, at, { ...waiting, answers: [] }) }
        else if (questions !== undefined) asked.push({ turn, at, turnId: turn.id, itemId, questions, answers: new Map() })
        else if (replies !== undefined) for (const reply of replies) addReply(asked, reply)
        else for (const entry of asked) if (isStop || entry.turn !== turn) entry.over = true
      }
    }
    const waiting = new Set(this.owner.questions.in(this.threadId))
    const startsTurn = this.ownTurnId() === undefined ? { startsTurn: true as const } : {}
    for (const { turn, at, itemId, questions, answers, over } of asked) {
      // CodeX may have given the message another id since it was reported.
      const open = [...waiting].find(entry => entry.turnId === turn.id && (entry.itemId === itemId || JSON.stringify(entry.questions) === JSON.stringify(questions)))
      let isOnItsWay = false
      if (open !== undefined) {
        waiting.delete(open)
        for (const [id, { answer, at, turnId }] of open.sent) {
          if (answers.has(id)) continue
          const taker = this.turns.find(other => other.id === turnId)
          // A new turn may not be known yet. One that is still not stored later was taken back.
          if (taker === undefined ? at + this.owner.settleMs <= this.readAt : taker.live?.running !== true) {
            this.owner.questions.lost(open, id)
            continue
          }
          answers.set(id, answer)
          isOnItsWay = true
        }
      }
      const isOpen = open !== undefined && !over && questions.some(({ id }) => !answers.has(id))
      if (open !== undefined && !isOpen && (over || !isOnItsWay)) this.owner.questions.close(open)
      say(turn, at, askedNow(questions, answers, isOpen ? { requestHandle: open.handle, ...startsTurn } : undefined))
    }
    return next
  }

  /** Projects the turns that have changed and numbers the change. */
  private project(): void {
    const revision = this.revision + 1
    const projected = new Map<Turn, readonly CodexTimelineRecord[]>()
    for (const turn of this.changed) {
      const source = turn.live ?? turn.source
      if (source !== undefined) projected.set(turn, this.recordsOf(turn, source))
    }
    for (const [turn, next] of this.withAnswers(projected)) {
      if (this.unsent.has(turn) && !projected.has(turn)) {
        turn.records = next
        continue
      }
      const source = projected.has(turn) ? turn.live ?? turn.source! : turn
      const records = next.map((value, at) => {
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
    this.unsent.clear()
  }

  private activeTurnId(): string | null {
    return this.turns.findLast(turn => turn.running)?.id ?? null
  }

  private hasMoreBefore({ index, at }: Position): boolean {
    return index > 0 || at > 0 || this.older !== undefined
  }

  private bottom(): Position {
    return { index: this.turns.length - 1, at: this.turns.at(-1)?.records.length ?? 0 }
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
  return { id, running: false, records: [], marks: [], revision: 0 }
}

const isRunning = (turn: JsonRecord): boolean => turn.status === 'inProgress' || turn.status === 'running'
/** It runs according to CodeX, and was not read from the disk. */
const isUnwritten = ({ live, adopted }: Turn): boolean => adopted === undefined && live?.running === true

interface Remark { at: number; itemId: string; questions?: readonly CodexQuestion[]; replies?: readonly QuestionReply[]; waiting?: CodexAskedQuestions; isStop?: true }

const dialogs = new WeakMap<readonly CodexTimelineRecord[], Remark[]>()
/** The questions and the answers among these records, the message that has begun the turn if it is no answer, and an end that is not a normal one. */
function dialogIn(turnId: string, records: readonly CodexTimelineRecord[]): readonly Remark[] {
  let dialog = dialogs.get(records)
  if (dialog === undefined) dialogs.set(records, dialog = records.flatMap(({ event: { type, data } }, at): Remark[] => {
    const itemId = (string(data.id) ?? string(record(data.message).id) ?? '').slice(turnId.length + 1)
    const asked = data.asked as CodexAskedQuestions | undefined
    if (asked?.blocking) {
      const { requestHandle, endsAt: _endsAt, ...waiting } = asked
      return requestHandle === undefined ? [] : [{ at, itemId, waiting }]
    }
    if (asked !== undefined) return [{ at, itemId, questions: asked.questions }]
    if (data.replies !== undefined) return [{ at, itemId, replies: data.replies as QuestionReply[] }]
    if (type === 'turn/end') return record(data.reason).kind === 'completed' ? [] : [{ at, itemId, isStop: true }]
    return type === 'user/message' && data.codexTurnOpener === true ? [{ at, itemId }] : []
  }))
  return dialog
}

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
