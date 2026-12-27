import {
  CODEX_TIMELINE_METHOD,
  type CodexTimelineChange,
  type CodexTimelineCursor,
  type CodexTimelineRecord,
  type CodexTimelineUpdate,
} from '@dsh-remote/protocol'
import { compactHistory } from '../compact-history.js'
import { array, record, string } from './virtual-values.js'

export type CodexFrame = { method: string; params: unknown }

export interface FollowerOptions {
  publish: (frame: CodexFrame) => Promise<void>
  /** Whether this phone asked for short tool texts to save data. */
  compact: () => boolean
}

interface TimelineSource {
  readonly epoch: string
  updateFor(cursor: CodexTimelineCursor | undefined): CodexTimelineUpdate
  updateSince(revision: number): CodexTimelineUpdate
}

const FRAME_BYTES = 256 * 1024
const RETRY_MS = 1_000

/** Frames that a phone with a timeline still receives as they are. The timeline has everything else about turns and items. */
export const isTimelineCompanion = (method: string): boolean => method.endsWith('/requestApproval') || method === 'serverRequest/resolved'
  || method.startsWith('thread/') && method !== 'thread/status/changed'

/** Sends one phone what it lacks, one update after the other. A slow connection gets fewer and larger updates. */
export class CodexTimelineFollower {
  private sending: Promise<void> = Promise.resolve()
  private waiting?: Promise<void>
  /** What the phone has. Unknown until a first update has arrived completely. */
  private sent?: { epoch: string; revision: number }
  /** The texts that still grow, as the phone has them. */
  private readonly texts = new Map<string, string>()
  private timer?: ReturnType<typeof setTimeout>
  private lastUpdate = 0
  private closed = false

  constructor(
    private readonly timeline: TimelineSource,
    private readonly options: FollowerOptions,
    private readonly intervalMs: number,
    private readonly onClose: () => void,
  ) {}

  start(cursor: CodexTimelineCursor | undefined): Promise<void> {
    return this.inOrder(() => this.send(this.timeline.updateFor(cursor)))
  }

  changed(urgent: boolean): void {
    if (urgent || this.timer === undefined) this.schedule(urgent ? 0 : Math.max(0, this.lastUpdate + this.intervalMs - Date.now()))
  }

  flush(): Promise<void> {
    // One that has not begun yet will send this change too.
    return this.waiting ??= this.inOrder(() => {
      this.waiting = undefined
      return this.sendChanges()
    })
  }

  /** Sends another frame after everything that has happened before it. */
  forward(frame: CodexFrame): Promise<void> {
    return this.inOrder(async () => {
      await this.sendChanges()
      await this.options.publish(frame)
    })
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    this.onClose()
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer)
    if (this.closed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush().catch(() => this.schedule(RETRY_MS))
    }, delay)
    this.timer.unref?.()
  }

  private inOrder(action: () => Promise<void>): Promise<void> {
    const next = this.sending.then(() => this.closed ? undefined : action())
    this.sending = next.catch(() => undefined)
    return next
  }

  private async sendChanges(): Promise<void> {
    if (this.sent?.epoch !== this.timeline.epoch) return this.send(this.timeline.updateFor(undefined))
    const { revision } = this.sent
    const update = this.timeline.updateSince(revision)
    if (update.revision !== revision) await this.send(update)
  }

  private async send(update: CodexTimelineUpdate): Promise<void> {
    if (update.base === undefined) this.texts.clear()
    const parts = inParts(update.changes.map(change => this.onlyNewText(this.options.compact() ? compactChange(change) : change)))
    this.sent = undefined
    for (const [index, changes] of parts.entries()) {
      if (this.closed) return
      const params: CodexTimelineUpdate = { ...update, changes, ...(parts.length === 1 ? {} : { part: { index, count: parts.length } }) }
      await this.options.publish({ method: CODEX_TIMELINE_METHOD, params })
    }
    this.sent = { epoch: update.epoch, revision: update.revision }
    this.lastUpdate = Date.now()
  }

  private onlyNewText(change: CodexTimelineChange): CodexTimelineChange {
    let more: CodexTimelineChange | undefined
    change.records?.forEach((value, offset) => {
      const key = `${change.turnId}:${change.at + offset}`
      const known = this.texts.get(key)
      this.texts.delete(key)
      if (value.event.data.streaming !== true) return
      const text = string(record(array(record(value.event.data.message).content)[0]).text) ?? ''
      this.texts.set(key, text)
      if (!known || change.records!.length > 1 || !text.startsWith(known)) return
      const { records: _records, ...place } = change
      more = { ...place, append: { length: known.length, text: text.slice(known.length) } }
    })
    return more ?? change
  }
}

const sizes = new WeakMap<CodexTimelineRecord, number>()
export function sizeOfRecord(value: CodexTimelineRecord): number {
  let size = sizes.get(value)
  if (size === undefined) sizes.set(value, size = JSON.stringify(value).length)
  return size
}

export const sizeOfChange = ({ append, records = [] }: CodexTimelineChange): number =>
  append?.text.length ?? records.reduce((sum, value) => sum + sizeOfRecord(value), 0)

const compacted = new WeakMap<CodexTimelineRecord, CodexTimelineRecord>()
function compactChange(change: CodexTimelineChange): CodexTimelineChange {
  return { ...change, records: change.records?.map(value => {
    let result = compacted.get(value)
    if (result === undefined) compacted.set(value, result = compactHistory(value))
    return result
  }) }
}

/** Several frames for a large update, so that approvals and answers to other requests are not held up. */
function inParts(changes: readonly CodexTimelineChange[]): CodexTimelineChange[][] {
  const parts: CodexTimelineChange[][] = [[]]
  let bytes = 0
  const partFor = (size: number) => {
    if (bytes > 0 && bytes + size > FRAME_BYTES) { parts.push([]); bytes = 0 }
    bytes += size
    return parts.at(-1)!
  }
  for (const change of changes) {
    if (change.append !== undefined || change.records!.length === 0) { partFor(sizeOfChange(change)).push(change); continue }
    let part: CodexTimelineChange[] | undefined
    let records: CodexTimelineRecord[] = []
    change.records!.forEach((value, offset) => {
      const next = partFor(sizeOfRecord(value))
      if (next !== part) {
        part = next
        records = []
        part.push({ ...change, at: change.at + offset, records })
      }
      records.push(value)
    })
  }
  return parts
}
