import { Image, type ImageStyle, type StyleProp } from 'react-native'
import { EVA_UNIT_EMBLEMS } from './eva-assets'
import { getEvaThemeSlice, type EvaThemeVariant } from './eva-theme'
import { useTheme } from './theme-context'

/** Shared EVA unit emblem artwork that tracks the active EVA unit theme (01 / 00 / 02). */
export function AppBrandMark({ size, width, height, style, variant }: {
  size?: number
  width?: number
  height?: number
  style?: StyleProp<ImageStyle>
  variant?: EvaThemeVariant
}) {
  const { evaTheme } = getEvaThemeSlice(useTheme())
  const resolvedWidth = width ?? size ?? height ?? 24
  const resolvedHeight = height ?? size ?? width ?? 24
  return <Image
    source={EVA_UNIT_EMBLEMS[variant ?? evaTheme]}
    accessible={false}
    resizeMode="contain"
    fadeDuration={0}
    style={[style, { width: resolvedWidth, height: resolvedHeight }]}
  />
}
