import { memo, useEffect, useState, type ComponentProps, type ReactNode, type Ref } from 'react'
import {
  Animated,
  Platform,
  Pressable as NativePressable,
  StyleSheet,
  TextInput as NativeTextInput,
  View as NativeView,
  type ColorValue,
  type PressableProps,
  type PressableStateCallbackType,
  type StyleProp,
  type TextInputProps,
  type ViewProps,
  type ViewStyle,
} from 'react-native'
import { UNIT } from './pixel-grid'
import { DARK_COLORS, LIGHT_COLORS, resolveQuotaCellColor } from './eva-theme'
import type { ThemeColors } from './theme'
import { useTheme } from './theme-context'

interface Look {
  fill?: ColorValue
  /** Colour of the outline; without it only the corners are cut. */
  line?: ColorValue
  /** Steps in each corner: one for controls, two for cards and dialogs. */
  steps?: 1 | 2
  /** Colour of the lower inner edge that makes a button look raised. */
  edge?: ColorValue
  /** The end with stepped corners; the other one stays straight, so that the rows of one card join. */
  ends?: 'both' | 'top' | 'bottom'
}

/**
 * Box with stepped corners, laid behind the content of its parent as the first child; the parent
 * itself has no background, border or radius. No two layers overlap, so the fill may be translucent.
 */
export const PixelFrame = memo(function PixelFrame({ fill = 'transparent', line, steps = 1, edge, ends = 'both' }: Look) {
  const side = line === undefined ? 0 : UNIT
  const outer = line ?? fill
  const cut = UNIT * steps
  const top = ends !== 'bottom'
  const bottom = ends !== 'top'
  const row: ViewStyle = { position: 'absolute', left: UNIT, right: UNIT, height: UNIT, backgroundColor: fill, borderColor: line, borderLeftWidth: side, borderRightWidth: side }
  return (
    <NativeView pointerEvents="none" style={StyleSheet.absoluteFill}>
      <NativeView style={{ position: 'absolute', left: cut, right: cut, top: 0, bottom: 0, borderColor: outer, borderTopWidth: top ? UNIT : 0, borderBottomWidth: bottom ? UNIT : 0 }} />
      {top && steps === 2 && <NativeView style={[row, { top: UNIT }]} />}
      <NativeView style={{ position: 'absolute', left: 0, right: 0, top: top ? cut : 0, bottom: bottom ? cut : 0, backgroundColor: fill, borderColor: line, borderLeftWidth: side, borderRightWidth: side }} />
      {bottom && steps === 2 && <NativeView style={[row, { bottom: UNIT }]} />}
      {edge !== undefined && <NativeView style={{ position: 'absolute', left: side, right: side, bottom: UNIT, height: UNIT, backgroundColor: edge }} />}
    </NativeView>
  )
})

const RADII = ['borderRadius', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius'] as const

/** What to draw for a style: a rounded box with a ground gets stepped corners, a small dot becomes a square. */
function plan(style: StyleProp<ViewStyle>): { box: StyleProp<ViewStyle>; look?: Look } {
  const flat = StyleSheet.flatten(style)
  if (!flat || !RADII.some(name => flat[name])) return { box: style }
  const { backgroundColor, borderColor, borderWidth } = flat
  if (!backgroundColor && !borderWidth) return { box: style }
  if (Number(flat.width) < UNIT * 6 && Number(flat.height) < UNIT * 6) return { box: [style, { borderRadius: 0 }] }
  const upper = flat.borderTopLeftRadius ?? flat.borderTopRightRadius ?? flat.borderRadius
  const lower = flat.borderBottomLeftRadius ?? flat.borderBottomRightRadius ?? flat.borderRadius
  const box = { ...flat }
  for (const name of [...RADII, 'backgroundColor', 'borderColor', 'borderWidth', 'borderCurve'] as const) delete box[name]
  return { box, look: { fill: backgroundColor, line: borderWidth ? borderColor : undefined, ends: !lower ? 'top' : !upper ? 'bottom' : 'both' } }
}

/** A control in the blue of the main button gets its frame and its lower edge as well. */
function raised(look: Look | undefined, pressed: boolean): Look | undefined {
  const colors = [DARK_COLORS, LIGHT_COLORS].find(item => item.brand === look?.fill)
  if (!colors) return look
  return pressed ? { ...look, fill: colors.brandPressed, line: colors.brandFrame } : { ...look, line: colors.brandFrame, edge: colors.brandEdge }
}

/**
 * `View`, `Pressable` and `TextInput` for all screens. They take the usual styles, but rounded
 * corners come out stepped, and a pressed control changes its colour at once instead of showing a
 * round ripple.
 */
export function View({ style, children, ...props }: ViewProps & { ref?: Ref<NativeView> }) {
  const { box, look } = plan(style)
  return <NativeView {...props} style={box}>{look && <PixelFrame {...look} />}{children}</NativeView>
}
export type View = NativeView

/** The same for a card that moves or fades; it gets the larger corners of a dialog. */
export function MovingView({ style, children, ...props }: Omit<ComponentProps<typeof Animated.View>, 'children'> & { children?: ReactNode }) {
  const { box, look } = plan(style as StyleProp<ViewStyle>)
  return <Animated.View {...props} style={box}>{look && <PixelFrame {...look} steps={2} />}{children}</Animated.View>
}

export function Pressable({ style, children, android_ripple: ripple, ...props }: PressableProps & { ref?: Ref<NativeView> }) {
  const at = (state: PressableStateCallbackType) => plan(typeof style === 'function' ? style(state) : style)
  return (
    <NativePressable {...props} style={state => at(state).box}>
      {state => {
        const look = raised(at(state).look, state.pressed)
        const veil = state.pressed && ripple ? ripple.color ?? undefined : undefined
        return (
          <>
            {look && <PixelFrame {...look} />}
            {veil !== undefined && (look ? <PixelFrame fill={veil} ends={look.ends} /> : <NativeView pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: veil }]} />)}
            {typeof children === 'function' ? children(state) : children}
          </>
        )
      }}
    </NativePressable>
  )
}

/** What belongs to the frame of a text field; the rest of its style belongs to the text. */
const PLACE = /^(margin|flex|alignSelf|width$|minWidth|maxWidth|position|left|right|top|bottom|zIndex)/

/** A field that draws its own box gets the frame of all fields, blue while one types in it. */
export function TextInput({ style, onFocus, onBlur, ...props }: TextInputProps & { ref?: Ref<NativeTextInput> }) {
  const { colors } = useTheme()
  const [focused, setFocused] = useState(false)
  const { box, look } = plan(style as StyleProp<ViewStyle>)
  if (!look) return <NativeTextInput {...props} onFocus={onFocus} onBlur={onBlur} style={style} />
  const entries = Object.entries(StyleSheet.flatten(box) ?? {})
  return (
    <NativeView style={Object.fromEntries(entries.filter(([name]) => PLACE.test(name)))}>
      <PixelFrame fill={colors.surface} line={focused ? colors.brandLine : colors.frame} />
      <NativeTextInput
        {...props}
        onFocus={event => { setFocused(true); onFocus?.(event) }}
        onBlur={event => { setFocused(false); onBlur?.(event) }}
        style={Object.fromEntries(entries.filter(([name]) => !PLACE.test(name)))}
      />
    </NativeView>
  )
}
export type TextInput = NativeTextInput

/** The cells of the ring, clockwise from the upper left corner. */
const RING = [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [0, 1]] as const

/** A ring of cells that turns in quarter steps while something is loading. It takes the place of the round system spinner. */
export function ActivityIndicator({ size = 'small', color, style, ...props }: ViewProps & { size?: number | 'small' | 'large'; color?: ColorValue }) {
  const { colors } = useTheme()
  const [turn] = useState(() => new Animated.Value(0))
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(turn, {
      toValue: 1,
      duration: 900,
      easing: time => Math.floor(time * 4) / 4,
      isInteraction: false,
      useNativeDriver: Platform.OS !== 'web',
    }))
    loop.start()
    return () => loop.stop()
  }, [turn])
  const box = size === 'small' ? 20 : size === 'large' ? 36 : size
  const units = Math.max(1, Math.floor(box / UNIT / 4))
  const cell = units * UNIT
  const pitch = cell + Math.ceil(units / 2) * UNIT
  const side = pitch * 2 + cell
  return (
    <NativeView accessibilityRole="progressbar" {...props} style={[{ width: box, height: box, alignItems: 'center', justifyContent: 'center' }, style]}>
      <Animated.View style={{ width: side, height: side, transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }}>
        {RING.map(([x, y], index) => (
          <NativeView key={index} style={{ position: 'absolute', left: x * pitch, top: y * pitch, width: cell, height: cell, backgroundColor: color ?? colors.primary, opacity: (index + 1) / RING.length }} />
        ))}
      </Animated.View>
    </NativeView>
  )
}

/** A bar of square cells, as on the battery of an old phone. */
export function PixelBattery({ percent, colors, cells = 10, height = UNIT * 6 }: {
  /** Remaining quota; undefined while it is not known. */
  percent: number | undefined
  colors: ThemeColors
  cells?: number
  height?: number
}) {
  const known = percent === undefined ? 0 : Math.max(0, Math.min(100, percent))
  const on = known === 0 ? 0 : Math.max(1, Math.round((known / 100) * cells))
  const fill = resolveQuotaCellColor(known, colors)
  return (
    <NativeView style={{ flexDirection: 'row', alignItems: 'center' }}>
      <NativeView style={{ flex: 1, height, padding: UNIT * 2, flexDirection: 'row', gap: UNIT }}>
        <PixelFrame fill={colors.codeSurface ?? colors.surface} line={colors.frame} />
        {Array.from({ length: cells }, (_, index) => (
          <NativeView key={index} style={{ flex: 1, backgroundColor: index < on ? fill : colors.surfaceStrong }} />
        ))}
      </NativeView>
      <NativeView style={{ width: UNIT, height: Math.round(height / UNIT / 2) * UNIT, backgroundColor: colors.frame }} />
    </NativeView>
  )
}
