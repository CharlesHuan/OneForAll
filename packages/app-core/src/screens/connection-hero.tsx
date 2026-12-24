import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Hamster } from '../ui/hamster'
import { UNIT } from '../ui/pixel-grid'
import { useTheme } from '../ui/theme-context'
import { useReduceMotion } from '../ui/use-reduce-motion'

/**
 * The hamster shows how far the connection is: looking for the computer, holding the key once the
 * channel is secure, a tick when it is ready and an exclamation mark when it failed. While it is
 * busy it bobs by one drawn pixel, like a sprite, not smoothly.
 */
export function ConnectionHero({ secured, ready, failed, compact = false }: {
  secured: boolean
  ready: boolean
  failed: boolean
  /** Half the size, for low windows. */
  compact?: boolean
}) {
  const { colors } = useTheme()
  const reduceMotion = useReduceMotion()
  const [up, setUp] = useState(false)
  const busy = !ready && !failed && !reduceMotion

  useEffect(() => {
    if (!busy) return
    const timer = setInterval(() => setUp(value => !value), 480)
    return () => {
      clearInterval(timer)
      setUp(false)
    }
  }, [busy])

  return (
    <View style={[styles.stage, { borderBottomColor: colors.shelf }]} accessible={false} importantForAccessibility="no-hide-descendants">
      <View style={up && { transform: [{ translateY: -UNIT }] }}>
        <Hamster pose={failed ? 'alert' : ready ? 'check' : secured ? 'key' : 'find'} pixel={compact ? 1 : 2} edge={false} />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  stage: { alignSelf: 'center', paddingHorizontal: UNIT * 4, borderBottomWidth: UNIT },
})
