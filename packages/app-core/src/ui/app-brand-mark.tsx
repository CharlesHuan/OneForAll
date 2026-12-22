import { Image, type ImageStyle, type StyleProp } from 'react-native'
import { APP_MARK } from './eva-assets'

export function AppBrandMark({ size, width, height, style }: {
  size?: number
  width?: number
  height?: number
  style?: StyleProp<ImageStyle>
}) {
  const resolvedWidth = width ?? size ?? height ?? 24
  const resolvedHeight = height ?? size ?? width ?? 24
  return <Image
    source={APP_MARK}
    accessible={false}
    resizeMode="contain"
    fadeDuration={0}
    style={[style, { width: resolvedWidth, height: resolvedHeight }]}
  />
}
