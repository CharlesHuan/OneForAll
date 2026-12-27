import { useEffect, useRef, useState } from 'react'
import { Text } from 'react-native'
import { strings as zhCN } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import type { ChatMessage } from '../../types'
import { Pressable } from '../../ui/pixel'
import { formatQuoteDraftSnippet } from '../../ui/quote-helpers'
import { useTranscriptDisclosure } from '../../ui/transcript-disclosure'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createStyles } from './styles'

/** Marks of Markdown that only disturb in a name. */
const MARKS = /^\s*(?:#{1,6}|[>*+-])\s+|\*\*|`+/gmu

/** Stands below a message that arrived shortened, and fetches its whole text when the user asks for it. */
export function WholeText({ item, text }: { item: ChatMessage; text?: string }) {
  if (item.remoteDetail === undefined || item.streaming || item.sendState !== undefined) return null
  // The message is named by its first words.
  const name = formatQuoteDraftSnippet((text || item.text || item.reasoning || '').slice(0, 200).replace(MARKS, ''), 16)
  // Another text begins anew, also when the list uses this row again.
  return <WholeTextRequest key={item.remoteDetail.detailId} item={item} name={name} />
}

function WholeTextRequest({ item, name }: { item: ChatMessage; name: string }) {
  const styles = useThemedStyles(createStyles)
  const preserveReadingPosition = useTranscriptDisclosure()
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle')
  const request = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => request.current?.abort(), [])
  const load = async () => {
    const controller = new AbortController()
    request.current = controller
    preserveReadingPosition()
    setState('loading')
    // The message with all of its text replaces this one, and then there is nothing left to ask for.
    const done = await useAppStore.getState().loadWholeMessage(item, controller.signal).then(() => true, () => false)
    if (!controller.signal.aborted) setState(done ? 'idle' : 'failed')
  }
  const loading = state === 'loading'
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ busy: loading, disabled: loading }}
      disabled={loading}
      hitSlop={8}
      onPress={() => void load()}
      style={[styles.toolDetailRetry, item.role === 'user' && { alignSelf: 'flex-end' }]}
    >
      <Text style={styles.toolDetailLabel}>
        {state === 'failed' && `${zhCN.comfort.toolUnavailable} · `}
        {loading ? zhCN.sessionActivity.loading
          : <Text style={styles.toolDetailRetryAction}>{state === 'failed' ? zhCN.common.retry : zhCN.chat.toolExpand(name)}</Text>}
      </Text>
    </Pressable>
  )
}
