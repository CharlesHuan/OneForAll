import {
  Archive, ArchiveRestore, Compact, Copy, Cpu, FileText, Folder, GitBranch, Goal, MessageSquare, MessageSquarePlus, MessageSquareText,
  MoreHorizontal, Paperclip, Pencil, Pin, PinSolid, Plan, Share, Shield, SlidersHorizontal, Sparkles, type PixelIcon,
} from './icons'

/** Icons of the menus by their meaning. */
export const OfficialMenuIcons = {
  referenceFile: FileText,
  referenceFolder: Folder,
  referenceSession: MessageSquareText,
  file: Paperclip,
  goal: Goal,
  plan: Plan,
  feedback: MessageSquare,
  compact: Compact,
  permission: Shield,
  model: Cpu,
  export: Share,
  skill: Sparkles,
  newChat: MessageSquarePlus,
  sliders: SlidersHorizontal,
  edit: Pencil,
  pin: Pin,
  pinFill: PinSolid,
  fork: GitBranch,
  archive: Archive,
  unarchive: ArchiveRestore,
  copy: Copy,
  ellipsis: MoreHorizontal,
} satisfies Record<string, PixelIcon>
