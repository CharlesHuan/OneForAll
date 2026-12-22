import type { CodexThreadWriterStatus } from '@dsh-remote/protocol'

export type CodexAvailabilityState = 'occupied' | 'available' | 'unknown'

export interface CodexAvailabilityScope {
  key: string
  threadId: string
}

export interface CodexAvailabilitySnapshot {
  scopeKey?: string
  state: CodexAvailabilityState
  refreshing: boolean
  observedAt?: number
}

const UNKNOWN: CodexAvailabilitySnapshot = { state: 'unknown', refreshing: false }
const refreshListeners = new Set<(threadId: string) => void>()

/** A typed busy rejection may request a fresh observation; it never retries a prompt. */
export function requestCodexAvailabilityRefresh(threadId: string): void {
  for (const listener of refreshListeners) listener(threadId)
}

export function subscribeCodexAvailabilityRefresh(listener: (threadId: string) => void): () => void {
  refreshListeners.add(listener)
  return () => { refreshListeners.delete(listener) }
}

export function codexAvailabilityState(status: CodexThreadWriterStatus): CodexAvailabilityState {
  if (status.remoteOwner === 'other_device'
    || (status.nativeWriter.state === 'detected' && status.nativeWriter.processes.some(process => !process.belongsToHost))) return 'occupied'
  if (status.threadStatus === 'unknown' || status.threadStatus === 'systemError') return 'unknown'
  if (status.nativeWriter.state !== 'not_detected' && status.nativeWriter.state !== 'detected') return 'unknown'
  if (status.nativeWriter.state === 'detected' && status.nativeWriter.processes.length === 0) return 'unknown'
  // Host-local goals and approvals do not identify another client. Without a
  // recorded owner they still prevent us from promising that a new turn can run.
  if (status.remoteOwner === 'none'
    && (status.threadStatus === 'active' || status.hostPendingApproval || status.hostGoal === 'active')) return 'unknown'
  return 'available'
}

/** One in-memory observation, one current read, and no timers without an active scope. */
export function createCodexAvailabilityMonitor({ read, pollMs = 15_000, timeoutMs = 10_000 }: {
  read: (scope: CodexAvailabilityScope, signal: AbortSignal) => Promise<CodexThreadWriterStatus>
  pollMs?: number
  timeoutMs?: number
}) {
  const listeners = new Set<() => void>()
  let scope: CodexAvailabilityScope | undefined
  let snapshot = UNKNOWN
  let epoch = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let flight: { controller: AbortController; epoch: number } | undefined
  let queued = false

  const publish = (next: CodexAvailabilitySnapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const clearPoll = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const begin = () => {
    if (scope === undefined || flight !== undefined) return
    clearPoll()
    queued = false
    const target = scope
    const started = Date.now()
    const currentFlight = { controller: new AbortController(), epoch }
    flight = currentFlight
    const signal = currentFlight.controller.signal
    const current = () => flight === currentFlight && currentFlight.epoch === epoch && scope?.key === target.key
    publish({ ...snapshot, scopeKey: target.key, refreshing: true })
    let deadline: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    const bounded = new Promise<CodexThreadWriterStatus>((resolve, reject) => {
      abort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      signal.addEventListener('abort', abort, { once: true })
      deadline = setTimeout(() => currentFlight.controller.abort(), timeoutMs)
      void Promise.resolve().then(() => {
        if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
        return read(target, signal)
      }).then(resolve, reject)
    })
    void bounded.then(status => {
      if (!current()) return
      if (status.threadId !== target.threadId) throw new Error('Mismatched conversation observation.')
      publish({ scopeKey: target.key, state: codexAvailabilityState(status), refreshing: false, observedAt: status.observedAt })
    }).catch(() => {
      if (current()) publish({ scopeKey: target.key, state: 'unknown', refreshing: false })
    }).finally(() => {
      if (deadline !== undefined) clearTimeout(deadline)
      if (abort !== undefined) signal.removeEventListener('abort', abort)
      if (flight !== currentFlight) return
      flight = undefined
      if (scope === undefined) return
      if (queued || currentFlight.epoch !== epoch) begin()
      else timer = setTimeout(begin, Math.max(0, pollMs - (Date.now() - started)))
    })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setScope(next: CodexAvailabilityScope | undefined) {
      if (scope?.key === next?.key && scope?.threadId === next?.threadId) return
      scope = next
      epoch += 1
      clearPoll()
      queued = next !== undefined
      publish(next === undefined ? UNKNOWN : { scopeKey: next.key, state: 'unknown', refreshing: false })
      if (flight !== undefined) flight.controller.abort()
      else begin()
    },
    refresh() {
      if (scope === undefined || queued) return
      clearPoll()
      epoch += 1
      publish({ scopeKey: scope.key, state: 'unknown', refreshing: false })
      if (flight !== undefined) {
        queued = true
        flight.controller.abort()
      } else begin()
    },
  }
}
