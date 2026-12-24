import { useCallback, useEffect, useRef, useState } from 'react'
import { createStore } from 'zustand/vanilla'
import { strings } from '../locales/i18n'
import {
  formatAntigravityGroupTitle,
  selectAntigravityGroup,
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

/** A running request. One for another computer takes its place, and its answer then no longer counts. */
interface Flight { hostKey: string; task: Promise<void> }

let codexFetchFlight: Flight | undefined
let antigravityFetchFlight: Flight | undefined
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
    if (codexFetchFlight?.hostKey === hostKey) return codexFetchFlight.task
    const flight: Flight = { hostKey, task: Promise.resolve() }
    codexFetchFlight = flight
    // The figure of another computer goes now. If this one does not answer, there is none.
    set({ codexLoading: true, codexHostKey: hostKey, ...(state.codexHostKey === hostKey ? {} : { codexWeeklyPercent: undefined }) })
    flight.task = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 12_000)
      let answer: Pick<EvaSyncQuotaState, 'codexWeeklyPercent'> = {}
      try {
        const storeMod = await import('./store')
        if (typeof storeMod.readCodexRateLimits === 'function') {
          answer = { codexWeeklyPercent: selectCodexWeeklyRemainingPercent(await storeMod.readCodexRateLimits(controller.signal)) }
        }
      } catch {
        // The last figure of this computer stays.
      } finally {
        clearTimeout(timer)
      }
      if (codexFetchFlight !== flight) return
      codexFetchFlight = undefined
      set({ codexLoading: false, ...(get().codexHostKey === hostKey ? { ...answer, codexLoadedAt: Date.now() } : {}) })
    })()
    return flight.task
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
    if (antigravityFetchFlight?.hostKey === hostKey) return antigravityFetchFlight.task
    const flight: Flight = { hostKey, task: Promise.resolve() }
    antigravityFetchFlight = flight
    set({
      antigravityLoading: true,
      antigravityError: undefined,
      antigravityHostKey: hostKey,
      ...(state.antigravityHostKey === hostKey ? {}
        : { antigravityUsage: undefined, antigravityWeeklyPercent: undefined, antigravity5hPercent: undefined }),
    })
    flight.task = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 18_000)
      let answer: Partial<EvaSyncQuotaState> = {}
      try {
        const storeMod = await import('./store')
        if (typeof storeMod.readAntigravityUsage === 'function') {
          const usage = await storeMod.readAntigravityUsage(controller.signal, force)
          answer = {
            antigravityUsage: usage,
            antigravityWeeklyPercent: selectAntigravityPrimaryWeeklyPercent(usage),
            antigravity5hPercent: selectAntigravityPrimary5hPercent(usage),
          }
        }
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
        answer = { antigravityError: code === 'METHOD_NOT_ALLOWED' ? 'hostUpdate' : 'unavailable' }
      } finally {
        clearTimeout(timer)
      }
      if (antigravityFetchFlight !== flight) return
      antigravityFetchFlight = undefined
      set({ antigravityLoading: false, ...(get().antigravityHostKey === hostKey ? { ...answer, antigravityLoadedAt: Date.now() } : {}) })
    })()
    return flight.task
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
  /** False while there is nothing to ask: a platform without such a figure, no connection, or no key for the balance. */
  available: boolean
  /** Names the figure: a balance, or a weekly limit and the models it is for. */
  label: string
  syncText: string
  syncPercent?: number
  refresh: () => void
}

/** An amount with the sign of its currency. */
export function formatBalance(balance: number, currency: string | undefined): string {
  return `${currency === 'USD' ? '$' : '¥'}${balance.toFixed(2)}`
}

/**
 * What is left for a platform. Only three of them can be asked:
 * - `harness` (DeepSeek): the balance; 100 fill the battery
 * - `codex`: the weekly limit
 * - `antigravity`: the weekly limit for the model of the conversation, `null` while that is not known. Without one it
 *   is the limit of the Gemini models.
 *
 * All others have limits of their own that nobody reports, so they never show a figure of these three.
 */
export function useEvaSyncDisplay(backend?: AgentBackend, model?: string | null): EvaSyncDisplay {
  const connected = useAppStore(state => state.connection?.phase === 'connected')
  const codexAvailable = useAppStore(state => state.codexAvailable === true)
  const antigravityAvailable = useAppStore(state => state.antigravityAvailable === true)
  const hostKey = useAppStore(state => state.selectedDevice?.deviceId) ?? 'default'

  const codexWeeklyPercent = useEvaSyncQuotaStore(state => state.codexWeeklyPercent)
  const codexHostKey = useEvaSyncQuotaStore(state => state.codexHostKey)
  const antigravityUsage = useEvaSyncQuotaStore(state => state.antigravityUsage)
  const antigravityHostKey = useEvaSyncQuotaStore(state => state.antigravityHostKey)
  const deepseekPercent = useEvaSyncQuotaStore(state => state.deepseekPercent)
  const deepseekBalance = useEvaSyncQuotaStore(state => state.deepseekBalance)
  const deepseekCurrency = useEvaSyncQuotaStore(state => state.deepseekCurrency)
  const deepseekConfigLoaded = useEvaSyncQuotaStore(state => state.deepseekConfigLoaded)
  const deepseekConfigured = useEvaSyncQuotaStore(state => state.deepseekConfig !== undefined)

  const source = backend === 'harness' ? 'balance'
    : backend === 'codex' && connected && codexAvailable ? 'codex'
      : backend === 'antigravity' && connected && antigravityAvailable ? 'antigravity'
        : undefined

  const load = useCallback((force: boolean) => {
    const quota = evaSyncQuotaStore.getState()
    if (source === 'balance') void quota.refreshDeepSeekBalance(force)
    if (source === 'codex') void quota.refreshCodexQuota(hostKey, force)
    if (source === 'antigravity') void quota.refreshAntigravityQuota(hostKey, force)
  }, [source, hostKey])
  useEffect(() => load(false), [load, deepseekConfigLoaded, deepseekConfigured])
  const refresh = useCallback(() => load(true), [load])

  if (source === 'balance') {
    return {
      available: deepseekConfigured,
      label: strings.quota.balance,
      syncText: deepseekBalance === undefined ? formatSyncPercent(undefined) : formatBalance(deepseekBalance, deepseekCurrency),
      syncPercent: deepseekPercent,
      refresh,
    }
  }
  const usage = source === 'antigravity' && antigravityHostKey === hostKey && model !== null ? antigravityUsage : undefined
  const group = selectAntigravityGroup(usage, model ?? undefined)
  const syncPercent = source === 'codex' && codexHostKey === hostKey ? codexWeeklyPercent
    : selectAntigravityPrimaryWeeklyPercent(usage, model ?? undefined)
  return {
    available: source !== undefined,
    label: group === undefined ? strings.quota.weekly : `${formatAntigravityGroupTitle(group.name)} · ${strings.quota.weekly}`,
    syncText: formatSyncPercent(syncPercent),
    syncPercent,
    refresh,
  }
}

export { DEFAULT_DEEPSEEK_BALANCE_URL }
