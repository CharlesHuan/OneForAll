import { expect, it, vi } from 'vitest'
import type { CodexAnswer } from '../src/state/codex-answers'
import type { ChatItem } from '../src/types'
import { image, text } from './helpers/codex-pc.mjs'
import { app, picked, SESSION, settle, setUp, startApp, useTestPc, type Phone } from './helpers/codex-phone'

// Random conversations between the real app and the real Host. SEED=<number> repeats one, SEEDS=<count> runs more of them.
useTestPc()

const WORDS = ['Go on', 'Go on', 'Yes', 'One', 'Two', 'Three']
const OFFERED = ['accept', 'cancel']
/** What CodeX asks and waits for. The number of the request stands on every card. */
const REQUESTS: Array<(id: string) => [method: string, params: object]> = [
  id => ['item/commandExecution/requestApproval', { command: 'rm file', reason: id, availableDecisions: OFFERED }],
  id => ['item/commandExecution/requestApproval', { command: 'rm file', reason: id, availableDecisions: OFFERED, additionalPermissions: { network: { enabled: true } } }],
  id => ['item/fileChange/requestApproval', { reason: id, grantRoot: '/other' }],
  id => ['item/permissions/requestApproval', { reason: id, permissions: { network: { enabled: true } } }],
  id => ['mcpServer/elicitation/request', { itemId: undefined, serverName: 'tickets', mode: 'form', message: id, requestedSchema: { type: 'object', properties: {} }, _meta: null }],
  id => ['item/tool/requestUserInput', { itemId: `ask-${id}`, isBlocking: true, questions: [{ id: 'a', header: id, question: 'Which?', isOther: true, isSecret: false, options: [{ label: 'One', description: '' }] }] }],
  // CodeX does not insist on this one.
  id => ['item/tool/requestUserInput', { itemId: `ask-${id}`, isBlocking: false, autoResolutionMs: 4_000, questions: [{ id: 'a', header: id, question: 'Which?', isOther: true, isSecret: true, options: null }] }],
]
const isAllowed = (result: any) => result.decision === 'accept' || result.action === 'accept' || result.scope !== undefined && Object.keys(result.permissions).length > 0
  || result.answers !== undefined && Object.keys(result.answers).length > 0
const first = Number(process.env.SEED) || 1
const count = Number(process.env.SEED) ? 1 : Number(process.env.SEEDS) || 60

it('whatever happens, the phone ends with the chat as the PC has it, and every prompt is there once', { timeout: 60_000 + count * 2_000 }, async () => {
  const failures: string[] = []
  for (let seed = first; seed < first + count && failures.length < 3; seed += 1) {
    // In every seventh chat CodeX ignores the direction in which it is read.
    await setUp({ directions: seed % 7 !== 0, others: ['thread-2'] })
    const log: string[] = []
    try { await conversation(seed, log) } catch (error) { failures.push(`Seed ${seed}: ${log.join(' ')}\n${(error as Error).message}`) }
  }
  expect(failures.join('\n\n')).toBe('')
})

/** A repeatable sequence of random numbers from 0 to 1. */
const dice = (seed: number) => () => {
  seed = (seed + 0x6D2B79F5) | 0
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296
}

/** The answers to questions that a message of the user carries. */
const repliesIn = (text: string): Array<{ answer: string; question: string; questionItemId: string }> =>
  JSON.parse(/^<send_user_message_question_reply>\n(.*)\n<\/send_user_message_question_reply>$/su.exec(text)?.[1] ?? '[]')
const promptsStored = () => app.pc.codex.turns.flatMap(turn => turn.items.flatMap(({ disk }) => disk.type === 'userMessage'
  ? [(disk.content as Array<{ text?: string }>).map(part => part.text ?? '').join('')] : []))
const asShown = (text: string) => repliesIn(text).map(({ question, answer }) => `${question}\n${answer}`).join('\n\n') || text

/** All messages, questions and commands that CodeX has stored. */
const stored = () => app.pc.codex.turns.flatMap(turn => turn.items.flatMap(({ disk }) => disk.type === 'userMessage'
  ? [`User: ${asShown((disk.content as Array<{ text?: string }>).map(part => part.text ?? '').join(''))}`]
  : disk.type === 'commandExecution' ? [`Command: ${disk.command}`] : disk.questions ? [`Asked: ${disk.id}`] : disk.text ? [`Agent: ${disk.text}`] : []))

/** The same of the phone, without prompts that have failed or got no answer, and without questions that CodeX does not store. */
const messages = (phone: Phone) => phone.rows().flatMap(row => row.kind === 'tool' ? [`Command: ${row.toolName}`]
  : row.kind === 'question' && !row.asked!.blocking ? [`Asked: ${row.id.slice(row.turn!.length + 1)}`]
  : row.kind !== 'message' || row.sendState !== undefined || row.text === '' && row.turnEnd !== undefined
    ? [] : [`${row.role === 'user' ? 'User' : 'Agent'}: ${row.text}`])
/** The prompts without an answer, by their numbers. The user sees them in the chat or above the input. */
const unanswered = (phone: Phone) => new Map([...phone.pending().map(prompt => [prompt.id, prompt.text] as const),
  ...phone.rows().flatMap(row => row.kind === 'message' && row.sendState === 'unconfirmed' ? [[row.requestRpcId!, row.text] as const] : [])])
const handleOf = (row: ChatItem) => row.kind === 'approval' && row.outcome === undefined ? row.approvalId : row.kind === 'question' ? row.asked!.requestHandle : undefined
/** The questions that do not stop CodeX, with the answers that are known. */
const questions = (phone: Phone) => phone.rows().flatMap(row => row.kind === 'question' && !row.asked!.blocking ? [row] : [])

async function conversation(seed: number, log: string[]) {
  const next = dice(seed)
  const chance = (part: number) => next() < part
  const below = (limit: number) => Math.floor(next() * limit)
  const one = <T>(values: T[]): T => values[below(values.length)]!
  let texts = 0
  let requests = 0
  let questionIds = 0
  /** What the user has allowed or answered, by the number of the request. */
  const allowed = new Set<string>()
  /** The answers whose button has said that they begin a new turn. */
  const agreed = new Set<string>()
  /** Taps that arrive after something else has happened. The button is still the one that the user has seen. */
  const late: Array<() => void> = []
  /** Prompts of the phone that CodeX has taken, over all restarts of the PC. */
  const taken: string[] = []
  const sent: Array<{ words: string; result?: string }> = []
  /** Requests for approval that CodeX waits for. */
  let waiting: number[] = []
  /** Until when an answer can come although the request is over. It crosses the report, or there was none. CodeX does not listen to it. */
  const over = new Map<number, number>()
  let answer: ReturnType<typeof app.pc.codex.answer> | undefined
  /** Whether CodeX has reported everything since the chat was opened. */
  let reported = true
  /** What must never happen. An error that is thrown on the PC would only look like one of CodeX. */
  const wrong: string[] = []
  const never = (isWrong: boolean, what: string) => { if (isWrong) wrong.push(what) }
  const watch = () => {
    const server = app.pc.codex.app
    const { call } = server
    waiting = []
    server.call = async (method, params) => {
      if (method === 'turn/start') for (const { questionItemId, answer } of repliesIn((params.input as Array<{ text: string }>)[0]!.text)) {
        never(!agreed.has(`${questionItemId} ${answer}`), `"${answer}" begins a turn without the user`)
      }
      // Another device can be faster by a moment.
      if (method === 'turn/start' && !running() && chance(0.15)) { app.pc.codex.begin(input()); answer = undefined }
      const result = await call.call(server, method, params)
      if (method === 'turn/start' || method === 'turn/steer') taken.push((params.input as Array<{ text: string }>)[0]!.text)
      return result
    }
    server.respond = async (id, result) => {
      never(isAllowed(result) && !waiting.includes(id) && !(Date.now() <= over.get(id)!), `request ${id} is answered twice, or too late`)
      over.delete(id)
      never(isAllowed(result) && !allowed.has(String(id)), `request ${id} is allowed without the user`)
      if (!waiting.includes(id)) return
      waiting = waiting.filter(other => other !== id)
      app.pc.codex.emit('serverRequest/resolved', { requestId: id })
    }
  }
  const running = () => app.pc.codex.last()?.status === 'inProgress'
  const ready = () => phone.get().connection.phase === 'connected' && phone.get().codexReadySessionId === SESSION
  const input = () => [text(one(WORDS)), ...chance(0.2) ? [image(2_000, below(200))] : []]
  // As CodeX does it: what still waits is resolved, the thread is idle, and then the turn has ended.
  const finish = (status?: string) => {
    answer?.done()
    answer = undefined
    for (const id of waiting.splice(0)) {
      over.set(id, app.pc.codex.silent ? Infinity : Date.now())
      app.pc.codex.emit('serverRequest/resolved', { requestId: id })
    }
    if (chance(0.7)) app.pc.codex.emit('thread/status/changed', { status: { type: 'idle' } })
    app.pc.codex.finish(status)
  }
  const reopen = async () => {
    await phone.connect()
    const opened = phone.open()
    if (chance(0.5)) { await settle(phone); await opened; reported = true }
  }
  const steps: Record<string, () => unknown> = {
    // CodeX works for another device.
    prompt() { if (running()) app.pc.codex.steer(input()); else { app.pc.codex.begin(input()); answer = undefined } },
    say() { if (running()) app.pc.codex.say(`Answer ${texts += 1}`, 1 + below(3)) },
    more() { if (running()) { answer ??= app.pc.codex.answer(); answer.more(`part ${texts += 1} `) } },
    done() { if (running()) { answer?.done(); answer = undefined } },
    tool() { if (running()) app.pc.codex.tool({ type: 'commandExecution', command: `run ${texts += 1}`, status: 'completed', aggregatedOutput: 'ok', exitCode: 0 }) },
    finish() { if (running()) finish(one(['completed', 'completed', 'interrupted', 'failed'])) },
    ask() {
      if (!running()) return
      waiting.push(requests += 1)
      const [method, params] = one(REQUESTS)(String(requests))
      app.pc.codex.app.inbound({ kind: 'request', id: requests, method, params: {
        threadId: 'thread-1', turnId: app.pc.codex.last().id, itemId: app.pc.codex.last().items.at(-1)!.live.id, ...params,
      } })
    },
    // CodeX goes on without the answers.
    leave() {
      if (running()) app.pc.codex.ask(Array.from({ length: 1 + below(3) }, () => ({ title: `Question ${questionIds += 1}`, options: chance(0.7) ? ['One', 'Two'] : null })))
    },
    // Nothing is reported of what happens now.
    silence() {
      if (!running()) return
      app.pc.codex.silent = true
      app.pc.codex.say(`Answer ${texts += 1}`)
      finish()
      app.pc.codex.silent = false
      reported = false
    },
    // Another program, which stores no start time in some chats, and in others only for every second turn.
    elsewhere() { if (!running()) { app.pc.codex.elsewhere(input(), `Answer ${texts += 1}`, [false, texts % 2 === 0][seed % 5] ?? true); reported = false } },
    rollback() { if (!running() && app.pc.codex.turns.length > 1 && chance(0.4)) { app.pc.codex.turns.splice(-1 - below(2)); reported = false } },
    // The phone.
    send() {
      if (!ready()) return
      const prompt: typeof sent[number] = { words: one(WORDS) }
      sent.push(prompt)
      void phone.get().sendMessage(prompt.words, chance(0.2) ? [picked(3_000, below(200))] : []).then(result => { prompt.result ??= result })
    },
    decide() {
      const row = one(phone.rows().filter(row => handleOf(row) !== undefined))
      const tap = (answer: CodexAnswer) => {
        const arrives = () => void phone.get().answerCodex(SESSION, handleOf(row)!, answer)
        if (chance(0.3)) late.push(arrives); else arrives()
      }
      if (row?.kind === 'approval') {
        const { decisions, reason, message } = row.codex!
        const decision = one([...decisions])
        if (decision === 'accept') allowed.add((reason ?? message)!)
        tap({ decision })
      } else if (row?.kind === 'question') {
        const { questions, answers = [], blocking, startsTurn } = row.asked!
        const open = questions.filter(({ id }) => !answers.some(answer => answer.id === id))
        const chosen = blocking ? open : open.filter((_question, index) => index === 0 || chance(0.5))
        const isSkipped = blocking && chance(0.3)
        if (blocking && !isSkipped) allowed.add(questions[0]!.header!)
        if (isSkipped) { tap({ decision: 'decline' }); return }
        const given = chosen.map(({ id, options }) => options.length > 0 && chance(0.5) ? { id, selected: ['One'] } : { id, selected: [], custom: `Own words ${texts += 1}` })
        if (startsTurn) for (const { id, selected, custom } of given) agreed.add(`${JSON.stringify(['request_user_input_async', row.id.slice(row.turn!.length + 1), Number(id)])} ${custom ?? selected[0]}`)
        tap({ answers: given, ...(startsTurn ? { newTurn: startsTurn } : {}) })
      }
    },
    late() { late.shift()?.() },
    async away() {
      if (!ready()) return
      void phone.open('thread-2')
      await vi.advanceTimersByTimeAsync(below(300))
      reported = false
      const opened = phone.open()
      if (chance(0.5)) { await settle(phone); await opened; reported = true }
    },
    async stop() { if (running() && ready() && phone.get().selectedSession?.running && chance(0.5)) { answer?.done(); answer = undefined; void phone.get().stopSession(); await settle(phone) } },
    older() { void phone.get().loadOlderHistory() },
    async refresh() { if (phone.get().connection.phase === 'connected') await phone.get().refreshWorkspaces() },
    // Time passes.
    settle: () => settle(phone),
    moment: () => vi.advanceTimersByTimeAsync(below(200)),
    pause: () => vi.advanceTimersByTimeAsync(3_000),
    // Something breaks.
    lose() { app.pc.loseAfter = below(4) },
    async disconnect() { await app.pc.disconnect(); if (chance(0.7)) await reopen() },
    async app() {
      if (chance(0.5)) return
      late.length = 0
      if (chance(0.5)) phone = await phone.startAgain()
      else {
        phone.kill()
        await app.pc.disconnect()
        // What was not saved yet is gone, also that a prompt was refused.
        for (const prompt of sent) if (prompt.result === undefined || prompt.result === 'rejected') prompt.result = 'unknown'
        phone = await startApp()
      }
      for (const prompt of sent) prompt.result ??= 'unknown'
      await reopen()
    },
    async pc() { if (chance(0.3)) { answer?.done(); answer = undefined; await app.pc.restart(); watch(); await reopen() } },
  }
  const often = ['prompt', 'prompt', 'send', 'send', 'say', 'more', 'finish', 'finish', 'settle', 'settle', 'ask', 'leave', 'decide', 'decide']
  watch()
  let phone = await startApp()
  await phone.show()
  for (let left = 10 + below(40); left > 0; left -= 1) {
    const name = one([...Object.keys(steps), ...often])
    log.push(name)
    await steps[name]!()
  }
  app.pc.loseAfter = undefined
  for (const arrives of late) arrives()
  await settle(phone)
  if (running()) finish()
  await settle(phone)
  await vi.advanceTimersByTimeAsync(3_000)
  await settle(phone)
  expect(wrong.join('; ')).toBe('')
  if (reported && ready()) {
    // What was reported is enough, without another look at the disk. Older pages may not be loaded.
    const shown = messages(phone)
    expect(shown, 'live').toEqual(phone.get().historyHasMore ? stored().slice(-shown.length) : stored())
    expect(phone.get().selectedSession?.running, 'live').toBe(false)
  }
  await phone.show()
  // Without its end a turn counts as running for a while.
  await vi.advanceTimersByTimeAsync(5_000)
  await settle(phone)
  await phone.showAll()
  await settle(phone)
  expect(messages(phone)).toEqual(stored())
  expect(new Set(phone.rows().map(({ id }) => id)).size).toBe(phone.rows().length)
  expect(phone.get().selectedSession?.running).toBe(false)
  // Nothing that has stopped CodeX is open any more. The other questions can be answered as long as the PC waits for them.
  const waits = [...app.pc.codex.domain.timelines.questions.in('thread-1')].filter(asked => asked.waits).map(asked => asked.handle)
  expect(phone.rows().map(handleOf).filter(handle => handle !== undefined).sort()).toEqual(waits.sort())
  // What was asked before a turn was stopped or has failed is over.
  const stopped = app.pc.codex.turns.findLastIndex(({ status }) => status !== 'completed')
  for (const row of phone.rows()) if (handleOf(row) !== undefined) expect(app.pc.codex.turns.findIndex(({ id }) => id === row.turn)).toBeGreaterThan(stopped)
  // CodeX has every answer once, and the phone shows the same. A question can have been taken back together with its turn.
  const answers = promptsStored().flatMap(repliesIn)
  expect(new Set(answers.map(({ questionItemId }) => questionItemId)).size).toBe(answers.length)
  const replies = answers.filter(({ questionItemId }) => stored().includes(`Asked: ${JSON.parse(questionItemId)[1]}`))
  const shown = questions(phone).flatMap(({ id, turn, asked }) => (asked!.answers ?? []).map(answer => [JSON.stringify(['request_user_input_async', id.slice(turn!.length + 1), Number(answer.id)]), answer.text]))
  expect(Object.fromEntries(shown)).toEqual(Object.fromEntries(replies.map(({ questionItemId, answer }) => [questionItemId, answer])))
  // Every prompt has either reached CodeX once, or is still there without an answer.
  const times = (all: string[], words: string) => all.filter(value => value === words).length
  for (const words of new Set(sent.map(prompt => prompt.words))) {
    const results = sent.filter(prompt => prompt.words === words).map(({ result }) => result)
    const least = results.filter(result => result === 'sent' || result === 'kept').length
    const found = times(taken, words) + times([...unanswered(phone).values()], words)
    expect(found, `prompts "${words}"`).toBeGreaterThanOrEqual(least)
    expect(found, `prompts "${words}"`).toBeLessThanOrEqual(least + times(results as string[], 'unknown'))
  }
}
