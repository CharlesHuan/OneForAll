import { describe, expect, it } from 'vitest'
import {
  formatSyncPercent,
  selectCodexWeeklyRemainingPercent,
} from '../src/services/quota-format'
import {
  DARK_COLORS,
  DEFAULT_EVA_THEME,
  EVA_THEMES,
  EVA_THEME_ORDER,
  LIGHT_COLORS,
  normalizeEvaThemePreference,
  resolveEvaScheme,
  resolveEvaVariant,
  resolveQuotaCellColor,
  SEARCH_HIT,
} from '../src/ui/eva-theme'
import { syntaxPaletteForTheme } from '../src/ui/syntax-highlight'
import type { ThemeColors } from '../src/ui/theme'

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(at => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light! + 0.05) / (dark! + 0.05)
}

describe('dark and light look', () => {
  it('offers the system setting first, then dark and light', () => {
    expect(DEFAULT_EVA_THEME).toBe('system')
    expect(EVA_THEME_ORDER).toEqual(['system', 'evaUnit01', 'evaUnit00Light'])
    expect(EVA_THEMES).toEqual({ evaUnit01: DARK_COLORS, evaUnit00Light: LIGHT_COLORS })
    expect(resolveEvaScheme('evaUnit01')).toBe('dark')
    expect(resolveEvaScheme('evaUnit00Light')).toBe('light')
  })

  it.each([['dark', DARK_COLORS], ['light', LIGHT_COLORS]] as const)('keeps every text of the %s look readable', (_name, colors: ThemeColors) => {
    const grounds = ['background', 'surface', 'card', 'surfaceStrong', 'surfaceMuted', 'elevated', 'bar', 'button', 'buttonPressed', 'primarySoft', 'toolSurface'] as const
    const texts = ['ink', 'muted', 'subtle', 'primary'] as const
    const pairs: [string, string][] = [
      ...grounds.flatMap(ground => texts.map(text => [text, ground] as [string, string])),
      ['onPrimary', 'brand'], ['onPrimary', 'brandPressed'], ['onInverse', 'inverse'],
      ['success', 'successSoft'], ['warning', 'warningSoft'], ['danger', 'dangerSoft'],
      ['success', 'card'], ['warning', 'card'], ['danger', 'card'],
      ['onSuccess', 'success'], ['onWarning', 'warning'], ['onDanger', 'danger'],
      ['ink', 'userBubble'], ['ink', 'codeSurface'], ['muted', 'codeHeader'],
    ]
    const low = pairs
      .map(([text, ground]) => [text, ground, contrast(colors[text as keyof ThemeColors] as string, colors[ground as keyof ThemeColors] as string)] as const)
      .filter(([, , ratio]) => ratio < 4.5)
      .map(([text, ground, ratio]) => `${text} on ${ground}: ${ratio.toFixed(2)}`)
    expect(low).toEqual([])
    for (const hit of [SEARCH_HIT.current, SEARCH_HIT.other]) expect(contrast(hit.color, hit.backgroundColor)).toBeGreaterThanOrEqual(4.5)
  })

  it('uses greys for every surface; only the main button, a choice and a state have a colour', () => {
    const grey = (hex: string) => {
      const channels = [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16))
      return Math.max(...channels) - Math.min(...channels) <= 3
    }
    for (const colors of [DARK_COLORS, LIGHT_COLORS]) {
      for (const name of ['bar', 'background', 'surface', 'card', 'cardOpaque', 'surfaceStrong', 'surfaceMuted', 'grouped', 'elevated', 'button', 'buttonPressed', 'buttonEdge', 'frame', 'shelf', 'ink', 'muted', 'subtle', 'primarySoft', 'border', 'separator', 'disabled', 'userBubble', 'codeSurface', 'codeHeader'] as const) {
        expect(grey(colors[name] as string), `${name} ${colors[name]}`).toBe(true)
      }
    }
  })

  it('keeps light code blocks readable with syntaxPaletteForTheme', () => {
    const code = syntaxPaletteForTheme(LIGHT_COLORS, 'light')
    expect(code.background).toBe(LIGHT_COLORS.codeSurface)
    expect(code.plain).toBe(LIGHT_COLORS.ink)
  })

  it('turns stored names of former themes into one of the two looks', () => {
    expect(normalizeEvaThemePreference('evaUnit01')).toBe('evaUnit01')
    expect(normalizeEvaThemePreference('evaUnit00Light')).toBe('evaUnit00Light')
    expect(normalizeEvaThemePreference('system')).toBe('system')
    expect(normalizeEvaThemePreference('evaUnit02Red')).toBe('evaUnit01')
    expect(normalizeEvaThemePreference('evaBerserk')).toBe('evaUnit01')
    expect(normalizeEvaThemePreference('evaMagiLight')).toBe('evaUnit00Light')
    expect(normalizeEvaThemePreference('unknown')).toBe(DEFAULT_EVA_THEME)
    expect(normalizeEvaThemePreference(null)).toBe(DEFAULT_EVA_THEME)
  })

  it('resolves the choice, the older setting and the system in this order', () => {
    expect(resolveEvaVariant('evaUnit01', 'light', 'light')).toBe('evaUnit01')
    expect(resolveEvaVariant('evaUnit00Light', 'dark', 'dark')).toBe('evaUnit00Light')
    expect(resolveEvaVariant('system', 'light', 'dark')).toBe('evaUnit00Light')
    expect(resolveEvaVariant('system', 'dark', 'light')).toBe('evaUnit01')
    expect(resolveEvaVariant('system', 'system', 'light')).toBe('evaUnit00Light')
    expect(resolveEvaVariant('system', 'system', 'dark')).toBe('evaUnit01')
    expect(resolveEvaVariant('system', 'system', undefined)).toBe('evaUnit01')
  })

  it('colours a quota green and red below 20 %', () => {
    expect(resolveQuotaCellColor(82, DARK_COLORS)).toBe(DARK_COLORS.success)
    expect(resolveQuotaCellColor(20, LIGHT_COLORS)).toBe(LIGHT_COLORS.success)
    expect(resolveQuotaCellColor(19, DARK_COLORS)).toBe(DARK_COLORS.danger)
    expect(resolveQuotaCellColor(12, LIGHT_COLORS)).toBe(LIGHT_COLORS.danger)
  })

  it('extracts Codex weekly limit remaining percent and formats percentages', () => {
    expect(selectCodexWeeklyRemainingPercent([])).toBeUndefined()
    expect(selectCodexWeeklyRemainingPercent([
      { remainingPercent: 64, windowDurationMins: 300 },
      { remainingPercent: 82, windowDurationMins: 10080 },
    ])).toBe(82)
    expect(selectCodexWeeklyRemainingPercent([
      { remainingPercent: 45, windowDurationMins: 300 },
    ])).toBe(45)

    expect(formatSyncPercent(undefined)).toBe('--')
    expect(formatSyncPercent(82)).toBe('82%')
    expect(formatSyncPercent(68.54)).toBe('68.5%')
    expect(formatSyncPercent(0)).toBe('0%')
  })
})
