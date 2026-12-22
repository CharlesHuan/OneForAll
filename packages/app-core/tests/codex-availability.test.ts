import type { CodexThreadWriterStatus } from '@dsh-remote/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { codexAvailabilityState, createCodexAvailabilityMonitor } from '../src/services/codex-availability'

const status = (patch: Partial<CodexThreadWriterStatus> = {}): CodexThreadWriterStatus => ({
  threadId: 'thread-1', observedAt: 1_800_000_000_000,
  threadStatus: 'idle', remoteOwner: 'none', hostPendingApproval: false, hostGoal: 'unknown',
  nativeWriter: { state: 'not_detected', processes: [] }, ...patch,
})
const owned = (belongsToHost: boolean): CodexThreadWriterStatus['nativeWriter'] => ({
  state: 'detected', processes: [{ pid: 42, name: 'codex.exe', parentName: null, belongsToHost }],
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
afterEach(() => vi.useRealTimers())

describe('Codex availability connection state machine', () => {
  it('uses confirmed ownership while keeping uncertain or unowned host activity unknown', async () => {
    const rows: Array<{ name: string; patch: Partial<CodexThreadWriterStatus>; expected: string }> = [
      { name: 'idle without a native owner', patch: {}, expected: 'available' },
      { name: 'not loaded without a native owner', patch: { threadStatus: 'notLoaded' }, expected: 'available' },
      { name: 'other Remote owner wins over unknown native state', patch: { remoteOwner: 'other_device', threadStatus: 'unknown', nativeWriter: { state: 'unavailable', processes: [] } }, expected: 'occupied' },
      { name: 'external native owner wins over unknown thread status', patch: { threadStatus: 'unknown', nativeWriter: owned(false) }, expected: 'occupied' },
      { name: 'current Remote app-server lock can continue', patch: { nativeWriter: owned(true) }, expected: 'available' },
      { name: 'unknown thread state cannot promise availability', patch: { threadStatus: 'unknown' }, expected: 'unknown' },
      { name: 'system error cannot promise availability', patch: { threadStatus: 'systemError', nativeWriter: owned(true) }, expected: 'unknown' },
      { name: 'unsupported native query stays unknown', patch: { nativeWriter: { state: 'unsupported', processes: [] } }, expected: 'unknown' },
      { name: 'unavailable native query stays unknown', patch: { nativeWriter: { state: 'unavailable', processes: [] } }, expected: 'unknown' },
      { name: 'unowned active turn is not confirmed external occupation', patch: { threadStatus: 'active' }, expected: 'unknown' },
      { name: 'unowned pending approval is not confirmed external occupation', patch: { hostPendingApproval: true }, expected: 'unknown' },
      { name: 'unowned active goal is not confirmed external occupation', patch: { hostGoal: 'active' }, expected: 'unknown' },
      { name: 'this device can continue its active turn', patch: { remoteOwner: 'this_device', threadStatus: 'active', nativeWriter: owned(true) }, expected: 'available' },
      { name: 'this device can handle its approval', patch: { remoteOwner: 'this_device', hostPendingApproval: true }, expected: 'available' },
      { name: 'this device can continue its goal', patch: { remoteOwner: 'this_device', hostGoal: 'active' }, expected: 'available' },
    ]
    await runScenarios(rows.map(row => ({ name: row.name, run: () => expect(codexAvailabilityState(status(row.patch))).toBe(row.expected) })))
  })

  it('clears observations on every identity scope change and ignores cancelled old responses', async () => {
    vi.useFakeTimers()
    await runScenarios(['server', 'account', 'identity', 'host', 'session', 'generation', 'inactive'].map(change => ({
      name: change,
      run: async () => {
        const first = deferred<CodexThreadWriterStatus>()
        const second = deferred<CodexThreadWriterStatus>()
        const signals: AbortSignal[] = []
        const read = vi.fn((_scope, signal: AbortSignal) => {
          signals.push(signal)
          return signals.length === 1 ? first.promise : second.promise
        })
        const monitor = createCodexAvailabilityMonitor({ read })
        expect(read).not.toHaveBeenCalled()
        monitor.setScope({ key: 'initial', threadId: 'thread-1' })
        await vi.advanceTimersByTimeAsync(0)
        monitor.setScope(change === 'inactive' ? undefined : { key: `changed-${change}`, threadId: 'thread-2' })
        expect(monitor.getSnapshot().state).toBe('unknown')
        expect(signals[0]?.aborted).toBe(true)
        await vi.advanceTimersByTimeAsync(0)
        first.resolve(status({ nativeWriter: owned(false) }))
        second.resolve(status({ threadId: 'thread-2' }))
        await vi.advanceTimersByTimeAsync(0)
        expect(monitor.getSnapshot().state).toBe(change === 'inactive' ? 'unknown' : 'available')
        monitor.setScope(undefined)
        expect(monitor.getSnapshot()).toEqual({ state: 'unknown', refreshing: false })
        const count = read.mock.calls.length
        await vi.advanceTimersByTimeAsync(60_000)
        expect(read).toHaveBeenCalledTimes(count)
        expect(vi.getTimerCount()).toBe(0)
      },
    })))
  })

  it('coalesces refreshes, bounds reads, polls only an active scope and clears stale green on failure', async () => {
    vi.useFakeTimers()
    const pending = deferred<CodexThreadWriterStatus>()
    const signals: AbortSignal[] = []
    const read = vi.fn((_scope, signal: AbortSignal) => {
      signals.push(signal)
      if (signals.length === 1) return pending.promise
      if (signals.length === 2) return Promise.resolve(status())
      if (signals.length === 3) return Promise.reject(new Error('Read failed'))
      return new Promise<CodexThreadWriterStatus>(() => undefined)
    })
    const monitor = createCodexAvailabilityMonitor({ read })
    monitor.setScope({ key: 'current', threadId: 'thread-1' })
    await vi.advanceTimersByTimeAsync(0)
    monitor.refresh()
    monitor.refresh()
    monitor.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(2)
    expect(monitor.getSnapshot().state).toBe('available')
    pending.resolve(status({ nativeWriter: owned(false) }))
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.getSnapshot().state).toBe('available')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(read).toHaveBeenCalledTimes(3)
    expect(monitor.getSnapshot()).toMatchObject({ state: 'unknown', refreshing: false })
    expect(monitor.getSnapshot().observedAt).toBeUndefined()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(read).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signals.at(-1)?.aborted).toBe(true)
    expect(monitor.getSnapshot()).toMatchObject({ state: 'unknown', refreshing: false })
    monitor.setScope(undefined)
    expect(vi.getTimerCount()).toBe(0)
  })
})
