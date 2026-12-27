import { CodexRemoteClient, type RemoteClientCore } from '@dsh-remote/client-core'
import { CODEX_TIMELINE_METHOD } from '@dsh-remote/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPc, text, type Pc } from './helpers/codex-pc.mjs'

// The client of the phone on the real Host. A connection has 16 places for open chats, so a chat that nobody waits for
// any more must not keep one of them. The time is simulated.
const CHAT = 'thread-1'
const OTHER = 'thread-2'
let pc: Pc
let core: RemoteClientCore
let client: CodexRemoteClient
/** What the phone has asked for. */
let asked: string[]
const record = async (method: string) => { asked.push(method); return undefined }

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  pc = await createPc({ others: [OTHER] })
  pc.codex.elsewhere([text('Question')], 'Answer')
  asked = []
  pc.before = record
  core = await pc.dial()
  client = new CodexRemoteClient(core, true)
})
afterEach(async () => {
  await pc.stop()
  vi.useRealTimers()
})

function open(threadId: string, signal?: AbortSignal) {
  const frames: unknown[] = []
  const stream = client.subscribe(threadId, frame => { frames.push(frame) }, signal, undefined, {})
  return { stream, result: stream.then(() => 'opened', error => error.code), shown: () => JSON.stringify(frames) }
}
async function settle() {
  await pc.codex.settled()
  await vi.advanceTimersByTimeAsync(200)
  await pc.codex.settled()
}
/** How many streams get what happens in this chat. */
const streams = (threadId: string) => pc.codex.domain.timelines.timelines.get(threadId)?.followers.size ?? 0
/** How many updates of chats were sent, to whomever. */
const updates = () => pc.sent.filter(([name]) => name === CODEX_TIMELINE_METHOD).length
/** From here on only what this turn causes is counted. */
async function nextTurn(answer: string) {
  await settle()
  pc.sent.length = 0
  pc.codex.turn([text('Go on')], answer)
  await settle()
}

it('a chat that takes longer than the phone waits leaves nothing behind, and the next attempt shows what was read meanwhile', async () => {
  const release = pc.codex.slowDisk()
  const first = open(CHAT)
  for (let seconds = 4; seconds < 35; seconds += 4) {
    await vi.advanceTimersByTimeAsync(4_000)
    await core.rpc('harness.transport.describe', {})
  }
  await vi.advanceTimersByTimeAsync(3_000)
  expect(await first.result).toBe('RPC_TIMEOUT')
  const second = open(CHAT)
  await vi.advanceTimersByTimeAsync(1_000)
  release()
  expect(await second.result).toBe('opened')
  expect(second.shown()).toContain('Answer')
  expect(streams(CHAT)).toBe(1)
  await nextTurn('Next answer')
  expect(second.shown()).toContain('Next answer')
  expect(first.shown()).toBe('[]')
  await (await second.stream).close()
  await nextTurn('Last answer')
  expect(streams(CHAT)).toBe(0)
  expect(pc.sent).toEqual([])
})

it('chats that are left while they open give their places back, and the chat that stays open goes on', async () => {
  const stays = open(CHAT)
  expect(await stays.result).toBe('opened')
  const release = pc.codex.slowDisk()
  const results: string[] = []
  for (let count = 0; count < 18; count += 1) {
    const leaving = new AbortController()
    const { result } = open(OTHER, leaving.signal)
    await vi.advanceTimersByTimeAsync(50)
    leaving.abort()
    results.push(await result)
  }
  expect(results).toEqual(Array(18).fill('RPC_ABORTED'))
  release()
  await settle()
  expect(streams(OTHER)).toBe(0)
  await nextTurn('Next answer')
  expect(stays.shown()).toContain('Next answer')
  const alone = updates()
  expect(alone).toBeGreaterThan(0)
  // All other places are free, and there are not more than before.
  const more = await Promise.all(Array.from({ length: 16 }, () => open(OTHER).result))
  expect(more).toEqual([...Array(15).fill('opened'), 'RATE_LIMITED'])
  await nextTurn('Last answer')
  expect(stays.shown()).toContain('Last answer')
  expect(updates()).toBe(alone)
})

it('an answer that arrives too late opens nothing, and what was opened after it stays', async () => {
  let arrive!: () => void
  // The Host opens the stream at once, but the line is busy.
  pc.line = new Promise(resolve => { arrive = resolve })
  const late = open(CHAT)
  await vi.advanceTimersByTimeAsync(35_000)
  expect(await late.result).toBe('RPC_TIMEOUT')
  const next = open(CHAT)
  pc.line = undefined
  arrive()
  expect(await next.result).toBe('opened')
  await nextTurn('Next answer')
  expect(streams(CHAT)).toBe(1)
  expect(next.shown()).toContain('Next answer')
  expect(late.shown()).toBe('[]')
})

it('a stream that the Host has refused, or that was lost with its connection, needs no end', async () => {
  pc.before = async method => { await record(method); return method === 'codex.app.stream.open' ? 'RATE_LIMITED' : undefined }
  expect(await open(CHAT).result).toBe('RATE_LIMITED')
  pc.before = record
  const release = pc.codex.slowDisk()
  const lost = open(CHAT)
  await vi.advanceTimersByTimeAsync(1_000)
  await pc.disconnect()
  expect(await lost.result).toBe('TRANSPORT_CLOSED')
  release()
  await settle()
  expect(streams(CHAT)).toBe(0)
  expect(asked.filter(method => method.startsWith('codex.app.stream.'))).toEqual(['codex.app.stream.open', 'codex.app.stream.open'])
})

it('requests whose place was given too late do not keep it, and fail without waiting for anything else', async () => {
  let arrive!: () => void
  const busy = () => { pc.line = new Promise(resolve => { arrive = resolve }) }
  const large = () => client.request('model/list', {}, undefined, true).then(() => 'answered', error => error.code)
  // Neither gets an answer to its first message.
  busy()
  const late = [large(), large()]
  await vi.advanceTimersByTimeAsync(35_000)
  expect(await Promise.all(late)).toEqual(['RPC_TIMEOUT', 'RPC_TIMEOUT'])
  pc.line = undefined
  arrive()
  expect(await Promise.all([large(), large()])).toEqual(['answered', 'answered'])
})

it('what waits for an answer is known by its size, until it is answered or given up', async () => {
  let answer!: () => void
  pc.before = () => new Promise(resolve => { answer = () => resolve(undefined) })
  expect(core.unansweredBytes()).toBe(0)
  const large = core.rpc('harness.transport.describe', { words: 'x'.repeat(100_000) }).catch(() => undefined)
  expect(core.unansweredBytes()).toBeGreaterThan(100_000)
  await vi.advanceTimersByTimeAsync(0)
  answer()
  await large
  expect(core.unansweredBytes()).toBe(0)
  const leaving = new AbortController()
  const left = core.rpc('harness.transport.describe', {}, leaving.signal).catch(error => error.code)
  expect(core.unansweredBytes()).toBeGreaterThan(0)
  leaving.abort()
  expect(await left).toBe('RPC_ABORTED')
  expect(core.unansweredBytes()).toBe(0)
})

it('what opens too late for a phone of an earlier version, which only stops waiting, is not kept for it', async () => {
  const release = pc.codex.slowDisk()
  const opening = core.rpc('codex.app.stream.open', { streamId: 'given-up', threadId: CHAT, timeline: {} }).catch(error => error.code)
  await vi.advanceTimersByTimeAsync(35_000)
  expect(await opening).toBe('RPC_TIMEOUT')
  release()
  await nextTurn('Next answer')
  expect(streams(CHAT)).toBe(0)
  expect(updates()).toBe(0)
})
