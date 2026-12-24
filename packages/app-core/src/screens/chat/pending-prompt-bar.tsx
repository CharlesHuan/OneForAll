import { useEffect, useState, useSyncExternalStore } from 'react'
import { Alert, AppState, ScrollView, Text, TextInput } from 'react-native'
import { changePending, maxPendingChars, nextPrompt, pendingLimit, type PendingPrompt } from '../../lib/pending-prompts'
import { getActiveLanguage, strings } from '../../locales/i18n'
import { browseKey, browseScope, flushBrowseMemory, updateBrowseEntry, useBrowseMemory } from '../../services/browse-memory'
import { pendingPrompts } from '../../services/pending-prompts'
import { createNativeRpcId } from '../../services/rpc-id'
import { getConnectionGeneration, useAppStore } from '../../state/store'
import { useTheme } from '../../ui/theme-context'
import { Pressable, View } from '../../ui/pixel'

type Props = {
  scope: string; sessionId: string; draft: string; setDraft(value: string): void; submit(): void
  ready: boolean; connected: boolean; running: boolean; steer: boolean; textOnly: boolean; receipts: boolean
}
const empty: PendingPrompt[] = []
const foreground = () => AppState.currentState === 'active'
function subscribeForeground(notify: () => void) {
  const subscription = AppState.addEventListener('change', notify)
  return () => subscription.remove()
}

/** Only the open session may dispatch a queued row. An uncertain delivery
 * blocks the queue. Reconnecting only queries that row, never replays it. */
export function PendingPromptBar({ scope, sessionId, draft, setDraft, submit, ready, connected,
  running, steer, textOnly, receipts }: Props) {
  const { colors } = useTheme()
  const zh = getActiveLanguage().startsWith('zh')
  const rows = useBrowseMemory(state => state.entries[browseKey(scope, sessionId)]?.pending ?? empty)
  const [expanded, setExpanded] = useState(false)
  const [editor, setEditor] = useState<{id: string; text: string}>()
  const active = useSyncExternalStore(subscribeForeground, foreground, () => false)
  const busy = useAppStore(s => !!s.busyAction)
  const generation = getConnectionGeneration()
  const uncertain = rows.filter(item => item.state === 'unknown')
  const next = nextPrompt(rows)
  const canSend = active && ready && !busy && receipts && connected
  const current = () => {
    const state = useAppStore.getState()
    return state.selectedSession?.sessionId === sessionId && browseScope(state) === scope
      && generation === getConnectionGeneration()
  }
  const update = (row: PendingPrompt, action: Parameters<typeof changePending>[2]) => {
    const live = pendingPrompts(scope, sessionId)
    if (!current() || !live.includes(row)) return
    updateBrowseEntry(scope, sessionId, { pending: changePending(live, row.id, action) })
    void flushBrowseMemory()
  }
  const send = async (row: PendingPrompt) => {
    // Zustand publishes busyAction synchronously before sendMessage yields.
    // A second tap, StrictMode effect or remounted bar sees the same owner.
    const store = useAppStore.getState()
    if (!canSend || !foreground() || !current() || store.busyAction || !pendingPrompts(scope, sessionId).includes(row)) return
    const result = await store.sendMessage(row.text, [], row.id)
    if (result === 'rejected' && row.state === 'next') update(row, 'saved')
  }
  useEffect(() => {
    if (canSend && !running && !editor && next) void send(next)
  }, [next, canSend, running, editor, generation])
  const unknownIds = uncertain.map(item => item.id).join(',')
  useEffect(() => {
    if (!connected || !receipts || !unknownIds) return
    let live = true
    void (async () => {
      for (const id of unknownIds.split(',')) {
        if (!live || !current()) return
        await useAppStore.getState().checkPromptReceipt(id)
      }
    })()
    return () => { live = false }
  }, [connected, generation, unknownIds, receipts])
  const stage = (state: 'saved' | 'next') => {
    const text = draft.trim()
    if (!textOnly || !text || !current() || useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.draft !== draft) return
    const live = pendingPrompts(scope, sessionId)
    if (live.length >= pendingLimit || text.length > maxPendingChars) {
      Alert.alert(zh ? '队列最多 50 条，每条不超过 32768 个字符' : 'Limit of 50 pending messages, 32,768 characters each')
      return
    }
    updateBrowseEntry(scope, sessionId, { pending: [...live, { id: createNativeRpcId(), text, state }] })
    setDraft('')
    void flushBrowseMemory()
  }
  const restoreDraft = (row: PendingPrompt) => {
    if (!current() || !pendingPrompts(scope, sessionId).includes(row) ||
        useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.draft) return
    setDraft(row.text)
    update(row, 'remove')
  }
  const action = (text: string, onPress: () => void, disabled = false) => (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={{ paddingHorizontal: 8, minHeight: 36, justifyContent: 'center' }}>
      <Text style={{ color: disabled ? colors.disabled : colors.primary, fontWeight: '600', fontSize: 13 }}>{text}</Text>
    </Pressable>
  )
  const staging = textOnly && draft.trim().length > 0 && (receipts || !connected)
  if (!rows.length && !staging) return null
  const labels = zh ? { next: '下一轮', saved: '暂存', unknown: '结果待核实', sending: '提交中' }
    : { next: 'Next turn', saved: 'Save', unknown: 'Unconfirmed', sending: 'Sending' }
  return <View style={{ marginHorizontal: 12, backgroundColor: colors.surface, borderRadius: 3 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' }}>
      {rows.length > 0 && action(`${uncertain.length ? '⚠ ' : ''}${zh ? '待处理' : 'Pending'} (${rows.length}) ${expanded ? '⌃' : '⌄'}`, () => setExpanded(!expanded))}
      {staging && running && steer && action(zh ? '立即补充' : 'Steer now', submit, !canSend)}
      {staging && running && receipts && action(labels.next, () => stage('next'))}
      {staging && action(labels.saved, () => stage('saved'))}
    </View>
    {expanded && <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 210 }}>
      <Text style={{ fontSize: 12, paddingHorizontal: 8, color: colors.muted }}>{uncertain.length
        ? (zh ? '队列已暂停。请核对记录，确认后移除待核实项。' : 'Paused. Check the transcript before dismissing unconfirmed messages.')
        : (zh ? '下一轮仅在本机打开此对话且空闲时发送。' : 'Next turn runs when this chat is open and idle on this device.')}</Text>
      {rows.map((row, i) => <View key={row.id} style={{ paddingTop: 7, borderBottomWidth: 1, borderColor: colors.border }}>
        <Text numberOfLines={3} style={{ marginHorizontal: 8, color: colors.ink }}>{labels[row.state]} · {row.text}</Text>
        {editor?.id === row.id ? <>
          <TextInput multiline value={editor.text} maxLength={maxPendingChars} autoFocus
            onChangeText={text => setEditor({ id: row.id, text })} style={{ color: colors.ink, padding: 8, maxHeight: 90 }} />
          <View style={{ flexDirection: 'row' }}>
            {action(strings.common.cancel, () => setEditor(undefined))}
            {action(zh ? '保存修改' : 'Save changes', () => { update(row, { text: editor.text }); setEditor(undefined) }, !editor.text.trim())}
          </View>
        </> : row.state !== 'sending' && <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
          {row.state === 'unknown' ? action(zh ? '查询状态' : 'Check status', () => {
            void useAppStore.getState().checkPromptReceipt(row.id).then(ok => Alert.alert(
              ok ? (zh ? '主机已接收' : 'Accepted by Host') : strings.chat.sendUnconfirmed))
          }, !connected || !receipts) : <>
            {action(zh ? '编辑' : 'Edit', () => setEditor({ id: row.id, text: row.text }))}
            {!receipts && action(zh ? '放回输入框' : 'Restore draft', () => restoreDraft(row), !!draft || !textOnly)}
            {action('↑', () => update(row, 'up'), !i)}
            {action('↓', () => update(row, 'down'), i === rows.length - 1)}
            {row.state === 'next' ? action(labels.saved, () => update(row, 'saved'))
              : running && action(labels.next, () => update(row, 'next'), !receipts)}
            {row.state === 'saved' && (!running || steer) && action(running ? (zh ? '立即补充' : 'Steer now') : strings.chat.send,
              () => void send(row), !canSend || !!uncertain.length)}
          </>}
          {action(row.state === 'unknown' ? (zh ? '已核对，移除' : 'Dismiss') : (zh ? '撤回' : 'Remove'), () => update(row, 'remove'))}
        </View>}
      </View>)}
    </ScrollView>}
  </View>
}
