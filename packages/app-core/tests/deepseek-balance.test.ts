import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDeepSeekBalanceConfig,
  DEFAULT_DEEPSEEK_BALANCE_URL,
  fetchDeepSeekBalance,
  loadDeepSeekBalanceConfig,
  normalizeDeepSeekEndpointUrl,
  parseDeepSeekBalanceResponse,
  saveDeepSeekBalanceConfig,
} from '../src/services/deepseek-balance'

const { stored, request } = vi.hoisted(() => ({
  stored: new Map<string, string>(),
  request: vi.fn(),
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (name: string) => stored.get(name),
  setItemAsync: async (name: string, value: string) => { stored.set(name, value) },
  deleteItemAsync: async (name: string) => { stored.delete(name) },
}))
vi.mock('react-native', () => ({ NativeModules: { EvaBalance: { query: request, cancel: vi.fn() } } }))

describe('optional DeepSeek balance', () => {
  beforeEach(() => {
    request.mockReset()
    stored.clear()
  })

  it('leaves an unconfigured phone offline and validates HTTPS before saving', async () => {
    expect(await loadDeepSeekBalanceConfig()).toBeUndefined()
    expect(normalizeDeepSeekEndpointUrl('')).toBe(DEFAULT_DEEPSEEK_BALANCE_URL)
    for (const url of ['http://example.org', 'https://a@example.org', 'https://example.org/?a=1', 'file:///x']) {
      expect(() => normalizeDeepSeekEndpointUrl(url)).toThrow()
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('never returns saved secrets to the settings screen or reuses them for a different endpoint', async () => {
    const value = await saveDeepSeekBalanceConfig({ apiKey: crypto.randomUUID() })
    expect(Object.keys(value)).toEqual(['endpointUrl'])
    expect(await loadDeepSeekBalanceConfig()).toEqual(value)
    await expect(saveDeepSeekBalanceConfig({ apiKey: '' })).resolves.toEqual(value)
    const endpointUrl = 'https://balance.example.org/user/balance'
    await expect(saveDeepSeekBalanceConfig({ apiKey: '', endpointUrl })).rejects.toThrow()
    await expect(fetchDeepSeekBalance({ endpointUrl })).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    await clearDeepSeekBalanceConfig()
    await expect(fetchDeepSeekBalance(value)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })

  it('uses the configured native client and handles unavailable or malformed responses', async () => {
    const value = await saveDeepSeekBalanceConfig({ apiKey: crypto.randomUUID() })
    request.mockResolvedValueOnce(JSON.stringify({ balance_infos: [
      { currency: 'USD', total_balance: '7.00' }, { currency: 'CNY', total_balance: '125.30' },
    ] }))
    expect(await fetchDeepSeekBalance(value)).toEqual({ balance: 125.3, currency: 'CNY', percent: 125.3 })
    expect(request.mock.calls[0]![0]).toBe(value.endpointUrl)
    request.mockRejectedValueOnce(new Error('Balance unavailable'))
    await expect(fetchDeepSeekBalance(value)).rejects.toThrow()
    request.mockResolvedValueOnce('{}')
    await expect(fetchDeepSeekBalance(value)).rejects.toThrow()
    expect(parseDeepSeekBalanceResponse({ data: { balance: '0' } })?.percent).toBe(0)
    expect(parseDeepSeekBalanceResponse({ total_balance: 'N/A' })).toBeUndefined()
  })
})
