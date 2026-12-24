import { useEffect, useState } from 'react'
import { ScrollView, StyleSheet, Text } from 'react-native'
import { strings } from '../locales/i18n'
import { formatAntigravityGroupTitle, selectAntigravityGroup } from '../services/antigravity-usage'
import { formatSyncPercent } from '../services/quota-format'
import { DEFAULT_DEEPSEEK_BALANCE_URL, formatBalance, useEvaSyncQuotaStore } from '../state/eva-sync-quota'
import { useAppStore } from '../state/store'
import { Button, Field, GroupCard, GroupRow, IconButton, SectionTitle } from '../ui/components'
import { Cpu, Gauge, Wallet, X } from '../ui/icons'
import { ActivityIndicator, View } from '../ui/pixel'
import { useResponsiveLayout } from '../ui/responsive'
import { SheetModal } from '../ui/sheet'
import { spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { AntigravityQuota } from './chat/antigravity-quota'

/** What is left of the limits of each account, and the key for the DeepSeek balance. */
export function QuotaSettings() {
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const codexAvailable = useAppStore(state => state.codexAvailable)
  const antigravityAvailable = useAppStore(state => state.antigravityAvailable)
  const hostKey = useAppStore(state => state.selectedDevice?.deviceId) ?? 'default'
  const codexWeeklyPercent = useEvaSyncQuotaStore(state => state.codexWeeklyPercent)
  const codexHostKey = useEvaSyncQuotaStore(state => state.codexHostKey)
  const codexLoading = useEvaSyncQuotaStore(state => state.codexLoading)
  const antigravityUsage = useEvaSyncQuotaStore(state => state.antigravityUsage)
  const antigravityWeeklyPercent = useEvaSyncQuotaStore(state => state.antigravityWeeklyPercent)
  const antigravity5hPercent = useEvaSyncQuotaStore(state => state.antigravity5hPercent)
  const antigravityHostKey = useEvaSyncQuotaStore(state => state.antigravityHostKey)
  const antigravityLoading = useEvaSyncQuotaStore(state => state.antigravityLoading)
  const antigravityError = useEvaSyncQuotaStore(state => state.antigravityError)
  const deepseekConfig = useEvaSyncQuotaStore(state => state.deepseekConfig)
  const deepseekBalance = useEvaSyncQuotaStore(state => state.deepseekBalance)
  const deepseekCurrency = useEvaSyncQuotaStore(state => state.deepseekCurrency)
  const deepseekLoading = useEvaSyncQuotaStore(state => state.deepseekLoading)
  const deepseekError = useEvaSyncQuotaStore(state => state.deepseekError)

  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { sheetMaxHeight } = useResponsiveLayout()
  const [sheet, setSheet] = useState<'antigravity' | 'balance'>()
  const [keyDraft, setKeyDraft] = useState('')
  const [urlDraft, setUrlDraft] = useState(DEFAULT_DEEPSEEK_BALANCE_URL)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string>()

  const codexReady = connected && codexAvailable
  const antigravityReady = connected && antigravityAvailable

  useEffect(() => {
    const quota = useEvaSyncQuotaStore.getState()
    void quota.ensureDeepSeekConfigLoaded()
    if (codexReady) void quota.refreshCodexQuota(hostKey, false)
    if (antigravityReady) void quota.refreshAntigravityQuota(hostKey, false)
  }, [codexReady, antigravityReady, hostKey])

  const closeSheet = () => {
    setSheet(undefined)
    setKeyDraft('')
    setFormError(undefined)
  }

  const openBalance = () => {
    setUrlDraft(deepseekConfig?.endpointUrl ?? DEFAULT_DEEPSEEK_BALANCE_URL)
    setSheet('balance')
  }

  const change = async (action: () => Promise<void>, failed: string) => {
    if (saving) return
    setSaving(true)
    setFormError(undefined)
    try {
      await action()
      setKeyDraft('')
      if (!useEvaSyncQuotaStore.getState().deepseekError) closeSheet()
    } catch {
      setFormError(failed)
    } finally {
      setSaving(false)
    }
  }

  const antigravityKnown = antigravityReady && antigravityHostKey === hostKey && antigravityWeeklyPercent !== undefined
  // The row has room for one of the two groups of models, the page behind it shows both.
  const antigravityGroup = antigravityKnown ? selectAntigravityGroup(antigravityUsage) : undefined
  const antigravityDetail = antigravityGroup !== undefined
    ? `${formatAntigravityGroupTitle(antigravityGroup.name)} · ${strings.quota.antigravityDetail(formatSyncPercent(antigravity5hPercent), formatSyncPercent(antigravityWeeklyPercent))}`
    : !antigravityReady ? strings.quota.antigravityOffline
      : antigravityError === undefined ? strings.quota.antigravityRead
        : antigravityError === 'hostUpdate' ? strings.quota.needsUpdate : strings.quota.readFailed
  const balanceDetail = deepseekConfig === undefined ? strings.quota.balanceMissing
    : deepseekError !== undefined ? strings.quota.readFailed : strings.quota.balanceSaved
  const busy = <ActivityIndicator size="small" color={colors.primary} />

  return (
    <>
      <SectionTitle>{strings.quota.title}</SectionTitle>
      <GroupCard>
        <GroupRow
          first
          icon={Gauge}
          label="Codex"
          detail={strings.quota.codexDetail}
          value={codexLoading ? undefined : codexReady ? formatSyncPercent(codexHostKey === hostKey ? codexWeeklyPercent : undefined) : strings.quota.notConnected}
          accessory={codexLoading ? busy : undefined}
          chevron={false}
          onPress={codexReady ? () => void useEvaSyncQuotaStore.getState().refreshCodexQuota(hostKey, true) : undefined}
        />
        <GroupRow
          icon={Cpu}
          label="Antigravity"
          detail={antigravityDetail}
          value={antigravityLoading ? undefined : antigravityReady ? formatSyncPercent(antigravityKnown ? antigravityWeeklyPercent : undefined) : strings.quota.notConnected}
          accessory={antigravityLoading ? busy : undefined}
          chevron={antigravityReady}
          onPress={antigravityReady ? () => setSheet('antigravity') : undefined}
        />
        <GroupRow
          icon={Wallet}
          label={strings.quota.balanceTitle}
          detail={balanceDetail}
          value={deepseekLoading || deepseekBalance === undefined ? undefined : formatBalance(deepseekBalance, deepseekCurrency)}
          accessory={deepseekLoading ? busy : undefined}
          chevron
          onPress={openBalance}
        />
      </GroupCard>

      <SheetModal visible={sheet !== undefined} onClose={closeSheet} sheetStyle={[styles.sheet, { maxHeight: sheetMaxHeight }]}>
        <View style={styles.header}>
          <Text style={styles.title} accessibilityRole="header">{sheet === 'antigravity' ? strings.quota.antigravityTitle : strings.quota.balanceTitle}</Text>
          <IconButton label={strings.common.close} icon={X} onPress={closeSheet} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          {sheet === 'antigravity' && <AntigravityQuota key={hostKey} />}
          {sheet === 'balance' && (
            <>
              <Text style={styles.hint}>{strings.quota.balanceHint}</Text>
              <Field
                label={strings.quota.balanceKey}
                value={keyDraft}
                onChangeText={setKeyDraft}
                placeholder={deepseekConfig ? strings.quota.balanceKeyKeep : strings.quota.balanceKeyEnter}
                autoComplete="off"
                importantForAutofill="no"
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                editable={!saving}
              />
              <Field
                label={strings.quota.balanceUrl}
                value={urlDraft}
                onChangeText={setUrlDraft}
                placeholder={DEFAULT_DEEPSEEK_BALANCE_URL}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!saving}
                error={formError ?? (deepseekError === undefined ? undefined : strings.quota.balanceFailed)}
              />
              <Button
                label={saving ? strings.quota.balanceSaving : strings.quota.balanceSave}
                loading={saving}
                onPress={() => void change(() => useEvaSyncQuotaStore.getState().updateDeepSeekConfig(keyDraft, urlDraft), strings.quota.balanceInvalid)}
              />
              {deepseekConfig !== undefined && (
                <Button
                  label={strings.quota.balanceClear}
                  variant="secondary"
                  disabled={saving}
                  onPress={() => void change(() => useEvaSyncQuotaStore.getState().removeDeepSeekConfig(), strings.quota.balanceClearFailed)}
                />
              )}
            </>
          )}
        </ScrollView>
      </SheetModal>
    </>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    sheet: { paddingHorizontal: spacing.lg, paddingTop: 0, gap: spacing.md },
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingLeft: spacing.xs },
    title: { ...type.heading, fontSize: 18, fontWeight: '700', color: colors.ink },
    content: { paddingBottom: spacing.md, gap: spacing.md },
    hint: { ...type.small, lineHeight: 19, color: colors.muted },
  })
}
