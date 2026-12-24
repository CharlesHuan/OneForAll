import { StyleSheet, Text } from 'react-native'
import { View } from '../../ui/pixel'
import { useTheme } from '../../ui/theme-context'

/** The availability hook owns all checks; this only renders its current status. */
export function CodexAvailabilityStatus({ color, label }: {
  color: 'red' | 'green' | 'grey'
  label: string
}) {
  const { colors } = useTheme()
  const [text, ground] = color === 'green'
    ? [colors.success, colors.successSoft]
    : color === 'red' ? [colors.danger, colors.dangerSoft] : [colors.ink, colors.surfaceStrong]
  return (
    <View accessible accessibilityLabel={label} accessibilityLiveRegion="polite" style={[styles.label, { backgroundColor: ground }]}>
      <Text style={[styles.text, { color: text }]} numberOfLines={1}>{label}</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  label: { paddingHorizontal: 7, paddingVertical: 1, borderRadius: 3 },
  text: { fontSize: 11.5, lineHeight: 16, fontWeight: '600' },
})
