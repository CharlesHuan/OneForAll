import { Image, View, type ImageSourcePropType } from 'react-native'
import { snap } from './pixel-grid'
import { useTheme } from './theme-context'

function picture(load: () => ImageSourcePropType): ImageSourcePropType {
  try {
    return load()
  } catch {
    return 0 as ImageSourcePropType
  }
}

/** The hamster with something on the label of its disk. Every picture has eight file pixels per drawn pixel. */
const POSES = {
  heart: picture(() => require('../../assets/hamster/heart.png') as ImageSourcePropType),
  laptop: picture(() => require('../../assets/hamster/laptop.png') as ImageSourcePropType),
  phone: picture(() => require('../../assets/hamster/phone.png') as ImageSourcePropType),
  chat: picture(() => require('../../assets/hamster/chat.png') as ImageSourcePropType),
  key: picture(() => require('../../assets/hamster/key.png') as ImageSourcePropType),
  check: picture(() => require('../../assets/hamster/check.png') as ImageSourcePropType),
  alert: picture(() => require('../../assets/hamster/alert.png') as ImageSourcePropType),
  sleep: picture(() => require('../../assets/hamster/sleep.png') as ImageSourcePropType),
  find: picture(() => require('../../assets/hamster/find.png') as ImageSourcePropType),
  down: picture(() => require('../../assets/hamster/down.png') as ImageSourcePropType),
}

export type HamsterPose = keyof typeof POSES

const WIDTH = 82
const HEIGHT = 85

/** The hamster on its edge. `pixel` is the size of one drawn pixel in dp: 2 for a page of its own, 1 inside a card. */
export function Hamster({ pose, pixel = 2, edge = true }: { pose: HamsterPose; pixel?: number; edge?: boolean }) {
  const { colors } = useTheme()
  const cell = snap(pixel)
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={{ width: WIDTH * cell }}>
      <Image source={POSES[pose]} resizeMode="stretch" fadeDuration={0} style={{ width: WIDTH * cell, height: HEIGHT * cell }} />
      {edge && <View style={{ marginLeft: 9 * cell, width: 64 * cell, height: 2 * cell, backgroundColor: colors.shelf }} />}
    </View>
  )
}

const HEAD = picture(() => require('../../assets/hamster/head.png') as ImageSourcePropType)
const PEEK = picture(() => require('../../assets/hamster/peek.png') as ImageSourcePropType)

/** Only the head, 32 × 20 drawn pixels, for places where an icon would be. */
export function HamsterHead({ width = 32 }: { width?: number }) {
  const cell = snap(width / 32)
  return <Image accessible={false} source={HEAD} resizeMode="stretch" fadeDuration={0} style={{ width: 32 * cell, height: 20 * cell }} />
}

/** Head and paws over an edge, 32 × 19 drawn pixels: stands on the lower line of a bar. */
export function HamsterPeek({ pixel = 2 }: { pixel?: number }) {
  const cell = snap(pixel)
  return <Image accessible={false} source={PEEK} resizeMode="stretch" fadeDuration={0} style={{ width: 32 * cell, height: 19 * cell }} />
}
