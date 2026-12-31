import React, { memo, useState, type ReactNode } from 'react'
import { StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native'
import { ChevronDown, ChevronRight, Download, Files } from './icons'
import { strings } from '../locales/i18n'
import type { ChatFile } from '../types'
import { formatSubmittedFileMeta } from '../screens/chat/submitted-files'
import { continuousRadius } from './platform-style'
import { radius } from './theme'
import { useTheme } from './theme-context'
import { DshFileTypeIcon, classifyDshFileType, getDshCategoryTheme } from './dsh-icons'
import { useTranscriptDisclosure } from './transcript-disclosure'
import { ActivityIndicator, Pressable, View } from './pixel'
import { UNIT } from './pixel-grid'

export interface PresentedFileItem {
  path: string
  name?: string
  description?: string
  binary?: boolean
  action?: 'created' | 'edited' | 'deleted' | 'presented'
  size?: number | string
}

export interface PresentedFileCardProps {
  file: PresentedFileItem
  onFilePress?: (path: string) => void
  /** Offers to save the file itself next to it. */
  onSave?: (path: string) => void
  saving?: boolean
  /** Why the file is not available right now. */
  note?: string
  style?: StyleProp<ViewStyle>
}

export const PresentedFileCard = memo(function PresentedFileCard({ file, onFilePress, onSave, saving = false, note, style }: PresentedFileCardProps) {
  const { colors } = useTheme()
  const category = classifyDshFileType(file.path)
  const theme = getDshCategoryTheme(category)
  const filename = file.name || file.path.split(/[/\\]/u).pop() || file.path
  const actionLabel = file.action === 'created' ? 'Created' : file.action === 'deleted' ? 'Deleted' : file.action === 'edited' ? 'Edited' : ''
  const isImageOrBinary =
    file.binary || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(filename.split('.').pop()?.toLowerCase() || '')

  let metaText = file.description || (isImageOrBinary ? 'binary' : theme.label)
  if (file.size) {
    metaText = typeof file.size === 'number' ? `${(file.size / 1024).toFixed(1)} KB` : file.size
  }

  return (
    <View style={[styles.card, note !== undefined && styles.noted, { backgroundColor: colors.surface, borderColor: colors.border }, style]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${actionLabel} ${filename} · ${note ?? metaText}`.trim()}
        onPress={() => onFilePress?.(file.path)}
        style={({ pressed }) => [styles.main, { opacity: pressed ? 0.75 : 1 }]}
      >
        <View style={[styles.tile, { backgroundColor: theme.bgTint, borderColor: colors.border }]}>
          <DshFileTypeIcon path={file.path} size={22} />
        </View>
        <View style={styles.info}>
          <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.title, { color: note === undefined ? colors.ink : colors.muted }]}>
            {actionLabel ? `${actionLabel} ` : ''}<Text style={styles.filename}>{filename}</Text>
          </Text>
          <Text numberOfLines={note === undefined ? 1 : 3} style={[styles.subtitle, { color: colors.muted }]}>
            {note ?? metaText}
          </Text>
        </View>
        {onSave === undefined && note === undefined && <ChevronRight size={16} color={colors.muted} />}
      </Pressable>
      {onSave !== undefined && <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strings.tools.download} · ${filename}`}
        accessibilityState={{ busy: saving, disabled: saving }}
        disabled={saving}
        onPress={() => onSave(file.path)}
        style={({ pressed }) => [styles.save, { borderLeftColor: colors.border, opacity: pressed ? 0.6 : 1 }]}
      >
        {saving ? <ActivityIndicator size="small" color={colors.primary} /> : <Download size={19} color={colors.primary} />}
      </Pressable>}
    </View>
  )
})

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    height: 58,
    borderRadius: 3,
    borderWidth: UNIT,
    marginVertical: 4,
    alignSelf: 'stretch',
  },
  noted: {
    height: undefined,
    minHeight: 58,
  },
  main: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  save: {
    width: 52,
    borderLeftWidth: UNIT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tile: {
    width: 40,
    height: 40,
    borderRadius: 3,
    borderWidth: UNIT,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  info: {
    flex: 1,
    justifyContent: 'center',
    marginRight: 8,
  },
  title: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 18,
  },
  filename: {
    fontWeight: '600',
  },
  subtitle: {
    fontSize: 11,
    lineHeight: 15,
    marginTop: 2,
  },
})

/** Opening a list, and every further tap, shows this many. */
const FILES_PER_TAP = 20

/** A quiet line that opens a list of `count` files, of which the first `shown` are its children. */
export function FileList({ count, shown, onShow, children }: { count: number; shown: number; onShow: (shown: number) => void; children: ReactNode }) {
  const preserveReadingPosition = useTranscriptDisclosure()
  const { colors } = useTheme()
  if (count === 0) return null
  const expanded = shown > 0
  const label = `${strings.sessionActivity.relatedFiles} · ${count}`
  const more = `${strings.sessionActivity.showMore} · ${count - shown}`
  const show = (next: number) => { preserveReadingPosition(); onShow(next) }
  const row = ({ pressed }: { pressed: boolean }): ViewStyle => ({
    minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 6, borderRadius: 3, backgroundColor: pressed ? colors.surfaceStrong : 'transparent',
  })
  const text = { flex: 1, fontSize: 13, lineHeight: 18, color: colors.muted }
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded }} onPress={() => show(expanded ? 0 : FILES_PER_TAP)} style={row}>
      <Files size={17} color={colors.muted} />
      <Text style={text} numberOfLines={1}>{label}</Text>
      {expanded ? <ChevronDown size={16} color={colors.muted} /> : <ChevronRight size={16} color={colors.muted} />}
    </Pressable>
    {expanded && children}
    {expanded && shown < count && <Pressable accessibilityRole="button" accessibilityLabel={more} onPress={() => show(shown + FILES_PER_TAP)} style={row}>
      <Text style={[text, { textAlign: 'center' }]} numberOfLines={1}>{more}</Text>
    </Pressable>}
  </View>
}

/** File references and real tool edits remain available without repeating a card stack in every reply. */
export const PresentedFileGroup = memo(function PresentedFileGroup({ files, onFilePress }: {
  files: PresentedFileItem[]
  onFilePress?: (path: string) => void
}) {
  const [shown, setShown] = useState(0)
  return <FileList count={files.length} shown={shown} onShow={setShown}>
    {files.slice(0, shown).map(file => <PresentedFileCard key={file.path} file={file} onFilePress={onFilePress} />)}
  </FileList>
})

export const SubmittedFileCard = memo(function SubmittedFileCard({
  file,
  resolvedBytes,
  onPress,
  style,
}: {
  file: ChatFile
  resolvedBytes?: number
  onPress?: (path: string) => void
  style?: StyleProp<ViewStyle>
}) {
  const { colors } = useTheme()
  const filename = file.name || file.path.split(/[/\\]/u).pop() || file.path
  const meta = formatSubmittedFileMeta(file.path, resolvedBytes ?? file.bytes)

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${filename} · ${meta.fullLabel}`}
      disabled={onPress === undefined}
      onPress={() => onPress?.(file.path)}
      style={({ pressed }) => [
        submittedStyles.card,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          opacity: pressed ? 0.78 : 1,
        },
        style,
      ]}
    >
      <View style={[submittedStyles.iconBox, { backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong }]}>
        <DshFileTypeIcon path={file.path} size={28} />
      </View>
      <View style={submittedStyles.meta}>
        <Text numberOfLines={1} ellipsizeMode="tail" style={[submittedStyles.name, { color: colors.ink }]}>
          {filename}
        </Text>
        <Text numberOfLines={1} style={[submittedStyles.subtitle, { color: colors.muted }]}>
          {meta.fullLabel}
        </Text>
      </View>
    </Pressable>
  )
})

const submittedStyles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-end',
    gap: 10,
    minWidth: 196,
    maxWidth: '100%',
    paddingVertical: 10,
    paddingLeft: 10,
    paddingRight: 14,
    borderWidth: 1,
    ...continuousRadius(radius.lg),
  },
  iconBox: {
    width: 44,
    height: 44,
    borderRadius: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  meta: {
    flexShrink: 1,
    minWidth: 0,
    justifyContent: 'center',
    gap: 2,
  },
  name: {
    fontSize: 14.5,
    fontWeight: '600',
    lineHeight: 20,
  },
  subtitle: {
    fontSize: 12,
    fontWeight: '400',
    lineHeight: 16,
    fontVariant: ['tabular-nums'],
  },
})
