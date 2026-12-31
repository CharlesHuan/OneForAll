import { isRecoverableTransportError, isRpcTimeoutError } from '../lib/errors'
import type { WorkspaceFileStat } from './session-tools'

const MAX_CACHE_ENTRIES = 256
const MAX_CONCURRENT_STATS = 3

export type StatLookupOutcome =
  | { status: 'ok'; bytes?: number; absolutePath?: string }
  /** `reason` is the Host's own word for a refusal, for example `not-found` or `outside-root`. */
  | { status: 'missing'; reason?: string }

export type StatFetcher = (sessionId: string, path: string, signal?: AbortSignal) => Promise<WorkspaceFileStat>

interface Waiter {
  promise: Promise<StatLookupOutcome>
  /** How many still want to know. */
  wanted: number
  started: boolean
  run: () => void
  resolve: (outcome: StatLookupOutcome) => void
}

/**
 * Bounded in-memory LRU + deduplicated queue for lazy `workspaceFiles/stat`
 * byte lookups on the files a chat names. Cleared on disconnect.
 */
export class FileStatCache {
  private readonly cache = new Map<string, StatLookupOutcome>()
  private readonly inflight = new Map<string, Waiter>()
  private queue: Waiter[] = []
  private activeCount = 0
  private generation = 0

  private key(generation: number, sessionId: string, path: string): string {
    return `${generation}\u0000${sessionId}\u0000${path}`
  }

  get(generation: number, sessionId: string, path: string): StatLookupOutcome | undefined {
    const key = this.key(generation, sessionId, path)
    const entry = this.cache.get(key)
    if (entry === undefined) return undefined
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry
  }

  set(generation: number, sessionId: string, path: string, outcome: StatLookupOutcome): void {
    this.cacheOutcome(this.key(generation, sessionId, path), outcome)
  }

  private cacheOutcome(key: string, outcome: StatLookupOutcome): void {
    this.cache.delete(key)
    this.cache.set(key, outcome)
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
  }

  clear(): void {
    this.generation += 1
    this.cache.clear()
    this.inflight.clear()
    while (this.queue.length > 0) {
      const waiter = this.queue.shift()
      waiter?.resolve({ status: 'missing' })
    }
    this.activeCount = 0
  }

  /** A turn may have written, changed or deleted any of the files. Answers that are still on their way are no longer kept. */
  forget(): void {
    this.cache.clear()
    for (const [key, waiter] of this.inflight) if (waiter.started) this.inflight.delete(key)
  }

  /** Asks once for everybody who wants to know. When the last of them leaves, a request that has not been sent yet never is. */
  async lookup(
    generation: number,
    sessionId: string,
    path: string,
    fetcher: StatFetcher,
    signal?: AbortSignal,
  ): Promise<StatLookupOutcome> {
    const cached = this.get(generation, sessionId, path)
    if (cached !== undefined) return cached

    const key = this.key(generation, sessionId, path)
    const waiter = this.inflight.get(key) ?? this.enqueue(key, sessionId, path, fetcher)
    waiter.wanted += 1
    signal?.addEventListener('abort', () => {
      waiter.wanted -= 1
      if (waiter.wanted > 0 || waiter.started) return
      this.queue = this.queue.filter(queued => queued !== waiter)
      if (this.inflight.get(key) === waiter) this.inflight.delete(key)
      waiter.resolve({ status: 'missing' })
    }, { once: true })
    return waiter.promise
  }

  private enqueue(key: string, sessionId: string, path: string, fetcher: StatFetcher): Waiter {
    const epoch = this.generation
    const waiter = { wanted: 0, started: false } as Waiter
    waiter.promise = new Promise<StatLookupOutcome>(resolve => {
      waiter.resolve = resolve
      waiter.run = () => {
        waiter.started = true
        if (epoch !== this.generation) {
          resolve({ status: 'missing' })
          return
        }
        const keep = (outcome: StatLookupOutcome) => {
          if (epoch === this.generation && this.inflight.get(key) === waiter) this.cacheOutcome(key, outcome)
          resolve(outcome)
        }
        this.activeCount += 1
        void Promise.resolve()
          .then(() => fetcher(sessionId, path))
          .then(
            stat => {
              const outcome: StatLookupOutcome = {
                status: 'ok',
                ...(typeof stat.bytes === 'number' && Number.isFinite(stat.bytes) && stat.bytes >= 0 ? { bytes: stat.bytes } : {}),
                ...(typeof stat.absolutePath === 'string' ? { absolutePath: stat.absolutePath } : {}),
              }
              keep(outcome)
            },
            (error: unknown) => {
              const reason = (error as { details?: { reason?: unknown } } | undefined)?.details?.reason
              // A lost connection or a slow line says nothing about the file.
              if (isRpcTimeoutError(error) || isRecoverableTransportError(error)) resolve({ status: 'missing' })
              else keep({ status: 'missing', ...(typeof reason === 'string' ? { reason } : {}) })
            },
          )
          .finally(() => {
            if (this.inflight.get(key) === waiter) {
              this.inflight.delete(key)
            }
            if (epoch === this.generation) {
              this.activeCount = Math.max(0, this.activeCount - 1)
              this.drain(epoch)
            }
          })
      }
    })
    this.inflight.set(key, waiter)
    if (this.activeCount < MAX_CONCURRENT_STATS) waiter.run()
    else this.queue.push(waiter)
    return waiter
  }

  private drain(epoch: number): void {
    while (epoch === this.generation && this.activeCount < MAX_CONCURRENT_STATS && this.queue.length > 0) {
      const next = this.queue.shift()
      next?.run()
    }
  }
}

export const sessionFileStatCache = new FileStatCache()
