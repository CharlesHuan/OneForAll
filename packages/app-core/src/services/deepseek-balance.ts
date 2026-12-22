export const DEEPSEEK_BALANCE_STORAGE_KEY = 'evaclean.deepseek-balance-config.v1'
export const DEFAULT_DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'

export interface DeepSeekBalanceConfig {
  endpointUrl: string
}

export interface DeepSeekBalanceResult {
  balance: number
  currency: string
  percent: number
}

async function getSecureStore() {
  const mod = await import('expo-secure-store')
  return {
    store: mod,
    options: { keychainAccessible: mod.WHEN_UNLOCKED_THIS_DEVICE_ONLY },
  }
}

export function normalizeDeepSeekEndpointUrl(raw?: string): string {
  const url = new URL(raw?.trim() || DEFAULT_DEEPSEEK_BALANCE_URL)
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid balance endpoint')
  }
  return url.href
}

/**
 * Converts a currency balance into a percentage on a 100-unit scale (balance / 100 -> percent).
 * Example: 68.5 -> 68.5 (displayed as "68.5%"), 100 -> 100 ("100%"), 125 -> 125 ("125%").
 */
export function computeBalanceSyncPercent(balance: number): number {
  if (!Number.isFinite(balance) || balance <= 0) return 0
  return Math.round((balance / 100) * 1000) / 10
}

function parseNumberish(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/,/g, '')
    if (!cleaned) return undefined
    const parsed = Number(cleaned)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Parses official DeepSeek `/user/balance` responses as well as common relay balance shapes
 * (`{ balance_infos: [{ currency, total_balance }] }`, `{ total_balance }`, `{ balance }`, `{ data: { balance } }`).
 */
export function parseDeepSeekBalanceResponse(payload: unknown): DeepSeekBalanceResult | undefined {
  const root = asRecord(payload)
  if (!root) return undefined

  if (Array.isArray(root.balance_infos) && root.balance_infos.length > 0) {
    const entries = root.balance_infos
      .map(asRecord)
      .filter((entry): entry is Record<string, unknown> => entry !== undefined)
    const preferred = entries.find(e => String(e.currency ?? '').toUpperCase() === 'CNY') ?? entries[0]
    if (preferred) {
      const balance = parseNumberish(preferred.total_balance ?? preferred.balance ?? preferred.topped_up_balance)
      if (balance !== undefined) {
        const currency = typeof preferred.currency === 'string' && preferred.currency.trim()
          ? preferred.currency.trim().toUpperCase()
          : 'CNY'
        return { balance, currency, percent: computeBalanceSyncPercent(balance) }
      }
    }
  }

  const data = asRecord(root.data)
  for (const container of [root, data]) {
    if (!container) continue
    const balance = parseNumberish(
      container.total_balance ?? container.balance ?? container.remaining ?? container.quota_remaining,
    )
    if (balance !== undefined) {
      const currency = typeof container.currency === 'string' && container.currency.trim()
        ? container.currency.trim().toUpperCase()
        : 'CNY'
      return { balance, currency, percent: computeBalanceSyncPercent(balance) }
    }
  }

  return undefined
}

// Never return the stored credential to the UI or keep it in Zustand.
async function readStoredConfig(): Promise<(DeepSeekBalanceConfig & { apiKey: string }) | undefined> {
  try {
    const { store, options } = await getSecureStore()
    const raw = await store.getItemAsync(DEEPSEEK_BALANCE_STORAGE_KEY, options)
    if (!raw) return undefined
    const parsed = asRecord(JSON.parse(raw))
    const apiKey = typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : ''
    if (!apiKey) return undefined
    const endpointUrl = normalizeDeepSeekEndpointUrl(
      typeof parsed?.endpointUrl === 'string' ? parsed.endpointUrl : undefined,
    )
    return { apiKey, endpointUrl }
  } catch {
    return undefined
  }
}

export async function loadDeepSeekBalanceConfig(): Promise<DeepSeekBalanceConfig | undefined> {
  const config = await readStoredConfig()
  return config && { endpointUrl: config.endpointUrl }
}

export async function saveDeepSeekBalanceConfig(config: {
  apiKey: string
  endpointUrl?: string
}): Promise<DeepSeekBalanceConfig> {
  const endpointUrl = normalizeDeepSeekEndpointUrl(config.endpointUrl)
  const apiKey = config.apiKey.trim()
  if (!apiKey) {
    const previous = await loadDeepSeekBalanceConfig()
    if (!previous || previous.endpointUrl !== endpointUrl) throw new Error('Re-enter API key for this endpoint')
    return previous
  }
  if (/\s/.test(apiKey)) throw new Error('Invalid API key')
  const { store, options } = await getSecureStore()
  await store.setItemAsync(DEEPSEEK_BALANCE_STORAGE_KEY, JSON.stringify({ apiKey, endpointUrl }), options)
  return { endpointUrl }
}

export async function clearDeepSeekBalanceConfig(): Promise<void> {
  const { store, options } = await getSecureStore()
  await store.deleteItemAsync(DEEPSEEK_BALANCE_STORAGE_KEY, options)
}

export async function fetchDeepSeekBalance(
  config: DeepSeekBalanceConfig,
  signal?: AbortSignal,
): Promise<DeepSeekBalanceResult> {
  const saved = await readStoredConfig()
  if (!saved || saved.endpointUrl !== config.endpointUrl || signal?.aborted) throw new Error('Balance unavailable')
  // The native client is isolated from the relay-only and ZeroTier clients.
  const { NativeModules } = await import('react-native')
  const client = NativeModules.EvaBalance
  if (!client || signal?.aborted) throw new Error('Balance unavailable')
  const cancel = () => client.cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const payload: string = await client.query(saved.endpointUrl, saved.apiKey)
    const parsed = parseDeepSeekBalanceResponse(JSON.parse(payload))
    if (!parsed || signal?.aborted) throw new Error('Invalid balance response')
    return parsed
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}
