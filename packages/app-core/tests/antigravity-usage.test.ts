import { beforeAll, describe, expect, it } from 'vitest'
import { applyLanguagePreference } from '../src/locales/i18n'
import {
  formatAntigravityBucketTitle,
  formatAntigravityGroupTitle,
  parseAntigravityUsageResponse,
  selectAntigravityPrimary5hPercent,
  selectAntigravityPrimaryWeeklyPercent,
} from '../src/services/antigravity-usage'

describe('antigravity-usage service', () => {
  beforeAll(() => applyLanguagePreference('zh-CN'))

  it('parses host dsh/usage response and selects primary Gemini weekly/5h percentages', () => {
    const parsed = parseAntigravityUsageResponse({
      backend: 'antigravity',
      fetchedAt: 1700000000000,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.6286, remainingPercent: 63, resetTime: '2026-12-15T07:27:48Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9462, remainingPercent: 95, resetTime: '2026-12-09T10:54:32Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1, remainingPercent: 100 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, remainingPercent: 100 },
          ],
        },
      ],
    })

    expect(parsed.groups).toHaveLength(2)
    expect(selectAntigravityPrimaryWeeklyPercent(parsed)).toBe(63)
    expect(selectAntigravityPrimary5hPercent(parsed)).toBe(95)
    expect(formatAntigravityGroupTitle('Gemini Models')).toBe('Gemini 模型组')
    expect(formatAntigravityGroupTitle('Claude and GPT models')).toBe('Claude / GPT 模型组')
    expect(formatAntigravityBucketTitle(parsed.groups[0]!.buckets[0]!)).toBe('周限额 (7 天)')
    expect(formatAntigravityBucketTitle(parsed.groups[0]!.buckets[1]!)).toBe('5 小时限额')
  })
})
