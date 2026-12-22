import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, BackHandler, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { Check, Code2, Cpu, Gauge, MessageSquare, RotateCcw, Smartphone, Type as TypeIcon, Wallet, X } from 'lucide-react-native'
import { strings as zhCN } from '../locales/i18n'
import { formatSyncPercent } from '../services/quota-format'
import { DEFAULT_DEEPSEEK_BALANCE_URL, useEvaSyncQuotaStore } from '../state/eva-sync-quota'
import { useAppStore } from '../state/store'
import { BlurHeaderFrame, Button, GroupCard, GroupRow, IconButton, TopBar } from '../ui/components'
import { EvaThemeUnitCard } from '../ui/eva-chrome'
import { AntigravityQuota } from './chat/antigravity-quota'
import {
  DEFAULT_EVA_THEME,
  EVA_THEME_ORDER,
  EVA_UNIT_IDENTITIES,
  getEvaThemeSlice,
} from '../ui/eva-theme'
import { NativeMarkdown } from '../ui/markdown'
import { continuousRadius, tabularNumsStyle } from '../ui/platform-style'
import { useResponsiveLayout } from '../ui/responsive'
import { SheetModal } from '../ui/sheet'
import {
  DEFAULT_CHAT_APPEARANCE,
  TYPOGRAPHY_PRESETS,
  getUserBubblePalettes,
  radius,
  resolveChatMetrics,
  spacing,
  type,
  type ChatAppearance,
  type ChatBubbleStyle,
  type ChatCodeTheme,
  type ChatFontScale,
} from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

type AppearancePickerKey = 'bubble' | 'codeTheme' | 'typography' | 'deepseekBalance' | 'antigravityQuota'

const TYPOGRAPHY_SPECIMEN_FONT_SIZE: Readonly<Record<ChatFontScale, number>> = {
  sm: 14,
  md: 16,
  lg: 18,
  xl: 20,
}

const TYPOGRAPHY_SPECIMEN_BAR_GAP: Readonly<Record<ChatFontScale, number>> = {
  sm: 2,
  md: 3,
  lg: 4,
  xl: 5,
}

export function ChatAppearanceScreen({ active = true, onBack }: { active?: boolean; onBack: () => void }) {
  const theme = useTheme()
  const { colors, appearance } = theme
  const { evaColors } = getEvaThemeSlice(theme)
  const evaTheme = useAppStore(state => state.evaTheme)
  const setEvaTheme = useAppStore(state => state.setEvaTheme)
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const resetChatAppearance = useAppStore(state => state.resetChatAppearance)
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const codexAvailable = useAppStore(state => state.codexAvailable)
  const antigravityAvailable = useAppStore(state => state.antigravityAvailable)
  const deviceId = useAppStore(state => state.selectedDevice?.deviceId)

  const codexWeeklyPercent = useEvaSyncQuotaStore(state => state.codexWeeklyPercent)
  const codexLoading = useEvaSyncQuotaStore(state => state.codexLoading)
  const antigravityWeeklyPercent = useEvaSyncQuotaStore(state => state.antigravityWeeklyPercent)
  const antigravity5hPercent = useEvaSyncQuotaStore(state => state.antigravity5hPercent)
  const antigravityHostKey = useEvaSyncQuotaStore(state => state.antigravityHostKey)
  const antigravityLoading = useEvaSyncQuotaStore(state => state.antigravityLoading)
  const antigravityError = useEvaSyncQuotaStore(state => state.antigravityError)
  const deepseekConfig = useEvaSyncQuotaStore(state => state.deepseekConfig)
  const deepseekBalance = useEvaSyncQuotaStore(state => state.deepseekBalance)
  const deepseekCurrency = useEvaSyncQuotaStore(state => state.deepseekCurrency)
  const deepseekPercent = useEvaSyncQuotaStore(state => state.deepseekPercent)
  const deepseekLoading = useEvaSyncQuotaStore(state => state.deepseekLoading)
  const deepseekError = useEvaSyncQuotaStore(state => state.deepseekError)

  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const { contentMaxWidth, landscape, compactHeight, sheetMaxHeight } = useResponsiveLayout()
  const [activePicker, setActivePicker] = useState<AppearancePickerKey | undefined>(undefined)
  const [deepseekKeyDraft, setDeepseekKeyDraft] = useState('')
  const [deepseekUrlDraft, setDeepseekUrlDraft] = useState(DEFAULT_DEEPSEEK_BALANCE_URL)
  const [savingDeepseek, setSavingDeepseek] = useState(false)
  const [balanceError, setBalanceError] = useState<string>()
  useEffect(() => {
    if (activePicker !== 'deepseekBalance' || !active) {
      setDeepseekKeyDraft('')
      setBalanceError(undefined)
    }
  }, [activePicker, active])
  const [scrolled, setScrolled] = useState(false)
  const scrolledRef = useRef(false)
  const backStateRef = useRef({ active, activePicker, onBack })
  backStateRef.current = { active, activePicker, onBack }

  useEffect(() => {
    void useEvaSyncQuotaStore.getState().ensureDeepSeekConfigLoaded()
    if (connected && codexAvailable) {
      void useEvaSyncQuotaStore.getState().refreshCodexQuota(deviceId ?? 'default', false)
    }
    if (connected && antigravityAvailable) {
      void useEvaSyncQuotaStore.getState().refreshAntigravityQuota(deviceId ?? 'default', false)
    }
  }, [connected, codexAvailable, antigravityAvailable, deviceId])

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!backStateRef.current.active) return false
      if (backStateRef.current.activePicker !== undefined) {
        setActivePicker(undefined)
        return true
      }
      backStateRef.current.onBack()
      return true
    })
    return () => subscription.remove()
  }, [])

  const isDefault =
    evaTheme === DEFAULT_EVA_THEME
    && appearance.fontScale === DEFAULT_CHAT_APPEARANCE.fontScale
    && appearance.bubbleStyle === DEFAULT_CHAT_APPEARANCE.bubbleStyle
    && appearance.codeTheme === DEFAULT_CHAT_APPEARANCE.codeTheme

  const metrics = resolveChatMetrics(appearance)
  const isSolid = appearance.bubbleStyle === 'solid'
  const bubbleContainerStyle =
    appearance.bubbleStyle === 'tinted'
      ? styles.previewBubbleTinted
      : appearance.bubbleStyle === 'solid'
        ? styles.previewBubbleSolid
        : appearance.bubbleStyle === 'minimal'
          ? styles.previewBubbleMinimal
          : styles.previewBubbleSoft
  const userPalettes = getUserBubblePalettes(colors)
  const bubblePalette = isSolid ? userPalettes.solid : userPalettes.soft

  const bubbleOptions: { value: ChatBubbleStyle; label: string }[] = [
    { value: 'soft', label: zhCN.settings.bubbleSoft },
    { value: 'tinted', label: zhCN.settings.bubbleTinted },
    { value: 'solid', label: zhCN.settings.bubbleSolid },
    { value: 'minimal', label: zhCN.settings.bubbleMinimal },
  ]

  const typographyOptions: { value: ChatFontScale; label: string }[] = [
    { value: 'sm', label: zhCN.settings.fontSizeSm },
    { value: 'md', label: zhCN.settings.fontSizeMd },
    { value: 'lg', label: zhCN.settings.fontSizeLg },
    { value: 'xl', label: zhCN.settings.fontSizeXl },
  ]

  const codeThemeOptions: { value: ChatCodeTheme; label: string }[] = [
    { value: 'auto', label: zhCN.settings.codeThemeAuto },
    { value: 'dark', label: zhCN.settings.codeThemeDark },
    { value: 'light', label: zhCN.settings.codeThemeLight },
  ]

  const activeBubbleLabel = bubbleOptions.find(o => o.value === appearance.bubbleStyle)?.label ?? zhCN.settings.bubbleSoft
  const activeCodeThemeLabel = codeThemeOptions.find(o => o.value === appearance.codeTheme)?.label ?? zhCN.settings.codeThemeAuto
  const activeTypographyLabel = typographyOptions.find(o => o.value === appearance.fontScale)?.label ?? zhCN.settings.fontSizeMd
  const activeTypographySummary = `${activeTypographyLabel} · ${metrics.bodyFontSize} pt`

  const codexSyncValue = codexWeeklyPercent !== undefined
    ? `SYNC ${formatSyncPercent(codexWeeklyPercent)}`
    : (connected && codexAvailable ? 'SYNC --' : '未连接')

  const activeHostKey = deviceId ?? 'default'
  const hasActiveAgyQuota = connected && antigravityAvailable && antigravityHostKey === activeHostKey
  const antigravitySyncValue = hasActiveAgyQuota && antigravityWeeklyPercent !== undefined
    ? `SYNC ${formatSyncPercent(antigravityWeeklyPercent)}`
    : (connected && antigravityAvailable ? 'SYNC --' : '未连接')
  const antigravitySummaryDetail = hasActiveAgyQuota && antigravityWeeklyPercent !== undefined
    ? `Gemini 5h ${antigravity5hPercent !== undefined ? `${antigravity5hPercent}%` : '--'} · 周 ${antigravityWeeklyPercent}% · 点击查看分组详情`
    : connected && antigravityAvailable
      ? (antigravityError ? `读取失败，${antigravityError}` : '点击读取 Gemini / Claude·GPT 5h 与周限额')
      : '切到 Antigravity 主机后自动读取'

  const deepseekSummaryDetail = deepseekBalance !== undefined && deepseekPercent !== undefined
    ? `${deepseekCurrency === 'USD' ? '$' : '¥'}${deepseekBalance.toFixed(2)} ÷ 100 → SYNC ${formatSyncPercent(deepseekPercent)}`
    : deepseekConfig !== undefined
      ? (deepseekError ? `读取失败，${deepseekError}` : '已配置，点击刷新或修改')
      : '未配置，点击填写 API Key'

  const openDeepseekPicker = () => {
    setDeepseekKeyDraft('')
    setDeepseekUrlDraft(deepseekConfig?.endpointUrl ?? DEFAULT_DEEPSEEK_BALANCE_URL)
    setActivePicker('deepseekBalance')
  }

  const saveDeepseekPicker = async () => {
    if (savingDeepseek) return
    setSavingDeepseek(true)
    try {
      setBalanceError(undefined)
      await useEvaSyncQuotaStore.getState().updateDeepSeekConfig(deepseekKeyDraft, deepseekUrlDraft)
      setDeepseekKeyDraft('')
      if (!useEvaSyncQuotaStore.getState().deepseekError) setActivePicker(undefined)
    } catch {
      setBalanceError('请检查 HTTPS 地址和本机安全存储。首次配置或更换地址时需要填写 API Key。')
    } finally {
      setSavingDeepseek(false)
    }
  }

  const clearDeepseekPicker = async () => {
    if (savingDeepseek) return
    setSavingDeepseek(true)
    try {
      await useEvaSyncQuotaStore.getState().removeDeepSeekConfig()
      setDeepseekKeyDraft('')
      setDeepseekUrlDraft(DEFAULT_DEEPSEEK_BALANCE_URL)
      setActivePicker(undefined)
    } catch {
      setBalanceError('未能清除，请检查手机安全存储。')
    } finally {
      setSavingDeepseek(false)
    }
  }

  const update = (patch: Partial<ChatAppearance>) => {
    void setChatAppearance(patch)
  }

  const closePicker = () => setActivePicker(undefined)

  const pickerTitle =
    activePicker === 'bubble' ? zhCN.settings.bubbleStyle
      : activePicker === 'codeTheme' ? zhCN.settings.codeTheme
        : activePicker === 'typography' ? zhCN.settings.typographyPreset
          : activePicker === 'deepseekBalance' ? 'DeepSeek 余额同步'
            : activePicker === 'antigravityQuota' ? 'Antigravity 模型额度'
            : ''

  const pickerListOptions: readonly { value: string; label: string; chosen: boolean; onSelect: () => void }[] =
    activePicker === 'bubble'
      ? bubbleOptions.map(o => ({
          value: o.value,
          label: o.label,
          chosen: o.value === appearance.bubbleStyle,
          onSelect: () => {
            closePicker()
            update({ bubbleStyle: o.value })
          },
        }))
      : activePicker === 'codeTheme'
        ? codeThemeOptions.map(o => ({
            value: o.value,
            label: o.label,
            chosen: o.value === appearance.codeTheme,
            onSelect: () => {
              closePicker()
              update({ codeTheme: o.value })
            },
          }))
        : []

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame
        inset
        header={(
          <TopBar
            title={zhCN.settings.appearance}
            centered={48}
            onBack={onBack}
            action={(
              <IconButton
                label={zhCN.settings.chatAppearanceReset}
                icon={RotateCcw}
                dense
                disabled={isDefault}
                onPress={() => {
                  void Promise.all([setEvaTheme(DEFAULT_EVA_THEME), resetChatAppearance()])
                }}
              />
            )}
          />
        )}
      >
        <View style={[styles.stickyPreviewArea, scrolled && styles.stickyPreviewAreaScrolled]}>
          <View style={[styles.column, landscape && { maxWidth: contentMaxWidth }]}>
            <View style={styles.previewCanvas}>
              <ScrollView
                style={(landscape || compactHeight) ? styles.previewScrollCompact : styles.previewScroll}
                contentContainerStyle={styles.previewScrollContent}
                nestedScrollEnabled
                showsVerticalScrollIndicator={false}
              >
                <View pointerEvents="none">
                  <View style={[styles.previewUserWrap, { marginBottom: Math.max(8, metrics.turnBottomGap - 2) }]}>
                    <View
                      style={[
                        styles.previewUserBubble,
                        {
                          paddingHorizontal: metrics.bubblePaddingH,
                          paddingVertical: metrics.bubblePaddingV,
                          borderRadius: metrics.bubbleRadius,
                        },
                        bubbleContainerStyle,
                      ]}
                    >
                      <View style={{ marginBottom: -metrics.paragraphGap }}>
                        <NativeMarkdown text={zhCN.settings.chatAppearancePreviewUser} colors={bubblePalette} />
                      </View>
                    </View>
                  </View>
                  <View style={[styles.previewAssistantWrap, { marginBottom: -metrics.paragraphGap }]}>
                    <NativeMarkdown text={zhCN.settings.chatAppearancePreviewAssistant} />
                  </View>
                </View>
              </ScrollView>
            </View>
          </View>
        </View>

        <ScrollView
          style={styles.flex}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingTop: 4, paddingBottom: spacing.xxxl + insets.bottom },
          ]}
          scrollEventThrottle={16}
          onScroll={event => {
            const next = event.nativeEvent.contentOffset.y > 2
            if (next !== scrolledRef.current) {
              scrolledRef.current = next
              setScrolled(next)
            }
          }}
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.column, landscape && { maxWidth: contentMaxWidth }]}>
            <Text style={styles.sectionLabelFirst}>EVA 三机体 × 适格者主题</Text>
            <GroupCard>
              <View style={styles.evaUnitStack} accessibilityRole="radiogroup">
                {EVA_THEME_ORDER.map(variant => (
                  <EvaThemeUnitCard
                    key={variant}
                    identity={EVA_UNIT_IDENTITIES[variant]}
                    selected={evaTheme === variant}
                    theme={evaColors}
                    onSelect={() => void setEvaTheme(variant)}
                  />
                ))}
              </View>
              <GroupRow
                icon={Smartphone}
                label={zhCN.settings.themeSystem}
                detail="日间自动切换零号机 · 夜间切换初号机"
                selected={evaTheme === 'system'}
                chevron={false}
                accessory={evaTheme === 'system' ? <Check size={18} color={colors.primary} strokeWidth={2.4} /> : undefined}
                onPress={() => void setEvaTheme('system')}
              />
            </GroupCard>

            <Text style={styles.sectionLabel}>SYNC 实时额度联动</Text>
            <GroupCard>
              <GroupRow
                first
                icon={Gauge}
                label="Codex 周限额同步"
                detail="自动读取 7 天限额剩余百分比"
                value={codexLoading ? undefined : codexSyncValue}
                accessory={codexLoading ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                chevron={false}
                onPress={() => {
                  if (connected && codexAvailable) {
                    void useEvaSyncQuotaStore.getState().refreshCodexQuota(deviceId ?? 'default', true)
                  }
                }}
              />
              <GroupRow
                icon={Cpu}
                label="Antigravity 额度同步"
                detail={antigravitySummaryDetail}
                value={antigravityLoading ? undefined : antigravitySyncValue}
                accessory={antigravityLoading ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                chevron={connected && antigravityAvailable}
                onPress={() => {
                  if (connected && antigravityAvailable) {
                    setActivePicker('antigravityQuota')
                  }
                }}
              />
              <GroupRow
                icon={Wallet}
                label="DeepSeek 余额"
                detail={deepseekSummaryDetail}
                value={deepseekLoading ? undefined : (deepseekPercent !== undefined ? `SYNC ${formatSyncPercent(deepseekPercent)}` : undefined)}
                accessory={deepseekLoading ? <ActivityIndicator size="small" color={colors.primary} /> : undefined}
                chevron
                onPress={openDeepseekPicker}
              />
            </GroupCard>

            <Text style={styles.sectionLabel}>{zhCN.settings.chat}</Text>
            <GroupCard>
              <GroupRow
                first
                icon={MessageSquare}
                label={zhCN.settings.bubbleStyle}
                value={activeBubbleLabel}
                chevron
                onPress={() => setActivePicker('bubble')}
              />
              <GroupRow
                icon={Code2}
                label={zhCN.settings.codeTheme}
                value={activeCodeThemeLabel}
                chevron
                onPress={() => setActivePicker('codeTheme')}
              />
            </GroupCard>

            <Text style={styles.sectionLabel}>{zhCN.bots.layoutLabel}</Text>
            <GroupCard>
              <GroupRow
                first
                icon={TypeIcon}
                label={zhCN.settings.typographyPreset}
                value={activeTypographySummary}
                chevron
                onPress={() => setActivePicker('typography')}
              />
            </GroupCard>
          </View>
        </ScrollView>
      </BlurHeaderFrame>

      <SheetModal
        visible={activePicker !== undefined}
        onClose={closePicker}
        sheetStyle={[styles.pickerDialog, { maxHeight: sheetMaxHeight }]}
      >
        <View style={styles.pickerHeader}>
          <Text style={styles.pickerTitle} accessibilityRole="header">{pickerTitle}</Text>
          <IconButton label={zhCN.common.close} icon={X} onPress={closePicker} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.pickerList}>
          {activePicker === 'antigravityQuota'
            ? <AntigravityQuota key={activeHostKey} />
            : activePicker === 'deepseekBalance'
            ? (
              <View style={styles.balanceSheet}>
                <Text style={styles.balanceHint}>
                  密钥只存放在本机安全存储。查询时会发送给下方 HTTPS 地址，请仅填写可信的服务地址。
                </Text>
                <View style={styles.inputGroup}>
                  <Text style={styles.inputLabel}>API Key（Bearer）</Text>
                  <TextInput
                    value={deepseekKeyDraft}
                    onChangeText={setDeepseekKeyDraft}
                    placeholder={deepseekConfig ? '留空使用已保存的密钥' : '请输入 API Key'}
                    autoComplete="off"
                    importantForAutofill="no"
                    placeholderTextColor={colors.subtle}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.textInput}
                  />
                </View>
                <View style={styles.inputGroup}>
                  <Text style={styles.inputLabel}>余额查询接口（HTTPS）</Text>
                  <TextInput
                    value={deepseekUrlDraft}
                    onChangeText={setDeepseekUrlDraft}
                    placeholder={DEFAULT_DEEPSEEK_BALANCE_URL}
                    placeholderTextColor={colors.subtle}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.textInput}
                  />
                </View>
                {balanceError && <Text style={styles.balanceError}>{balanceError}</Text>}
                {!balanceError && deepseekError !== undefined && (
                  <Text style={styles.balanceError}>{`上次查询失败，${deepseekError}`}</Text>
                )}
                <View style={styles.balanceActions}>
                  <Button
                    label={savingDeepseek ? '保存并查询中…' : '保存并刷新余额'}
                    loading={savingDeepseek}
                    onPress={() => void saveDeepseekPicker()}
                  />
                  {deepseekConfig !== undefined && (
                    <Button
                      label="清除配置"
                      variant="secondary"
                      disabled={savingDeepseek}
                      onPress={() => void clearDeepseekPicker()}
                    />
                  )}
                </View>
              </View>
            )
            : activePicker === 'typography'
              ? (
                <View style={styles.paletteGrid} accessibilityRole="radiogroup" accessibilityLabel={zhCN.settings.typographyPreset}>
                  {typographyOptions.map(option => {
                    const chosen = option.value === appearance.fontScale
                    const preset = TYPOGRAPHY_PRESETS[option.value]
                    const trackingText = preset.letterSpacing === 0 ? '0' : `+${preset.letterSpacing}`
                    const specText = zhCN.settings.typographySpec(preset.bodyFontSize, preset.bodyLineHeight, trackingText)
                    const barColor = chosen ? colors.primary : colors.subtle
                    return (
                      <Pressable
                        key={option.value}
                        accessibilityRole="radio"
                        accessibilityLabel={`${option.label} ${specText}`}
                        accessibilityState={{ checked: chosen }}
                        onPress={() => {
                          closePicker()
                          update({ fontScale: option.value })
                        }}
                        style={({ pressed }) => [
                          styles.paletteCard,
                          chosen && styles.paletteCardSelected,
                          pressed && styles.paletteCardPressed,
                        ]}
                      >
                        <View style={styles.paletteCardHeader}>
                          <Text style={[styles.paletteCardName, chosen && styles.paletteCardNameSelected]} numberOfLines={1}>
                            {option.label}
                          </Text>
                          {chosen && <Check size={14} color={colors.primary} strokeWidth={2.5} />}
                        </View>
                        <View style={[styles.typographyCardSpecimen, chosen && styles.typographyCardSpecimenSelected]}>
                          <Text
                            style={[
                              styles.typographyCardAa,
                              { fontSize: TYPOGRAPHY_SPECIMEN_FONT_SIZE[option.value], letterSpacing: preset.letterSpacing },
                              chosen && styles.typographyCardAaSelected,
                            ]}
                          >
                            Aa
                          </Text>
                          <View style={[styles.typographyCardBars, { gap: TYPOGRAPHY_SPECIMEN_BAR_GAP[option.value] }]}>
                            <View style={[styles.typographyCardBar, { width: '100%', backgroundColor: barColor }]} />
                            <View style={[styles.typographyCardBar, { width: '74%', backgroundColor: barColor, opacity: 0.72 }]} />
                          </View>
                        </View>
                        <Text style={[styles.typographyCardMeta, chosen && styles.typographyCardMetaSelected]} numberOfLines={1}>
                          {specText}
                        </Text>
                      </Pressable>
                    )
                  })}
                </View>
              )
              : (
                <GroupCard>
                  {pickerListOptions.map((option, index) => (
                    <GroupRow
                      key={option.value}
                      first={index === 0}
                      label={option.label}
                      selected={option.chosen}
                      chevron={false}
                      accessory={option.chosen ? <Check size={19} color={colors.primary} strokeWidth={2.2} /> : undefined}
                      onPress={option.onSelect}
                    />
                  ))}
                </GroupCard>
              )}
        </ScrollView>
      </SheetModal>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    flex: { flex: 1, backgroundColor: colors.background },
    scrollContent: { paddingHorizontal: spacing.lg },
    column: { width: '100%', alignSelf: 'center' },
    stickyPreviewArea: {
      backgroundColor: colors.background,
      paddingHorizontal: spacing.lg,
      paddingTop: 2,
      paddingBottom: 10,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: 'transparent',
    },
    stickyPreviewAreaScrolled: {
      borderBottomColor: colors.separator,
    },
    previewCanvas: {
      ...continuousRadius(radius.xl),
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.separator,
      overflow: 'hidden',
    },
    previewScroll: {
      maxHeight: 268,
    },
    previewScrollCompact: {
      maxHeight: 164,
    },
    previewScrollContent: {
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    previewUserWrap: {
      alignSelf: 'flex-end',
      maxWidth: '88%',
    },
    previewUserBubble: {
      borderTopRightRadius: 6,
    },
    previewBubbleSoft: {
      backgroundColor: colors.userBubble ?? colors.surfaceStrong,
    },
    previewBubbleTinted: {
      backgroundColor: colors.primarySoft,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    previewBubbleSolid: {
      backgroundColor: colors.primary,
    },
    previewBubbleMinimal: {
      backgroundColor: 'transparent',
      borderWidth: 1,
      borderColor: colors.border,
    },
    previewAssistantWrap: {
      alignSelf: 'stretch',
    },
    sectionLabelFirst: {
      ...type.small,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 6,
      marginBottom: spacing.xs,
      paddingLeft: spacing.md,
    },
    sectionLabel: {
      ...type.small,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '600',
      color: colors.muted,
      marginTop: spacing.xl,
      marginBottom: spacing.xs,
      paddingLeft: spacing.md,
    },
    evaUnitStack: {
      padding: spacing.sm,
      gap: spacing.xs,
    },
    balanceSheet: {
      gap: spacing.md,
    },
    balanceHint: {
      ...type.small,
      color: colors.muted,
      lineHeight: 19,
    },
    inputGroup: {
      gap: 6,
    },
    inputLabel: {
      ...type.caption,
      fontWeight: '600',
      color: colors.muted,
    },
    textInput: {
      height: 44,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceStrong,
      color: colors.ink,
      fontSize: 14,
    },
    balanceError: {
      ...type.caption,
      color: colors.danger,
    },
    balanceActions: {
      gap: spacing.sm,
      marginTop: spacing.xs,
    },
    typographyCardSpecimen: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      height: 36,
      paddingHorizontal: 9,
      borderRadius: radius.sm,
      backgroundColor: colors.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.separator,
    },
    typographyCardSpecimenSelected: {
      borderColor: colors.primary,
    },
    typographyCardAa: {
      fontWeight: '700',
      color: colors.ink,
      includeFontPadding: false,
    },
    typographyCardAaSelected: {
      color: colors.primary,
    },
    typographyCardBars: {
      flex: 1,
      minWidth: 0,
    },
    typographyCardBar: {
      height: 2.5,
      borderRadius: 2,
    },
    typographyCardMeta: {
      ...type.caption,
      fontSize: 11.5,
      lineHeight: 15,
      color: colors.muted,
      ...tabularNumsStyle,
    },
    typographyCardMetaSelected: {
      color: colors.primary,
    },
    paletteGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    paletteCard: {
      width: '48.6%',
      flexGrow: 1,
      paddingHorizontal: 10,
      paddingVertical: 9,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceStrong,
      gap: 7,
    },
    paletteCardSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primarySoft,
    },
    paletteCardPressed: {
      opacity: 0.82,
    },
    paletteCardHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    paletteCardName: {
      ...type.smallStrong,
      fontSize: 13.5,
      color: colors.ink,
      flexShrink: 1,
    },
    paletteCardNameSelected: {
      color: colors.primary,
    },
    pickerDialog: {
      paddingHorizontal: spacing.lg,
      paddingTop: 0,
      gap: spacing.md,
    },
    pickerHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: spacing.xs,
    },
    pickerTitle: {
      ...type.heading,
      fontSize: 18,
      color: colors.ink,
      fontWeight: '700',
    },
    pickerList: {
      paddingBottom: spacing.md,
    },
  })
}
