export type HarnessSessionGeneration = 'legacy' | 'v3'

export function normalizeHarnessVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const version = value.trim()
  if (version.length === 0 || version.length > 64 || /[\u0000-\u001f]/u.test(version)) return undefined
  return version
}

interface ParsedHarnessVersion {
  major: number
  minor: number
  patch: number
}

const HARNESS_VERSION_PATTERN = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u

/** Split a Harness version string; unknown shapes mean "no version to reason about". */
function parseHarnessVersion(version: string | undefined): ParsedHarnessVersion | undefined {
  if (version === undefined) return undefined
  const match = HARNESS_VERSION_PATTERN.exec(version.trim())
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/**
 * Select the Typert Session wire generation used by supported DSH builds.
 * Unknown builds stay on the established v0.1.2 profile; package peer ranges
 * prevent them from being presented as supported installations.
 */
export function harnessSessionGeneration(version: string | undefined): HarnessSessionGeneration {
  const parsed = parseHarnessVersion(version)
  if (parsed === undefined) return 'legacy'
  // 0.2.0 retains the existing Remote carrier; its on-disk format is unrelated.
  return parsed.major === 0 && ((parsed.minor === 1 && parsed.patch >= 5) || parsed.minor === 2) ? 'v3' : 'legacy'
}
/** True on DSH 0.2.x+ hosts whose Session Controller emits `api-session/*` events. */
export function isLiveSessionEventsHarnessVersion(version: string | undefined): boolean {
  const parsed = parseHarnessVersion(version)
  if (parsed === undefined) return false
  return parsed.major > 0 || (parsed.major === 0 && parsed.minor >= 2)
}
