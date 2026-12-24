import { StyleSheet, Text, View } from 'react-native'
import { formatSyncPercent } from '../services/quota-format'
import { resolveQuotaCellColor } from './eva-theme'
import { PixelBattery } from './pixel'
import { UNIT } from './pixel-grid'
import { tabularNumsStyle } from './platform-style'
import { useTheme } from './theme-context'

/** One limit: its name, how much of it is left and when it starts again. */
export function QuotaGauge({ title, percent, note }: { title: string; percent: number; note?: string }) {
  const { colors } = useTheme()
  const left = Math.max(0, Math.min(100, percent))
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={note === undefined ? title : `${title}, ${note}`}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(left) }}
      style={styles.gauge}
    >
      <View style={styles.line}>
        <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{title}</Text>
        <Text style={[styles.percent, { color: resolveQuotaCellColor(left, colors) }]}>{formatSyncPercent(left)}</Text>
      </View>
      <PixelBattery percent={left} colors={colors} cells={20} />
      {note !== undefined && <Text style={[styles.note, { color: colors.muted }]} numberOfLines={1}>{note}</Text>}
    </View>
  )
}

/** The same for one line of text: a small battery and the number. */
export function QuotaMeter({ text, percent, width = 34 }: { text: string; percent: number | undefined; width?: number }) {
  const { colors } = useTheme()
  return (
    <View style={styles.meter}>
      <View style={{ width }}><PixelBattery percent={percent} colors={colors} cells={5} height={UNIT * 5} /></View>
      <Text style={[styles.meterText, { color: colors.muted }]} numberOfLines={1}>{text}</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  gauge: { gap: 6 },
  line: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  title: { fontSize: 13, lineHeight: 18, fontWeight: '600', flexShrink: 1 },
  percent: { fontSize: 14, lineHeight: 18, fontWeight: '700', ...tabularNumsStyle },
  note: { fontSize: 12, lineHeight: 16, ...tabularNumsStyle },
  meter: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  meterText: { fontSize: 12, lineHeight: 16, ...tabularNumsStyle },
})
