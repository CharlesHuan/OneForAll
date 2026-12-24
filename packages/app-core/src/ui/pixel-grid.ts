import * as ReactNative from 'react-native'

/** Device pixels per dp; 1 where the native module is missing (unit tests). */
const RATIO = (() => {
  try {
    return ReactNative.PixelRatio.get() || 1
  } catch {
    return 1
  }
})()

/** `dp` rounded to whole device pixels, at least one. Everything drawn in pixels uses it, so that no edge is blurred. */
export function snap(dp: number): number {
  return Math.max(1, Math.round(dp * RATIO)) / RATIO
}

/** One drawn pixel of the interface. */
export const UNIT = snap(2)

/** The size closest to `size` at which each of the `cells` covers a whole number of device pixels. */
export function snapToCells(size: number, cells: number): number {
  return snap(size / cells) * cells
}

/** SVG path of a shape written as text: every `#` is one drawn pixel. */
export function gridPath(rows: readonly string[], dx = 0, dy = 0): string {
  return rows.map((row, y) => [...row.matchAll(/#+/g)]
    .map(run => `M${run.index + dx} ${y + dy}h${run[0].length}v1h-${run[0].length}z`)
    .join('')).join('')
}
