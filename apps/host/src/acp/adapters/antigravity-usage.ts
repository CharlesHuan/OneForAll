import { RpcError } from '../../safe-error.js'
import { execFileCommand } from '../windows-spawn.js'

const USAGE_CACHE_TTL_MS = 60_000
const DEFAULT_USAGE_TIMEOUT_MS = 15_000

export interface AntigravityUsageBucket {
  id: string
  name: string
  window: string
  remainingPercent: number
  remainingFraction: number
  resetTime?: string
  description?: string
}

export interface AntigravityUsageGroup {
  name: string
  description?: string
  buckets: AntigravityUsageBucket[]
}

export interface AntigravityUsageResult {
  backend: 'antigravity'
  fetchedAt: number
  description?: string
  groups: AntigravityUsageGroup[]
}

interface UsageCacheEntry {
  value: AntigravityUsageResult
  expiresAt: number
}

const usageCache = new Map<string, UsageCacheEntry>()
const usageInFlight = new Map<string, Promise<AntigravityUsageResult>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

export function parseAntigravityUsageOutput(stdout: string, fetchedAt: number = Date.now()): AntigravityUsageResult {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    throw new RpcError('ANTIGRAVITY_USAGE_UNAVAILABLE', 'Antigravity CLI returned an empty usage response.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new RpcError('ANTIGRAVITY_USAGE_UNAVAILABLE', 'Antigravity CLI returned invalid JSON for usage.')
  }
  if (!isRecord(parsed)) {
    throw new RpcError('ANTIGRAVITY_USAGE_UNAVAILABLE', 'Antigravity CLI returned an invalid usage payload.')
  }
  const commandData = isRecord(parsed.command) && isRecord(parsed.command.data) ? parsed.command.data : parsed
  const rawGroups = Array.isArray(commandData.groups) ? commandData.groups : undefined
  if (rawGroups === undefined) {
    throw new RpcError('ANTIGRAVITY_USAGE_UNAVAILABLE', 'Antigravity usage response did not contain quota groups.')
  }

  const groups: AntigravityUsageGroup[] = []
  for (const rawGroup of rawGroups) {
    if (!isRecord(rawGroup) || typeof rawGroup.name !== 'string' || rawGroup.name.trim() === '') continue
    const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : []
    const buckets: AntigravityUsageBucket[] = []
    for (const rawBucket of rawBuckets) {
      if (!isRecord(rawBucket)) continue
      const fraction = typeof rawBucket.remaining_fraction === 'number'
        ? clampFraction(rawBucket.remaining_fraction)
        : typeof rawBucket.remainingFraction === 'number'
          ? clampFraction(rawBucket.remainingFraction)
          : undefined
      if (fraction === undefined) continue
      const id = typeof rawBucket.id === 'string' && rawBucket.id.trim() !== '' ? rawBucket.id.trim() : `bucket-${buckets.length}`
      const name = typeof rawBucket.name === 'string' && rawBucket.name.trim() !== '' ? rawBucket.name.trim() : id
      const window = typeof rawBucket.window === 'string' && rawBucket.window.trim() !== '' ? rawBucket.window.trim() : 'unknown'
      const resetTime = typeof rawBucket.reset_time === 'string' && rawBucket.reset_time.trim() !== ''
        ? rawBucket.reset_time.trim()
        : typeof rawBucket.resetTime === 'string' && rawBucket.resetTime.trim() !== ''
          ? rawBucket.resetTime.trim()
          : undefined
      const description = typeof rawBucket.description === 'string' && rawBucket.description.trim() !== ''
        ? rawBucket.description.trim()
        : undefined
      buckets.push({
        id,
        name,
        window,
        remainingFraction: fraction,
        remainingPercent: Math.round(fraction * 100),
        ...(resetTime !== undefined ? { resetTime } : {}),
        ...(description !== undefined ? { description } : {}),
      })
    }
    if (buckets.length === 0) continue
    const description = typeof rawGroup.description === 'string' && rawGroup.description.trim() !== ''
      ? rawGroup.description.trim()
      : undefined
    groups.push({
      name: rawGroup.name.trim(),
      ...(description !== undefined ? { description } : {}),
      buckets,
    })
  }

  const description = typeof commandData.description === 'string' && commandData.description.trim() !== ''
    ? commandData.description.trim()
    : undefined

  return {
    backend: 'antigravity',
    fetchedAt,
    ...(description !== undefined ? { description } : {}),
    groups,
  }
}

export async function readAntigravityUsage(
  binary: string = 'agy',
  options: {
    force?: boolean
    timeoutMs?: number
    exec?: typeof execFileCommand
    now?: () => number
  } = {},
): Promise<AntigravityUsageResult> {
  const key = binary.trim() || 'agy'
  const now = options.now ?? Date.now
  const cached = usageCache.get(key)
  if (!options.force && cached !== undefined && cached.expiresAt > now()) {
    return cached.value
  }
  const existingFlight = usageInFlight.get(key)
  if (existingFlight !== undefined) {
    return existingFlight
  }
  const runner = options.exec ?? execFileCommand
  const task = (async () => {
    try {
      const { stdout } = await runner(key, ['usage', '--json'], {
        timeout: options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS,
        windowsHide: true,
      })
      const fetchedAt = now()
      const result = parseAntigravityUsageOutput(stdout, fetchedAt)
      usageCache.set(key, { value: result, expiresAt: fetchedAt + USAGE_CACHE_TTL_MS })
      return result
    } catch (error) {
      if (error instanceof RpcError) throw error
      // execFile errors include stderr, which may contain private account data.
      throw new RpcError('ANTIGRAVITY_USAGE_UNAVAILABLE', 'Unable to query Antigravity usage.')
    }
  })().finally(() => {
    if (usageInFlight.get(key) === task) {
      usageInFlight.delete(key)
    }
  })
  usageInFlight.set(key, task)
  return task
}

export function resetAntigravityUsageCacheForTests(): void {
  usageCache.clear()
  usageInFlight.clear()
}
