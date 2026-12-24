import { memo } from 'react'
import Svg, { Path } from 'react-native-svg'
import { Code, File, FileText, Folder, GitHub, Globe, Image } from './icons'
import { gridPath, snap } from './pixel-grid'
import { classifyDshFileType, getDshCategoryTheme, type DshFileCategory, type DshLinkIconKind } from './file-glyph'

export { classifyDshFileType, classifyDshLinkPath, getDshCategoryTheme, type DshCategoryTheme, type DshFileCategory, type DshLinkIconKind } from './file-glyph'
export {
  Check as IconCheckOutline,
  Copy as IconCopyOutline,
  Database as IconDatabaseOutline,
  GitBranch as IconBranchOutline,
  ListChecks as IconChecklistOutline,
  Terminal as IconJobOutline,
} from './icons'

export interface DshLinkIconProps {
  kind: DshLinkIconKind
  size?: number
  color?: string
}

/** Small icon in front of a link: what it leads to, or the mark of a well-known site. */
export const DshLinkIcon = memo(function DshLinkIcon({ kind, size = 14, color }: DshLinkIconProps) {
  if (kind === 'google') {
    return (
      <Svg width={size} height={size} viewBox="-2 -2 28 28" fill="none">
        <Path
          d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z"
          fill={color}
        />
      </Svg>
    )
  }

  if (kind === 'mdn') {
    return (
      <Svg width={size} height={size} viewBox="-2 -2 28 28" fill="none">
        <Path
          d="m21.538 1.1-6.745 21.8h-2.77L18.77 1.1ZM24 1.1v21.8h-2.462V1.1Zm-12 0v21.8H9.538V1.1Zm-2.462 0L2.77 22.9H0L6.746 1.1Z"
          fill={color}
        />
      </Svg>
    )
  }

  const Icon = kind === 'image' ? Image
    : kind === 'code' ? Code
      : kind === 'document' ? FileText
        : kind === 'folder' ? Folder
          : kind === 'globe' ? Globe
            : kind === 'github' ? GitHub
              : File
  return <Icon size={size} color={color} />
})

const SHEET = gridPath([
  '.#######....', '########....', '########....', '########....', '############', '############', '############',
  '############', '############', '############', '############', '############', '############', '.##########.',
])
const FOLD = gridPath(['........#...', '........##..', '........###.', '........####'])
const MARKS: Record<DshFileCategory, string> = {
  image: gridPath(['......##', '......##', '..#.....', '.###.#..', '########'], 2, 6),
  code: gridPath(['..#..#..', '.#....#.', '#......#', '.#....#.', '..#..#..'], 2, 6),
  markdown: gridPath(['.#...#..', '.##.##..', '.#.#.#..', '.#...#..', '.#...#..'], 2, 6),
  excel: gridPath(['########', '#..#...#', '########', '#..#...#', '########'], 2, 6),
  pdf: gridPath(['..####..', '..#...#.', '..####..', '..#.....', '..#.....'], 2, 6),
  ppt: gridPath(['......##', '...##.##', '...##.##', '##.##.##', '##.##.##'], 2, 6),
  word: gridPath(['#.....#.', '#..#..#.', '#.#.#.#.', '##...##.', '#.....#.'], 2, 6),
  other: gridPath(['######..', '........', '########', '........', '#####...'], 2, 6),
}

export interface DshFileTypeIconProps {
  path?: string
  category?: DshFileCategory
  size?: number
}

/** A sheet with a folded corner, in the colour of its kind and with a sign of what is in it. */
export const DshFileTypeIcon = memo(function DshFileTypeIcon({ path, category: explicitCategory, size = 24 }: DshFileTypeIconProps) {
  const category = explicitCategory ?? (path ? classifyDshFileType(path) : 'other')
  const { color } = getDshCategoryTheme(category)
  const cell = snap(size / 14)
  return (
    <Svg width={cell * 12} height={cell * 14} viewBox="0 0 12 14" fill="none">
      <Path d={SHEET} fill={color} />
      <Path d={FOLD} fill={color} fillOpacity={0.5} />
      <Path d={MARKS[category]} fill="#FFFFFF" />
    </Svg>
  )
})
