import { Check, X } from '../../ui/icons'
import { ScrollView, Text } from 'react-native'
import { strings } from '../../locales/i18n'
import type { ModelCatalogModel, ModelSelection } from '../../types'
import { IconButton } from '../../ui/components'
import { SheetModal } from '../../ui/sheet'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { usePickerListMaxHeight } from './modal'
import { createStyles } from './styles'
import { Pressable, View } from '../../ui/pixel'

export function CodexSpeedPicker({ visible, model, current, supported, onClose, onPick }: {
  visible: boolean
  model?: ModelCatalogModel
  current?: ModelSelection['serviceTier']
  supported: boolean
  onClose: () => void
  onPick: (tier: ModelSelection['serviceTier']) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const listMaxHeight = usePickerListMaxHeight()
  const labels = strings.chat.codexSpeed
  const options: Array<{ id: ModelSelection['serviceTier']; name: string }> = [
    { id: undefined, name: labels.inherit },
    { id: 'default', name: labels.standard },
    ...(model?.serviceTiers ?? []).map(tier => ({ id: tier.id, name: labels.fast })),
  ]
  return (
    <SheetModal visible={visible} onClose={onClose}>
      <View style={styles.modalHeader}>
        <Text style={styles.modalTitle}>{labels.title}</Text>
        <IconButton label={strings.common.close} icon={X} onPress={onClose} />
      </View>
      <ScrollView style={{ flexShrink: 1, maxHeight: listMaxHeight }} keyboardShouldPersistTaps="handled">
        <Text style={styles.pickerHint}>{supported ? labels.description : labels.hostUpdate}</Text>
        {options.map(option => {
          const selected = current === option.id
          const disabled = option.id !== undefined && !supported
          return (
            <Pressable key={option.id ?? 'inherit'} accessibilityRole="button"
              accessibilityState={{ selected, disabled }} disabled={disabled}
              onPress={() => onPick(option.id)}
              style={[styles.permissionOption, selected && styles.modelOptionCurrent, disabled && styles.plusMenuOptionDisabled]}
            >
              <View style={styles.permissionOptionCopy}><Text style={styles.modelOptionName}>{option.name}</Text></View>
              {selected && <Check size={16} color={colors.primary} />}
            </Pressable>
          )
        })}
        {supported && (model?.serviceTiers?.length ?? 0) === 0 && <Text style={styles.pickerHint}>{labels.unavailable}</Text>}
      </ScrollView>
    </SheetModal>
  )
}
