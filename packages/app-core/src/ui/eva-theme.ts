import type { ColorScheme, ThemeColors, ThemePreference } from './theme'

/** The dark and the light look. These names are stored on the phones, so they stay as they are. */
export type EvaThemeVariant = 'evaUnit01' | 'evaUnit00Light'
export type EvaThemePreference = EvaThemeVariant | 'system'

export const DEFAULT_EVA_THEME: EvaThemePreference = 'system'

/** The choices in the settings, in their order. */
export const EVA_THEME_ORDER: readonly EvaThemePreference[] = ['system', 'evaUnit01', 'evaUnit00Light']

export function isEvaThemePreference(value: unknown): value is EvaThemePreference {
  return value === 'system' || value === 'evaUnit01' || value === 'evaUnit00Light'
}

export function normalizeEvaThemePreference(value: unknown): EvaThemePreference {
  if (isEvaThemePreference(value)) return value
  if (value === 'evaMagiLight') return 'evaUnit00Light'
  // Former red themes: whoever chose one wanted a dark screen.
  if (value === 'evaUnit02Red' || value === 'evaBerserk') return 'evaUnit01'
  return DEFAULT_EVA_THEME
}

/** The look to draw, from the stored choice, the older light/dark setting and the system. */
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
 * Black, greys and white of a dark editor. Blue is for everything one can act on: the main button, what is
 * chosen and what waits for the user (`warning`). Green is fine, red is a problem, all else is grey.
 * Orange is left to the hamster.
 */
export const DARK_COLORS: ThemeColors = {
  brand: '#0078D4',
  brandPressed: '#026EC1',
  brandEdge: '#005A9E',
  brandFrame: '#003F70',
  onPrimary: '#FFFFFF',
  bar: '#181818',
  background: '#1E1E1E',
  surface: '#252526',
  card: '#252526',
  cardOpaque: '#252526',
  surfaceStrong: '#3A3A3C',
  surfaceMuted: '#2D2D2E',
  grouped: '#252526',
  elevated: '#2D2D2E',
  button: '#343436',
  buttonPressed: '#424245',
  buttonEdge: '#28282A',
  frame: '#6E6E70',
  shelf: '#6A6A6C',
  ink: '#E4E4E4',
  muted: '#B4B4B6',
  subtle: '#AEAEB0',
  primary: '#62B5FF',
  primaryPressed: '#8CCAFF',
  primarySoft: '#37373A',
  brandLine: '#0078D4',
  accent: '#62B5FF',
  accentSoft: '#17344F',
  inverse: '#E4E4E4',
  onInverse: '#1E1E1E',
  onlineDot: '#7FCF83',
  success: '#7FCF83',
  successSoft: '#1F3A24',
  warning: '#62B5FF',
  warningSoft: '#17344F',
  danger: '#FF8F80',
  dangerSoft: '#4A2220',
  border: '#3F3F41',
  separator: '#3F3F41',
  disabled: '#6E6E70',
  white: '#FFFFFF',
  scrim: 'rgba(0, 0, 0, 0.58)',
  modalBackdrop: 'rgba(0, 0, 0, 0.64)',
  menuDismiss: 'rgba(0, 0, 0, 0.36)',
  shadow: 'transparent',
  userBubble: '#3A3A3C',
  toolSurface: '#2A2A2B',
  codeSurface: '#181818',
  codeHeader: '#2D2D2E',
  onSuccess: '#10240F',
  onWarning: '#0B2740',
  onDanger: '#2B0906',
}

/** Found text looks the same in both looks: white on blue where the search stands, dark on light blue elsewhere. */
export const SEARCH_HIT = {
  current: { backgroundColor: '#0078D4', color: '#FFFFFF', fontWeight: '700' },
  other: { backgroundColor: '#B9DCFA', color: '#1F1F1F' },
} as const

/** The same in white: white cards on light grey, dark grey text. */
export const LIGHT_COLORS: ThemeColors = {
  brand: '#005FB8',
  brandPressed: '#0258A8',
  brandEdge: '#00457F',
  brandFrame: '#00335F',
  onPrimary: '#FFFFFF',
  bar: '#E6E6E6',
  background: '#F3F3F3',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  surfaceStrong: '#E2E2E2',
  surfaceMuted: '#F2F2F2',
  grouped: '#FFFFFF',
  elevated: '#FFFFFF',
  button: '#FFFFFF',
  buttonPressed: '#E8E8E8',
  buttonEdge: '#DCDCDC',
  frame: '#8A8A8A',
  shelf: '#8A8A8A',
  ink: '#1F1F1F',
  muted: '#505050',
  subtle: '#5C5C5C',
  primary: '#005FB8',
  primaryPressed: '#004A91',
  primarySoft: '#E8E8E8',
  brandLine: '#005FB8',
  accent: '#005FB8',
  accentSoft: '#DCEBFA',
  inverse: '#1F1F1F',
  onInverse: '#FFFFFF',
  onlineDot: '#2E9E4A',
  success: '#1A7431',
  successSoft: '#DCF3E0',
  warning: '#005FB8',
  warningSoft: '#DCEBFA',
  danger: '#B3261E',
  dangerSoft: '#FDE2DF',
  border: '#D4D4D4',
  separator: '#D4D4D4',
  disabled: '#A8A8A8',
  white: '#FFFFFF',
  scrim: 'rgba(0, 0, 0, 0.40)',
  modalBackdrop: 'rgba(0, 0, 0, 0.44)',
  menuDismiss: 'rgba(0, 0, 0, 0.16)',
  shadow: 'transparent',
  userBubble: '#E2E2E2',
  toolSurface: '#F7F7F7',
  codeSurface: '#EDEDED',
  codeHeader: '#E2E2E2',
  onSuccess: '#FFFFFF',
  onWarning: '#FFFFFF',
  onDanger: '#FFFFFF',
}

export const EVA_THEMES: Readonly<Record<EvaThemeVariant, ThemeColors>> = {
  evaUnit01: DARK_COLORS,
  evaUnit00Light: LIGHT_COLORS,
}

export function resolveEvaScheme(variant: EvaThemeVariant): ColorScheme {
  return variant === 'evaUnit00Light' ? 'light' : 'dark'
}

/** Colour of a quota: green, red below 20 %. */
export function resolveQuotaCellColor(remainingPercent: number, colors: ThemeColors): string {
  return remainingPercent >= 20 ? colors.success : colors.danger
}
