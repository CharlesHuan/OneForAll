import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const app = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  readCodexRateLimits: vi.fn(),
  readAntigravityUsage: vi.fn(),
}))

// One call of a hook is one render: state starts from the store, effects run at once.
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useCallback: <T,>(callback: T) => callback,
  useEffect: (effect: () => void) => { effect() },
  useRef: <T,>(value: T) => ({ current: value }),
  useState: <T,>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, vi.fn()],
}))
vi.mock('../src/state/store', () => ({
  useAppStore: <T,>(selector: (state: Record<string, unknown>) => T) => selector(app.state),
  readCodexRateLimits: app.readCodexRateLimits,
  readAntigravityUsage: app.readAntigravityUsage,
}))
vi.mock('../src/services/deepseek-balance', () => ({
  DEFAULT_DEEPSEEK_BALANCE_URL: 'https://balance.invalid/',
  loadDeepSeekBalanceConfig: vi.fn(async () => undefined),
  fetchDeepSeekBalance: vi.fn(),
  saveDeepSeekBalanceConfig: vi.fn(),
  clearDeepSeekBalanceConfig: vi.fn(),
}))

import { applyLanguagePreference } from '../src/locales/i18n'
import { useEvaSyncDisplay, useEvaSyncQuotaStore } from '../src/state/eva-sync-quota'

const store = useEvaSyncQuotaStore
const initial = store.getState()
const week = (remainingPercent: number) => [{ remainingPercent, windowDurationMins: 10080 }]
const bucket = (id: string, remainingPercent: number) =>
  ({ id, name: id, window: id.split('-')[1]!, remainingPercent, remainingFraction: remainingPercent / 100 })
const usage = {
  backend: 'antigravity' as const,
  fetchedAt: 1,
  groups: [
    { name: 'Gemini Models', buckets: [bucket('gemini-5h', 95), bucket('gemini-weekly', 63)] },
    { name: 'Claude and GPT models', buckets: [bucket('3p-5h', 40), bucket('3p-weekly', 7)] },
  ],
}
const connect = (deviceId: string, available: Record<string, boolean> = { codexAvailable: true, antigravityAvailable: true }) => {
  app.state = { connection: { phase: 'connected' }, selectedDevice: { deviceId }, ...available }
}
/** What one platform shows, after everything it asked for has been answered. */
const shown = async (backend: string, model?: string | null) => {
  useEvaSyncDisplay(backend, model)
  await vi.waitFor(() => expect([store.getState().codexLoading, store.getState().antigravityLoading]).toEqual([false, false]))
  const { available, label, syncText, syncPercent } = useEvaSyncDisplay(backend, model)
  return available ? [label, syncText, syncPercent] : 'nothing'
}

describe('quota of the open conversation', () => {
  beforeAll(() => applyLanguagePreference('zh-CN'))
  beforeEach(() => {
    store.setState({
      ...initial, codexWeeklyPercent: undefined, codexHostKey: undefined, codexLoadedAt: undefined,
      antigravityUsage: undefined, antigravityHostKey: undefined, antigravityLoadedAt: undefined, antigravityError: undefined,
      deepseekConfigLoaded: true, deepseekConfig: undefined, deepseekBalance: undefined, deepseekPercent: undefined,
    })
    app.readCodexRateLimits.mockReset().mockResolvedValue(week(82))
    app.readAntigravityUsage.mockReset().mockResolvedValue(usage)
    connect('a')
  })

  it('is shown only for the platforms it belongs to', async () => {
    expect(await shown('codex')).toEqual(['本周剩余', '82%', 82])
    expect(await shown('antigravity')).toEqual(['Gemini 模型组 · 本周剩余', '63%', 63])
    expect(await shown('harness')).toBe('nothing')
    store.setState({
      deepseekConfig: { endpointUrl: 'https://balance.invalid/' }, deepseekBalance: 12.5, deepseekPercent: 12.5,
      deepseekCurrency: 'CNY', deepseekLoadedAt: Date.now(),
    })
    expect(await shown('harness')).toEqual(['余额', '¥12.50', 12.5])

    app.readCodexRateLimits.mockClear()
    app.readAntigravityUsage.mockClear()
    for (const available of [{ codexAvailable: true, antigravityAvailable: true }, { antigravityAvailable: true }, {}]) {
      connect('a', available as Record<string, boolean>)
      for (const backend of ['claude', 'cursor', 'kimi', 'pi', 'opencode', 'hermes', 'something-new']) {
        expect(await shown(backend), backend).toBe('nothing')
        useEvaSyncDisplay(backend).refresh()
      }
    }
    expect(await shown('codex')).toBe('nothing')
    expect(app.readCodexRateLimits).not.toHaveBeenCalled()
    expect(app.readAntigravityUsage).not.toHaveBeenCalled()
  })

  it('follows the model within Antigravity', async () => {
    expect(await shown('antigravity', 'gemini-3-pro')).toEqual(['Gemini 模型组 · 本周剩余', '63%', 63])
    expect(await shown('antigravity', 'claude-opus-4-6')).toEqual(['Claude / GPT 模型组 · 本周剩余', '7%', 7])
    expect(await shown('antigravity', 'gpt-oss-120b')).toEqual(['Claude / GPT 模型组 · 本周剩余', '7%', 7])
    // Not known yet, or a model without a limit of its own: no figure is better than that of another model.
    for (const model of [null, 'other-1', '42']) expect(await shown('antigravity', model)).toEqual(['本周剩余', '--', undefined])
  })

  it('never moves to another computer', async () => {
    expect([await shown('codex'), await shown('antigravity')]).toMatchObject([{ 2: 82 }, { 2: 63 }])
    app.readCodexRateLimits.mockRejectedValue(new Error('offline'))
    app.readAntigravityUsage.mockRejectedValue(new Error('offline'))
    connect('b')
    expect([await shown('codex'), await shown('antigravity')]).toMatchObject([{ 1: '--' }, { 1: '--' }])
    expect(store.getState()).toMatchObject({ codexWeeklyPercent: undefined, antigravityUsage: undefined, antigravityWeeklyPercent: undefined })

    // On the same computer a failed refresh keeps the last figure.
    app.readCodexRateLimits.mockResolvedValueOnce(week(50))
    await store.getState().refreshCodexQuota('b', true)
    await store.getState().refreshCodexQuota('b', true)
    expect(await shown('codex')).toMatchObject({ 2: 50 })
  })

  it('ignores the late answer of the computer before', async () => {
    let answerA = (_windows: unknown) => {}
    app.readCodexRateLimits.mockReturnValueOnce(new Promise(resolve => { answerA = resolve }))
    useEvaSyncDisplay('codex')
    await vi.waitFor(() => expect(app.readCodexRateLimits).toHaveBeenCalledTimes(1))
    const late = store.getState().refreshCodexQuota('a')
    connect('b')
    app.readCodexRateLimits.mockResolvedValueOnce(week(11))
    expect(await shown('codex')).toMatchObject({ 2: 11 })
    answerA(week(99))
    await late
    expect(await shown('codex')).toMatchObject({ 2: 11 })
    expect(app.readCodexRateLimits).toHaveBeenCalledTimes(2)
  })
})
