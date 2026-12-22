import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useColorScheme } from 'react-native'
import * as SystemUI from 'expo-system-ui'
import { useAppStore } from '../state/store'
import {
  EVA_THEMES,
  EVA_UNIT01_DARK,
  EVA_UNIT_IDENTITIES,
  resolveEvaScheme,
  resolveEvaVariant,
  type EvaThemeColors,
  type EvaThemeVariant,
  type EvaUnitIdentity,
} from './eva-theme'
import {
  DEFAULT_CHAT_APPEARANCE,
  type ChatAppearance,
  type ColorScheme,
  type ThemeColors,
  type ThemePaletteId,
} from './theme'

export interface Theme {
  colors: ThemeColors
  scheme: ColorScheme
  paletteId: ThemePaletteId
  appearance: ChatAppearance
  evaTheme: EvaThemeVariant
  evaIdentity: EvaUnitIdentity
  evaColors: EvaThemeColors
}

const ThemeContext = createContext<Theme>({
  colors: EVA_UNIT01_DARK,
  scheme: 'dark',
  paletteId: DEFAULT_CHAT_APPEARANCE.accent,
  appearance: DEFAULT_CHAT_APPEARANCE,
  evaTheme: 'evaUnit01',
  evaIdentity: EVA_UNIT_IDENTITIES.evaUnit01,
  evaColors: EVA_UNIT01_DARK,
})

export function ThemeProvider({ children }: { children: ReactNode }) {
  const themePreference = useAppStore(state => state.themePreference)
  const evaPreference = useAppStore(state => state.evaTheme)
  const appearance = useAppStore(state => state.chatAppearance)
  const systemScheme = useColorScheme()
  const normalizedSystemScheme: ColorScheme | undefined =
    systemScheme === 'dark' ? 'dark' : systemScheme === 'light' ? 'light' : undefined
  const evaVariant = resolveEvaVariant(evaPreference, themePreference, normalizedSystemScheme)
  const scheme = resolveEvaScheme(evaVariant)
  const value = useMemo<Theme>(() => {
    const evaColors = EVA_THEMES[evaVariant]
    return {
      colors: evaColors,
      scheme,
      paletteId: appearance.accent,
      appearance,
      evaTheme: evaVariant,
      evaIdentity: EVA_UNIT_IDENTITIES[evaVariant],
      evaColors,
    }
  }, [evaVariant, scheme, appearance])

  useEffect(() => {
    if (typeof SystemUI?.setBackgroundColorAsync === 'function') {
      void SystemUI.setBackgroundColorAsync(value.colors.background).catch(() => {})
    }
  }, [value.colors.background])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): Theme {
  return useContext(ThemeContext)
}

export type { ChatAppearance, ThemeColors } from './theme'
export type { EvaThemeColors, EvaThemeVariant, EvaUnitIdentity } from './eva-theme'
