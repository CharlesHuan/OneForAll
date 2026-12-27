import { expect, it, vi } from 'vitest'
import { image, text } from './helpers/codex-pc.mjs'
import { app, picked, SESSION, settle, setUp, startApp, useTestPc, type Phone } from './helpers/codex-phone'

// Random conversations between the real app and the real Host. SEED=<number> repeats one, SEEDS=<count> runs more of them.
useTestPc()

const WORDS = ['Go on', 'Go on', 'Yes', 'One', 'Two', 'Three']
const first = Number(process.env.SEED) || 1
const count = Number(process.env.SEED) ? 1 : Number(process.env.SEEDS) || 60

it('whatever happens, the phone ends with the chat as the PC has it, and every prompt is there once', { timeout: 60_000 + count * 2_000 }, async () => {
  const failures: string[] = []
  for (let seed = first; seed < first + count && failures.length < 3; seed += 1) {
    // In every seventh chat CodeX ignores the direction in which it is read.
    await setUp({ directions: seed % 7 !== 0 })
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

/** All messages and commands that CodeX has stored. */
const stored = () => app.pc.codex.turns.flatMap(turn => turn.items.flatMap(({ disk }) => disk.type === 'userMessage'
  ? [`User: ${(disk.content as Array<{ text?: string }>).map(part => part.text ?? '').join('')}`]
  : disk.type === 'commandExecution' ? [`Command: ${disk.command}`] : disk.text ? [`Agent: ${disk.text}`] : []))

/** The same of the phone, without prompts that have failed or got no answer. */
const messages = (phone: Phone) => phone.rows().flatMap(row => row.kind === 'tool' ? [`Command: ${row.toolName}`]
  : row.kind !== 'message' || row.sendState !== undefined || row.text === '' && row.turnEnd !== undefined
    ? [] : [`${row.role === 'user' ? 'User' : 'Agent'}: ${row.text}`])
/** The prompts without an answer, by their numbers. The user sees them in the chat or above the input. */
const unanswered = (phone: Phone) => new Map([...phone.pending().map(prompt => [prompt.id, prompt.text] as const),
  ...phone.rows().flatMap(row => row.kind === 'message' && row.sendState === 'unconfirmed' ? [[row.requestRpcId!, row.text] as const] : [])])
const approvals = (phone: Phone) => phone.rows().filter(row => row.kind === 'approval' && row.outcome === undefined)

async function conversation(seed: number, log: string[]) {
  const next = dice(seed)
  const chance = (part: number) => next() < part
  const below = (limit: number) => Math.floor(next() * limit)
  const one = <T>(values: T[]): T => values[below(values.length)]!
  let texts = 0
  let requests = 0
  /** Prompts of the phone that CodeX has taken, over all restarts of the PC. */
  const taken: string[] = []
  const sent: Array<{ words: string; result?: string }> = []
  /** Requests for approval that CodeX waits for. */
  let waiting: number[] = []
  let answer: ReturnType<typeof app.pc.codex.answer> | undefined
  /** Whether CodeX has reported everything since the chat was opened. */
  let reported = true
  const watch = () => {
    const server = app.pc.codex.app
    const { call } = server
    waiting = []
    server.call = async (method, params) => {
      // Another device can be faster by a moment.
      if (method === 'turn/start' && !running() && chance(0.15)) { app.pc.codex.begin(input()); answer = undefined }
      const result = await call.call(server, method, params)
      if (method === 'turn/start' || method === 'turn/steer') taken.push((params.input as Array<{ text: string }>)[0]!.text)
      return result
    }
    server.respond = async id => {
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
    for (const id of waiting.splice(0)) app.pc.codex.emit('serverRequest/resolved', { requestId: id })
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
      app.pc.codex.app.inbound({ kind: 'request', id: requests, method: 'item/commandExecution/requestApproval', params: {
        threadId: 'thread-1', turnId: app.pc.codex.last().id, itemId: app.pc.codex.last().items.at(-1)!.live.id, command: 'rm file',
      } })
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
      const [request] = approvals(phone)
      if (request) void phone.get().respondApproval(request.id, chance(0.5) ? 'allowed-once' : 'rejected', SESSION)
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
  const often = ['prompt', 'prompt', 'send', 'send', 'say', 'more', 'finish', 'finish', 'settle', 'settle']
  watch()
  let phone = await startApp()
  await phone.show()
  for (let left = 10 + below(40); left > 0; left -= 1) {
    const name = one([...Object.keys(steps), ...often])
    log.push(name)
    await steps[name]!()
  }
  app.pc.loseAfter = undefined
  await settle(phone)
  if (running()) finish()
  await settle(phone)
  await vi.advanceTimersByTimeAsync(3_000)
  await settle(phone)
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
  expect(approvals(phone)).toEqual([])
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
