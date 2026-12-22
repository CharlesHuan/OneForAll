import { describe, expect, it } from 'vitest'
import {
  formatSyncPercent,
  selectCodexWeeklyRemainingPercent,
} from '../src/services/quota-format'
import {
  DEFAULT_EVA_THEME,
  EVA_THEMES,
  EVA_THEME_ORDER,
  EVA_UNIT00_LIGHT,
  EVA_UNIT01_DARK,
  EVA_UNIT02_RED,
  EVA_UNIT_IDENTITIES,
  getEvaThemeSlice,
  normalizeEvaThemePreference,
  resolveEvaScheme,
  resolveEvaVariant,
  resolveQuotaCellColor,
} from '../src/ui/eva-theme'
import { syntaxPaletteForTheme } from '../src/ui/syntax-highlight'

describe('EVA three-unit themes & pilot identities', () => {
  it('defines all three EVA unit themes with matching pilot identities', () => {
    expect(DEFAULT_EVA_THEME).toBe('evaUnit01')
    expect(EVA_THEME_ORDER).toEqual(['evaUnit01', 'evaUnit00Light', 'evaUnit02Red'])

    expect(EVA_UNIT_IDENTITIES.evaUnit01.pilotName).toBe('夜航')
    expect(EVA_UNIT_IDENTITIES.evaUnit01.unitCode).toBe('UNIT-01')
    expect(EVA_UNIT_IDENTITIES.evaUnit00Light.pilotName).toBe('晴空')
    expect(EVA_UNIT_IDENTITIES.evaUnit00Light.unitCode).toBe('UNIT-00')
    expect(EVA_UNIT_IDENTITIES.evaUnit02Red.pilotName).toBe('落日')
    expect(EVA_UNIT_IDENTITIES.evaUnit02Red.unitCode).toBe('UNIT-02')

    for (const variant of EVA_THEME_ORDER) {
      const palette = EVA_THEMES[variant]
      expect(palette.background).toBeTruthy()
      expect(palette.primary).toBeTruthy()
      expect(palette.evaSyncGreen).toBeTruthy()
      expect(palette.evaArmorBorder).toBeTruthy()
      expect(palette.codeSurface).toBeTruthy()
      expect(palette.codeHeader).toBeTruthy()
    }
  })

  it('keeps Unit-00 daylight light code blocks readable with syntaxPaletteForTheme', () => {
    expect(resolveEvaScheme('evaUnit00Light')).toBe('light')
    expect(resolveEvaScheme('evaUnit01')).toBe('dark')
    expect(resolveEvaScheme('evaUnit02Red')).toBe('dark')

    const lightCode = syntaxPaletteForTheme(EVA_UNIT00_LIGHT, 'light')
    expect(lightCode.background).toBe('#EAF3FA')
    expect(lightCode.plain).toBe('#0F1E2E')
  })

  it('normalizes legacy aliases and invalid EVA theme preferences', () => {
    expect(normalizeEvaThemePreference('evaUnit01')).toBe('evaUnit01')
    expect(normalizeEvaThemePreference('evaUnit00Light')).toBe('evaUnit00Light')
    expect(normalizeEvaThemePreference('evaUnit02Red')).toBe('evaUnit02Red')
    expect(normalizeEvaThemePreference('system')).toBe('system')
    expect(normalizeEvaThemePreference('evaMagiLight')).toBe('evaUnit00Light')
    expect(normalizeEvaThemePreference('evaBerserk')).toBe('evaUnit02Red')
    expect(normalizeEvaThemePreference('unknown')).toBe(DEFAULT_EVA_THEME)
    expect(normalizeEvaThemePreference(null)).toBe(DEFAULT_EVA_THEME)
  })

  it('resolves explicit and system EVA variants predictably', () => {
    expect(resolveEvaVariant('evaUnit02Red', 'light', 'light')).toBe('evaUnit02Red')
    expect(resolveEvaVariant('evaUnit00Light', 'dark', 'dark')).toBe('evaUnit00Light')
    expect(resolveEvaVariant('system', 'light', 'dark')).toBe('evaUnit00Light')
    expect(resolveEvaVariant('system', 'dark', 'light')).toBe('evaUnit01')
    expect(resolveEvaVariant('system', 'system', 'light')).toBe('evaUnit00Light')
    expect(resolveEvaVariant('system', 'system', 'dark')).toBe('evaUnit01')
    expect(resolveEvaVariant('system', 'system', undefined)).toBe('evaUnit01')
  })

  it('computes quota cell thresholds and falls back safely for mocked themes', () => {
    expect(resolveQuotaCellColor(82, EVA_UNIT01_DARK)).toBe(EVA_UNIT01_DARK.evaSyncGreen)
    expect(resolveQuotaCellColor(28, EVA_UNIT02_RED)).toBe(EVA_UNIT02_RED.evaOverdriveOrange)
    expect(resolveQuotaCellColor(12, EVA_UNIT00_LIGHT)).toBe(EVA_UNIT00_LIGHT.danger)

    const fallback = getEvaThemeSlice(undefined)
    expect(fallback.evaTheme).toBe('evaUnit01')
    expect(fallback.evaIdentity.unitCode).toBe('UNIT-01')
    expect(fallback.evaColors).toBe(EVA_UNIT01_DARK)
  })

  it('extracts Codex weekly limit remaining percent and formats SYNC percentages', () => {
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
