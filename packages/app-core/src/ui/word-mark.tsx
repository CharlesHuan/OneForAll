import Svg, { Path } from 'react-native-svg'
import { gridPath, snap } from './pixel-grid'
import { useTheme } from './theme-context'

/** "OneForAll" in the title font of the web console and the Windows client, one character per drawn pixel. */
const WORD = [
  '..###...............######...............#....##..##..',
  '.#...#..............#....................#.....#...#..',
  '#.....#.............#...................#.#....#...#..',
  '#.....#.#.##...###..#.......###..#.##...#.#....#...#..',
  '#.....#.##..#.#...#.#####..#...#.##....#...#...#...#..',
  '#.....#.#...#.#####.#......#...#.#.....#####...#...#..',
  '#.....#.#...#.#.....#......#...#.#.....#...#...#...#..',
  '.#...#..#...#.#...#.#......#...#.#....#.....#..#...#..',
  '..###...#...#..###..#.......###..#....#.....#..##..##.',
]
const WIDTH = 53
const HEIGHT = WORD.length
const LETTERS = gridPath(WORD)
const SHADE = gridPath(WORD, 1, 1)

/** `pixel` is the size of one drawn pixel in dp. The name itself belongs into the label of the parent. */
export function WordMark({ pixel = 2 }: { pixel?: number }) {
  const { colors } = useTheme()
  const cell = snap(pixel)
  return (
    <Svg width={(WIDTH + 1) * cell} height={(HEIGHT + 1) * cell} viewBox={`0 0 ${WIDTH + 1} ${HEIGHT + 1}`} fill="none">
      <Path d={SHADE} fill={colors.border} />
      <Path d={LETTERS} fill={colors.ink} />
    </Svg>
  )
}
