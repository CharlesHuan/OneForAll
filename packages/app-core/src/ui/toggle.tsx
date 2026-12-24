import { useEffect, useRef } from 'react'
import { Animated, Easing, Platform, Pressable, StyleSheet, Switch, View } from 'react-native'
import { triggerLightHaptic } from './haptics'
import { PixelFrame } from './pixel'
import { UNIT } from './pixel-grid'
import { useTheme } from './theme-context'
import { useReduceMotion } from './use-reduce-motion'
import { useThemedStyles } from './use-themed-styles'

const TRACK_WIDTH = UNIT * 23
const TRACK_HEIGHT = UNIT * 13
const INSET = UNIT * 2
const THUMB_SIZE = UNIT * 9
const TRAVEL = TRACK_WIDTH - INSET * 2 - THUMB_SIZE

interface ToggleProps {
  value: boolean
  onValueChange?: (value: boolean) => void
  disabled?: boolean
  accessibilityLabel?: string
  trackColor?: unknown
  thumbColor?: unknown
}

export function Toggle({ value, onValueChange, disabled = false, accessibilityLabel }: ToggleProps) {
  const { colors } = useTheme()
  if (Platform.OS === 'ios') {
    return (
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        accessibilityLabel={accessibilityLabel}
        trackColor={{ false: colors.disabled, true: colors.brand }}
        ios_backgroundColor={colors.disabled}
      />
    )
  }
  return (
    <AndroidToggle
      value={value}
      onValueChange={onValueChange}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
    />
  )
}

function AndroidToggle({ value, onValueChange, disabled = false, accessibilityLabel }: {
  value: boolean
  onValueChange?: (value: boolean) => void
  disabled?: boolean
  accessibilityLabel?: string
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const reduceMotion = useReduceMotion()
  const progress = useRef(new Animated.Value(value ? 1 : 0)).current

  useEffect(() => {
    const target = value ? 1 : 0
    if (reduceMotion) {
      progress.setValue(target)
      return
    }
    const anim = Animated.timing(progress, {
      toValue: target,
      duration: 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    })
    anim.start()
    return () => anim.stop()
  }, [progress, reduceMotion, value])

  const translateX = progress.interpolate({ inputRange: [0, 1], outputRange: [0, TRAVEL] })

  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={(e) => {
        e?.stopPropagation?.()
        triggerLightHaptic()
        onValueChange?.(!value)
      }}
      style={disabled ? styles.disabled : undefined}
    >
      <View style={styles.track}>
        <PixelFrame fill={colors.surfaceStrong} line={colors.frame} />
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: progress }]}>
          <PixelFrame fill={colors.brand} line={colors.brandFrame} />
        </Animated.View>
        <Animated.View style={[styles.thumb, { transform: [{ translateX }] }]}>
          <PixelFrame fill={value ? colors.onPrimary : colors.ink} />
        </Animated.View>
      </View>
    </Pressable>
  )
}

function createStyles() {
  return StyleSheet.create({
    track: {
      width: TRACK_WIDTH,
      height: TRACK_HEIGHT,
      padding: INSET,
      justifyContent: 'center',
    },
    thumb: {
      width: THUMB_SIZE,
      height: THUMB_SIZE,
    },
    disabled: { opacity: 0.5 },
  })
}
