import { useCallback, useEffect, useRef, useState } from 'react'
import { createStore } from 'zustand/vanilla'
import {
  selectAntigravityPrimary5hPercent,
  selectAntigravityPrimaryWeeklyPercent,
  type AntigravityUsageData,
} from '../services/antigravity-usage'
import type { CodexRateLimitWindow } from '../services/codex'
import {
  clearDeepSeekBalanceConfig,
  DEFAULT_DEEPSEEK_BALANCE_URL,
  fetchDeepSeekBalance,
  loadDeepSeekBalanceConfig,
  saveDeepSeekBalanceConfig,
  type DeepSeekBalanceConfig,
} from '../services/deepseek-balance'
import { formatSyncPercent, selectCodexWeeklyRemainingPercent } from '../services/quota-format'
import type { AgentBackend } from '../types'
import { useAppStore } from './store'

const REFRESH_TTL_MS = 30_000
const ANTIGRAVITY_REFRESH_TTL_MS = 60_000

export interface EvaSyncQuotaState {
  codexWeeklyPercent?: number
  codexLoadedAt?: number
  codexHostKey?: string
  codexLoading: boolean

  antigravityUsage?: AntigravityUsageData
  antigravityWeeklyPercent?: number
  antigravity5hPercent?: number
  antigravityLoadedAt?: number
  antigravityHostKey?: string
  antigravityLoading: boolean
  antigravityError?: 'hostUpdate' | 'unavailable'

  deepseekConfigLoaded: boolean
  deepseekConfig?: DeepSeekBalanceConfig
  deepseekBalance?: number
  deepseekCurrency?: string
  deepseekPercent?: number
  deepseekLoadedAt?: number
  deepseekLoading: boolean
  deepseekError?: 'unavailable'

  setCodexWindows(windows: readonly CodexRateLimitWindow[], hostKey?: string): void
  refreshCodexQuota(hostKey: string, force?: boolean): Promise<void>
  setAntigravityUsage(usage: AntigravityUsageData, hostKey?: string): void
  refreshAntigravityQuota(hostKey: string, force?: boolean): Promise<void>
  ensureDeepSeekConfigLoaded(): Promise<DeepSeekBalanceConfig | undefined>
  updateDeepSeekConfig(apiKey: string, endpointUrl?: string): Promise<void>
  removeDeepSeekConfig(): Promise<void>
  refreshDeepSeekBalance(force?: boolean): Promise<void>
}

let codexFetchFlight: Promise<void> | undefined
let antigravityFetchFlight: Promise<void> | undefined
let deepseekFetchFlight: Promise<void> | undefined

const evaSyncQuotaStore = createStore<EvaSyncQuotaState>((set, get) => ({
  codexLoading: false,
  antigravityLoading: false,
  deepseekConfigLoaded: false,
  deepseekLoading: false,

  setCodexWindows(windows, hostKey) {
    const weekly = selectCodexWeeklyRemainingPercent(windows)
    set({
      codexWeeklyPercent: weekly,
      codexLoadedAt: Date.now(),
      ...(hostKey !== undefined ? { codexHostKey: hostKey } : {}),
    })
  },

  async refreshCodexQuota(hostKey, force = false) {
    const state = get()
    const now = Date.now()
    if (!force && state.codexHostKey === hostKey && state.codexLoadedAt !== undefined && now - state.codexLoadedAt < REFRESH_TTL_MS) {
      return
    }
    if (codexFetchFlight !== undefined) return codexFetchFlight
    const task = (async () => {
      set({ codexLoading: true })
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 12_000)
      try {
        const storeMod = await import('./store')
        if (typeof storeMod.readCodexRateLimits !== 'function') {
          set({ codexLoading: false, codexHostKey: hostKey, codexLoadedAt: Date.now() })
          return
        }
        const windows = await storeMod.readCodexRateLimits(controller.signal)
        const weekly = selectCodexWeeklyRemainingPercent(windows)
        set({
          codexWeeklyPercent: weekly,
          codexHostKey: hostKey,
          codexLoadedAt: Date.now(),
          codexLoading: false,
        })
      } catch {
        set({ codexLoading: false, codexHostKey: hostKey, codexLoadedAt: Date.now() })
      } finally {
        clearTimeout(timer)
      }
    })().finally(() => {
      if (codexFetchFlight === task) codexFetchFlight = undefined
    })
    codexFetchFlight = task
    return task
  },

  setAntigravityUsage(usage, hostKey) {
    set({
      antigravityUsage: usage,
      antigravityWeeklyPercent: selectAntigravityPrimaryWeeklyPercent(usage),
      antigravity5hPercent: selectAntigravityPrimary5hPercent(usage),
      antigravityLoadedAt: Date.now(),
      antigravityError: undefined,
      ...(hostKey !== undefined ? { antigravityHostKey: hostKey } : {}),
    })
  },

  async refreshAntigravityQuota(hostKey, force = false) {
    const state = get()
    const now = Date.now()
    if (
      !force
      && state.antigravityHostKey === hostKey
      && state.antigravityLoadedAt !== undefined
      && now - state.antigravityLoadedAt < ANTIGRAVITY_REFRESH_TTL_MS
    ) {
      return
    }
    if (antigravityFetchFlight !== undefined) return antigravityFetchFlight
    const task = (async () => {
      set({ antigravityLoading: true, antigravityError: undefined })
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 18_000)
      try {
        const storeMod = await import('./store')
        if (typeof storeMod.readAntigravityUsage !== 'function') {
          set({ antigravityLoading: false, antigravityHostKey: hostKey, antigravityLoadedAt: Date.now() })
          return
        }
        const usage = await storeMod.readAntigravityUsage(controller.signal, force)
        set({
          antigravityUsage: usage,
          antigravityWeeklyPercent: selectAntigravityPrimaryWeeklyPercent(usage),
          antigravity5hPercent: selectAntigravityPrimary5hPercent(usage),
          antigravityHostKey: hostKey,
          antigravityLoadedAt: Date.now(),
          antigravityLoading: false,
          antigravityError: undefined,
        })
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
        set({
          antigravityLoading: false,
          antigravityHostKey: hostKey,
          antigravityLoadedAt: Date.now(),
          antigravityError: code === 'METHOD_NOT_ALLOWED' ? 'hostUpdate' : 'unavailable',
        })
      } finally {
        clearTimeout(timer)
      }
    })().finally(() => {
      if (antigravityFetchFlight === task) antigravityFetchFlight = undefined
    })
    antigravityFetchFlight = task
    return task
  },

  async ensureDeepSeekConfigLoaded() {
    const current = get()
    if (current.deepseekConfigLoaded) return current.deepseekConfig
    const config = await loadDeepSeekBalanceConfig()
    if (get().deepseekConfigLoaded) return get().deepseekConfig
    set({ deepseekConfigLoaded: true, deepseekConfig: config })
    return config
  },

  async updateDeepSeekConfig(apiKey, endpointUrl) {
    const saved = await saveDeepSeekBalanceConfig({ apiKey, endpointUrl })
    deepseekFetchFlight = undefined
    set({
      deepseekConfigLoaded: true,
      deepseekConfig: saved,
      deepseekBalance: undefined,
      deepseekCurrency: undefined,
      deepseekPercent: undefined,
      deepseekLoadedAt: undefined,
      deepseekError: undefined,
      deepseekLoading: false,
    })
    await get().refreshDeepSeekBalance(true)
  },

  async removeDeepSeekConfig() {
    await clearDeepSeekBalanceConfig()
    deepseekFetchFlight = undefined
    set({
      deepseekLoading: false,
      deepseekConfigLoaded: true,
      deepseekConfig: undefined,
      deepseekBalance: undefined,
      deepseekCurrency: undefined,
      deepseekPercent: undefined,
      deepseekLoadedAt: undefined,
      deepseekError: undefined,
    })
  },

  async refreshDeepSeekBalance(force = false) {
    const config = await get().ensureDeepSeekConfigLoaded()
    if (!config || config !== get().deepseekConfig) return
    const state = get()
    const now = Date.now()
    if (!force && state.deepseekLoadedAt !== undefined && now - state.deepseekLoadedAt < REFRESH_TTL_MS) {
      return
    }
    if (deepseekFetchFlight !== undefined) return deepseekFetchFlight
    const task = (async () => {
      set({ deepseekLoading: true, deepseekError: undefined })
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 12_000)
      try {
        const result = await fetchDeepSeekBalance(config, controller.signal)
        if (get().deepseekConfig !== config) return
        set({
          deepseekBalance: result.balance,
          deepseekCurrency: result.currency,
          deepseekPercent: result.percent,
          deepseekLoadedAt: Date.now(),
          deepseekLoading: false,
          deepseekError: undefined,
        })
      } catch {
        if (get().deepseekConfig !== config) return
        set({
          deepseekLoading: false,
          deepseekLoadedAt: Date.now(),
          deepseekError: 'unavailable',
        })
      } finally {
        clearTimeout(timer)
      }
    })().finally(() => {
      if (deepseekFetchFlight === task) deepseekFetchFlight = undefined
    })
    deepseekFetchFlight = task
    return task
  },
}))

function useEvaSyncQuotaSelector<T>(selector: (state: EvaSyncQuotaState) => T): T {
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const [slice, setSlice] = useState<T>(() => selector(evaSyncQuotaStore.getState()))

  useEffect(() => {
    const current = selectorRef.current(evaSyncQuotaStore.getState())
    setSlice(prev => (Object.is(prev, current) ? prev : current))
    return evaSyncQuotaStore.subscribe(nextState => {
      const nextSlice = selectorRef.current(nextState)
      setSlice(prev => (Object.is(prev, nextSlice) ? prev : nextSlice))
    })
  }, [])

  return slice
}

export const useEvaSyncQuotaStore = Object.assign(useEvaSyncQuotaSelector, {
  getState: evaSyncQuotaStore.getState,
  setState: evaSyncQuotaStore.setState,
  subscribe: evaSyncQuotaStore.subscribe,
})

export interface EvaSyncDisplay {
  /** False while there is nothing to ask: no connection, or no key for the balance. */
  available: boolean
  /** A weekly limit in percent, or money. */
  kind: 'weekly' | 'balance'
  syncText: string
  syncPercent?: number
  refresh: () => void
}

/** An amount with the sign of its currency. */
export function formatBalance(balance: number, currency: string | undefined): string {
  return `${currency === 'USD' ? '$' : '¥'}${balance.toFixed(2)}`
}

/**
 * What is left for the active backend:
 * - `harness` (DeepSeek): the balance; 100 fill the battery
 * - `antigravity`: Antigravity Gemini weekly limit remaining percentage
 * - `codex` (and fallback for other host backends): Codex 7-day weekly limit remaining percentage
 */
export function useEvaSyncDisplay(backend?: AgentBackend): EvaSyncDisplay {
  const connected = useAppStore(state => state.connection?.phase === 'connected')
  const codexAvailable = useAppStore(state => state.codexAvailable === true)
  const antigravityAvailable = useAppStore(state => state.antigravityAvailable === true)
  const deviceId = useAppStore(state => state.selectedDevice?.deviceId)

  const codexWeeklyPercent = useEvaSyncQuotaStore(state => state.codexWeeklyPercent)
  const codexHostKey = useEvaSyncQuotaStore(state => state.codexHostKey)
  const antigravityWeeklyPercent = useEvaSyncQuotaStore(state => state.antigravityWeeklyPercent)
  const antigravityHostKey = useEvaSyncQuotaStore(state => state.antigravityHostKey)
  const deepseekPercent = useEvaSyncQuotaStore(state => state.deepseekPercent)
  const deepseekBalance = useEvaSyncQuotaStore(state => state.deepseekBalance)
  const deepseekCurrency = useEvaSyncQuotaStore(state => state.deepseekCurrency)
  const deepseekConfigLoaded = useEvaSyncQuotaStore(state => state.deepseekConfigLoaded)
  const deepseekConfigured = useEvaSyncQuotaStore(state => state.deepseekConfig !== undefined)

  const isHarness = backend === 'harness'
  const isAntigravity = backend === 'antigravity' || (!isHarness && !codexAvailable && antigravityAvailable)
  const hostKey = deviceId ?? 'default'

  useEffect(() => {
    if (isHarness) {
      void evaSyncQuotaStore.getState().refreshDeepSeekBalance(false)
      return
    }
    if (isAntigravity) {
      if (connected && antigravityAvailable) {
        void evaSyncQuotaStore.getState().refreshAntigravityQuota(hostKey, false)
      }
      return
    }
    if (connected && codexAvailable) {
      void evaSyncQuotaStore.getState().refreshCodexQuota(hostKey, false)
    }
  }, [isHarness, isAntigravity, connected, codexAvailable, antigravityAvailable, hostKey, deepseekConfigLoaded, deepseekConfigured])

  const refresh = useCallback(() => {
    if (isHarness) {
      void evaSyncQuotaStore.getState().refreshDeepSeekBalance(true)
      return
    }
    if (isAntigravity) {
      if (connected && antigravityAvailable) {
        void evaSyncQuotaStore.getState().refreshAntigravityQuota(hostKey, true)
      }
      return
    }
    if (connected && codexAvailable) {
      void evaSyncQuotaStore.getState().refreshCodexQuota(hostKey, true)
    }
  }, [isHarness, isAntigravity, connected, codexAvailable, antigravityAvailable, hostKey])

  const syncPercent = isHarness
    ? deepseekPercent
    : isAntigravity
      ? (connected && antigravityAvailable && antigravityHostKey === hostKey ? antigravityWeeklyPercent : undefined)
      : (connected && codexAvailable && (codexHostKey === undefined || codexHostKey === hostKey) ? codexWeeklyPercent : undefined)

  return {
    available: isHarness ? deepseekConfigured : connected && (isAntigravity ? antigravityAvailable : codexAvailable),
    kind: isHarness ? 'balance' : 'weekly',
    syncText: isHarness && deepseekBalance !== undefined ? formatBalance(deepseekBalance, deepseekCurrency) : formatSyncPercent(syncPercent),
    syncPercent,
    refresh,
  }
}

export { DEFAULT_DEEPSEEK_BALANCE_URL }
