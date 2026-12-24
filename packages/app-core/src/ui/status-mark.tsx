import { memo } from 'react'
import Svg, { Path } from 'react-native-svg'
import { ActivityIndicator } from './pixel'
import { gridPath, snapToCells } from './pixel-grid'
import type { ThemeColors } from './theme'

const SHAPES = {
  done: gridPath(['.######.', '########', '######.#', '#####.##', '##.#.###', '###.####', '########', '.######.']),
  failed: gridPath(['.######.', '########', '##.##.##', '###..###', '###..###', '##.##.##', '########', '.######.']),
  stopped: gridPath(['.######.', '########', '##....##', '##....##', '##....##', '##....##', '########', '.######.']),
  idle: gridPath(['.######.', '#......#', '#......#', '#......#', '#......#', '#......#', '#......#', '.######.']),
}

/** `busy` is at work, `waiting` is about to start or to stop. */
export type StatusMarkState = keyof typeof SHAPES | 'busy' | 'waiting'

/** State of a step, a job or an agent: a small square with a sign in it, or the turning ring. */
export const StatusMark = memo(function StatusMark({ state, colors, size = 16, testID }: {
  state: StatusMarkState
  colors: ThemeColors
  size?: number
  testID?: string
}) {
  if (state === 'busy' || state === 'waiting') {
    return <ActivityIndicator size={size} color={state === 'busy' ? colors.primary : colors.muted} testID={testID} />
  }
  const edge = snapToCells(size, 8)
  return (
    <Svg width={edge} height={edge} viewBox="0 0 8 8" fill="none" testID={testID}>
      <Path d={SHAPES[state]} fill={state === 'done' ? colors.success : state === 'failed' ? colors.danger : colors.muted} />
    </Svg>
  )
})
