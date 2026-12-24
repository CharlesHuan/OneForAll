import { RefreshCw } from '../../ui/icons'
import { useEffect, useState } from 'react'
import { StyleSheet, Text } from 'react-native'
import { getActiveLanguage, strings } from '../../locales/i18n'
import {
  formatAntigravityBucketTitle,
  formatAntigravityGroupTitle,
  type AntigravityUsageData,
} from '../../services/antigravity-usage'
import { useEvaSyncQuotaStore } from '../../state/eva-sync-quota'
import { readAntigravityUsage, useAppStore } from '../../state/store'
import { IconButton } from '../../ui/components'
import { QuotaGauge } from '../../ui/quota-gauge'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createStyles } from './styles'
import { View } from '../../ui/pixel'

type QuotaState = 'loading' | 'unavailable' | 'hostUpdate' | AntigravityUsageData

function formatResetLabel(resetTime: string | undefined, remainingPercent: number, dateFormatter: Intl.DateTimeFormat): string | undefined {
  if (resetTime) {
    const ms = Date.parse(resetTime)
    if (Number.isFinite(ms)) {
      return strings.chat.codexQuota.resetsAt(dateFormatter.format(ms))
    }
  }
  if (remainingPercent >= 100) return strings.quota.full
  return undefined
}

export function AntigravityQuota() {
  const deviceId = useAppStore(state => state.selectedDevice?.deviceId)
  const styles = useThemedStyles(createStyles)
  const hostKey = deviceId ?? 'default'
  const cached = useEvaSyncQuotaStore.getState()
  const initialState: QuotaState = cached.antigravityHostKey === hostKey && cached.antigravityUsage !== undefined
    ? cached.antigravityUsage
    : 'loading'
  const [state, setState] = useState<QuotaState>(initialState)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const force = revision > 0
    void readAntigravityUsage(controller.signal, force).then(usage => {
      if (!controller.signal.aborted) {
        setState(usage)
        useEvaSyncQuotaStore.getState().setAntigravityUsage(usage, hostKey)
      }
    }, error => {
      if (!controller.signal.aborted) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code ?? '')
          : ''
        setState(code === 'METHOD_NOT_ALLOWED' ? 'hostUpdate' : 'unavailable')
      }
    })
    return () => controller.abort()
  }, [revision, hostKey])

  const locale = getActiveLanguage()
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

  const statusMessage =
    state === 'loading' ? strings.chat.codexQuota.loading
      : state === 'hostUpdate' ? strings.quota.antigravityUpdate
        : state === 'unavailable' ? strings.quota.antigravityUnavailable
          : state.groups.length === 0 ? strings.chat.codexQuota.noData
            : undefined

  return (
    <View style={[styles.modelGroupBlock, quotaStyles.section]}>
      <View style={quotaStyles.header}>
        <Text style={styles.modelGroupTitle}>{strings.quota.antigravityTitle}</Text>
        <IconButton
          label={strings.common.refresh}
          icon={RefreshCw}
          disabled={state === 'loading'}
          onPress={() => {
            setState('loading')
            setRevision(current => current + 1)
          }}
        />
      </View>
      {statusMessage !== undefined ? (
        <Text accessibilityLiveRegion="polite" style={styles.permissionOptionDescription}>
          {statusMessage}
        </Text>
      ) : (
        (state as AntigravityUsageData).groups.map(group => (
          <View key={group.name} style={quotaStyles.group}>
            <Text style={[styles.permissionOptionDescription, quotaStyles.groupLabel]}>{formatAntigravityGroupTitle(group.name)}</Text>
            {group.buckets.map((bucket, index) => (
              <View key={`${group.name}:${bucket.id}:${index}`} style={quotaStyles.window}>
                <QuotaGauge
                  title={formatAntigravityBucketTitle(bucket)}
                  percent={bucket.remainingPercent}
                  note={formatResetLabel(bucket.resetTime, bucket.remainingPercent, date)}
                />
              </View>
            ))}
          </View>
        ))
      )}
    </View>
  )
}

const quotaStyles = StyleSheet.create({
  section: { gap: 8, paddingHorizontal: 8 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  group: { gap: 6, marginBottom: 4 },
  groupLabel: { fontWeight: '600' },
  window: { marginBottom: 2 },
})
