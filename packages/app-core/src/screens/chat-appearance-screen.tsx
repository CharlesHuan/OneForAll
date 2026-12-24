import { useEffect, useRef, useState } from 'react'
import { BackHandler, ScrollView, StyleSheet, Text } from 'react-native'
import { Check, Code2, MessageSquare, RotateCcw, Type as TypeIcon, X } from '../ui/icons'
import { strings as zhCN } from '../locales/i18n'
import { useAppStore } from '../state/store'
import { HeaderFrame, GroupCard, GroupRow, IconButton, TopBar } from '../ui/components'
import { DARK_COLORS, DEFAULT_EVA_THEME, EVA_THEME_ORDER, LIGHT_COLORS, type EvaThemePreference } from '../ui/eva-theme'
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
import { Pressable, View } from '../ui/pixel'
import { UNIT } from '../ui/pixel-grid'

type AppearancePickerKey = 'bubble' | 'codeTheme' | 'typography'

const THEME_LOOKS: Readonly<Record<EvaThemePreference, readonly ThemeColors[]>> = {
  system: [DARK_COLORS, LIGHT_COLORS],
  evaUnit01: [DARK_COLORS],
  evaUnit00Light: [LIGHT_COLORS],
}

/** A screen in miniature: bar, card with two lines, main button. "Follow the system" shows a half of each look. */
function ThemePreview({ looks }: { looks: readonly ThemeColors[] }) {
  return (
    <View style={{ flexDirection: 'row' }}>
      {looks.map((look, index) => (
        <View key={index} style={{ flex: 1, paddingBottom: UNIT * 4, backgroundColor: look.background }}>
          <View style={{ height: UNIT * 5, backgroundColor: look.bar, borderBottomWidth: UNIT, borderBottomColor: look.border }} />
          <View style={{ margin: UNIT * 3, marginBottom: UNIT * 2, padding: UNIT * 2, gap: UNIT * 2, backgroundColor: look.card, borderWidth: UNIT, borderColor: look.border }}>
            <View style={{ height: UNIT, width: '85%', backgroundColor: look.ink }} />
            <View style={{ height: UNIT, width: '55%', backgroundColor: look.subtle }} />
          </View>
          <View style={{ height: UNIT * 4, marginHorizontal: UNIT * 3, backgroundColor: look.brand }} />
        </View>
      ))}
    </View>
  )
}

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
  const { colors, appearance } = useTheme()
  const evaTheme = useAppStore(state => state.evaTheme)
  const setEvaTheme = useAppStore(state => state.setEvaTheme)
  const setChatAppearance = useAppStore(state => state.setChatAppearance)
  const resetChatAppearance = useAppStore(state => state.resetChatAppearance)
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const { contentMaxWidth, landscape, compactHeight, sheetMaxHeight } = useResponsiveLayout()
  const [activePicker, setActivePicker] = useState<AppearancePickerKey | undefined>(undefined)
  const [scrolled, setScrolled] = useState(false)
  const scrolledRef = useRef(false)
  const backStateRef = useRef({ active, activePicker, onBack })
  backStateRef.current = { active, activePicker, onBack }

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

  const update = (patch: Partial<ChatAppearance>) => {
    void setChatAppearance(patch)
  }

  const closePicker = () => setActivePicker(undefined)

  const pickerTitle =
    activePicker === 'bubble' ? zhCN.settings.bubbleStyle
      : activePicker === 'codeTheme' ? zhCN.settings.codeTheme
        : activePicker === 'typography' ? zhCN.settings.typographyPreset : ''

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
      <HeaderFrame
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
            <Text style={styles.sectionLabelFirst}>{zhCN.settings.themeAndColor}</Text>
            <View style={styles.themeRow} accessibilityRole="radiogroup">
              {EVA_THEME_ORDER.map(value => {
                const label = value === 'system' ? zhCN.settings.themeSystem : value === 'evaUnit01' ? zhCN.settings.themeDark : zhCN.settings.themeLight
                const chosen = evaTheme === value
                return (
                  <Pressable
                    key={value}
                    accessibilityRole="radio"
                    accessibilityLabel={label}
                    accessibilityState={{ checked: chosen }}
                    onPress={() => void setEvaTheme(value)}
                    style={[styles.themeCard, chosen && styles.themeCardChosen]}
                  >
                    <ThemePreview looks={THEME_LOOKS[value]} />
                    <View style={styles.themeLabel}>
                      {chosen && <Check size={14} color={colors.primary} />}
                      <Text style={[styles.themeLabelText, chosen && styles.themeLabelTextChosen]} numberOfLines={1}>{label}</Text>
                    </View>
                  </Pressable>
                )
              })}
            </View>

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
      </HeaderFrame>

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
          {activePicker === 'typography'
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
      paddingTop: spacing.md,
      paddingBottom: 10,
      borderBottomWidth: UNIT,
      borderBottomColor: 'transparent',
    },
    stickyPreviewAreaScrolled: {
      borderBottomColor: colors.separator,
    },
    previewCanvas: {
      ...continuousRadius(radius.xl),
      backgroundColor: colors.card,
      borderWidth: UNIT,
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
      borderTopRightRadius: 3,
    },
    previewBubbleSoft: {
      backgroundColor: colors.userBubble ?? colors.surfaceStrong,
    },
    previewBubbleTinted: {
      backgroundColor: colors.primarySoft,
      borderWidth: UNIT,
      borderColor: colors.border,
    },
    previewBubbleSolid: {
      backgroundColor: colors.brand,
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
    themeRow: { flexDirection: 'row', gap: spacing.xs },
    themeCard: {
      flex: 1,
      padding: UNIT * 2,
      borderRadius: radius.md,
      borderWidth: UNIT,
      borderColor: colors.border,
      backgroundColor: colors.card,
    },
    themeCardChosen: { borderColor: colors.brandLine },
    themeLabel: { minHeight: 36, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4 },
    themeLabelText: { ...type.smallStrong, fontSize: 13.5, color: colors.muted, flexShrink: 1 },
    themeLabelTextChosen: { color: colors.ink },
    typographyCardSpecimen: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      height: 36,
      paddingHorizontal: 9,
      borderRadius: radius.sm,
      backgroundColor: colors.card,
      borderWidth: UNIT,
      borderColor: colors.separator,
    },
    typographyCardSpecimenSelected: {
      borderColor: colors.brandLine,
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
      borderRadius: 1,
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
      borderColor: colors.brandLine,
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
