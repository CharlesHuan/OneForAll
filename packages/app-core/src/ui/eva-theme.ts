import type { ColorScheme, ThemeColors, ThemePreference } from './theme'

export type EvaThemeVariant = 'evaUnit01' | 'evaUnit00Light' | 'evaUnit02Red'
export type EvaThemePreference = EvaThemeVariant | 'system'

export interface EvaThemeColors extends ThemeColors {
  evaSyncGreen: string
  evaSyncGreenSoft: string
  evaArmorBorder: string
  evaHazardStripe: string
  evaHazardSecondary: string
  evaTelemetryInk: string
  evaOverdriveOrange: string
  evaOverdriveSoft: string
  evaIconBackdrop: string
  evaAmberGlow: string
}

export interface EvaUnitIdentity {
  variant: EvaThemeVariant
  unitNumber: '01' | '00' | '02'
  unitCode: 'UNIT-01' | 'UNIT-00' | 'UNIT-02'
  shortBadge: 'EVA-01' | 'EVA-00' | 'EVA-02'
  appTitle: string
  themeName: string
  themeTagline: string
  pilotName: string
  pilotNameEn: string
  pilotTitle: string
  defaultSyncRate: string
  swatchPreview: readonly [string, string, string, string]
}

export const DEFAULT_EVA_THEME: EvaThemePreference = 'evaUnit01'

export const EVA_THEME_ORDER: readonly EvaThemeVariant[] = [
  'evaUnit01',
  'evaUnit00Light',
  'evaUnit02Red',
]

export function isEvaThemeVariant(value: unknown): value is EvaThemeVariant {
  return value === 'evaUnit01' || value === 'evaUnit00Light' || value === 'evaUnit02Red'
}

export function isEvaThemePreference(value: unknown): value is EvaThemePreference {
  return value === 'system' || isEvaThemeVariant(value)
}

export function normalizeEvaThemePreference(value: unknown): EvaThemePreference {
  if (isEvaThemePreference(value)) return value
  if (value === 'evaMagiLight') return 'evaUnit00Light'
  if (value === 'evaBerserk') return 'evaUnit02Red'
  return DEFAULT_EVA_THEME
}

/**
 * Resolves the concrete EVA unit theme variant from persisted EVA preference,
 * optional light/dark preference, and OS color scheme.
 */
export function resolveEvaVariant(
  evaPreference: EvaThemePreference,
  themePreference: ThemePreference,
  systemScheme: ColorScheme | null | undefined,
): EvaThemeVariant {
  if (evaPreference !== 'system') return evaPreference
  if (themePreference === 'light') return 'evaUnit00Light'
  if (themePreference === 'dark') return 'evaUnit01'
  return systemScheme === 'light' ? 'evaUnit00Light' : 'evaUnit01'
}

/**
 * Theme 01 (Default): 夜航紫 (EVA-01 · 夜航)
 */
export const EVA_UNIT01_DARK: EvaThemeColors = {
  background: '#0B0A12',
  surface: '#131120',
  card: '#1A172B',
  cardOpaque: '#1A172B',
  surfaceStrong: '#24203B',
  surfaceMuted: '#1E1A31',
  grouped: '#141222',
  elevated: '#211C36',
  ink: '#F3F1FA',
  muted: '#A49CC2',
  subtle: '#736B94',
  primary: '#8355E8',
  primaryPressed: '#9D74FF',
  primarySoft: 'rgba(131, 85, 232, 0.17)',
  accent: '#B4F23C',
  accentSoft: 'rgba(180, 242, 60, 0.14)',
  inverse: '#F3F1FA',
  onInverse: '#0B0A12',
  onlineDot: '#B4F23C',
  success: '#B4F23C',
  successSoft: 'rgba(180, 242, 60, 0.14)',
  warning: '#FFB020',
  warningSoft: 'rgba(255, 176, 32, 0.16)',
  danger: '#FF2E4C',
  dangerSoft: 'rgba(255, 46, 76, 0.17)',
  border: '#2E274B',
  separator: 'rgba(255, 255, 255, 0.08)',
  disabled: '#5A5376',
  white: '#FFFFFF',
  scrim: 'rgba(6, 5, 12, 0.68)',
  modalBackdrop: 'rgba(6, 5, 12, 0.74)',
  menuDismiss: 'rgba(6, 5, 12, 0.45)',
  shadow: '#000000',
  userBubble: '#281D4A',
  toolSurface: '#171426',
  codeSurface: '#0E0C18',
  codeHeader: '#19152A',
  onPrimary: '#FFFFFF',
  onSuccess: '#0E1703',
  onWarning: '#1B1100',
  onDanger: '#FFFFFF',
  evaSyncGreen: '#B4F23C',
  evaSyncGreenSoft: 'rgba(180, 242, 60, 0.14)',
  evaArmorBorder: 'rgba(131, 85, 232, 0.52)',
  evaHazardStripe: '#FF2E4C',
  evaHazardSecondary: 'rgba(255, 46, 76, 0.12)',
  evaTelemetryInk: '#A580FF',
  evaOverdriveOrange: '#FF7A1A',
  evaOverdriveSoft: 'rgba(255, 122, 26, 0.16)',
  evaIconBackdrop: '#11101C',
  evaAmberGlow: '#FF7A1A',
}

/**
 * Theme 00 (Daylight Lab): 晴空白 (EVA-00 · 晴空)
 * Note: `codeSurface` / `codeHeader` stay light ice-slate so `syntaxPaletteForTheme(..., 'light')`
 * maintains >13:1 WCAG AAA contrast when `codeTheme` is `'auto'` or `'light'`.
 */
export const EVA_UNIT00_LIGHT: EvaThemeColors = {
  background: '#F2F7FB',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  surfaceStrong: '#E2EEF8',
  surfaceMuted: '#EAF3FA',
  grouped: '#E7F1F9',
  elevated: '#FFFFFF',
  ink: '#0F1E2E',
  muted: '#425B73',
  subtle: '#688199',
  primary: '#1677B8',
  primaryPressed: '#0E5B90',
  primarySoft: 'rgba(22, 119, 184, 0.11)',
  accent: '#E08200',
  accentSoft: 'rgba(224, 130, 0, 0.14)',
  inverse: '#0F1E2E',
  onInverse: '#FFFFFF',
  onlineDot: '#0D8A6A',
  success: '#0D8A6A',
  successSoft: 'rgba(13, 138, 106, 0.13)',
  warning: '#C97000',
  warningSoft: 'rgba(224, 130, 0, 0.14)',
  danger: '#D62839',
  dangerSoft: 'rgba(214, 40, 57, 0.11)',
  border: '#C6DAEC',
  separator: 'rgba(15, 30, 46, 0.08)',
  disabled: '#8FA6BC',
  white: '#FFFFFF',
  scrim: 'rgba(15, 28, 44, 0.40)',
  modalBackdrop: 'rgba(15, 28, 44, 0.46)',
  menuDismiss: 'rgba(15, 28, 44, 0.16)',
  shadow: '#102438',
  userBubble: '#E2F1FC',
  toolSurface: '#F3F8FD',
  codeSurface: '#EAF3FA',
  codeHeader: '#DCEBF7',
  onPrimary: '#FFFFFF',
  onSuccess: '#FFFFFF',
  onWarning: '#FFFFFF',
  onDanger: '#FFFFFF',
  evaSyncGreen: '#0D8A6A',
  evaSyncGreenSoft: 'rgba(13, 138, 106, 0.13)',
  evaArmorBorder: 'rgba(22, 119, 184, 0.44)',
  evaHazardStripe: '#D62839',
  evaHazardSecondary: 'rgba(214, 40, 57, 0.10)',
  evaTelemetryInk: '#0E5E96',
  evaOverdriveOrange: '#D97706',
  evaOverdriveSoft: 'rgba(217, 119, 6, 0.13)',
  evaIconBackdrop: '#EAF3FA',
  evaAmberGlow: '#E08200',
}

/**
 * Theme 02 (Combat Scarlet): 落日红 (EVA-02 · 落日)
 */
export const EVA_UNIT02_RED: EvaThemeColors = {
  background: '#0E0608',
  surface: '#180B0F',
  card: '#221015',
  cardOpaque: '#221015',
  surfaceStrong: '#331720',
  surfaceMuted: '#271218',
  grouped: '#1B0C10',
  elevated: '#2C141B',
  ink: '#FFF2F4',
  muted: '#D6A6B0',
  subtle: '#9B6C77',
  primary: '#E62E3D',
  primaryPressed: '#FF5664',
  primarySoft: 'rgba(230, 46, 61, 0.19)',
  accent: '#1EE688',
  accentSoft: 'rgba(30, 230, 136, 0.15)',
  inverse: '#FFF2F4',
  onInverse: '#0E0608',
  onlineDot: '#1EE688',
  success: '#1EE688',
  successSoft: 'rgba(30, 230, 136, 0.15)',
  warning: '#FFB830',
  warningSoft: 'rgba(255, 184, 48, 0.18)',
  danger: '#FF2A45',
  dangerSoft: 'rgba(255, 42, 69, 0.22)',
  border: '#4E202B',
  separator: 'rgba(255, 224, 228, 0.08)',
  disabled: '#724751',
  white: '#FFFFFF',
  scrim: 'rgba(10, 4, 6, 0.72)',
  modalBackdrop: 'rgba(10, 4, 6, 0.78)',
  menuDismiss: 'rgba(10, 4, 6, 0.48)',
  shadow: '#000000',
  userBubble: '#3A131C',
  toolSurface: '#1D0D12',
  codeSurface: '#12070A',
  codeHeader: '#241016',
  onPrimary: '#FFFFFF',
  onSuccess: '#041B10',
  onWarning: '#1F1100',
  onDanger: '#FFFFFF',
  evaSyncGreen: '#1EE688',
  evaSyncGreenSoft: 'rgba(30, 230, 136, 0.15)',
  evaArmorBorder: 'rgba(255, 140, 26, 0.50)',
  evaHazardStripe: '#FF8C1A',
  evaHazardSecondary: '#9E1424',
  evaTelemetryInk: '#FF7866',
  evaOverdriveOrange: '#FF8C1A',
  evaOverdriveSoft: 'rgba(255, 140, 26, 0.19)',
  evaIconBackdrop: '#1A0B0F',
  evaAmberGlow: '#FF8C1A',
}

export const EVA_THEMES: Readonly<Record<EvaThemeVariant, EvaThemeColors>> = {
  evaUnit01: EVA_UNIT01_DARK,
  evaUnit00Light: EVA_UNIT00_LIGHT,
  evaUnit02Red: EVA_UNIT02_RED,
}

export const EVA_UNIT_IDENTITIES: Readonly<Record<EvaThemeVariant, EvaUnitIdentity>> = {
  evaUnit01: {
    variant: 'evaUnit01',
    unitNumber: '01',
    unitCode: 'UNIT-01',
    shortBadge: 'EVA-01',
    appTitle: 'EVA 纯净版',
    themeName: '夜航紫',
    themeTagline: '暗夜护眼 · 紫绿高对比同步',
    pilotName: '夜航',
    pilotNameEn: 'NIGHT',
    pilotTitle: '个人助手',
    defaultSyncRate: '94.2%',
    swatchPreview: ['#0B0A12', '#8355E8', '#B4F23C', '#FF7A1A'],
  },
  evaUnit00Light: {
    variant: 'evaUnit00Light',
    unitNumber: '00',
    unitCode: 'UNIT-00',
    shortBadge: 'EVA-00',
    appTitle: 'EVA 纯净版',
    themeName: '晴空白',
    themeTagline: '实验白昼 · 冰蓝湖蓝 + 琥珀微光',
    pilotName: '晴空',
    pilotNameEn: 'SKY',
    pilotTitle: '个人助手',
    defaultSyncRate: '91.8%',
    swatchPreview: ['#F2F7FB', '#1677B8', '#E08200', '#0D8A6A'],
  },
  evaUnit02Red: {
    variant: 'evaUnit02Red',
    unitNumber: '02',
    unitCode: 'UNIT-02',
    shortBadge: 'EVA-02',
    appTitle: 'EVA 纯净版',
    themeName: '落日红',
    themeTagline: '深赤作战舱 · 炽红琥珀 + 翡翠绿同步',
    pilotName: '落日',
    pilotNameEn: 'SUNSET',
    pilotTitle: '个人助手',
    defaultSyncRate: '96.4%',
    swatchPreview: ['#0E0608', '#E62E3D', '#FF8C1A', '#1EE688'],
  },
}

export function resolveEvaScheme(variant: EvaThemeVariant): ColorScheme {
  return variant === 'evaUnit00Light' ? 'light' : 'dark'
}

export function resolveQuotaCellColor(remainingPercent: number, theme: EvaThemeColors): string {
  if (remainingPercent >= 40) return theme.evaSyncGreen
  if (remainingPercent >= 20) return theme.evaOverdriveOrange
  return theme.danger
}

export function getEvaThemeSlice(theme?: Partial<{
  evaTheme: EvaThemeVariant
  evaIdentity: EvaUnitIdentity
  evaColors: EvaThemeColors
}>): {
  evaTheme: EvaThemeVariant
  evaIdentity: EvaUnitIdentity
  evaColors: EvaThemeColors
} {
  const evaTheme = theme?.evaTheme ?? 'evaUnit01'
  return {
    evaTheme,
    evaIdentity: theme?.evaIdentity ?? EVA_UNIT_IDENTITIES[evaTheme],
    evaColors: theme?.evaColors ?? EVA_THEMES[evaTheme],
  }
}
