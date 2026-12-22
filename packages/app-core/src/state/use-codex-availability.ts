import { useCallback, useSyncExternalStore } from 'react'
import { AppState as NativeAppState } from 'react-native'
import {
  createCodexAvailabilityMonitor,
  subscribeCodexAvailabilityRefresh,
  type CodexAvailabilityScope,
  type CodexAvailabilityState,
} from '../services/codex-availability'
import type { RemoteSession } from '../types'
import { getConnectionGeneration, readCodexWriterStatus, supportsCodexWriterStatus, useAppStore } from './store'
import type { AppState } from './store-state'

export interface CodexAvailability {
  state: CodexAvailabilityState
  refreshing: boolean
  observedAt?: number
  refresh: () => void
}

let consumers = 0
let foreground = false
let stopObserving: (() => void) | undefined

function scopeFor(state: AppState): CodexAvailabilityScope | undefined {
  const session = state.selectedSession
  if (!foreground || state.connection.phase !== 'connected' || !supportsCodexWriterStatus()
    || session?.backend !== 'codex' || !session.nativeId || !state.config?.baseUrl
    || !state.identity?.publicKey || !state.selectedDevice?.identityKey) return undefined
  return {
    key: JSON.stringify([
      state.config.baseUrl, state.config.account, state.account, state.identity.deviceId, state.identity.publicKey,
      state.selectedDevice.deviceId, state.selectedDevice.identityKey, session.sessionId, session.nativeId, getConnectionGeneration(),
    ]),
    threadId: session.nativeId,
  }
}

// Constructing this module starts no subscriptions, timers or network requests.
const monitor = createCodexAvailabilityMonitor({
  read: (scope, signal) => {
    if (consumers === 0 || scopeFor(useAppStore.getState())?.key !== scope.key) {
      return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    return readCodexWriterStatus(scope.threadId, signal)
  },
})

function subscribe(listener: () => void): () => void {
  const remove = monitor.subscribe(listener)
  consumers += 1
  if (consumers === 1) {
    foreground = NativeAppState.currentState === 'active'
    const reconcile = () => monitor.setScope(scopeFor(useAppStore.getState()))
    const removeStore = useAppStore.subscribe(reconcile)
    const appState = NativeAppState.addEventListener('change', phase => {
      foreground = phase === 'active'
      reconcile()
    })
    const removeRefresh = subscribeCodexAvailabilityRefresh(threadId => {
      if (scopeFor(useAppStore.getState())?.threadId === threadId) monitor.refresh()
    })
    stopObserving = () => {
      removeStore()
      appState.remove()
      removeRefresh()
      monitor.setScope(undefined)
      foreground = false
    }
    reconcile()
  }
  return () => {
    remove()
    consumers -= 1
    if (consumers === 0) {
      stopObserving?.()
      stopObserving = undefined
    }
  }
}

export function refreshCodexAvailability(): void {
  if (consumers > 0 && scopeFor(useAppStore.getState()) !== undefined) monitor.refresh()
}

/** Only the selected Codex conversation can activate the shared polling service. */
export function useCodexAvailability(session?: RemoteSession): CodexAvailability {
  const selectedKey = useAppStore(state => JSON.stringify([
    state.config?.baseUrl, state.config?.account, state.account, state.identity?.deviceId, state.identity?.publicKey,
    state.selectedDevice?.deviceId, state.selectedDevice?.identityKey, state.selectedSession?.sessionId,
    state.selectedSession?.backend, state.selectedSession?.nativeId, state.connection.phase, getConnectionGeneration(), supportsCodexWriterStatus(),
  ]))
  const selected = useAppStore.getState().selectedSession
  const eligible = session?.backend === 'codex' && session.nativeId !== undefined
    && selected?.sessionId === session.sessionId && selected.backend === 'codex' && selected.nativeId === session.nativeId
  const subscribeCurrent = useCallback((listener: () => void) => eligible ? subscribe(listener) : () => undefined, [eligible, selectedKey])
  const snapshot = useSyncExternalStore(subscribeCurrent, monitor.getSnapshot, monitor.getSnapshot)
  const current = eligible ? scopeFor(useAppStore.getState()) : undefined
  const fresh = current !== undefined && snapshot.scopeKey === current.key
  const refresh = useCallback(() => {
    const target = useAppStore.getState().selectedSession
    if (session?.backend === 'codex' && target?.sessionId === session.sessionId && target.nativeId === session.nativeId) refreshCodexAvailability()
  }, [session?.backend, session?.sessionId, session?.nativeId])
  return {
    state: fresh ? snapshot.state : 'unknown', refreshing: fresh && snapshot.refreshing,
    ...(fresh && snapshot.observedAt !== undefined ? { observedAt: snapshot.observedAt } : {}), refresh,
  }
}
