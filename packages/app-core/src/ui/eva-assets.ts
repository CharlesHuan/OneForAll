import type { ImageSourcePropType } from 'react-native'
import type { EvaThemeVariant } from './eva-theme'

function safeAsset(load: () => ImageSourcePropType): ImageSourcePropType {
  try {
    return load()
  } catch {
    return 0 as ImageSourcePropType
  }
}

/** Static Metro-bundled EVA unit emblems and pilot avatars. */
export const EVA_UNIT_EMBLEMS: Readonly<Record<EvaThemeVariant, ImageSourcePropType>> = {
  evaUnit01: safeAsset(() => require('../../assets/eva-unit-01.png') as ImageSourcePropType),
  evaUnit00Light: safeAsset(() => require('../../assets/eva-unit-00.png') as ImageSourcePropType),
  evaUnit02Red: safeAsset(() => require('../../assets/eva-unit-02.png') as ImageSourcePropType),
}

export const EVA_PILOT_AVATARS: Readonly<Record<EvaThemeVariant, ImageSourcePropType>> = {
  evaUnit01: safeAsset(() => require('../../assets/avatar-01.png') as ImageSourcePropType),
  evaUnit00Light: safeAsset(() => require('../../assets/avatar-00.png') as ImageSourcePropType),
  evaUnit02Red: safeAsset(() => require('../../assets/avatar-02.png') as ImageSourcePropType),
}
