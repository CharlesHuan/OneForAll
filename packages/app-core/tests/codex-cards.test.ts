import { readCodexApproval, type CodexApprovalRequest } from '@dsh-remote/client-core'
import type { CodexAskedQuestions } from '@dsh-remote/protocol'
import { isValidElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StateCreator } from 'zustand/vanilla'
import { strings } from '../src/locales/i18n'
import { CodexApprovalCard, CodexQuestionCard } from '../src/screens/chat/codex-cards'
import { forgetSecretsInTime, useCodexAnswers, writeAnswer } from '../src/state/codex-answers'
import type { ApprovalActivity, QuestionActivity } from '../src/types'

// What stands on the cards for the requests of CodeX, and what a tap sends. They are drawn without React: every part is
// called, and only its own state is kept from one drawing to the next.
const { answerCodex, states } = vi.hoisted(() => ({ answerCodex: vi.fn(), states: { device: 'first-pc', all: [] as unknown[], next: 0, effects: [] as Array<() => void>, ready: '' as string | undefined } }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState(value: unknown) { const at = states.next++; states.all[at] ??= typeof value === 'function' ? value() : value; return [states.all[at], (now: unknown) => { states.all[at] = now }] },
  useRef(value: unknown) { return states.all[states.next++] ??= { current: value } },
  useEffect(effect: () => void) { states.effects.push(effect) },
}))
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const create = (state: StateCreator<unknown>) => { const store = createStore(state); return Object.assign((select: (value: unknown) => unknown) => select(store.getState()), store) }
  return { create: (state?: StateCreator<unknown>) => state ? create(state) : create }
})
vi.mock('react-native', () => ({ Text: 'Text', StyleSheet: { create: <T,>(styles: T) => styles } }))
vi.mock('expo-haptics', () => ({}))
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)
vi.mock('../src/ui/icons', () => ({ Check: 'Check', HelpCircle: 'HelpCircle', Info: 'Info', ShieldAlert: 'ShieldAlert', X: 'X' }))
vi.mock('../src/ui/components', () => ({ Button: 'Button' }))
vi.mock('../src/ui/theme-context', () => ({ useTheme: () => ({ colors: {} }) }))
vi.mock('../src/ui/transcript-disclosure', () => ({ useTranscriptDisclosure: () => () => {} }))
vi.mock('../src/ui/use-themed-styles', () => ({ useThemedStyles: () => ({}) }))
vi.mock('../src/screens/chat/styles', () => ({ createStyles: () => ({}) }))
vi.mock('../src/state/store', () => ({ useAppStore: (select: (state: object) => unknown) => select({ answerCodex, connection: { phase: 'connected' }, selectedDevice: { deviceId: states.device }, codexReadySessionId: states.ready }) }))

const labels = strings.codexAsks
const SESSION = 'codex:thread-1'

type Part = { type: string; props: Record<string, any> }
/** The parts of the screen from top to bottom. */
function draw(node: ReactNode): Part[] {
  if (Array.isArray(node)) return node.flatMap(draw)
  if (!isValidElement<Record<string, any>>(node)) return []
  if (typeof node.type === 'function') return draw((node.type as (props: object) => ReactNode)(node.props))
  return [...typeof node.type === 'string' ? [{ type: node.type, props: node.props }] : [], ...draw(node.props.children)]
}
const screen = (card: ReactNode) => {
  states.next = 0
  const parts = draw(card)
  const button = (label: string) => parts.find(({ type, props }) => type === 'Button' && props.label === label)!.props
  return {
    lines: parts.flatMap(({ type, props }) => type === 'Text' ? [([] as unknown[]).concat(props.children).join('')] : []),
    buttons: parts.flatMap(({ type, props }) => type === 'Button' ? [props.label as string] : []),
    options: parts.flatMap(({ type, props }) => type === 'Pressable' && props.accessibilityState.checked !== undefined ? [props] : []),
    inputs: parts.flatMap(({ type, props }) => type === 'TextInput' ? [props] : []),
    links: parts.flatMap(({ type, props }) => type === 'Pressable' && props.accessibilityState.expanded !== undefined ? [props] : []),
    button,
    tap: (label: string) => { const { onPress, disabled } = button(label); if (!disabled) onPress() },
  }
}
afterEach(() => { vi.useRealTimers() })
beforeEach(() => {
  states.all = []
  states.ready = SESSION
  states.device = 'first-pc'
  answerCodex.mockReset()
  useCodexAnswers.setState({ drafts: {}, sending: {} })
})

describe('a confirmation', () => {
  const draw = (request: Partial<CodexApprovalRequest>, more: Partial<ApprovalActivity> = {}) => screen(CodexApprovalCard({
    item: { kind: 'approval', id: 'row', approvalId: 'handle', sessionId: SESSION, toolName: 'x', createdAt: 1, ...more },
    request: { kind: 'command', decisions: ['accept', 'cancel'], ...request },
  }))
  const codex = strings.chat.hostOperation('Codex')

  it.each<[string, Partial<CodexApprovalRequest>, string[], string[]]>([
    ['a command', { command: 'npm test', cwd: '/project', reason: 'Run the tests?' },
      [labels.title.command, codex, 'npm test', labels.folder, '/project', labels.reason, 'Run the tests?', labels.scope.once, labels.stopNote], [labels.allow.once, labels.denyAndStop]],
    ['a command that may do more than usual', { command: 'make', cwd: '/project', requested: [{ access: 'network' }, { access: 'write', path: '/opt' }, { access: 'write', place: 'project_roots', path: 'dist' }, { access: 'read', place: 'root' }, { access: 'other', text: '{"camera":true}' }] },
      [labels.title.command, codex, 'make', labels.folder, '/project', labels.alsoAllows,
        [labels.network, labels.write('/opt'), labels.write(`${labels.places.project_roots}/dist`), labels.read(labels.places.root), '{"camera":true}'].join('\n'), labels.scope.once, labels.stopNote], [labels.allow.once, labels.denyAndStop]],
    ['what is typed into a terminal', { kind: 'input', command: 'python3 -i exit()', decisions: ['accept', 'decline'] },
      [labels.title.input, codex, 'python3 -i exit()', labels.inputNote, labels.scope.once], [labels.allow.once, strings.chat.deny]],
    ['a host, once or until the end of the conversation', { kind: 'network', host: 'example.com', protocol: 'https', decisions: ['accept', 'acceptForSession', 'cancel'] },
      [labels.title.network, codex, labels.host, 'https://example.com', labels.scope.once, labels.hostAgain, labels.stopNote], [labels.allow.once, labels.allowAgain, labels.denyAndStop]],
    ['files', { kind: 'file-change', changes: [{ path: 'a.ts', kind: 'add' }, { path: 'b.ts', kind: 'update', movedTo: 'c.ts' }, { path: 'd.ts', kind: 'delete' }], decisions: ['accept', 'decline', 'cancel'] },
      [labels.title['file-change'], codex, labels.files, `${labels.changes.add} a.ts\n${labels.changes.update} b.ts → c.ts\n${labels.changes.delete} d.ts`, labels.scope.once], [labels.allow.once, strings.chat.deny]],
    // This is never only once.
    ['a folder until the end of the conversation', { kind: 'file-change', grantRoot: '/other', decisions: ['accept', 'decline', 'cancel'] },
      [labels.title.folder, codex, labels.writeFolder, '/other', labels.folderScope], [labels.allow.conversation, strings.chat.deny]],
    ['permissions until the end of the turn', { kind: 'permissions', cwd: '/project', requested: [{ access: 'network' }, { access: 'deny', path: '/secret' }], decisions: ['accept', 'decline'] },
      [labels.title.permissions, codex, labels.folder, '/project', labels.access, `${labels.network}\n${labels.deny('/secret')}`, labels.scope.turn], [labels.allow.turn, strings.chat.deny]],
    ['a tool', { kind: 'tool', server: 'tickets', tool: 'Close', message: 'Close it?', arguments: [{ name: 'Ticket', value: '7' }], decisions: ['accept', 'decline', 'cancel'] },
      [labels.title.tool('Close'), codex, 'Close it?', labels.server, 'tickets', 'Ticket', '7', labels.scope.once], [labels.allow.once, strings.chat.deny]],
    ['what a server wants', { kind: 'tool', server: 'tickets', message: 'Delete all?', decisions: ['accept', 'decline', 'cancel'] },
      [labels.title.server('tickets'), codex, 'Delete all?', labels.server, 'tickets', labels.scope.once], [labels.allow.once, strings.chat.deny]],
    ['what only the computer can allow', { command: 'ls', decisions: ['decline'] },
      [labels.title.command, codex, 'ls', labels.onlyOnComputer], [strings.chat.deny]],
  ])('for %s says all that would be allowed, and how long', (_name, request, lines, buttons) => {
    const card = draw(request)
    expect(card.lines).toEqual(lines)
    expect(card.buttons).toEqual(buttons)
    expect(answerCodex).not.toHaveBeenCalled()
  })

  it('shows what only a newer PC knows as it was written, and offers no decision that is not known', () => {
    const request = readCodexApproval('item/permissions/requestApproval', {
      requested: [{ access: 'execute', path: '/bin' }, { access: 'write', place: 'cloud' }, 'all'], availableDecisions: ['accept', 'acceptForever', { rule: 1 }, 'decline'],
    })!
    expect(request.requested!.map(entry => 'text' in entry && entry.text)).toEqual(['{"access":"execute","path":"/bin"}', '{"access":"write","place":"cloud"}', '"all"'])
    const card = draw(request)
    expect(card.lines).toContain('{"access":"execute","path":"/bin"}\n{"access":"write","place":"cloud"}\n"all"')
    expect(card.buttons).toEqual([labels.allow.turn, strings.chat.deny])
    expect(readCodexApproval('item/other/requestApproval', {})).toBeUndefined()
    // CodeX always says on which computer it does something. It is only worth a line if it is another one.
    expect(['local', 'build-server'].map(environmentId => readCodexApproval('item/commandExecution/requestApproval', { command: 'ls', environmentId })!.environment)).toEqual([undefined, 'build-server'])
  })

  it.each([
    [labels.allow.once, 'accept'], [labels.allowAgain, 'acceptForSession'], [labels.denyAndStop, 'cancel'],
  ])('sends what stands on the button "%s"', (label, decision) => {
    draw({ kind: 'network', host: 'example.com', decisions: ['accept', 'acceptForSession', 'cancel'] }).tap(label)
    expect(answerCodex.mock.calls).toEqual([[SESSION, 'handle', { decision }]])
  })

  it('takes nothing else while an answer is on its way', () => {
    useCodexAnswers.setState({ sending: { handle: 'accept', other: 'cancel' } })
    const card = draw({ command: 'npm test' })
    expect([labels.allow.once, labels.denyAndStop].map(label => [card.button(label).loading, card.button(label).disabled])).toEqual([[true, true], [false, true]])
    useCodexAnswers.setState({ sending: { other: 'cancel' } })
    expect(draw({ command: 'npm test' }).button(labels.allow.once)).toMatchObject({ loading: false, disabled: false })
    // Nor before the PC has said what waits in this chat.
    for (const ready of [undefined, 'codex:thread-2']) {
      states.ready = ready
      expect(draw({ command: 'npm test' }).button(labels.allow.once)).toMatchObject({ loading: false, disabled: true })
    }
  })

  it.each<[string, Partial<CodexApprovalRequest>, Partial<ApprovalActivity>, string[]]>([
    ['once', { command: 'npm test' }, { outcome: 'allowed-once', decision: 'accept' }, [labels.allowed.once, 'npm test']],
    ['for the turn', { kind: 'permissions', reason: 'Build' }, { outcome: 'allowed-once', decision: 'accept' }, [labels.allowed.turn, 'Build']],
    ['for the conversation', { kind: 'network', host: 'example.com' }, { outcome: 'allowed-once', decision: 'acceptForSession' }, [labels.allowed.conversation, 'example.com']],
    ['for a folder', { kind: 'file-change', grantRoot: '/other' }, { outcome: 'allowed-once', decision: 'accept' }, [labels.allowed.conversation, '/other']],
    ['not at all', { kind: 'file-change', changes: [{ path: 'a.ts' }, { path: 'b.ts' }] }, { outcome: 'rejected', decision: 'decline' }, [strings.chat.denied, 'a.ts, b.ts']],
    ['not at all, and CodeX has stopped', { command: 'rm file' }, { outcome: 'rejected', decision: 'cancel' }, [labels.deniedAndStopped, 'rm file']],
    ['somewhere else, or never', { command: 'rm file' }, { outcome: 'unavailable' }, [labels.over, 'rm file']],
  ])('that was allowed %s says so, and has no buttons', (_name, request, item, lines) => {
    const card = draw(request, item)
    expect(card.lines).toEqual(lines)
    expect([...card.buttons, ...card.links]).toEqual([])
  })

  it('shows what changes in the files when the user wants to see it', () => {
    const request = { kind: 'file-change' as const, changes: [{ path: 'a.ts', kind: 'update' as const, diff: '-old\n+new' }, { path: 'b.bin' }] }
    const [link] = draw(request).links
    expect(draw(request).lines.join()).not.toContain('-old')
    link!.onPress()
    const card = draw(request)
    expect(card.lines).toContain(`${labels.changes.update} a.ts\n-old\n+new`)
    expect(card.lines).toContain(labels.hideChanges)
  })
})

describe('questions', () => {
  const where = { id: 'where', header: 'Target', question: 'Where to?', options: [{ label: 'Staging', description: 'A copy' }, { label: 'Production' }], custom: true as const }
  const token = { id: 'token', question: 'Which token?', options: [], custom: true as const, secret: true as const }
  const labelled = { id: 'labels', question: 'Labels', options: [{ label: 'bug' }, { label: 'docs' }], multiple: true as const, optional: true as const }
  const draw = (asked: Partial<CodexAskedQuestions>, outcome?: QuestionActivity['outcome']) => screen(CodexQuestionCard({
    item: { kind: 'question', id: 'row', sessionId: SESSION, createdAt: 1, questions: [], outcome }, asked: { questions: [where], ...asked },
  }))

  it('keeps unsent non-secret text in the same thread after the sheet unmounts, without reviving the request', () => {
    const questions = [where, token]
    const modal = draw({ questions, requestHandle: 'handle' })
    modal.inputs[0]!.onChangeText('Unsent notes')
    modal.inputs[1]!.onChangeText('Hidden')
    states.all = []
    const settled = draw({ questions, answers: [] }, 'cancelled')
    expect(settled.lines).toContain('Unsent notes')
    expect(settled.lines).not.toContain('Hidden')
    expect(draw({ questions: [where, { ...token, secret: undefined }], answers: [] }, 'cancelled').lines).not.toContain('Hidden')
    expect([...settled.buttons, ...settled.inputs]).toEqual([])
    for (const [sessionId, id] of [[SESSION, 'other'], ['codex:thread-2', 'row']] as const) {
      states.all = []
      const other = screen(CodexQuestionCard({
        item: { kind: 'question', id, sessionId, createdAt: 1, questions: [], outcome: 'cancelled' }, asked: { questions, answers: [] },
      }))
      expect(other.lines).not.toContain('Unsent notes')
    }
    states.all = []
    states.device = 'second-pc'
    expect(draw({ questions, answers: [] }, 'cancelled').lines).not.toContain('Unsent notes')
    states.device = 'first-pc'
    expect(draw({ questions, requestHandle: 'new' }).inputs[0]!.value).toBe('')
  })

  it('keeps the question draft but disables both questions and approvals during a reconnect', () => {
    const asked = { requestHandle: 'ask-new', questions: [where], blocking: true as const }
    const item = { kind: 'question' as const, sessionId: SESSION, id: 'q', createdAt: 0, questions: [] }
    const show = (paused: boolean) => screen(CodexQuestionCard({ item, asked, paused }))
    show(false).inputs[0]!.onChangeText('Recover me')
    const waiting = show(true)
    const submit = strings.chat.submitAnswer
    expect(waiting.inputs[0]!.value).toBe('Recover me')
    expect(waiting.button(submit).disabled).toBe(true)
    expect(waiting.button(labels.skip).disabled).toBe(true)
    waiting.tap(submit)
    const decision = screen(CodexApprovalCard({
      item: { kind: 'approval', id: 'a', approvalId: 'approval', sessionId: SESSION, toolName: 'test', createdAt: 1 },
      request: { kind: 'command', decisions: ['accept', 'cancel'], command: 'npm test' },
      paused: true,
    }))
    expect(decision.buttons).toHaveLength(2)
    for (const label of decision.buttons) {
      expect(decision.button(label).disabled).toBe(true)
      decision.tap(label)
    }
    expect(answerCodex).not.toHaveBeenCalled()
    const resumed = show(false)
    expect(resumed.inputs[0]!.value).toBe('Recover me')
    expect(resumed.button(submit).disabled).toBe(false)
  })

  it('allows uninterrupted masked typing during the tap guard but stops on disconnect', () => {
    const asked = { requestHandle: 'ask-masked', questions: [token], blocking: true as const }
    const item = { kind: 'question' as const, sessionId: SESSION, id: 'masked', createdAt: 0, questions: [] }
    const show = (paused: boolean) => screen(CodexQuestionCard({ item, asked, paused }))
    for (let n = 1; n <= 11; n++) {
      const card = show(n > 3 && n < 10)
      expect(card.inputs[0]).toMatchObject({ secureTextEntry: true, editable: true })
      card.inputs[0]!.onChangeText('x'.repeat(n))
      if (n > 3 && n < 10) expect(card.button(strings.chat.submitAnswer).disabled).toBe(true)
    }
    expect(show(false).inputs[0]!.value).toBe('x'.repeat(11))
    states.ready = undefined
    expect(show(true).inputs[0]!.editable).toBe(false)
    expect(answerCodex).not.toHaveBeenCalled()
  })

  it('that CodeX waits for are filled in and sent together, or skipped', () => {
    const asked = { questions: [where, token, labelled], blocking: true as const, requestHandle: 'handle' }
    let card = draw(asked)
    expect(card.lines).toEqual([labels.question, labels.waits, 'Target', 'Where to?', 'Staging', 'A copy', 'Production', 'Which token?', labels.secret, 'Labels', `${labels.several} · ${labels.optional}`, 'bug', 'docs'])
    expect(card.options.map(({ accessibilityRole }) => accessibilityRole)).toEqual(['radio', 'radio', 'checkbox', 'checkbox'])
    expect(card.inputs.map(({ secureTextEntry = false, placeholder }) => [secureTextEntry, placeholder])).toEqual([[false, labels.orOwnAnswer], [true, labels.ownAnswer]])
    card.options[1]!.onPress()
    card.tap(strings.chat.submitAnswer)
    expect(answerCodex).not.toHaveBeenCalled()
    card.inputs[1]!.onChangeText('open sesame')
    card.options[3]!.onPress()
    card = draw(asked)
    expect(card.options.map(({ accessibilityState }) => accessibilityState.checked)).toEqual([false, true, false, true])
    card.tap(strings.chat.submitAnswer)
    expect(answerCodex.mock.calls).toEqual([[SESSION, 'handle', { answers: [{ id: 'where', selected: ['Production'] }, { id: 'token', selected: [], custom: 'open sesame' }, { id: 'labels', selected: ['docs'] }] }]])
    card.tap(labels.skip)
    expect(answerCodex.mock.calls[1]).toEqual([SESSION, 'handle', { decision: 'decline' }])
  })

  it('that CodeX does not insist on say how long it still waits, and what was not sent in time', () => {
    vi.useFakeTimers()
    const asked = { questions: [where, token], blocking: true as const, requestHandle: 'handle', endsAt: Date.now() + 61_500 }
    let card = draw(asked)
    expect(card.lines[1]).toBe(labels.waitsFor('1:02'))
    states.effects.at(-1)!()
    card.inputs[0]!.onChangeText('Neither ')
    card.inputs[1]!.onChangeText('open sesame')
    vi.advanceTimersByTime(3_000)
    expect(draw(asked).lines[1]).toBe(labels.waitsFor('0:59'))
    vi.advanceTimersByTime(90_000)
    expect(draw(asked).lines[1]).toBe(labels.waitsFor('0:00'))
    card = draw({ questions: [where, token], blocking: true, answers: [] }, 'cancelled')
    expect(card.lines).toEqual([labels.question, labels.unanswered, 'Target', 'Where to?', 'Staging', 'A copy', 'Production', labels.unsent, 'Neither', 'Which token?'])
    expect([...card.buttons, ...card.inputs]).toEqual([])
  })

  it('that CodeX does not wait for can be answered one by one, and not be skipped', () => {
    const other = { ...where, id: 'other', header: undefined, question: 'And then?' }
    const card = draw({ questions: [where, other], requestHandle: 'handle', answers: [{ id: 'where', text: 'Staging' }] })
    expect(card.lines.slice(0, 2)).toEqual([labels.question, labels.goesOn])
    expect(card.buttons).toEqual([strings.chat.submitAnswer])
    expect(card.options.map(({ accessibilityState }) => [accessibilityState.checked, accessibilityState.disabled])).toEqual([[true, true], [false, true], [false, false], [false, false]])
    expect(card.inputs).toHaveLength(1)
    card.options[3]!.onPress()
    draw({ questions: [where, other], requestHandle: 'handle', answers: [{ id: 'where', text: 'Staging' }] }).tap(strings.chat.submitAnswer)
    expect(answerCodex.mock.calls).toEqual([[SESSION, 'handle', { answers: [{ id: 'other', selected: ['Production'] }] }]])
  })

  it('that CodeX does not wait for say before they are answered that this begins a new turn', () => {
    const asked = { questions: [where], requestHandle: 'handle', startsTurn: true as const }
    let card = draw(asked)
    expect(card.lines.slice(0, 2)).toEqual([labels.question, labels.startsTurn])
    expect(card.buttons).toEqual([labels.answerAndStart])
    card.inputs[0]!.onChangeText('Nowhere')
    card = draw(asked)
    card.tap(labels.answerAndStart)
    expect(answerCodex.mock.calls).toEqual([[SESSION, 'handle', { answers: [{ id: 'where', selected: [], custom: 'Nowhere' }], newTurn: true }]])
    // CodeX was stopped instead. What was written is still there to be copied.
    card = draw({ questions: [where] }, 'unavailable')
    expect(card.lines).toEqual([labels.question, labels.readOnly, 'Target', 'Where to?', 'Staging', 'A copy', 'Production', labels.unsent, 'Nowhere'])
    expect([...card.buttons, ...card.inputs]).toEqual([])
  })

  it('can be filled in, but not sent, before the PC has said what waits in this chat', () => {
    states.ready = undefined
    const asked = { requestHandle: 'handle', blocking: true as const }
    draw(asked).options[0]!.onPress()
    const card = draw(asked)
    expect(card.options.map(({ accessibilityState, disabled }) => [accessibilityState.checked, disabled])).toEqual([[true, false], [false, false]])
    expect([strings.chat.submitAnswer, labels.skip].map(label => card.button(label).disabled)).toEqual([true, true])
  })

  it('take nothing else while the answers are on their way', () => {
    useCodexAnswers.setState({ drafts: { handle: [{ id: 'where', selected: ['Staging'] }] }, sending: { handle: 'answers' } })
    const card = draw({ requestHandle: 'handle', blocking: true })
    expect([strings.chat.submitAnswer, labels.skip].map(label => [card.button(label).loading, card.button(label).disabled])).toEqual([[true, true], [false, true]])
    expect([...card.options.map(({ disabled }) => disabled), card.inputs[0]!.editable]).toEqual([true, true, false])
  })

  it.each<[string, Partial<CodexAskedQuestions>, QuestionActivity['outcome'], string, boolean[], string[]]>([
    ['the choice', { answers: [{ id: 'where', text: 'Production' }] }, 'answered', strings.chat.answered, [false, true], []],
    ['own words', { answers: [{ id: 'where', text: 'Both\nof them' }] }, 'answered', strings.chat.answered, [false, false], [labels.answer, 'Both\nof them']],
    ['several choices and own words', { questions: [labelled], answers: [{ id: 'labels', text: 'bug\ndocs\nand more' }] }, 'answered', strings.chat.answered, [true, true], [labels.answer, 'and more']],
    ['that there was a secret, but not which', { questions: [token], answers: [{ id: 'token' }] }, 'answered', strings.chat.answered, [], [labels.answer, labels.secretGiven]],
    ['that CodeX went on without an answer', { answers: [] }, 'cancelled', labels.unanswered, [false, false], []],
    ['only the question, if nothing else is known', {}, 'unavailable', labels.readOnly, [false, false], []],
  ])('that are over show %s, and cannot be answered', (_name, asked, outcome, state, chosen, words) => {
    const card = draw(asked, outcome)
    expect(card.lines[1]).toBe(state)
    expect(card.options.map(({ accessibilityState }) => accessibilityState.checked)).toEqual(chosen)
    expect(card.options.every(({ disabled }) => disabled)).toBe(true)
    expect(card.lines.slice(card.lines.length - words.length)).toEqual(words)
    expect([...card.buttons, ...card.inputs]).toEqual([])
  })

  it('of a server say who asks, and why', () => {
    expect(draw({ server: 'tickets', message: 'A new ticket', requestHandle: 'handle', blocking: true }).lines.slice(0, 3)).toEqual([labels.form('tickets'), labels.waits, 'A new ticket'])
  })

  it('are over when the PC says so. The clock of this phone only counts without a connection, also for what is secret', () => {
    vi.useFakeTimers()
    const row = (endsAt?: number) => ({ kind: 'question', sessionId: SESSION, asked: { questions: [token], blocking: true, requestHandle: 'handle', endsAt } })
    const app = createStore(() => ({ selectedSession: { sessionId: SESSION }, codexReadySessionId: SESSION as string | undefined, messages: { [SESSION]: [row(Date.now() - 60_000)] } }))
    forgetSecretsInTime(app as never)
    const kept = () => useCodexAnswers.getState().drafts.handle!.length === 1
    writeAnswer('handle', token, 'open sesame')
    vi.advanceTimersByTime(5 * 60_000)
    expect(kept()).toBe(true)
    app.setState({ codexReadySessionId: undefined })
    expect(kept()).toBe(false)
    app.setState({ messages: { [SESSION]: [row(Date.now() + 60_000)] } })
    writeAnswer('handle', token, 'open sesame')
    vi.advanceTimersByTime(59_999)
    expect(kept()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(kept()).toBe(false)
    // Without an end it stays as long as the chat is open.
    app.setState({ messages: { [SESSION]: [row()] } })
    writeAnswer('handle', token, 'open sesame')
    vi.advanceTimersByTime(24 * 60 * 60_000)
    expect(kept()).toBe(true)
    app.setState({ messages: { [SESSION]: [] } })
    expect(kept()).toBe(false)
  })
})
