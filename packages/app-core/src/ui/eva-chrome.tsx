import { Image, Pressable, StyleSheet, Text, View, type ImageSourcePropType } from 'react-native'
import Svg, { Path } from 'react-native-svg'
import { EVA_PILOT_AVATARS, EVA_UNIT_EMBLEMS } from './eva-assets'
import {
  EVA_THEMES,
  resolveQuotaCellColor,
  type EvaThemeColors,
  type EvaUnitIdentity,
} from './eva-theme'

export function EvaHazardStrip({
  color,
  secondaryColor = 'transparent',
  height = 5,
}: {
  color: string
  secondaryColor?: string
  height?: number
}) {
  const stripePath = Array.from({ length: 48 }, (_, idx) => {
    const x = idx * 14 - 8
    return `M${x} ${height + 2} L${x + 8} -2`
  }).join(' ')

  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{
        height,
        width: '100%',
        overflow: 'hidden',
        opacity: 0.94,
        backgroundColor: secondaryColor,
      }}
    >
      <Svg width="100%" height={height}>
        <Path d={stripePath} stroke={color} strokeWidth={5} />
      </Svg>
    </View>
  )
}

export function resolveSyncStatusCode(status: 'green' | 'red' | 'yellow'): 'SYNC OK' | 'LOCKED' | 'SYNCING' {
  if (status === 'green') return 'SYNC OK'
  if (status === 'red') return 'LOCKED'
  return 'SYNCING'
}

export function EvaSyncStatusCapsule({
  status,
  label,
  theme,
}: {
  status: 'green' | 'red' | 'yellow'
  label: string
  theme: EvaThemeColors
}) {
  const code = resolveSyncStatusCode(status)
  const palette =
    status === 'green'
      ? { fg: theme.success, bg: theme.successSoft }
      : status === 'red'
        ? { fg: theme.danger, bg: theme.dangerSoft }
        : { fg: theme.warning, bg: theme.warningSoft }

  return (
    <View
      accessible
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={[
        styles.syncPill,
        { backgroundColor: palette.bg, borderColor: palette.fg },
      ]}
    >
      <View style={[styles.syncDot, { backgroundColor: palette.fg }]} />
      <Text style={[styles.syncCode, { color: palette.fg }]} numberOfLines={1}>
        {code}
      </Text>
    </View>
  )
}

export function EvaQuotaBatteryGauge({
  title,
  remainingPercent,
  resetLabel,
  subCode,
  theme,
  segments = 20,
}: {
  title: string
  remainingPercent: number
  resetLabel?: string
  subCode?: string
  theme: EvaThemeColors
  segments?: number
}) {
  const clamped = Math.max(0, Math.min(100, remainingPercent))
  const filledCount = Math.round((clamped / 100) * segments)
  const fillColor = resolveQuotaCellColor(clamped, theme)

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={title}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(clamped) }}
      style={styles.gaugeWrap}
    >
      <View style={styles.gaugeHeader}>
        <Text style={[styles.gaugeTitle, { color: theme.ink }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[styles.gaugePercent, { color: fillColor }]}>
          {clamped.toFixed(1)}%
        </Text>
      </View>
      <View style={styles.cellRow}>
        {Array.from({ length: segments }).map((_, index) => (
          <View
            key={index}
            style={[
              styles.cell,
              {
                backgroundColor: index < filledCount ? fillColor : theme.border,
                opacity: index < filledCount ? 1 : 0.38,
              },
            ]}
          />
        ))}
      </View>
      {(subCode !== undefined || resetLabel !== undefined) && (
        <View style={styles.gaugeFooter}>
          <Text style={[styles.telemetryText, { color: theme.subtle }]} numberOfLines={1}>
            {subCode ?? ''}
          </Text>
          <Text style={[styles.telemetryText, { color: theme.subtle }]} numberOfLines={1}>
            {resetLabel ?? ''}
          </Text>
        </View>
      )}
    </View>
  )
}

export function EvaPilotSyncCard({
  identity,
  statusLine,
  online,
  syncText = '--',
  syncPercent,
  theme,
  onPress,
  onSyncPress,
}: {
  identity: EvaUnitIdentity
  statusLine: string
  online: boolean
  syncText?: string
  syncPercent?: number
  theme: EvaThemeColors
  onPress?: () => void
  onSyncPress?: () => void
}) {
  const pilotSource = EVA_PILOT_AVATARS[identity.variant]
  const syncColor = syncPercent !== undefined
    ? resolveQuotaCellColor(syncPercent, theme)
    : (online ? theme.muted : theme.subtle)
  return (
    <Pressable
      disabled={onPress === undefined}
      onPress={onPress}
      accessibilityRole={onPress !== undefined ? 'button' : 'summary'}
      accessibilityLabel={`${identity.pilotName} ${identity.pilotTitle} ${identity.unitCode} SYNC ${syncText}`}
      style={({ pressed }) => [
        styles.pilotCard,
        {
          backgroundColor: theme.card,
          borderColor: theme.evaArmorBorder,
          borderLeftColor: theme.primary,
        },
        pressed && { opacity: 0.85 },
      ]}
    >
      <View style={[styles.pilotAvatarWrap, { borderColor: theme.primary, backgroundColor: theme.surface }]}>
        <Image source={pilotSource} style={styles.pilotAvatar} resizeMode="cover" fadeDuration={0} />
      </View>
      <View style={styles.pilotMeta}>
        <View style={styles.pilotNameRow}>
          <Text style={[styles.pilotName, { color: theme.ink }]} numberOfLines={1}>
            {identity.pilotName}
          </Text>
          <View style={[styles.unitChip, { backgroundColor: theme.primarySoft }]}>
            <Text style={[styles.unitChipText, { color: theme.evaTelemetryInk }]}>
              {identity.pilotTitle}
            </Text>
          </View>
          <Text style={[styles.unitCodeText, { color: theme.subtle }]}>
            {identity.unitCode}
          </Text>
        </View>
        <Text style={[styles.pilotSub, { color: theme.subtle }]} numberOfLines={1}>
          {identity.pilotNameEn} · {statusLine}
        </Text>
      </View>
      <Pressable
        disabled={onSyncPress === undefined}
        onPress={onSyncPress}
        hitSlop={8}
        style={styles.syncCol}
      >
        <Text style={[styles.syncRateLabel, { color: theme.subtle }]}>SYNC</Text>
        <Text style={[styles.syncRateVal, { color: syncColor }]}>
          {syncText}
        </Text>
      </Pressable>
    </Pressable>
  )
}

export function EvaPilotMicroStrip({
  identity,
  syncText = '--',
  syncPercent,
  theme,
  onPress,
}: {
  identity: EvaUnitIdentity
  syncText?: string
  syncPercent?: number
  theme: EvaThemeColors
  onPress?: () => void
}) {
  const pilotSource = EVA_PILOT_AVATARS[identity.variant]
  const syncColor = syncPercent !== undefined
    ? resolveQuotaCellColor(syncPercent, theme)
    : theme.muted
  return (
    <Pressable
      disabled={onPress === undefined}
      onPress={onPress}
      style={[
        styles.microStrip,
        { backgroundColor: theme.card, borderBottomColor: theme.border },
      ]}
    >
      <View style={styles.microLeft}>
        <Image source={pilotSource} style={styles.microAvatar} resizeMode="cover" fadeDuration={0} />
        <Text style={[styles.microPilotName, { color: theme.ink }]} numberOfLines={1}>
          {identity.pilotName}
        </Text>
        <Text style={[styles.microMeta, { color: theme.subtle }]} numberOfLines={1}>
          {identity.pilotTitle} · {identity.unitCode}
        </Text>
      </View>
      <Text style={[styles.microSync, { color: syncColor }]}>
        {`SYNC ${syncText}`}
      </Text>
    </Pressable>
  )
}

export function EvaThemeUnitCard({
  identity,
  selected,
  theme,
  onSelect,
}: {
  identity: EvaUnitIdentity
  selected: boolean
  theme: EvaThemeColors
  onSelect: () => void
}) {
  const [swBg, swPrimary, swAccent, swFourth] = identity.swatchPreview
  const unitPalette = EVA_THEMES[identity.variant]
  const emblemSource: ImageSourcePropType = EVA_UNIT_EMBLEMS[identity.variant]
  const pilotSource: ImageSourcePropType = EVA_PILOT_AVATARS[identity.variant]
  return (
    <Pressable
      onPress={onSelect}
      accessibilityRole="radio"
      accessibilityLabel={`${identity.themeName} ${identity.pilotName} ${identity.unitCode}`}
      accessibilityState={{ checked: selected }}
      style={({ pressed }) => [
        styles.themeCard,
        {
          backgroundColor: selected ? theme.primarySoft : theme.card,
          borderColor: selected ? theme.primary : theme.border,
          borderLeftColor: swPrimary,
        },
        pressed && { opacity: 0.86 },
      ]}
    >
      <View style={[styles.themeIconBox, { backgroundColor: unitPalette.evaIconBackdrop, borderColor: swPrimary }]}>
        <Image source={emblemSource} style={styles.themeEmblem} resizeMode="contain" fadeDuration={0} />
      </View>
      <View style={[styles.themePilotBox, { borderColor: swPrimary }]}>
        <Image source={pilotSource} style={styles.themePilotImg} resizeMode="cover" fadeDuration={0} />
      </View>
      <View style={styles.themeInfo}>
        <View style={styles.themeHeaderRow}>
          <Text style={[styles.themeTitle, { color: theme.ink }]} numberOfLines={1}>
            {identity.themeName}
          </Text>
          <Text style={[styles.themeStatus, { color: selected ? theme.evaSyncGreen : theme.subtle }]}>
            {selected ? '✓ 已启用' : identity.unitCode}
          </Text>
        </View>
        <Text style={[styles.pilotSub, { color: theme.muted }]} numberOfLines={1}>
          {identity.pilotName}（{identity.pilotTitle}）
        </Text>
        <View style={styles.swatchRow}>
          {[swBg, swPrimary, swAccent, swFourth].map((hex, i) => (
            <View
              key={i}
              style={[styles.swatchChip, { backgroundColor: hex, borderColor: theme.border }]}
            />
          ))}
          <Text style={[styles.swatchRate, { color: theme.subtle }]}>
            {identity.shortBadge}
          </Text>
        </View>
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  syncPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  syncDot: { width: 6, height: 6, borderRadius: 3 },
  syncCode: { fontSize: 10, fontWeight: '800', letterSpacing: 0.4, fontVariant: ['tabular-nums'] },

  gaugeWrap: { gap: 5 },
  gaugeHeader: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  gaugeTitle: { fontSize: 12.5, fontWeight: '600', flexShrink: 1 },
  gaugePercent: { fontSize: 13.5, fontWeight: '800', fontVariant: ['tabular-nums'] },
  cellRow: { flexDirection: 'row', gap: 2, alignItems: 'center' },
  cell: { flex: 1, height: 10, borderRadius: 1.5 },
  gaugeFooter: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  telemetryText: { fontSize: 10, fontVariant: ['tabular-nums'] },

  pilotCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 12,
    marginBottom: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 11,
    borderWidth: 1,
    borderLeftWidth: 3,
  },
  pilotAvatarWrap: {
    width: 40,
    height: 40,
    borderRadius: 9,
    borderWidth: 1.5,
    overflow: 'hidden',
  },
  pilotAvatar: { width: '100%', height: '100%' },
  pilotMeta: { flex: 1, minWidth: 0, gap: 2 },
  pilotNameRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  pilotName: { fontSize: 13, fontWeight: '800' },
  unitChip: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4 },
  unitChipText: { fontSize: 10, fontWeight: '700' },
  unitCodeText: { fontSize: 10, fontWeight: '700', fontVariant: ['tabular-nums'] },
  pilotSub: { fontSize: 10.5 },
  syncCol: { alignItems: 'flex-end' },
  syncRateLabel: { fontSize: 9, fontWeight: '700', letterSpacing: 0.5 },
  syncRateVal: { fontSize: 12.5, fontWeight: '800', fontVariant: ['tabular-nums'] },

  microStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  microLeft: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 },
  microAvatar: { width: 19, height: 19, borderRadius: 5 },
  microPilotName: { fontSize: 11, fontWeight: '700' },
  microMeta: { fontSize: 10, fontVariant: ['tabular-nums'], flexShrink: 1 },
  microSync: { fontSize: 10, fontWeight: '800', fontVariant: ['tabular-nums'], marginLeft: 8 },

  themeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    padding: 9,
    borderRadius: 12,
    borderWidth: 1.5,
    borderLeftWidth: 4,
  },
  themeIconBox: {
    width: 40,
    height: 40,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  themeEmblem: { width: 31, height: 31 },
  themePilotBox: {
    width: 40,
    height: 40,
    borderRadius: 9,
    borderWidth: 1.5,
    overflow: 'hidden',
  },
  themePilotImg: { width: '100%', height: '100%' },
  themeInfo: { flex: 1, minWidth: 0, gap: 2 },
  themeHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  themeTitle: { fontSize: 13, fontWeight: '800', flexShrink: 1 },
  themeStatus: { fontSize: 10.5, fontWeight: '800', fontVariant: ['tabular-nums'] },
  swatchRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 3 },
  swatchChip: { width: 18, height: 6, borderRadius: 2, borderWidth: 0.5 },
  swatchRate: { fontSize: 9.5, fontVariant: ['tabular-nums'], marginLeft: 'auto' },
})
