import { isValidElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import { strings } from '../src/locales/i18n'
import type { QuestionActivity } from '../src/types'
import { app, SESSION, settle, startApp, useTestPc, type Phone } from './helpers/codex-phone'

// A tap on a card, on its whole way: the button as it was drawn, the real state of the app and the real Host. React
// calls the button that it has drawn last, and that can be an older one than the state is by then.
const { states } = vi.hoisted(() => ({ states: { all: [] as unknown[], next: 0 } }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState(value: unknown) { const at = states.next++; states.all[at] ??= typeof value === 'function' ? value() : value; return [states.all[at], (now: unknown) => { states.all[at] = now }] },
  useRef(value: unknown) { return states.all[states.next++] ??= { current: value } },
  useEffect() {},
}))
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const create = (state: StateCreator<unknown>) => { const store = createStore(state); return Object.assign((select: (value: unknown) => unknown) => select(store.getState()), store) }
  return { create: (state?: StateCreator<unknown>) => state ? create(state) : create }
})
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)
vi.mock('../src/ui/icons', () => ({ Check: 'Check', HelpCircle: 'HelpCircle', Info: 'Info', ShieldAlert: 'ShieldAlert', X: 'X' }))
vi.mock('../src/ui/components', () => ({ Button: 'Button' }))
vi.mock('../src/ui/theme-context', () => ({ useTheme: () => ({ colors: {} }) }))
vi.mock('../src/ui/transcript-disclosure', () => ({ useTranscriptDisclosure: () => () => {} }))
vi.mock('../src/ui/use-themed-styles', () => ({ useThemedStyles: () => ({}) }))
vi.mock('../src/screens/chat/styles', () => ({ createStyles: () => ({}) }))

vi.setConfig({ testTimeout: 60_000 })
useTestPc()
beforeEach(() => { states.all = [] })

const { submitAnswer } = strings.chat
const { answerAndStart, startsTurn, goesOn } = strings.codexAsks
const NAME = { title: 'Which name?', options: ['Atlas', 'Orion'] }

type Part = { type: string; props: Record<string, any> }
function parts(node: ReactNode): Part[] {
  if (Array.isArray(node)) return node.flatMap(parts)
  if (!isValidElement<Record<string, any>>(node)) return []
  if (typeof node.type === 'function') return parts((node.type as (props: object) => ReactNode)(node.props))
  return [...typeof node.type === 'string' ? [{ type: node.type, props: node.props }] : [], ...parts(node.props.children)]
}
const rows = (phone: Phone) => phone.rows().filter((row): row is QuestionActivity => row.kind === 'question')
/** The card as it stands on the screen now. With the one from `before` it is the same card, drawn again. */
async function card(phone: Phone, at = 0, before?: { state: unknown[] }) {
  const { CodexQuestionCard } = await import('../src/screens/chat/codex-cards')
  const item = rows(phone)[at]!
  states.next = 0
  const state = states.all = before?.state ?? []
  const drawn = parts(CodexQuestionCard({ item, asked: item.asked! }))
  const all = (type: string) => drawn.flatMap(part => part.type === type ? [part.props] : [])
  return {
    state,
    says: all('Text').map(({ children }) => [children].flat().join('')),
    buttons: all('Button').map(({ label, disabled }) => [label, disabled]),
    /** The finger goes down, and it goes up. */
    touch: (label: string) => all('Button').find(props => props.label === label)!.onPressIn?.() as void,
    press: (label: string) => all('Button').find(props => props.label === label)!.onPress() as void,
    input: all('TextInput')[0] as { value: string; onChangeText(words: string): void },
  }
}

/** CodeX has asked something and works on, and the user has written an answer. */
async function written() {
  const phone = await startApp()
  await phone.show()
  await phone.send('Deploy the site')
  app.pc.codex.ask([NAME])
  await settle(phone)
  const { input } = await card(phone)
  input.onChangeText('Vega')
  const answers: unknown[] = []
  app.pc.before = async (method, params) => { if (method === 'codex.app.respond') answers.push(params); return undefined }
  return { phone, answers }
}
/** The answers that have reached CodeX, and how. */
const received = () => app.pc.codex.calls.flatMap(({ method, params }) => JSON.stringify(params.input ?? '').includes('question_reply') ? [method] : [])

describe('a button does what it says, not what the state has become', () => {
  it.each<[string, (phone: Phone) => unknown, true | undefined]>([
    ['the phone has not looked at it yet', () => app.pc.codex.settled(), undefined],
    ['the card has not been drawn again yet', phone => settle(phone), true],
  ])('an answer to the running turn begins no new one when that has just ended and %s', async (_name, arrive, known) => {
    const { phone, answers } = await written()
    const old = await card(phone)
    expect(old.says).toContain(goesOn)
    expect(old.buttons).toEqual([[submitAnswer, false]])
    app.pc.codex.finish()
    await arrive(phone)
    expect(rows(phone)[0]!.asked!.startsTurn).toBe(known)
    old.press(submitAnswer)
    // The tap itself has looked at everything that had arrived. It must not make more of the answer for that.
    expect(rows(phone)[0]!.asked!.startsTurn).toBe(true)
    await settle(phone)
    expect(phone.get().error).toBe(strings.errors.CODEX_TURN_ENDED)
    // Nor does it when the user taps it once more, before they see the new one.
    old.press(submitAnswer)
    await settle(phone)
    expect([answers, received()]).toEqual([[], []])
    expect(app.pc.codex.turns).toHaveLength(1)

    // The card says now what an answer does, and what the user has written is still there. A double tap counts once.
    const now = await card(phone)
    expect(now.says).toContain(startsTurn)
    expect(now.buttons).toEqual([[answerAndStart, false]])
    expect(now.input.value).toBe('Vega')
    for (const _tap of [1, 2]) now.press(answerAndStart)
    await settle(phone)
    now.press(answerAndStart)
    await settle(phone)
    expect(answers).toEqual([{ requestHandle: expect.any(String), threadId: SESSION.slice('codex:'.length), answers: [{ id: '0', selected: [], custom: 'Vega' }], newTurn: true }])
    expect(received()).toEqual(['turn/start'])
    expect(app.pc.codex.turns).toHaveLength(2)
    expect(rows(phone)).toMatchObject([{ outcome: 'answered', asked: { answers: [{ id: '0', text: 'Vega' }] } }])
  })

  it('an answer that was to begin a turn is not sent into one that has begun meanwhile', async () => {
    const { phone, answers } = await written()
    app.pc.codex.ask([{ title: 'Which colour?', options: ['Red', 'Blue'] }])
    app.pc.codex.finish()
    await settle(phone)
    const old = await card(phone)
    expect(old.buttons).toEqual([[answerAndStart, false]])
    // The other question is answered first, and that begins the turn.
    const other = await card(phone, 1)
    other.input.onChangeText('Green')
    const { press } = await card(phone, 1)
    press(answerAndStart)
    await settle(phone)
    expect(received()).toEqual(['turn/start'])
    old.press(answerAndStart)
    await settle(phone)
    expect(phone.get().error).toBe(strings.errors.CODEX_TURN_BEGAN)
    expect([answers.length, received()]).toEqual([1, ['turn/start']])
    const now = await card(phone)
    expect(now.buttons).toEqual([[submitAnswer, false]])
    expect(now.input.value).toBe('Vega')
    now.press(submitAnswer)
    await settle(phone)
    expect(answers[1]).not.toHaveProperty('newTurn')
    expect(received()).toEqual(['turn/start', 'turn/steer'])
    expect(app.pc.codex.turns).toHaveLength(2)
  })

  // React Native calls what was drawn last when the finger goes up, even if the button is disabled by then.
  it('an answer begins no new turn when the running one ends while the finger is on the button', async () => {
    const { phone, answers } = await written()
    const old = await card(phone)
    old.touch(submitAnswer)
    app.pc.codex.finish()
    await settle(phone)
    const now = await card(phone, 0, old)
    expect(now.buttons).toEqual([[answerAndStart, false]])
    now.press(answerAndStart)
    await settle(phone)
    expect(phone.get().error).toBe(strings.errors.CODEX_TURN_ENDED)
    expect([answers, received()]).toEqual([[], []])
    expect(app.pc.codex.turns).toHaveLength(1)

    // The next tap is meant for the button as it is now.
    const next = await card(phone, 0, now)
    expect(next.input.value).toBe('Vega')
    next.touch(answerAndStart)
    next.press(answerAndStart)
    await settle(phone)
    expect(answers).toMatchObject([{ answers: [{ id: '0', custom: 'Vega' }], newTurn: true }])
    expect(received()).toEqual(['turn/start'])
  })

  it('an answer that was to begin a turn is not sent into one that begins while the finger is on the button', async () => {
    const { phone, answers } = await written()
    app.pc.codex.ask([{ title: 'Which colour?', options: ['Red', 'Blue'] }])
    app.pc.codex.finish()
    await settle(phone)
    const old = await card(phone)
    old.touch(answerAndStart)
    const other = await card(phone, 1)
    other.input.onChangeText('Green')
    const { press } = await card(phone, 1)
    press(answerAndStart)
    await settle(phone)
    const now = await card(phone, 0, old)
    expect(now.buttons).toEqual([[submitAnswer, false]])
    now.press(submitAnswer)
    await settle(phone)
    expect(phone.get().error).toBe(strings.errors.CODEX_TURN_BEGAN)
    expect([answers.length, received()]).toEqual([1, ['turn/start']])
    expect((await card(phone, 0, now)).input.value).toBe('Vega')
  })
})
