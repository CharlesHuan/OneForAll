import type { CodexQuestionAnswer } from '@dsh-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { strings } from '../src/locales/i18n'
import type { CodexAnswer } from '../src/state/codex-answers'
import type { ApprovalActivity, QuestionActivity } from '../src/types'
import { text } from './helpers/codex-pc.mjs'
import { app, SESSION, settle, setUp, startApp, useTestPc, type Phone } from './helpers/codex-phone'

// What CodeX asks, on its whole way: from the real Host to the rows of the real app, and the answers back to CodeX.
vi.setConfig({ testTimeout: 60_000 })
useTestPc({ others: ['thread-2'] })

const COMMAND = 'item/commandExecution/requestApproval'
const FILE_CHANGE = 'item/fileChange/requestApproval'
const PERMISSIONS = 'item/permissions/requestApproval'
const QUESTION = 'item/tool/requestUserInput'
const FORM = 'mcpServer/elicitation/request'
const MINUTE = 60_000

const LEAVES = [{ title: 'Which name?', options: ['Atlas', 'Orion'] }, { title: 'Which colour?', options: ['Red', 'Blue'] }, { title: 'Anything else?', options: null }]
const TARGET = { id: 'where', header: 'Target', question: 'Where to?', isOther: true, isSecret: false, options: [{ label: 'Staging', description: 'A copy' }, { label: 'Production', description: 'The real one' }] }
const TOKEN = { id: 'token', header: 'Token', question: 'Which token?', isOther: true, isSecret: true, options: null }
const PERMISSION = { cwd: '/project', reason: null, permissions: { network: null, fileSystem: { read: null, write: ['/srv'] } } }
const askCommand = (command = 'npm test', more = {}) => app.pc.codex.request(COMMAND, { command, cwd: '/project', availableDecisions: ['accept', 'cancel'], ...more })
const askQuestions = (...questions: object[]) => app.pc.codex.request(QUESTION, { questions, isBlocking: true, autoResolutionMs: null })

const approvals = (phone: Phone) => phone.rows().filter((row): row is ApprovalActivity => row.kind === 'approval')
const questions = (phone: Phone) => phone.rows().filter((row): row is QuestionActivity => row.kind === 'question')
/** Everything on this phone that takes an answer. */
const open = (phone: Phone) => Object.values(phone.get().messages).flat().flatMap(row => row.kind === 'approval' && row.outcome === undefined ? [row.approvalId]
  : row.kind === 'question' && row.asked?.requestHandle !== undefined ? [row.asked.requestHandle] : [])
/** What the phones have sent to answer something. */
const sent = () => {
  const answers: unknown[] = []
  const { before } = app.pc
  app.pc.before = async (method, params) => { if (method === 'codex.app.respond') answers.push(params); return before?.(method, params) }
  return answers
}

/** A chat in which CodeX works for this phone. */
async function working(): Promise<Phone> {
  const phone = await startApp()
  await phone.show()
  await phone.send('Deploy the site')
  return phone
}
async function answer(phone: Phone, handle: string, given: CodexAnswer, sessionId = SESSION): Promise<string | undefined> {
  const answered = phone.get().answerCodex(sessionId, handle, given)
  await settle(phone)
  await answered
  return phone.get().error
}
/** The user fills in a card: a label to choose it, or words of their own. Returns what can be sent. */
async function fillIn({ asked }: QuestionActivity, given: Record<string, { choose?: string[]; write?: string }>): Promise<CodexQuestionAnswer[] | undefined> {
  const { answersOf, chooseOption, useCodexAnswers, writeAnswer } = await import('../src/state/codex-answers')
  const handle = asked!.requestHandle!
  for (const question of asked!.questions) {
    for (const label of given[question.id]?.choose ?? []) chooseOption(handle, question, label)
    const { write } = given[question.id] ?? {}
    if (write !== undefined) writeAnswer(handle, question, write)
  }
  return answersOf(asked!, useCodexAnswers.getState().drafts[handle])
}
const drafts = async () => (await import('../src/state/codex-answers')).useCodexAnswers.getState()

describe('questions that CodeX waits for', () => {
  it('are sent as the user has filled them in, and a secret is kept nowhere', async () => {
    const phone = await working()
    const request = askQuestions(TARGET, TOKEN)
    await settle(phone)
    const [card] = questions(phone)
    expect(card).toMatchObject({ outcome: undefined, asked: { blocking: true, questions: [
      { id: 'where', header: 'Target', question: 'Where to?', options: TARGET.options, custom: true }, { id: 'token', options: [], custom: true, secret: true },
    ] } })
    expect(phone.get().selectedSession?.running).toBe(true)
    // CodeX needs both. The last choice counts.
    expect(await fillIn(card!, { where: { choose: ['Staging', 'Production'] } })).toBeUndefined()
    const ready = await fillIn(card!, { token: { write: 'open sesame' } })
    expect(ready).toEqual([{ id: 'where', selected: ['Production'] }, { id: 'token', selected: [], custom: 'open sesame' }])
    expect(await answer(phone, card!.asked!.requestHandle!, { answers: ready! })).toBeUndefined()
    expect(request.answers).toEqual([{ answers: { where: { answers: ['Production'] }, token: { answers: ['user_note: open sesame'] } } }])
    expect(questions(phone)).toMatchObject([{ id: card!.id, outcome: 'answered', asked: { answers: [{ id: 'where', text: 'Production' }, { id: 'token' }] } }])
    const { useBrowseMemory } = await import('../src/services/browse-memory')
    expect(JSON.stringify([phone.get().messages, await drafts(), useBrowseMemory.getState()])).not.toContain('open sesame')
  })

  it('can be skipped, and are never answered for the user', async () => {
    const phone = await working()
    const [skipped, left] = [askQuestions(TARGET), askQuestions(TARGET)]
    await settle(phone)
    await answer(phone, open(phone)[0]!, { decision: 'decline' })
    expect(skipped.answers).toEqual([{ answers: {} }])
    expect(questions(phone).map(({ outcome }) => outcome)).toEqual(['cancelled', undefined])
    await vi.advanceTimersByTimeAsync(20 * MINUTE)
    await settle(phone)
    expect(left.answers).toEqual([])
    expect(open(phone)).toHaveLength(1)
  })

  it('of a server can have several answers, and some can stay open', async () => {
    const phone = await working()
    const request = app.pc.codex.request(FORM, { itemId: undefined, serverName: 'tickets', mode: 'form', message: 'A new ticket', _meta: null, requestedSchema: {
      type: 'object', required: ['title', 'labels'], properties: {
        title: { type: 'string', title: 'Title' }, note: { type: 'string', title: 'Note' },
        labels: { type: 'array', title: 'Labels', items: { type: 'string', enum: ['bug', 'docs', 'web'] } },
      },
    } })
    await settle(phone)
    const [card] = questions(phone)
    expect(card!.asked).toMatchObject({ server: 'tickets', message: 'A new ticket', questions: [{ id: 'title' }, { id: 'note', optional: true }, { id: 'labels', multiple: true }] })
    expect(await fillIn(card!, { title: { write: ' ' }, labels: { choose: ['web', 'docs', 'bug', 'docs'] } })).toBeUndefined()
    const ready = await fillIn(card!, { title: { write: 'Broken link' } })
    // In the order in which they were offered.
    expect(ready).toEqual([{ id: 'title', selected: [], custom: 'Broken link' }, { id: 'labels', selected: ['bug', 'web'] }])
    await answer(phone, card!.asked!.requestHandle!, { answers: ready! })
    expect(request.answers).toEqual([{ action: 'accept', content: { title: 'Broken link', labels: ['bug', 'web'] }, _meta: null }])
  })

  it('are filled in on their own card', async () => {
    const phone = await working()
    askQuestions(TARGET, TOKEN)
    await settle(phone)
    askQuestions(TARGET, TOKEN)
    await settle(phone)
    const [first, second] = questions(phone)
    expect(await fillIn(first!, { where: { choose: ['Staging'] } })).toBeUndefined()
    expect(await fillIn(second!, { token: { write: 'one' } })).toBeUndefined()
    expect(await fillIn(first!, { token: { write: 'two' } })).toEqual([{ id: 'where', selected: ['Staging'] }, { id: 'token', selected: [], custom: 'two' }])
  })

  it('have either a choice or own words', async () => {
    const phone = await working()
    askQuestions(TARGET)
    await settle(phone)
    const [card] = questions(phone)
    expect(await fillIn(card!, { where: { choose: ['Staging'], write: 'Both' } })).toEqual([{ id: 'where', selected: [], custom: 'Both' }])
    expect(await fillIn(card!, { where: { choose: ['Staging'] } })).toEqual([{ id: 'where', selected: ['Staging'] }])
    // Chosen again, it is not chosen any more.
    expect(await fillIn(card!, { where: { choose: ['Staging'] } })).toBeUndefined()
  })
})

describe('questions that CodeX does not wait for', () => {
  /** The last message that CodeX has got from the phone. */
  const received = () => {
    const { method, params } = app.pc.codex.calls.filter(call => call.method === 'turn/start' || call.method === 'turn/steer').at(-1)!
    const [, json] = /^<send_user_message_question_reply>\n(.*)\n<\/send_user_message_question_reply>$/su.exec((params.input as Array<{ text: string }>)[0]!.text) ?? []
    return { method, replies: json === undefined ? undefined : JSON.parse(json) as unknown }
  }

  it('are answered one by one, in the running turn and after it, and hold up nothing', async () => {
    const phone = await working()
    const id = app.pc.codex.ask(LEAVES)
    app.pc.codex.say('I go on meanwhile')
    await settle(phone)
    const [card] = questions(phone)
    expect(card).toMatchObject({ outcome: undefined, asked: { questions: LEAVES.map(({ title, options }) => ({ question: title, options: (options ?? []).map(label => ({ label })), custom: true })) } })
    expect(card!.asked!.blocking).toBeUndefined()
    expect(phone.seen()).toEqual(['Deploy the site', '[question]', 'I go on meanwhile'])
    const [first, second, third] = card!.asked!.questions.map(question => question.id) as [string, string, string]
    expect(await fillIn(card!, {})).toBeUndefined()
    const handle = card!.asked!.requestHandle!
    await answer(phone, handle, { answers: (await fillIn(card!, { [second]: { choose: ['Blue'] } }))! })
    const reply = (index: number, answered: string) => ({ answer: answered, question: LEAVES[index]!.title, questionItemId: JSON.stringify(['request_user_input_async', id, index]) })
    expect(received()).toEqual({ method: 'turn/steer', replies: [reply(1, 'Blue')] })
    expect(questions(phone)).toMatchObject([{ outcome: undefined, asked: { requestHandle: handle, answers: [{ id: second, text: 'Blue' }] } }])

    app.pc.codex.finish()
    await settle(phone)
    // The turn is over, and the chat is not busy with the question. The card says that an answer begins a new turn.
    expect(phone.get().selectedSession?.running).toBe(false)
    expect(open(phone)).toEqual([handle])
    expect([card!.asked!.startsTurn, questions(phone)[0]!.asked!.startsTurn]).toEqual([undefined, true])
    // What was answered already is not sent again.
    const rest = await fillIn(questions(phone)[0]!, { [first]: { write: 'Vega' }, [third]: { write: 'No' } })
    expect(rest).toEqual([{ id: first, selected: [], custom: 'Vega' }, { id: third, selected: [], custom: 'No' }])
    await answer(phone, handle, { answers: rest!, newTurn: true })
    expect(received()).toEqual({ method: 'turn/start', replies: [reply(0, 'Vega'), reply(2, 'No')] })
    expect(open(phone)).toEqual([])
    expect(questions(phone)).toMatchObject([{ outcome: 'answered', asked: { answers: [{ id: first, text: 'Vega' }, { id: second, text: 'Blue' }, { id: third, text: 'No' }] } }])
    // To CodeX the answers are messages of the user, and so they stand in the chat.
    expect(phone.seen()).toEqual(['Deploy the site', '[question: answered]', 'I go on meanwhile',
      'Which colour?\nBlue', 'Which name?\nVega\n\nAnything else?\nNo'])
  })

  it.each(['interrupted', 'failed'])('are over when their turn was %s: nothing is sent, and no turn begins', async status => {
    const phone = await working()
    app.pc.codex.ask(LEAVES)
    await settle(phone)
    const [card] = questions(phone)
    const handle = card!.asked!.requestHandle!
    await fillIn(card!, { 0: { choose: ['Atlas'] } })
    app.pc.codex.finish(status)
    await settle(phone)
    expect(open(phone)).toEqual([])
    expect(questions(phone)).toMatchObject([{ outcome: 'unavailable', asked: { questions: LEAVES.map(({ title }) => ({ question: title })) } }])
    const messages = sent()
    expect(await answer(phone, handle, { answers: [{ id: '0', selected: ['Atlas'] }] })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect(messages).toEqual([])
    // Nor for a phone that has not heard of it yet.
    const { CodexRemoteClient } = await import('@dsh-remote/client-core')
    const late = new CodexRemoteClient(await app.pc.dial('tablet'), true)
    for (const more of [{}, { newTurn: true as const }]) {
      await expect(late.answer({ requestHandle: handle, threadId: 'thread-1', answers: [{ id: '0', selected: ['Atlas'] }], ...more })).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    }
    expect(app.pc.codex.turns).toHaveLength(1)
  })

  it('begin no turn if theirs ends while the answer is on its way: the user is asked to decide again', async () => {
    const phone = await working()
    app.pc.codex.ask([LEAVES[0]!])
    await settle(phone)
    const [card] = questions(phone)
    const handle = card!.asked!.requestHandle!
    const ready = (await fillIn(card!, { 0: { write: 'Vega' } }))!
    const messages = sent()
    const { before } = app.pc
    app.pc.before = async (method, params) => { if (method === 'codex.app.respond' && app.pc.codex.last().status === 'inProgress') app.pc.codex.finish(); return before?.(method, params) }
    expect(await answer(phone, handle, { answers: ready })).toBe(strings.errors.CODEX_TURN_ENDED)
    expect(app.pc.codex.turns).toHaveLength(1)
    // The card says now what would happen, and what the user has written is still there.
    expect(questions(phone)).toMatchObject([{ outcome: undefined, asked: { requestHandle: handle, startsTurn: true } }])
    expect((await drafts()).drafts[handle]).toEqual(ready)
    // The button of before says nothing of a new turn, so it does not get as far as the PC any more.
    expect(await answer(phone, handle, { answers: ready })).toBe(strings.errors.CODEX_TURN_ENDED)
    expect(messages).toHaveLength(1)
    expect(await answer(phone, handle, { answers: ready, newTurn: true })).toBeUndefined()
    expect(messages).toEqual([{ requestHandle: handle, threadId: 'thread-1', answers: ready }, { requestHandle: handle, threadId: 'thread-1', answers: ready, newTurn: true }])
    expect(received()).toMatchObject({ method: 'turn/start', replies: [{ answer: 'Vega' }] })
    expect(app.pc.codex.turns).toHaveLength(2)
  })

  it('leave the message that has begun the turn in its place, also as long as CodeX has not reported it', async () => {
    const phone = await startApp()
    await phone.show()
    const server = app.pc.codex
    const { steer } = server
    // Only the notification of this message gets lost.
    server.steer = input => { server.silent = true; steer(input); server.silent = false }
    await phone.send('Original')
    server.steer = steer
    server.tool({ type: 'agentMessage', id: 'call_step1', delivery: 'async', text: 'Select', questions: [{ title: 'Select', options: ['Excel', 'PDF'] }] })
    await settle(phone)
    const prompts = () => phone.rows().flatMap(row => row.kind === 'message' && row.role === 'user' ? [row] : [])
    const [original] = prompts()
    expect(await answer(phone, open(phone)[0]!, { answers: [{ id: '0', selected: ['Excel'] }] })).toBeUndefined()
    expect(phone.seen()).toEqual(['Original', '[question: answered]', 'Select\nExcel'])
    expect(prompts()).toMatchObject([{ id: original!.id, codexTurnOpener: true, requestRpcId: original!.requestRpcId }, { codexTurnOpener: false }])
    expect(prompts()[1]!.requestRpcId).toBeUndefined()
    // Each of them is there once when CodeX has said everything, and after the chat was opened again.
    server.finish()
    await settle(phone)
    for (const _reading of [1, 2]) {
      expect(phone.seen().sort()).toEqual(['Original', 'Select\nExcel', '[question: answered]'])
      expect(prompts().find(({ text }) => text === 'Original')!.requestRpcId).toBe(original!.requestRpcId)
      await phone.show()
    }
  })

  it('and what the user has added to the turn that an answer has begun keeps its files, also when the program on the PC has started again', async () => {
    const phone = await working()
    app.pc.codex.ask([LEAVES[0]!])
    app.pc.codex.finish()
    await settle(phone)
    await answer(phone, open(phone)[0]!, { answers: [{ id: '0', selected: ['Orion'] }], newTurn: true })
    const file = { name: 'plan.txt', path: '/project/plan.txt' }
    const adding = phone.get().sendMessage('More', [], undefined, [file as never])
    await settle(phone)
    await adding
    const added = () => phone.rows().filter(row => row.kind === 'message' && row.text.startsWith('More'))
    const before = added()
    expect(before).toMatchObject([{ files: [file], codexTurnOpener: false }])
    app.pc.codex.finish()
    await settle(phone)
    await app.pc.restart()
    await phone.show()
    expect(added()).toMatchObject([{ files: [file], codexTurnOpener: false }])
    expect(phone.seen().slice(0, 3)).toEqual(['Deploy the site', '[question: answered]', 'Which name?\nOrion'])
  })

  it('stay with their options when the chat is opened later, on this phone and on a second one', async () => {
    let phone = await working()
    await phone.open('thread-2')
    app.pc.codex.ask(LEAVES)
    app.pc.codex.say('I go on meanwhile')
    await settle(phone)
    await phone.show()
    const [handle] = open(phone)
    expect(questions(phone)).toHaveLength(1)
    phone = await phone.startAgain()
    await phone.show()
    expect(open(phone)).toEqual([handle])
    expect(await answer(phone, handle!, { answers: [{ id: '0', selected: ['Orion'] }] })).toBeUndefined()
    expect(received()).toMatchObject({ replies: [{ answer: 'Orion', question: 'Which name?' }] })
  })
})

describe('confirmations', () => {
  const FILE = { type: 'fileChange', status: 'inProgress', changes: [{ path: '/project/a.ts', kind: { type: 'update', move_path: '/project/b.ts' }, diff: '-old\n+new' }] }
  it.each([
    ['a command', COMMAND, { command: 'npm test', cwd: '/project/web', reason: 'Run the tests?', availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm'] } }, 'cancel'] },
      { kind: 'command', command: 'npm test', cwd: '/project/web', reason: 'Run the tests?', decisions: ['accept', 'cancel'] }, 'once', { decision: 'accept' }],
    ['a command with more permissions', COMMAND, { command: 'make', cwd: '/project', availableDecisions: ['accept', 'cancel'], additionalPermissions: { network: { enabled: true }, fileSystem: { read: null, write: ['/opt/tools'] } } },
      { kind: 'command', command: 'make', cwd: '/project', decisions: ['accept', 'cancel'], requested: [{ access: 'network' }, { access: 'write', path: '/opt/tools' }] }, 'once', { decision: 'accept' }],
    ['what is typed into a terminal', COMMAND, { kind: 'writeStdin', command: 'python3 -i import os', cwd: '/project', availableDecisions: ['accept', 'cancel'] },
      { kind: 'input', command: 'python3 -i import os', cwd: '/project', decisions: ['accept', 'cancel'] }, 'once', { decision: 'accept' }],
    ['a host', COMMAND, { command: null, cwd: null, networkApprovalContext: { host: 'example.com', protocol: 'https' }, availableDecisions: ['accept', 'acceptForSession', 'cancel'] },
      { kind: 'network', host: 'example.com', protocol: 'https', decisions: ['accept', 'acceptForSession', 'cancel'] }, 'once', { decision: 'accept' }],
    ['files', FILE_CHANGE, { reason: null, grantRoot: null },
      { kind: 'file-change', changes: [{ path: '/project/a.ts', kind: 'update', movedTo: '/project/b.ts', diff: '-old\n+new' }], decisions: ['accept', 'decline', 'cancel'] }, 'once', { decision: 'accept' }],
    ['a folder', FILE_CHANGE, { reason: 'Write there?', grantRoot: '/other', itemId: 'unknown' },
      { kind: 'file-change', grantRoot: '/other', reason: 'Write there?', decisions: ['accept', 'decline', 'cancel'] }, 'conversation', { decision: 'accept' }],
    ['permissions', PERMISSIONS, PERMISSION,
      { kind: 'permissions', cwd: '/project', requested: [{ access: 'write', path: '/srv' }], decisions: ['accept', 'decline'] }, 'turn', { permissions: { fileSystem: { read: null, write: ['/srv'] } }, scope: 'turn' }],
    ['a tool', FORM, { itemId: undefined, serverName: 'tickets', mode: 'form', message: 'Close it?', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'close', tool_params: { id: 7 } } },
      { kind: 'tool', server: 'tickets', tool: 'close', message: 'Close it?', arguments: [{ name: 'id', value: '7' }], decisions: ['accept', 'decline', 'cancel'] }, 'once', { action: 'accept', content: null, _meta: null }],
  ])('%s: the card has everything that would be allowed, and how long, and nothing happens before the user decides', async (_name, method, params, shown, scope, result) => {
    const { codexApprovalScope } = await import('@dsh-remote/client-core')
    const phone = await working()
    app.pc.codex.tool(FILE)
    const request = app.pc.codex.request(method, { itemId: app.pc.codex.last().items.at(-1)!.live.id, ...params })
    await settle(phone)
    const [card] = approvals(phone)
    expect(card!.codex).toEqual(shown)
    expect(codexApprovalScope(card!.codex!, 'accept')).toBe(scope)
    expect(codexApprovalScope(card!.codex!, 'acceptForSession')).toBe('conversation')
    expect(request.answers).toEqual([])
    expect(await answer(phone, card!.approvalId, { decision: 'accept' })).toBeUndefined()
    expect(request.answers).toEqual([result])
    expect(approvals(phone)).toMatchObject([{ outcome: 'allowed-once', decision: 'accept' }])
  })

  it('that are refused or allowed until the end of the conversation say so afterwards', async () => {
    const phone = await working()
    const [host, command] = [askCommand('curl', { networkApprovalContext: { host: 'example.com', protocol: 'https' }, availableDecisions: ['accept', 'acceptForSession', 'cancel'] }), askCommand('rm file')]
    await settle(phone)
    const [first, second] = open(phone)
    await answer(phone, first!, { decision: 'acceptForSession' })
    await answer(phone, second!, { decision: 'cancel' })
    expect([host.answers, command.answers]).toEqual([[{ decision: 'acceptForSession' }], [{ decision: 'cancel' }]])
    app.pc.codex.finish('interrupted')
    await settle(phone)
    expect(approvals(phone).map(({ outcome, decision }) => [outcome, decision])).toEqual([['allowed-once', 'acceptForSession'], ['rejected', 'cancel']])
  })

  it('only take what CodeX has offered', async () => {
    const phone = await working()
    const request = askCommand('rm file')
    await settle(phone)
    const [handle] = open(phone)
    expect(await answer(phone, handle!, { decision: 'acceptForSession' })).toBe(strings.errors.CODEX_INVALID_ANSWER)
    expect(request.answers).toEqual([])
    expect(open(phone)).toEqual([handle])
    expect(await answer(phone, handle!, { decision: 'accept' })).toBeUndefined()
    expect(request.answers).toEqual([{ decision: 'accept' }])
  })
})

describe('an answer only ever reaches the request that the user has seen', () => {
  const STAGING: CodexAnswer = { answers: [{ id: 'where', selected: ['Staging'] }] }
  it.each<[string, () => unknown, CodexAnswer]>([
    ['a question that CodeX waits for', () => askQuestions(TARGET), STAGING],
    ['a question that it does not wait for', () => app.pc.codex.ask([LEAVES[0]!]), { answers: [{ id: '0', selected: ['Atlas'] }] }],
    ['permissions', () => app.pc.codex.request(PERMISSIONS, PERMISSION), { decision: 'accept' }],
    ['files', () => app.pc.codex.request(FILE_CHANGE, { reason: 'Write there?', grantRoot: '/other' }), { decision: 'accept' }],
    ['a command', () => askCommand(), { decision: 'accept' }],
  ])('%s: a button from a chat that the user has left does nothing, and back there the request is answered once', async (_name, ask, given) => {
    const phone = await working()
    ask()
    await settle(phone)
    const [handle] = open(phone)
    const messages = sent()
    const tap = () => answer(phone, handle!, given)
    await phone.open('thread-2')
    expect(phone.get().codexReadySessionId).toBe('codex:thread-2')
    expect(await tap()).toBe(strings.runtime.openSessionFirst)
    expect(await answer(phone, handle!, given, 'codex:thread-2')).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect((await drafts()).sending).toEqual({})
    // Nor while the chat is opened again and the PC has not said yet what waits there.
    const opening = phone.open()
    expect(phone.get().codexReadySessionId).toBeUndefined()
    await phone.get().answerCodex(SESSION, handle!, given)
    expect(phone.get().error).toBe(strings.runtime.openSessionFirst)
    await settle(phone)
    await opening
    expect(messages).toEqual([])
    expect(open(phone)).toEqual([handle])
    expect(await tap()).toBeUndefined()
    // The PC compares the chat as well.
    expect(messages).toEqual([{ requestHandle: handle, threadId: 'thread-1', ...given }])
    expect(open(phone)).toEqual([])
    expect(app.pc.codex.calls.filter(({ method }) => ['respond', 'turn/steer'].includes(method))).toHaveLength(1)
  })

  it('and none is sent as long as the connection is broken', async () => {
    const phone = await working()
    const request = askCommand()
    await settle(phone)
    const [handle] = open(phone)
    const messages = sent()
    await app.pc.disconnect()
    await settle(phone)
    expect(await answer(phone, handle!, { decision: 'accept' })).toBe(strings.runtime.openSessionFirst)
    expect(messages).toEqual([])
    await phone.show()
    expect(await answer(phone, handle!, { decision: 'accept' })).toBeUndefined()
    expect(request.answers).toEqual([{ decision: 'accept' }])
  })

  it('and not another one for the same command', async () => {
    const phone = await working()
    const requests = [askCommand(), askCommand(), askCommand()]
    await settle(phone)
    const [first, second, third] = open(phone)
    await answer(phone, second!, { decision: 'accept' })
    expect(requests.map(({ answers }) => answers.length)).toEqual([0, 1, 0])
    expect(open(phone)).toEqual([first, third])
  })

  it('once, however often it is tapped', async () => {
    const phone = await working()
    const request = askCommand()
    app.pc.codex.ask(LEAVES)
    await settle(phone)
    const messages = sent()
    const { approvalId } = approvals(phone)[0]!
    const question = questions(phone)[0]!.asked!.requestHandle!
    void phone.get().answerCodex(SESSION, approvalId, { decision: 'accept' })
    void phone.get().answerCodex(SESSION, approvalId, { decision: 'cancel' })
    void phone.get().answerCodex(SESSION, question, { answers: [{ id: '0', selected: ['Atlas'] }] })
    void phone.get().answerCodex(SESSION, question, { answers: [{ id: '0', selected: ['Atlas'] }] })
    await settle(phone)
    expect(messages).toHaveLength(2)
    expect(request.answers).toEqual([{ decision: 'accept' }])
    expect(app.pc.codex.calls.filter(({ method }) => method === 'turn/steer')).toHaveLength(1)
    expect(await answer(phone, approvalId, { decision: 'cancel' })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect(messages).toHaveLength(2)
  })

  it('after the app was started again, and not before the PC has said that the request still waits', async () => {
    let phone = await working()
    const [command, question] = [askCommand(), askQuestions(TARGET)]
    await settle(phone)
    const handles = open(phone)
    expect(handles).toHaveLength(2)
    phone = await phone.startAgain()
    const messages = sent()
    await phone.connect()
    // The chat is shown as it was, but only to be read.
    let release = () => {}
    app.pc.line = new Promise(resolve => { release = resolve })
    const opened = phone.open()
    await vi.advanceTimersByTimeAsync(50)
    expect(questions(phone)).toMatchObject([{ outcome: 'unavailable', asked: { questions: [{ question: 'Where to?', options: TARGET.options }] } }])
    expect(open(phone)).toEqual([])
    for (const handle of handles) await phone.get().answerCodex(SESSION, handle, { decision: 'accept' })
    expect(messages).toEqual([])
    release()
    await settle(phone)
    await opened
    expect(open(phone).sort()).toEqual([...handles].sort())
    expect([command.answers, question.answers]).toEqual([[], []])
    for (const handle of handles) await answer(phone, handle, { decision: approvals(phone).some(row => row.approvalId === handle) ? 'accept' : 'decline' })
    expect([command.answers, question.answers]).toEqual([[{ decision: 'accept' }], [{ answers: {} }]])
  })

  it('and none after the program on the PC has started again', async () => {
    const phone = await working()
    askCommand()
    askQuestions(TARGET)
    app.pc.codex.ask(LEAVES, {})
    await settle(phone)
    const handles = open(phone)
    expect(handles).toHaveLength(3)
    await app.pc.restart()
    await phone.show()
    expect(open(phone)).toEqual([])
    expect(questions(phone).at(-1)).toMatchObject({ outcome: 'unavailable', asked: { questions: LEAVES.map(({ title }) => ({ question: title })) } })
    for (const handle of handles) expect(await answer(phone, handle, { decision: 'accept' })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect(app.pc.codex.calls.filter(({ method }) => method === 'respond' || method.startsWith('turn/'))).toEqual([])
  })
})

describe('what does not wait any more', () => {
  // CodeX does not insist on an answer and leaves it to its clients to say when there is none. It goes on then, also
  // without another word about its question.
  const QUICK = { questions: [TARGET], isBlocking: false, autoResolutionMs: 8_000 }
  const isOver = (phone: Phone) => {
    expect(open(phone)).toEqual([])
    expect(questions(phone)).toMatchObject([{ outcome: 'cancelled', asked: { blocking: true, answers: [] } }])
    expect(phone.get().selectedSession?.running).toBe(true)
  }

  it.each([['and says so', true], ['and says nothing about it', false]])('a question that CodeX does not insist on: after its time CodeX goes on %s, on a phone that stays there', async (_name, confirms) => {
    const phone = await working()
    app.pc.codex.confirms = confirms
    const request = app.pc.codex.request(QUESTION, QUICK)
    await settle(phone)
    const [handle] = open(phone)
    expect(questions(phone)[0]!.asked!.endsAt).toBeGreaterThan(Date.now())
    await vi.advanceTimersByTimeAsync(4_000)
    await settle(phone)
    expect([open(phone), request.answers]).toEqual([[handle], []])
    await vi.advanceTimersByTimeAsync(10_000)
    await settle(phone)
    isOver(phone)
    expect(request.answers).toEqual([{ answers: {} }])
    app.pc.codex.say('Then I take staging.')
    await settle(phone)
    expect(phone.seen().at(-1)).toBe('Then I take staging.')
    const messages = sent()
    expect(await answer(phone, handle!, { answers: [{ id: 'where', selected: ['Staging'] }] })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect([messages, request.answers.length]).toEqual([[], 1])
    app.pc.codex.finish()
    await settle(phone)
    expect(phone.get().selectedSession?.running).toBe(false)
  })

  it.each([['comes back after it', 14_000, false], ['was away for a moment before it', 3_000, false], ['starts the app again after it', 14_000, true]])('the same on a phone that %s', async (_name, away, startsAgain) => {
    let phone = await working()
    app.pc.codex.confirms = false
    const request = app.pc.codex.request(QUESTION, QUICK)
    await settle(phone)
    const [handle] = open(phone)
    if (startsAgain) phone = await phone.startAgain()
    else {
      await app.pc.disconnect()
      await settle(phone)
    }
    await vi.advanceTimersByTimeAsync(away)
    await phone.show()
    if (away < 8_000) {
      expect(open(phone)).toEqual([handle])
      await vi.advanceTimersByTimeAsync(14_000 - away)
      await settle(phone)
    }
    isOver(phone)
    expect(request.answers).toEqual([{ answers: {} }])
    // Nor does it come back.
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    await app.pc.disconnect()
    await phone.show()
    isOver(phone)
    expect(request.answers).toHaveLength(1)
  })

  it('a question that the user has answered just in time, and one that ran out on its way', async () => {
    const phone = await working()
    app.pc.codex.confirms = false
    const first = app.pc.codex.request(QUESTION, QUICK)
    await settle(phone)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await answer(phone, open(phone)[0]!, { answers: [{ id: 'where', selected: ['Staging'] }] })).toBeUndefined()
    await vi.advanceTimersByTimeAsync(14_000)
    expect(first.answers).toEqual([{ answers: { where: { answers: ['Staging'] } } }])
    const second = app.pc.codex.request(QUESTION, QUICK)
    await settle(phone)
    app.pc.before = async method => { if (method === 'codex.app.respond') await vi.advanceTimersByTimeAsync(14_000); return undefined }
    await answer(phone, open(phone)[0]!, { answers: [{ id: 'where', selected: ['Production'] }] })
    expect(second.answers).toEqual([{ answers: {} }])
    expect(open(phone)).toEqual([])
    expect(questions(phone).map(({ outcome }) => outcome)).toEqual(['answered', 'cancelled'])
  })

  it('confirmations of which CodeX does not say that they are over', async () => {
    const phone = await working()
    app.pc.codex.confirms = false
    const request = askCommand()
    await settle(phone)
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    await settle(phone)
    expect(request.answers).toEqual([{ decision: 'decline' }])
    expect(open(phone)).toEqual([])
    expect(approvals(phone)).toMatchObject([{ outcome: 'unavailable' }])
  })

  it('a confirmation after five minutes: CodeX is refused, and the card says so', async () => {
    const phone = await working()
    const request = askCommand()
    await settle(phone)
    const [handle] = open(phone)
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    await settle(phone)
    expect(open(phone)).toEqual([handle])
    expect(request.answers).toEqual([])
    await vi.advanceTimersByTimeAsync(MINUTE)
    await settle(phone)
    expect(request.answers).toEqual([{ decision: 'decline' }])
    expect(approvals(phone)).toMatchObject([{ outcome: 'unavailable' }])
    expect(await answer(phone, handle!, { decision: 'accept' })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect(request.answers).toHaveLength(1)
  })

  it('a confirmation that runs out on its way: CodeX never gets it', async () => {
    const phone = await working()
    const request = askCommand()
    await settle(phone)
    const [handle] = open(phone)
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 5_000)
    await settle(phone)
    expect(open(phone)).toEqual([handle])
    app.pc.before = async method => { if (method === 'codex.app.respond') await vi.advanceTimersByTimeAsync(10_000); return undefined }
    await answer(phone, handle!, { decision: 'accept' })
    expect(request.answers).toEqual([{ decision: 'decline' }])
    expect(approvals(phone).map(({ outcome, decision }) => [outcome, decision])).toEqual([['unavailable', undefined]])
  })

  it('a confirmation that the PC does not know any more, before the phone has heard of it', async () => {
    const phone = await working()
    askCommand()
    await settle(phone)
    app.pc.before = async method => method === 'codex.app.respond' ? 'CODEX_APPROVAL_NOT_FOUND' : undefined
    expect(await answer(phone, open(phone)[0]!, { decision: 'accept' })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect(approvals(phone).map(({ outcome, decision }) => [outcome, decision])).toEqual([['unavailable', undefined]])
  })

  it('a confirmation that ran out while the phone was away', async () => {
    let phone = await working()
    const requests = [askCommand(), askQuestions(TARGET)]
    await settle(phone)
    await app.pc.disconnect()
    await settle(phone)
    await vi.advanceTimersByTimeAsync(6 * MINUTE)
    expect(requests.map(({ answers }) => answers)).toEqual([[{ decision: 'decline' }], []])
    await phone.show()
    expect(approvals(phone)).toMatchObject([{ outcome: 'unavailable' }])
    // The question has no end.
    expect(open(phone)).toEqual([questions(phone)[0]!.asked!.requestHandle])
    phone = await phone.startAgain()
    await phone.show()
    expect(approvals(phone)).toEqual([])
    expect(open(phone)).toHaveLength(1)
  })

  it('what was settled on the computer, or by the end of the turn', async () => {
    const phone = await working()
    const [command, question] = [askCommand(), askQuestions(TARGET)]
    askCommand('rm file')
    await settle(phone)
    const handles = open(phone)
    expect(handles).toHaveLength(3)
    for (const { id } of [command, question]) app.pc.codex.emit('serverRequest/resolved', { requestId: id })
    await settle(phone)
    expect(open(phone)).toEqual([approvals(phone)[1]!.approvalId])
    app.pc.codex.finish()
    await settle(phone)
    expect(open(phone)).toEqual([])
    const messages = sent()
    for (const handle of handles) expect(await answer(phone, handle, { decision: 'accept' })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    expect(messages).toEqual([])
    expect(phone.get().selectedSession?.running).toBe(false)
  })

  it('what was settled while another chat was open', async () => {
    const phone = await working()
    const [command, question] = [askCommand(), askQuestions(TARGET)]
    askCommand('rm file')
    await settle(phone)
    await phone.open('thread-2')
    await settle(phone)
    for (const { id } of [command, question]) app.pc.codex.emit('serverRequest/resolved', { requestId: id })
    await settle(phone)
    await phone.show()
    expect(approvals(phone).map(({ outcome }) => outcome)).toEqual(['unavailable', undefined])
    expect(questions(phone).map(({ outcome }) => outcome)).toEqual(['cancelled'])
  })
})

describe('when the connection breaks', () => {
  it('everything still waits after it, and is answered once', async () => {
    const phone = await working()
    const [command, question] = [askCommand(), askQuestions(TARGET)]
    await settle(phone)
    app.pc.codex.ask(LEAVES)
    await settle(phone)
    const handles = open(phone)
    const shown = phone.rows().map(({ id }) => id)
    for (let round = 0; round < 3; round += 1) {
      await app.pc.disconnect()
      await phone.show()
      expect(open(phone)).toEqual(handles)
      expect(phone.rows().map(({ id }) => id)).toEqual(shown)
    }
    await answer(phone, approvals(phone)[0]!.approvalId, { decision: 'accept' })
    await answer(phone, questions(phone)[0]!.asked!.requestHandle!, { answers: [{ id: 'where', selected: ['Staging'] }] })
    await answer(phone, questions(phone)[1]!.asked!.requestHandle!, { answers: LEAVES.map((_question, index) => ({ id: String(index), selected: [], custom: 'Yes' })) })
    expect([command.answers, question.answers]).toEqual([[{ decision: 'accept' }], [{ answers: { where: { answers: ['Staging'] } } }]])
    await app.pc.disconnect()
    await phone.show()
    expect(open(phone)).toEqual([])
    expect(questions(phone).map(({ outcome }) => outcome)).toEqual(['answered', 'answered'])
  })

  it.each([['on the way to the PC', false], ['on the way back', true]] as const)('%s, the user can send the answer again, and CodeX gets it once', async (_name, arrives) => {
    const phone = await working()
    const [command, question] = [askCommand(), askQuestions(TARGET)]
    await settle(phone)
    const [card] = questions(phone)
    const [approval] = approvals(phone)
    const ready = (await fillIn(card!, { where: { write: 'Both' } }))!
    for (const [handle, given, request] of [[approval!.approvalId, { decision: 'accept' }, command], [card!.asked!.requestHandle!, { answers: ready }, question]] as const) {
      let lost = false
      app.pc.before = async method => {
        if (method !== 'codex.app.respond' || lost) return undefined
        lost = true
        if (arrives) app.pc.loseAfter = 0
        else await app.pc.disconnect()
        return arrives ? undefined : 'CONNECTION_CLOSED'
      }
      expect(await answer(phone, handle, given)).toBeDefined()
      // It is not known whether the answer has arrived, so nothing says that it has.
      expect(request.answers).toHaveLength(arrives ? 1 : 0)
      expect((await drafts()).sending).toEqual({})
      await phone.show()
      const isOpen = open(phone).includes(handle)
      expect(isOpen).toBe(!arrives)
      if (isOpen) expect(await answer(phone, handle, given)).toBeUndefined()
      expect(request.answers).toHaveLength(1)
      // CodeX does not say how a confirmation was answered.
      if (request === command) expect(approvals(phone)).toMatchObject([{ outcome: arrives ? 'unavailable' : 'allowed-once' }])
    }
    expect(command.answers).toEqual([{ decision: 'accept' }])
    expect(question.answers).toEqual([{ answers: { where: { answers: ['None of the above', 'user_note: Both'] } } }])
    expect(questions(phone)).toMatchObject([{ outcome: 'answered', asked: { answers: [{ id: 'where', text: 'Both' }] } }])
  })

  it('what the user has filled in stays if it did not arrive. Only what is secret has to be written again after another chat', async () => {
    const phone = await working()
    const request = askQuestions(TARGET, TOKEN)
    await settle(phone)
    const [card] = questions(phone)
    const handle = card!.asked!.requestHandle!
    const ready = (await fillIn(card!, { where: { choose: ['Staging'] }, token: { write: 'open sesame' } }))!
    app.pc.before = async method => method === 'codex.app.respond' ? 'CONNECTION_CLOSED' : undefined
    expect(await answer(phone, handle, { answers: ready })).toBeDefined()
    app.pc.before = undefined
    await app.pc.disconnect()
    await settle(phone)
    await phone.show()
    expect((await drafts()).drafts[handle]).toEqual([ready[0], { ...ready[1], secret: true }])
    await phone.open('thread-2')
    await settle(phone)
    await phone.show()
    expect((await drafts()).drafts[handle]).toEqual([ready[0]])
    expect(await answer(phone, handle, { answers: ready })).toBeUndefined()
    expect(request.answers).toEqual([{ answers: { where: { answers: ['Staging'] }, token: { answers: ['user_note: open sesame'] } } }])
    expect(await drafts()).toEqual({ drafts: {}, sending: {} })
  })

  it('what the PC could not hand on to CodeX is not shown as an answer', async () => {
    const phone = await working()
    const request = askQuestions(TARGET, TOKEN)
    await settle(phone)
    const [card] = questions(phone)
    const handle = card!.asked!.requestHandle!
    const ready = (await fillIn(card!, { where: { write: 'Nowhere' }, token: { write: 'open sesame' } }))!
    app.pc.codex.app.respond = async () => { throw Object.assign(new Error('CodeX is not there'), { code: 'CODEX_UNAVAILABLE' }) }
    expect(await answer(phone, handle, { answers: ready })).toBeDefined()
    expect(request.answers).toEqual([])
    // The card shows what was not sent, but not the secret.
    expect((await drafts()).drafts[handle]).toEqual([ready[0]])
  })
})

describe('what is secret', () => {
  it.each<[string, object, (phone: Phone, id: number) => unknown]>([
    ['CodeX takes the question back', {}, (_phone, id) => app.pc.codex.emit('serverRequest/resolved', { requestId: id })],
    ['the turn is stopped', {}, () => app.pc.codex.finish('interrupted')],
    ['its time is over', { isBlocking: false, autoResolutionMs: 8_000 }, () => vi.advanceTimersByTimeAsync(8_100)],
    ['its time is over and there is no connection', { isBlocking: false, autoResolutionMs: 8_000 }, async () => { await app.pc.disconnect(); await vi.advanceTimersByTimeAsync(8_100) }],
    ['the user opens another chat', {}, phone => { void phone.open('thread-2') }],
    ['the user leaves the computer', {}, phone => phone.get().disconnect()],
  ])('is forgotten at once when %s, and nothing else is', async (_name, more, end) => {
    const phone = await working()
    const { id } = app.pc.codex.request(QUESTION, { questions: [TARGET, TOKEN], isBlocking: true, autoResolutionMs: null, ...more })
    await settle(phone)
    const [card] = questions(phone)
    const handle = card!.asked!.requestHandle!
    await fillIn(card!, { where: { write: 'Nowhere' }, token: { write: 'open sesame' } })
    const { useCodexAnswers } = await import('../src/state/codex-answers')
    expect(JSON.stringify(useCodexAnswers.getState())).toContain('open sesame')
    await end(phone, id)
    await vi.advanceTimersByTimeAsync(120)
    expect(useCodexAnswers.getState().drafts).toEqual({ [handle]: [{ id: 'where', selected: [], custom: 'Nowhere' }] })
  })

  it('is nowhere but in its card while it is on its way, and nowhere afterwards', async () => {
    const phone = await working()
    askQuestions(TOKEN)
    await settle(phone)
    const [card] = questions(phone)
    const ready = (await fillIn(card!, { token: { write: 'open sesame' } }))!
    let whileSending = ''
    app.pc.before = async method => { if (method === 'codex.app.respond') whileSending = JSON.stringify([phone.get().messages, (await drafts()).sending]); return undefined }
    expect(await answer(phone, card!.asked!.requestHandle!, { answers: ready })).toBeUndefined()
    expect(whileSending).toContain('"answers"')
    expect(whileSending).not.toContain('open sesame')
    expect(await drafts()).toEqual({ drafts: {}, sending: {} })
  })
})

describe('several phones', () => {
  it('see the same questions, and an answer from one is on all of them', async () => {
    const phone = await working()
    app.pc.codex.ask(LEAVES)
    const request = askCommand()
    await settle(phone)
    const { CodexRemoteClient } = await import('@dsh-remote/client-core')
    const core = await app.pc.dial('tablet')
    const tablet = new CodexRemoteClient(core, true)
    const frames: Array<{ method: string; params: any }> = []
    await tablet.request('thread/read', { threadId: 'thread-1', includeTurns: false })
    await tablet.subscribe('thread-1', frame => { frames.push(frame) }, undefined, undefined, {}, true)
    await settle(phone)
    const seen = () => JSON.stringify(frames)
    const [question] = questions(phone)
    expect(seen()).toContain(question!.asked!.requestHandle)
    // Only the phone for which CodeX works can allow something.
    expect(seen()).not.toContain(approvals(phone)[0]!.approvalId)
    await expect(tablet.answer({ requestHandle: approvals(phone)[0]!.approvalId, threadId: 'thread-1', decision: 'accept' })).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    expect(request.answers).toEqual([])
    await answer(phone, question!.asked!.requestHandle!, { answers: [{ id: '0', selected: ['Orion'] }] })
    await settle(phone)
    expect(seen()).toContain('"answers":[{"id":"0","text":"Orion"}]')
  })
})

describe('what was only read from the history', () => {
  it('shows the options and the answer, and cannot be answered', async () => {
    const phone = await startApp()
    app.pc.codex.begin([text('Prepare a release')])
    const id = app.pc.codex.ask(LEAVES, {})
    app.pc.codex.finish()
    app.pc.codex.turn([text(`<send_user_message_question_reply>\n${JSON.stringify([{ answer: 'Orion', question: 'Which name?', questionItemId: JSON.stringify(['request_user_input_async', id, 0]) }])}\n</send_user_message_question_reply>`)], 'Orion it is')
    app.pc.codex.begin([text('Another one')])
    app.pc.codex.ask([LEAVES[1]!], {})
    app.pc.codex.finish()
    await app.pc.restart()
    await phone.show()
    expect(questions(phone)).toMatchObject([
      { outcome: 'answered', asked: { questions: LEAVES.map(({ title, options }) => ({ question: title, options: (options ?? []).map(label => ({ label })) })), answers: [{ id: '0', text: 'Orion' }] } },
      { outcome: 'unavailable', asked: { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } },
    ])
    expect(open(phone)).toEqual([])
    const messages = sent()
    for (const { id, callId, frameRpcId } of questions(phone)) {
      expect(frameRpcId).toBeUndefined()
      for (const handle of [id, callId!]) expect(await answer(phone, handle, { answers: [{ id: '0', selected: ['Red'] }] })).toBe(strings.errors.CODEX_APPROVAL_NOT_FOUND)
    }
    expect(messages).toEqual([])
  })
})

describe('a Host of an earlier version', () => {
  it('gets nothing that it does not know, and its confirmations are answered as before', async () => {
    await setUp({ interactions: false })
    const seen: Array<[string, any]> = []
    app.pc.before = async (method, params) => { if (method.startsWith('codex.app.')) seen.push([method, params]); return undefined }
    const phone = await working()
    const request = askCommand('npm test', { availableDecisions: undefined })
    await settle(phone)
    const [card] = approvals(phone)
    expect(card!.codex).toEqual({ kind: 'command', command: 'npm test', cwd: '/project', decisions: ['accept', 'decline', 'cancel'] })
    await answer(phone, card!.approvalId, { decision: 'decline' })
    expect(request.answers).toEqual([{ decision: 'decline' }])
    expect(seen.filter(([method]) => method === 'codex.app.respond').map(([, params]) => params)).toEqual([{ requestHandle: card!.approvalId, decision: 'decline' }])
    expect(seen.filter(([method]) => method === 'codex.app.stream.open').map(([, params]) => Object.keys(params).sort())).toEqual([['streamId', 'threadId', 'timeline']])
  })
})
