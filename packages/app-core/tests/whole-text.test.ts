import { beforeEach, describe, expect, it, vi } from 'vitest'

// The hooks of one component that is called directly, in the order of its calls.
const hooks = vi.hoisted(() => {
  const slots: unknown[] = []
  const cleanups: Array<() => void> = []
  let next = 0
  const slot = <T,>(create: () => T) => { const at = next++; if (!(at in slots)) slots[at] = create(); return at }
  return {
    render<T>(component: () => T): T { next = 0; return component() },
    unmount() { for (const cleanup of cleanups.splice(0)) cleanup(); slots.length = 0 },
    useState<T>(initial: T) { const at = slot(() => initial); return [slots[at] as T, (value: T) => { slots[at] = value }] },
    useRef<T>(initial: T) { return slots[slot(() => ({ current: initial }))] },
    useEffect(effect: () => () => void) { slot(() => { cleanups.push(effect()); return true }) },
  }
})
const load = vi.hoisted(() => vi.fn<(item: unknown, signal: AbortSignal) => Promise<void>>())

vi.mock('react', async original => ({ ...await original<typeof import('react')>(), ...hooks }))
vi.mock('react-native', () => ({ Text: 'Text' }))
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)
vi.mock('../src/ui/transcript-disclosure', () => ({ useTranscriptDisclosure: () => () => undefined }))
vi.mock('../src/ui/use-themed-styles', () => ({ useThemedStyles: () => ({}) }))
vi.mock('../src/screens/chat/styles', () => ({ createStyles: undefined }))
vi.mock('../src/state/store', () => ({ useAppStore: { getState: () => ({ loadWholeMessage: load }) } }))

import { strings } from '../src/locales/i18n'
import { WholeText } from '../src/screens/chat/whole-text'
import type { ChatMessage } from '../src/types'

const message = (more: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'm1', kind: 'message', sessionId: 'codex:t1', role: 'assistant', text: 'All the words of a very long answer',
  remoteDetail: { threadId: 't1', detailId: 'd1' }, ...more,
} as ChatMessage)

const OFFER = strings.chat.toolExpand('All the words of...')

type Node = { type: any; key: string | null; props: Record<string, any> }
const words = (node: any): string => typeof node === 'string' ? node : Array.isArray(node) ? node.map(words).join('') : words(node?.props?.children ?? '')
/** The button as it is now, and what it says. */
const shown = (item: ChatMessage) => {
  const { type, props } = WholeText({ item }) as Node
  const button = hooks.render(() => type(props)) as Node
  return { says: words(button), press: button.props.onPress as () => void, disabled: button.props.disabled as boolean }
}
const answered = () => new Promise(resolve => setTimeout(resolve))

beforeEach(() => { hooks.unmount(); load.mockReset() })

describe('the whole text of a shortened message', () => {
  it('is offered for messages of both sides that have ended, and only if there is more of them', () => {
    for (const role of ['user', 'assistant'] as const) {
      expect(shown(message({ role })).says).toBe(OFFER)
      expect(WholeText({ item: message({ role, remoteDetail: undefined }) })).toBeNull()
    }
    expect(shown(message({ text: '## All\n\n> the **words** of `C#`' })).says).toBe(strings.chat.toolExpand('All the words of...'))
    expect(WholeText({ item: message({ streaming: true }) })).toBeNull()
    for (const sendState of ['queued', 'failed', 'unconfirmed', 'canceled'] as const) expect(WholeText({ item: message({ role: 'user', sendState }) })).toBeNull()
    // What one message has shown does not stay when the list uses its row for another one.
    const keys = ['d1', 'd2'].map(detailId => (WholeText({ item: message({ remoteDetail: { threadId: 't1', detailId } }) }) as Node).key)
    expect(new Set(keys).size).toBe(2)
  })

  it('is fetched once, and can be tried again after a failure', async () => {
    const item = message()
    let fail: () => void = () => {}
    load.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('RPC_TIMEOUT')) }))
    shown(item).press()
    expect(shown(item)).toMatchObject({ says: strings.sessionActivity.loading, disabled: true })
    fail()
    await answered()
    expect(shown(item)).toMatchObject({ says: `${strings.comfort.toolUnavailable} · ${strings.common.retry}`, disabled: false })
    load.mockResolvedValueOnce()
    shown(item).press()
    expect(shown(item).says).toBe(strings.sessionActivity.loading)
    await answered()
    expect(load.mock.calls.map(([wanted]) => wanted)).toEqual([item, item])
  })

  it('is not waited for any more when the message leaves the screen', async () => {
    const item = message()
    load.mockImplementationOnce((_item, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('RPC_ABORTED')))))
    shown(item).press()
    const [, signal] = load.mock.calls[0]!
    expect(signal.aborted).toBe(false)
    hooks.unmount()
    expect(signal.aborted).toBe(true)
    await answered()
    // It comes back as it was at first, without an error.
    expect(shown(item).says).toBe(OFFER)
  })
})
