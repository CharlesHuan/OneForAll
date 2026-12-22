import { RefreshCw } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { getActiveLanguage, strings } from '../../locales/i18n'
import type { CodexRateLimitWindow } from '../../services/codex'
import { useEvaSyncQuotaStore } from '../../state/eva-sync-quota'
import { readCodexRateLimits, useAppStore } from '../../state/store'
import { IconButton } from '../../ui/components'
import { EvaQuotaBatteryGauge } from '../../ui/eva-chrome'
import { getEvaThemeSlice } from '../../ui/eva-theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createStyles } from './styles'

type QuotaState = 'loading' | 'unavailable' | 'hostUpdate' | CodexRateLimitWindow[]

function formatDuration(minutes: number, locale: string): string {
  const { divisor, unit } = minutes % 1440 === 0 ? { divisor: 1440, unit: 'day' }
    : minutes % 60 === 0 ? { divisor: 60, unit: 'hour' }
    : { divisor: 1, unit: 'minute' }
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(minutes / divisor)
}

export function CodexQuota() {
  const { evaIdentity, evaColors } = getEvaThemeSlice(useTheme())
  const deviceId = useAppStore(state => state.selectedDevice?.deviceId)
  const styles = useThemedStyles(createStyles)
  const [state, setState] = useState<QuotaState>('loading')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void readCodexRateLimits(controller.signal).then(windows => {
      if (!controller.signal.aborted) {
        setState(windows)
        useEvaSyncQuotaStore.getState().setCodexWindows(windows, deviceId ?? 'default')
      }
    }, error => {
      if (!controller.signal.aborted) setState(error?.code === 'METHOD_NOT_ALLOWED' ? 'hostUpdate' : 'unavailable')
    })
    return () => controller.abort()
  }, [revision, deviceId])

  const labels = strings.chat.codexQuota
  const locale = getActiveLanguage()
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

  return (
    <View style={[styles.modelGroupBlock, quotaStyles.section]}>
      <View style={quotaStyles.header}>
        <Text style={styles.modelGroupTitle}>{`${labels.title} · ${evaIdentity.unitCode}`}</Text>
        <IconButton label={strings.common.refresh} icon={RefreshCw} disabled={state === 'loading'} onPress={() => {
          setState('loading')
          setRevision(current => current + 1)
        }} />
      </View>
      {typeof state === 'string' || state.length === 0 ? (
        <Text accessibilityLiveRegion="polite" style={styles.permissionOptionDescription}>
          {typeof state === 'string' ? labels[state] : labels.noData}
        </Text>
      ) : state.map((window, index) => (
        <View key={`${window.windowDurationMins}:${index}`} style={quotaStyles.window}>
          <EvaQuotaBatteryGauge
            title={formatDuration(window.windowDurationMins, locale)}
            remainingPercent={window.remainingPercent}
            subCode={`${evaIdentity.unitCode} // ${evaIdentity.pilotName}`}
            resetLabel={window.resetsAt !== undefined ? labels.resetsAt(date.format(window.resetsAt * 1000)) : undefined}
            theme={evaColors}
          />
        </View>
      ))}
    </View>
  )
}

const quotaStyles = StyleSheet.create({
  section: { gap: 8, paddingHorizontal: 8 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  window: { marginBottom: 4 },
})
