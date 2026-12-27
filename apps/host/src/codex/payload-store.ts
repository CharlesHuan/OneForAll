import { withoutPictureBytes } from './codex-image-codec.js'
import type { LiveItem } from './live-turn.js'
import { timelineRecords } from './timeline-records.js'

const MAX_KEPT = 64 * 1024 * 1024
const MAX_KNOWN = 20_000

/**
 * Picture bytes and other large parts of a chat stay on the PC until a phone asks for one. The latest are kept
 * in memory; of the others only the turn is remembered, so that one turn has to be read again and not the chat.
 * Whoever asks must be allowed to read the chat; the store itself grants nothing.
 */
export class CodexPayloadStore {
  private readonly kept = new Map<string, { value: unknown; size: number }>()
  private readonly turns = new Map<string, string>()
  private size = 0

  constructor(private readonly maxKept = MAX_KEPT) {}

  keep(threadId: string, turnId: string, id: string, value: unknown, size: number): void {
    const key = keyOf(threadId, id)
    this.turns.delete(key)
    this.turns.set(key, turnId)
    if (this.turns.size > MAX_KNOWN) this.turns.delete(this.turns.keys().next().value!)
    this.drop(key)
    if (size > this.maxKept / 2) return
    this.kept.set(key, { value, size })
    this.size += size
    for (const oldest of this.kept.keys()) {
      if (this.size <= this.maxKept) break
      this.drop(oldest)
    }
  }

  /** The same value with references in the place of its pictures. */
  withoutPictures(threadId: string, turnId: string, value: unknown): unknown {
    return withoutPictureBytes(value, (id, picture) => this.keep(threadId, turnId, id, picture, picture.data.length))
  }

  /** Everything large in a stored turn by its id. */
  keepTurn(threadId: string, turnId: string, items: unknown): Map<string, unknown> {
    const found = new Map<string, unknown>()
    const keep = (id: string, value: unknown, size: number) => {
      found.set(id, value)
      this.keep(threadId, turnId, id, value, size)
    }
    const withReferences = withoutPictureBytes(items, (id, picture) => keep(id, picture, picture.data.length))
    timelineRecords({ id: turnId, turn: {}, items: withReferences as LiveItem[], running: false }, { threadId, createdAt: 0, promptIds: [], keep })
    return found
  }

  find(threadId: string, id: string): unknown {
    const key = keyOf(threadId, id)
    const entry = this.kept.get(key)
    if (entry === undefined) return undefined
    this.kept.delete(key)
    this.kept.set(key, entry)
    return entry.value
  }

  turnOf(threadId: string, id: string): string | undefined {
    return this.turns.get(keyOf(threadId, id))
  }

  clear(): void {
    this.kept.clear()
    this.turns.clear()
    this.size = 0
  }

  private drop(key: string): void {
    this.size -= this.kept.get(key)?.size ?? 0
    this.kept.delete(key)
  }
}

const keyOf = (threadId: string, id: string): string => JSON.stringify([threadId, id])
