import { atOnce, type Steps } from '../event-loop.js'
import { withoutPictureSteps } from './codex-image-codec.js'
import type { HistoryPlace } from './history-reader.js'
import type { JsonRecord } from './virtual-values.js'

const MAX_KEPT = 64 * 1024 * 1024
const MAX_KNOWN = 20_000

/** Where a stored value comes from: its turn, and the page with which that was read. */
export interface PayloadSource { readonly turnId: string; readonly place?: HistoryPlace }

/**
 * Picture bytes and other large parts of a chat stay on the PC until a phone asks for one. The latest are kept
 * in memory; of the others only the place is remembered, so that one page has to be read again and not the chat.
 * Whoever asks must be allowed to read the chat; the store itself grants nothing.
 */
export class CodexPayloadStore {
  private readonly kept = new Map<string, { value: unknown; size: number }>()
  private readonly sources = new Map<string, PayloadSource>()
  private size = 0

  constructor(readonly maxKept = MAX_KEPT) {}

  keep(threadId: string, source: PayloadSource, id: string, value: unknown, size: number): void {
    this.remember(threadId, source, id)
    const key = keyOf(threadId, id)
    this.drop(key)
    if (size > this.maxKept / 2) return
    this.kept.set(key, { value, size })
    this.size += size
    for (const oldest of this.kept.keys()) {
      if (this.size <= this.maxKept) break
      this.drop(oldest)
    }
  }

  remember(threadId: string, source: PayloadSource, id: string): void {
    const key = keyOf(threadId, id)
    this.sources.delete(key)
    this.sources.set(key, source)
    if (this.sources.size > MAX_KNOWN) this.sources.delete(this.sources.keys().next().value!)
  }

  /** The same value with references in the place of its pictures. */
  withoutPictures(threadId: string, turnId: string, value: unknown): unknown {
    return atOnce(this.take(threadId, { turnId }, value))
  }

  *take<T>(threadId: string, source: PayloadSource, value: T): Steps<T> {
    return (yield* withoutPictureSteps(value, (id, picture) => this.keep(threadId, source, id, picture, picture.data.length))) as T
  }

  find(threadId: string, id: string): unknown {
    const key = keyOf(threadId, id)
    const entry = this.kept.get(key)
    if (entry === undefined) return undefined
    this.kept.delete(key)
    this.kept.set(key, entry)
    return entry.value
  }

  sourceOf(threadId: string, id: string): PayloadSource | undefined {
    return this.sources.get(keyOf(threadId, id))
  }

  clear(): void {
    this.kept.clear()
    this.sources.clear()
    this.size = 0
  }

  private drop(key: string): void {
    this.size -= this.kept.get(key)?.size ?? 0
    this.kept.delete(key)
  }
}

/**
 * Looks for one value while a chat is read. What stands around it is kept with it: a phone that shows one
 * picture asks for the next ones too, and together they can be larger than the store.
 */
export class CodexPayloadSearch {
  found: unknown
  /** Nothing else needs to be read. */
  done = false
  private before: Array<Parameters<CodexPayloadStore['keep']>> = []
  private size = 0

  constructor(private readonly store: CodexPayloadStore, private readonly threadId: string, private readonly wanted: string) {}

  readonly keep = (source: PayloadSource, id: string, value: unknown, size: number): void => {
    this.store.remember(this.threadId, source, id)
    const neighbours = this.store.maxKept * 3 / 8
    if (this.found === undefined && id !== this.wanted) {
      this.before.push([this.threadId, source, id, value, size])
      this.size += size
      while (this.size > neighbours) this.size -= this.before.shift()![4]
      return
    }
    if (this.found === undefined) {
      this.found = value
      for (const entry of this.before) this.store.keep(...entry)
      this.before = []
      this.size = 0
    } else {
      this.size += size
      this.done ||= this.size > neighbours
      if (this.done) return
    }
    this.store.keep(this.threadId, source, id, value, size)
  }

  /** The items with references in the place of their pictures. */
  *take(source: PayloadSource, items: JsonRecord[]): Steps<JsonRecord[]> {
    const taken: JsonRecord[] = []
    for (const item of items) {
      if (this.done) break
      taken.push((yield* withoutPictureSteps(item, (id, picture) => this.keep(source, id, picture, picture.data.length))) as JsonRecord)
    }
    return taken
  }
}

const keyOf = (threadId: string, id: string): string => JSON.stringify([threadId, id])
