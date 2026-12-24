import type { AgentAcpClient } from '@dsh-remote/client-core'
import { strings } from '../locales/i18n'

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

export interface AntigravityUsageData {
  backend: 'antigravity'
  fetchedAt: number
  description?: string
  groups: AntigravityUsageGroup[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

export function parseAntigravityUsageResponse(raw: unknown): AntigravityUsageData {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) {
    throw new Error('Invalid Antigravity usage response')
  }
  const groups: AntigravityUsageGroup[] = []
  for (const item of raw.groups) {
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim() === '') continue
    const rawBuckets = Array.isArray(item.buckets) ? item.buckets : []
    const buckets: AntigravityUsageBucket[] = []
    for (const rawBucket of rawBuckets) {
      if (!isRecord(rawBucket)) continue
      const fraction = typeof rawBucket.remainingFraction === 'number'
        ? clampFraction(rawBucket.remainingFraction)
        : typeof rawBucket.remaining_fraction === 'number'
          ? clampFraction(rawBucket.remaining_fraction)
          : typeof rawBucket.remainingPercent === 'number'
            ? clampFraction(rawBucket.remainingPercent / 100)
            : undefined
      if (fraction === undefined) continue
      const percent = typeof rawBucket.remainingPercent === 'number'
        ? clampPercent(rawBucket.remainingPercent)
        : clampPercent(fraction * 100)
      const id = typeof rawBucket.id === 'string' && rawBucket.id.trim() !== '' ? rawBucket.id.trim() : `bucket-${buckets.length}`
      const name = typeof rawBucket.name === 'string' && rawBucket.name.trim() !== '' ? rawBucket.name.trim() : id
      const window = typeof rawBucket.window === 'string' && rawBucket.window.trim() !== '' ? rawBucket.window.trim() : 'unknown'
      const resetTime = typeof rawBucket.resetTime === 'string' && rawBucket.resetTime.trim() !== ''
        ? rawBucket.resetTime.trim()
        : typeof rawBucket.reset_time === 'string' && rawBucket.reset_time.trim() !== ''
          ? rawBucket.reset_time.trim()
          : undefined
      const description = typeof rawBucket.description === 'string' && rawBucket.description.trim() !== ''
        ? rawBucket.description.trim()
        : undefined
      buckets.push({
        id,
        name,
        window,
        remainingPercent: percent,
        remainingFraction: fraction,
        ...(resetTime !== undefined ? { resetTime } : {}),
        ...(description !== undefined ? { description } : {}),
      })
    }
    if (buckets.length === 0) continue
    const description = typeof item.description === 'string' && item.description.trim() !== ''
      ? item.description.trim()
      : undefined
    groups.push({
      name: item.name.trim(),
      ...(description !== undefined ? { description } : {}),
      buckets,
    })
  }
  return {
    backend: 'antigravity',
    fetchedAt: typeof raw.fetchedAt === 'number' && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : Date.now(),
    ...(typeof raw.description === 'string' && raw.description.trim() !== '' ? { description: raw.description.trim() } : {}),
    groups,
  }
}

export async function loadAntigravityUsage(
  acp: AgentAcpClient,
  signal?: AbortSignal,
  force: boolean = false,
): Promise<AntigravityUsageData> {
  const raw = await acp.call(
    'dsh/usage',
    { backend: 'antigravity', ...(force ? { force: true } : {}) },
    signal,
  )
  return parseAntigravityUsageResponse(raw)
}

/**
 * Antigravity limits the models of Google and those of others separately, for example "Gemini Models" and
 * "Claude and GPT models". The first word of a model id names its group. Without a model it is the group of Gemini.
 */
export function selectAntigravityGroup(usage?: AntigravityUsageData, model = 'gemini'): AntigravityUsageGroup | undefined {
  const maker = /^[a-z]+/.exec(model.toLowerCase())?.[0]
  return usage?.groups.find(group => maker !== undefined && group.name.toLowerCase().split(/[^a-z]+/).includes(maker))
}

function remainingOf(group: AntigravityUsageGroup | undefined, window: string): number | undefined {
  return group?.buckets.find(bucket => bucket.window === window || bucket.id.endsWith(`-${window}`))?.remainingPercent
}

export function selectAntigravityPrimaryWeeklyPercent(usage?: AntigravityUsageData, model?: string): number | undefined {
  return remainingOf(selectAntigravityGroup(usage, model), 'weekly')
}

export function selectAntigravityPrimary5hPercent(usage?: AntigravityUsageData, model?: string): number | undefined {
  return remainingOf(selectAntigravityGroup(usage, model), '5h')
}

export function formatAntigravityGroupTitle(name: string): string {
  if (/^gemini\s+models$/i.test(name.trim())) return strings.quota.geminiModels
  if (/^claude\s+and\s+gpt\s+models$/i.test(name.trim())) return strings.quota.claudeGptModels
  return name
}

export function formatAntigravityBucketTitle(bucket: AntigravityUsageBucket): string {
  if (bucket.window === 'weekly') return strings.quota.sevenDays
  if (bucket.window === '5h') return strings.quota.fiveHours
  return bucket.name
}
