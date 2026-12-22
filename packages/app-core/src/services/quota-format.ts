import type { CodexRateLimitWindow } from './codex'

/**
 * Picks the 7-day weekly window (duration >= 1 day / 1440 mins, preferring the longest window)
 * from Codex `account/rateLimits/read` windows. Falls back to the last available window if only
 * a shorter window is returned.
 */
export function selectCodexWeeklyRemainingPercent(
  windows: readonly CodexRateLimitWindow[],
): number | undefined {
  if (windows.length === 0) return undefined
  const longWindows = windows.filter(w => w.windowDurationMins >= 1440)
  const target = longWindows.length > 0
    ? longWindows.reduce((best, cur) => (cur.windowDurationMins >= best.windowDurationMins ? cur : best))
    : windows[windows.length - 1]
  if (target === undefined || !Number.isFinite(target.remainingPercent)) return undefined
  return Math.max(0, Math.min(100, target.remainingPercent))
}

export function formatSyncPercent(percent: number | undefined): string {
  if (percent === undefined || !Number.isFinite(percent)) return '--'
  const rounded = Math.round(Math.max(0, percent) * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}
