import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { strings } from '../src/locales/i18n'
import type { ChatImage, ChatMessage } from '../src/types'
import { image, png, text } from './helpers/codex-pc.mjs'
import { app, picked, SESSION, settle, setUp, startApp, useTestPc, type Phone } from './helpers/codex-phone'

// The real Host and the whole state of the real app in one process.
vi.setConfig({ testTimeout: 60_000 })
useTestPc()

const bytesSent = () => app.pc.sent.reduce((total, [, bytes]) => total + bytes, 0)
const largest = () => Math.max(...app.pc.sent.map(([, bytes]) => bytes))
const promptsAtCodex = () => app.pc.codex.calls.filter(({ method }) => method === 'turn/start' || method === 'turn/steer')

const sendFile = async (phone: Phone, words: string, name?: string) => {
  const sending = phone.get().sendMessage(words, [], undefined, name === undefined ? [] : [{ path: `uploads/${name}`, name, source: 'upload' }])
  await settle(phone)
  return sending
}
/** The name of the file of every prompt. */
const filesOf = (phone: Phone) => phone.rows().flatMap(row => row.kind === 'message' && row.role === 'user' ? [row.files?.map(({ name }) => name).join()] : [])

// The second Host does not keep the order. There the app still joins what it has with pages of the history.
const HOSTS = [['the order of the PC', { timeline: true }], ['a Host of an earlier version', { timeline: false }]] as const

describe('order', () => {
  it.each(HOSTS)('with %s four rounds with two pictures each and one without stay in order, live, after a disconnect and after restarts', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    const expected: string[] = []
    for (let round = 1; round <= 5; round += 1) {
      const pictures = round < 5 ? [picked(72_000, 2 * round), picked(72_000, 2 * round + 1)] : []
      expect(await phone.send(`Question ${round}`, pictures)).toBe('sent')
      app.pc.codex.say(`Answer ${round}`)
      app.pc.codex.finish()
      await settle(phone)
      expected.push(`Question ${round}${round < 5 ? ' +2' : ''}`, `Answer ${round}`)
      expect(phone.seen()).toEqual(expected)
    }
    await app.pc.disconnect()
    await settle(phone)
    expect(phone.seen()).toEqual(expected)
    await phone.show()
    expect(phone.seen()).toEqual(expected)
    phone = await phone.startAgain()
    await phone.show()
    expect(phone.seen()).toEqual(expected)
    // Now CodeX has other ids for all messages.
    await app.pc.restart()
    await phone.show()
    expect(phone.seen()).toEqual(expected)
    phone = await phone.startAgain()
    await phone.show()
    expect(phone.seen()).toEqual(expected)
    expect(phone.rows().every(({ id }) => !id.startsWith('local:'))).toBe(true)
  })

  it.each(HOSTS)('with %s twenty rounds are forty messages, live and after a restart page by page', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    const expected: string[] = []
    for (let round = 1; round <= 20; round += 1) {
      const withPictures = round % 5 !== 0
      app.pc.codex.turn([text(`Question ${round}`), ...withPictures ? [image(72_000, round), image(72_000, 100 + round)] : []], `Answer ${round}`)
      await settle(phone)
      expected.push(`Question ${round}${withPictures ? ' +2' : ''}`, `Answer ${round}`)
      expect(phone.seen()).toEqual(expected)
    }
    for (const restart of [async () => {}, () => app.pc.restart()]) {
      phone = await phone.startAgain()
      await restart()
      app.pc.sent.length = 0
      await phone.show()
      // The latest part comes first, without the bytes of the pictures.
      expect(phone.seen()).toEqual(expected.slice(-phone.rows().length))
      expect(phone.get().historyHasMore).toBe(true)
      expect(bytesSent()).toBeLessThan(40_000)
      await phone.showAll()
      expect(phone.seen()).toEqual(expected)
      expect(new Set(phone.rows().map(({ id }) => id)).size).toBe(40)
      // To look again does not take them away.
      await phone.show()
      expect(phone.seen()).toEqual(expected)
    }
  })

  // Not every version of CodeX stores when a turn began, and one could ignore the direction in which a chat is read.
  it.each([
    [2, 1, true], [2, 0, true], [24, 15, true], [24, 0, true], [24, 24, true],
    [2, 1, false], [2, 0, false], [24, 15, false], [24, 0, false], [24, 24, false],
  ])('%d rounds stand in their order on every page if only the first %d have a time (with a direction: %s)', async (rounds, timed, directions) => {
    await setUp({ directions, uuids: true })
    let phone = await startApp()
    const expected: string[] = []
    for (let round = 1; round <= rounds; round += 1) {
      app.pc.codex.elsewhere([text(`Question ${round}`), image(72_000, round)], `Answer ${round}`, round <= timed)
      expected.push(`Question ${round} +1`, `Answer ${round}`)
    }
    const look = async () => {
      await phone.show()
      expect(phone.seen().length).toBeGreaterThanOrEqual(Math.min(expected.length, 16))
      for (;;) {
        expect(phone.seen()).toEqual(expected.slice(-phone.seen().length))
        if (!phone.get().historyHasMore) break
        const before = phone.seen().length
        const loading = phone.get().loadOlderHistory()
        await settle(phone)
        await loading
        expect(phone.seen().length).toBeGreaterThan(before)
      }
      expect(phone.seen()).toEqual(expected)
    }
    await look()
    // Every message has its own picture, also when it has to be read again.
    app.pc.codex.domain.payloads.kept.clear()
    for (const round of [1, rounds]) {
      const loaded = phone.load(phone.row(`Question ${round}`).images![0]!)
      await settle(phone)
      expect(await loaded === `data:image/png;base64,${png(72_000, round)}`).toBe(true)
    }
    // The chat goes on, and the PC program starts again.
    app.pc.codex.turn([text('Next')], 'Next answer')
    await settle(phone)
    expected.push('Next', 'Next answer')
    expect(phone.seen()).toEqual(expected)
    await app.pc.restart()
    phone = await phone.startAgain()
    await look()
  })

  it.each(HOSTS)('with %s what CodeX has not stored yet stays when the app starts again, and is there once afterwards', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    const again = async (expected: string[]) => {
      phone = await phone.startAgain()
      await phone.show()
      expect(phone.seen()).toEqual(expected)
    }
    app.pc.codex.turn([text('Question')], 'Answer')
    // A whole turn.
    await phone.send('Go on', [picked(3_000, 1)])
    app.pc.codex.say('Another answer')
    app.pc.codex.finish()
    await settle(phone)
    const expected = ['Question', 'Answer', 'Go on +1', 'Another answer']
    const [turn] = app.pc.codex.turns.splice(-1)
    await again(expected)
    app.pc.codex.turns.push(turn!)
    await again(expected)
    // The last prompt of a turn that is running.
    await phone.send('Build it')
    app.pc.codex.say('Working')
    await settle(phone)
    await phone.send('And test it', [picked(3_000, 2)])
    expected.push('Build it', 'Working', 'And test it +1')
    const [added] = app.pc.codex.last().items.splice(-1)
    await again(expected)
    app.pc.codex.last().items.push(added!)
    app.pc.codex.finish()
    await again(expected)
  })

  it.each(HOSTS)('with %s a very long prompt and the files of a prompt are the same after restarts', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    // The phone keeps only the first part of such a text on its disk.
    const long = 'word '.repeat(8_000)
    const files = [{ path: '/project/a.txt', name: 'a.txt', source: 'upload' as const }]
    for (const prompt of [`${long}one`, `${long}two`]) {
      const sending = phone.get().sendMessage(prompt, [], undefined, files)
      await settle(phone)
      expect(await sending).toBe('sent')
      app.pc.codex.say('Answer')
      app.pc.codex.finish()
      await settle(phone)
    }
    const shown = () => phone.rows().map(row => row.kind === 'message' && [row.role, row.text.slice(long.length) || row.text, row.files])
    const expected = [['user', 'one', files], ['assistant', 'Answer', undefined], ['user', 'two', files], ['assistant', 'Answer', undefined]]
    expect(shown()).toEqual(expected)
    for (const restart of [async () => {}, () => app.pc.restart(), async () => {}]) {
      phone = await phone.startAgain()
      await restart()
      await phone.show()
      expect(shown()).toEqual(expected)
    }
  })

  it.each(HOSTS)('with %s every prompt of a turn keeps its own files, also among equal words', async (_name, options) => {
    // Of the long ones the phone keeps only a part that is the same.
    const long = 'A'.repeat(33_000)
    for (const words of [['Go on', 'Go on'], [`${long}0`, `${long}1`]]) for (const names of [['first.txt', 'second.txt'], [undefined, 'second.txt']]) {
      await setUp(options)
      let phone = await startApp()
      await phone.show()
      for (const [at, name] of names.entries()) {
        expect(await sendFile(phone, words[at]!, name)).toBe('sent')
        app.pc.codex.say(`Answer ${at}`)
        await settle(phone)
        expect(filesOf(phone)).toEqual(names.slice(0, at + 1))
      }
      app.pc.codex.finish()
      await settle(phone)
      expect(filesOf(phone)).toEqual(names)
      for (const restart of [() => app.pc.restart(), async () => {}, () => app.pc.restart()]) {
        phone = await phone.startAgain()
        await restart()
        await phone.show()
        expect(filesOf(phone)).toEqual(names)
      }
      await app.pc.restart()
      await phone.show()
      expect(filesOf(phone)).toEqual(names)
    }
  })

  it.each(HOSTS)('with %s a prompt has no files rather than those of another one, if the phone has not kept the whole turn', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    await sendFile(phone, 'Start')
    await sendFile(phone, 'Go on', 'first.txt')
    for (let at = 0; at < 30; at += 1) app.pc.codex.say(`Answer ${at}`)
    await sendFile(phone, 'Go on', 'second.txt')
    app.pc.codex.finish()
    await settle(phone)
    expect(filesOf(phone)).toEqual([undefined, 'first.txt', 'second.txt'])
    phone = await phone.startAgain()
    await app.pc.restart()
    await phone.show()
    expect(filesOf(phone)).toEqual([undefined, undefined, undefined])
  })

  it('equal words of another device in the same turn have no files', async () => {
    let phone = await startApp()
    await phone.show()
    await sendFile(phone, 'Start')
    app.pc.codex.steer([text('Go on')])
    await settle(phone)
    await sendFile(phone, 'Go on', 'mine.txt')
    app.pc.codex.say('Answer')
    await settle(phone)
    expect(filesOf(phone)).toEqual([undefined, undefined, 'mine.txt'])
    phone = await phone.startAgain()
    app.pc.codex.steer([text('Go on')])
    app.pc.codex.finish()
    await app.pc.restart()
    await phone.show()
    expect(filesOf(phone)).toEqual([undefined, undefined, 'mine.txt', undefined])
  })

  it.each(HOSTS)('with %s an answer that ends while the phone is away is there once', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    const expected: string[] = []
    for (const leave of [() => app.pc.disconnect(), async () => { phone = await phone.startAgain() }]) {
      expect(await phone.send('Question', [picked(3_000, 1), picked(3_000, 2)])).toBe('sent')
      const answer = app.pc.codex.answer()
      answer.more('One two')
      await settle(phone)
      expect(phone.seen()).toEqual([...expected, 'Question +2', 'One two …'])
      await leave()
      answer.more(' three')
      answer.done()
      app.pc.codex.finish()
      await phone.show()
      expected.push('Question +2', 'One two three')
      expect(phone.seen()).toEqual(expected)
    }
  })

  it('the chat stays the same when the PC program is updated, or replaced by an earlier version', async () => {
    let phone = await startApp()
    await phone.show()
    const expected: string[] = []
    for (const [round, timeline] of [true, false, true, false, false, true].entries()) {
      app.pc.timeline = timeline
      await app.pc.restart()
      if (round > 3) phone = await phone.startAgain()
      await phone.show()
      expect(phone.seen()).toEqual(expected)
      expect(await phone.send(`Question ${round}`, [picked(3_000, round)])).toBe('sent')
      app.pc.codex.say(`Answer ${round}`)
      app.pc.codex.finish()
      await settle(phone)
      expected.push(`Question ${round} +1`, `Answer ${round}`)
      expect(phone.seen()).toEqual(expected)
    }
  })

  it('equal words in several turns, and in one turn, stay several messages', async () => {
    let phone = await startApp()
    await phone.show()
    for (let round = 1; round <= 3; round += 1) {
      await phone.send('Go on')
      app.pc.codex.say(`Part ${round}`)
      if (round === 2) {
        expect(await phone.send('Go on')).toBe('sent')
        app.pc.codex.say('And more')
      }
      app.pc.codex.finish()
      await settle(phone)
    }
    const expected = ['Go on', 'Part 1', 'Go on', 'Part 2', 'Go on', 'And more', 'Go on', 'Part 3']
    expect(phone.seen()).toEqual(expected)
    phone = await phone.startAgain()
    await app.pc.restart()
    await phone.show()
    expect(phone.seen()).toEqual(expected)
  })

  it('what the app has kept is shown until the PC answers, and then the chat is what the PC has', async () => {
    let phone = await startApp()
    await phone.show()
    for (const round of [1, 2, 3]) app.pc.codex.turn([text(`Question ${round}`)], `Answer ${round}`)
    await settle(phone)
    const kept = ['Question 1', 'Answer 1', 'Question 2', 'Answer 2', 'Question 3', 'Answer 3']
    expect(phone.seen()).toEqual(kept)
    phone = await phone.startAgain()
    // Meanwhile the last two turns were taken back, and another program went on from there.
    app.pc.codex.turns.splice(1)
    app.pc.codex.elsewhere([text('Another question')], 'Another answer')
    await app.pc.restart()
    // Without a connection the kept rows can be read.
    await phone.open()
    expect(phone.seen()).toEqual(kept)
    await phone.show()
    expect(phone.seen()).toEqual(['Question 1', 'Answer 1', 'Another question', 'Another answer'])
  })
})

describe('opening', () => {
  const unhandled = vi.fn()
  beforeEach(() => {
    unhandled.mockClear()
    process.on('unhandledRejection', unhandled)
  })
  afterEach(() => {
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  const openStreams = (threadId = 'thread-1') => app.pc.codex.domain.timelines.timelines.get(threadId)?.followers.size ?? 0
  /** The chat is read while its stream is opened. Here the PC needs longer for the first, and refuses these requests once. */
  const slowRead = (...refused: string[]) => {
    app.pc.before = async (method, params) => {
      const name = method === 'codex.app.call' ? params.method : method
      if (name === 'thread/read') await new Promise(resolve => setTimeout(resolve, 150))
      if (!refused.includes(name)) return undefined
      refused.splice(refused.indexOf(name), 1)
      return 'REQUEST_CONFLICT'
    }
  }

  /** The next probes of the first connection need so many ms. Returns how many there were. */
  const slowProbes = (...delays: number[]) => {
    let probes = 0
    app.pc.before = async method => {
      if (method === 'harness.transport.describe' && app.pc.connections === 1) await new Promise(resolve => setTimeout(resolve, delays[probes++] ?? 0))
      return undefined
    }
    return () => probes
  }
  /** A connection that is given up cannot be made again. */
  const noOtherWay = () => {
    app.pc.dial = vi.fn(() => Promise.reject(Object.assign(new Error('Not reachable'), { code: 'CONNECTION_FAILED' })))
    return app.pc.dial
  }

  // The first is refused at once, long before the chat has been read. The second when the stream is open.
  it.each(['codex.app.stream.open', 'thread/read'])('without %s it fails and leaves no stream, and the next time it works', async refused => {
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.connect()
    slowRead(refused)
    const opened = phone.open()
    await settle(phone)
    expect(await opened).toBe(false)
    expect(phone.get()).toMatchObject({ error: expect.any(String), busyAction: undefined, codexReadySessionId: undefined })
    expect(openStreams()).toBe(0)
    await phone.show()
    expect(phone.seen()).toEqual(['Question', 'Answer'])
    expect(openStreams()).toBe(1)
  })

  it('whenever another opening replaces it, it closes the stream that it has opened', async () => {
    for (let moments = 0; moments < 21; moments += 1) {
      await setUp()
      const phone = await startApp()
      app.pc.codex.turn([text('Question')], 'Answer')
      await phone.connect()
      slowRead()
      const replaced = phone.open()
      // At first each step counts. Then the chat is being read.
      for (let moment = 0; moment < moments; moment += 1) await (moment < 16 ? Promise.resolve() : vi.advanceTimersByTimeAsync(25))
      const opened = phone.open()
      await settle(phone)
      expect([await replaced, await opened]).toEqual([false, true])
      expect(phone.seen()).toEqual(['Question', 'Answer'])
      expect(openStreams()).toBe(1)
    }
  })

  // A phone waits 35 s for an answer. The second attempt gets it, or one that nobody has to ask for.
  it.each([40, 80])('a chat that the PC has read only after %d s keeps the connection, and appears by itself', async seconds => {
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.connect()
    const release = app.pc.codex.slowDisk()
    const opened = phone.open()
    await vi.advanceTimersByTimeAsync(seconds * 1_000)
    if (seconds > 70) {
      expect(await opened).toBe(false)
      expect(phone.get()).toMatchObject({ connection: { phase: 'connected' }, selectedSession: { sessionId: SESSION }, error: strings.errors.RPC_TIMEOUT })
    }
    release()
    await settle(phone)
    expect(await opened).toBe(seconds < 70)
    expect(phone.get()).toMatchObject({ error: undefined, busyAction: undefined, codexReadySessionId: SESSION })
    expect(phone.seen()).toEqual(['Question', 'Answer'])
    expect(app.pc.connections).toBe(1)
    expect(openStreams()).toBe(1)
  })

  // The phone waits 5 s for a probe. One that comes late says no more about the connection than the slow chat.
  it.each([[4_600, 1], [5_300, 2]])('a connection on which a probe needs %d ms stays, and the chat appears', async (delay, expected) => {
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.connect()
    const probes = slowProbes(delay)
    const dial = noOtherWay()
    const release = app.pc.codex.slowDisk()
    const opened = phone.open()
    await vi.advanceTimersByTimeAsync(42_000)
    release()
    await settle(phone)
    expect(await opened).toBe(true)
    expect(phone.get()).toMatchObject({ connection: { phase: 'connected' }, error: undefined, codexReadySessionId: SESSION })
    expect(phone.seen()).toEqual(['Question', 'Answer'])
    expect(probes()).toBe(expected)
    expect(dial).not.toHaveBeenCalled()
    expect(openStreams()).toBe(1)
  })

  it.each([true, false])('a connection on which two probes in a row are not answered is made again once, if it can: %s', async reachable => {
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.connect()
    app.pc.before = () => app.pc.connections === 1 ? new Promise(() => {}) : Promise.resolve(undefined)
    const dial = reachable ? vi.spyOn(app.pc, 'dial') : noOtherWay()
    const opened = phone.open()
    await vi.advanceTimersByTimeAsync(44_000)
    expect(dial).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(76_000)
    await settle(phone)
    expect(await opened).toBe(reachable)
    expect(dial).toHaveBeenCalledOnce()
    expect(phone.get()).toMatchObject({ connection: { phase: reachable ? 'connected' : 'offline' }, busyAction: undefined })
    expect(phone.seen()).toEqual(reachable ? ['Question', 'Answer'] : [])
    expect(openStreams()).toBe(reachable ? 1 : 0)
  })

  it.each(['chat', 'PC'])('another %s that is chosen while a probe fails ends the recovery of the first chat', async chosen => {
    await setUp({ others: ['thread-2'] })
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.connect()
    const probes = slowProbes(5_300, 5_300)
    const release = app.pc.codex.slowDisk()
    const left = phone.open()
    await vi.advanceTimersByTimeAsync(37_000)
    expect(probes()).toBe(1)
    const other = { ...phone.get().selectedDevice!, deviceId: 'pc-2', identityKey: 'pc-2-key' }
    const next = chosen === 'chat' ? phone.open('thread-2') : phone.get().connectDevice(other)
    await vi.advanceTimersByTimeAsync(4_000)
    release()
    await settle(phone)
    expect([await left, await next]).toEqual([false, true])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(phone.get()).toMatchObject({
      connection: { phase: 'connected' }, error: undefined, busyAction: undefined,
      selectedDevice: { deviceId: chosen === 'chat' ? 'pc' : 'pc-2' }, codexReadySessionId: chosen === 'chat' ? 'codex:thread-2' : undefined,
    })
    expect(probes()).toBe(1)
    expect(app.pc.connections).toBe(chosen === 'chat' ? 1 : 2)
    expect(openStreams()).toBe(0)
  })

  describe('a chat that is chosen while the phone connects again', () => {
    /** The first connection does not open the other chat, and answers no probe. The next one is only made when `connect` is called. */
    async function connectsAgain() {
      await setUp({ others: ['thread-2'] })
      const phone = await startApp()
      app.pc.codex.turn([text('Question')], 'Answer')
      await phone.show()
      const asked: string[] = []
      app.pc.before = (method, params) => {
        if (method === 'codex.app.stream.open') asked.push(String(params.threadId))
        const isAnswered = app.pc.connections > 1 || !['codex.app.stream.open', 'harness.transport.describe'].includes(method)
        return isAnswered ? Promise.resolve(undefined) : new Promise(() => {})
      }
      const { dial } = app.pc
      let connect!: (error?: Error) => void
      const answered = new Promise<void>((resolve, reject) => { connect = error => error === undefined ? resolve() : reject(error) })
      app.pc.dial = vi.fn(() => answered.then(() => dial()))
      const slow = phone.open('thread-2')
      await vi.advanceTimersByTimeAsync(46_000)
      expect(phone.get()).toMatchObject({ connection: { phase: 'connecting' }, selectedSession: { sessionId: 'codex:thread-2' } })
      // Meanwhile both chats go on. The phone only learns this when it reads them.
      app.pc.codex.turn([text('Next')], 'Next answer')
      return { phone, asked, slow, connect, dial }
    }
    /** The chat is on the screen, and only this one is read. The first one goes on live. */
    async function expectOpen(phone: Phone, threadId: string) {
      const sessionId = `codex:${threadId}`
      expect(phone.get()).toMatchObject({
        connection: { phase: 'connected' }, selectedSession: { sessionId }, codexReadySessionId: sessionId, busyAction: undefined, error: undefined,
      })
      expect([openStreams('thread-1'), openStreams('thread-2')]).toEqual(threadId === 'thread-1' ? [1, 0] : [0, 1])
      const texts = () => (phone.get().messages[sessionId] ?? []).map(row => row.kind === 'message' && row.text)
      expect(texts()).toEqual(['Question', 'Answer', 'Next', 'Next answer'])
      if (threadId !== 'thread-1') return
      app.pc.codex.turn([text('Live')], 'Live answer')
      await settle(phone)
      expect(texts().slice(-3)).toEqual(['Next answer', 'Live', 'Live answer'])
    }

    it.each([
      ['another one', ['thread-1']], ['the same one', ['thread-2']],
      ['another one and then the first', ['thread-1', 'thread-2']], ['the first and then another one', ['thread-2', 'thread-1']],
    ])('is read, once, and stays: %s', async (_name, choices) => {
      const { phone, asked, slow, connect } = await connectsAgain()
      const chosen = choices.at(-1)!
      for (const threadId of choices) expect(await phone.open(threadId)).toBe(true)
      expect(phone.get().selectedSession?.sessionId).toBe(`codex:${chosen}`)
      connect()
      await settle(phone)
      await slow
      await expectOpen(phone, chosen)
      expect(asked).toEqual(['thread-2', chosen])
      expect(app.pc.connections).toBe(2)
    })

    it('shows what the phone has kept if there is no connection, and is read with the next one', async () => {
      const { phone, asked, slow, connect, dial } = await connectsAgain()
      expect(await phone.open()).toBe(true)
      connect(Object.assign(new Error('Not reachable'), { code: 'CONNECTION_FAILED' }))
      await settle(phone)
      expect(await slow).toBe(false)
      expect(phone.get()).toMatchObject({ connection: { phase: 'offline' }, selectedSession: { sessionId: SESSION }, busyAction: undefined })
      // Only the failure of the connection is shown, not that of the chat that was left.
      expect(phone.get().error).toBe(phone.get().connection.error)
      expect(phone.seen()).toEqual(['Question', 'Answer'])
      expect(asked).toEqual(['thread-2'])
      app.pc.dial = dial
      const again = phone.get().reconnect()
      await settle(phone)
      expect(await again).toBe(true)
      await expectOpen(phone, 'thread-1')
      expect(asked).toEqual(['thread-2', 'thread-1'])
    })

    it('is read once if it is chosen in the moment in which the connection is there', async () => {
      const { phone, asked, slow, connect } = await connectsAgain()
      const { useAppStore } = await import('../src/state/store')
      let opened: Promise<boolean> | undefined
      const stop = useAppStore.subscribe(({ connection }) => {
        if (connection.phase !== 'connected') return
        stop()
        opened = phone.open()
      })
      connect()
      await settle(phone)
      expect([await slow, await opened]).toEqual([false, true])
      await expectOpen(phone, 'thread-1')
      expect(asked).toEqual(['thread-2', 'thread-1'])
    })

    it('is not read any more on another PC', async () => {
      const { phone, asked, slow, connect } = await connectsAgain()
      expect(await phone.open()).toBe(true)
      const next = phone.get().connectDevice({ ...phone.get().selectedDevice!, deviceId: 'pc-2', identityKey: 'pc-2-key' })
      connect()
      await settle(phone)
      expect([await slow, await next]).toEqual([false, true])
      expect(phone.get()).toMatchObject({ connection: { phase: 'connected' }, selectedDevice: { deviceId: 'pc-2' }, busyAction: undefined, error: undefined })
      expect(phone.get().selectedSession).toBeUndefined()
      expect(asked).toEqual(['thread-2'])
    })
  })

  it('a chat that is left while the PC reads it is given up at once, and the next one opens', async () => {
    await setUp({ others: ['thread-2'] })
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.connect()
    const release = app.pc.codex.slowDisk()
    const left = phone.open()
    await vi.advanceTimersByTimeAsync(1_000)
    const opened = phone.open('thread-2')
    await vi.advanceTimersByTimeAsync(39_000)
    release()
    await settle(phone)
    expect([await left, await opened]).toEqual([false, true])
    expect(phone.get()).toMatchObject({ error: undefined, codexReadySessionId: 'codex:thread-2' })
    expect([openStreams('thread-1'), openStreams('thread-2')]).toEqual([0, 1])
    expect(app.pc.connections).toBe(1)
  })

  it('a stream that was lost is opened again, also if that is refused at first', async () => {
    const phone = await startApp()
    app.pc.codex.turn([text('Question')], 'Answer')
    await phone.show()
    slowRead('codex.app.stream.open')
    app.pc.codex.app.lost('CODEX_EXITED')
    await settle(phone)
    expect(phone.get().codexReadySessionId).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5_000)
    await settle(phone)
    expect(phone.get()).toMatchObject({ error: undefined, codexReadySessionId: SESSION })
    app.pc.codex.turn([text('Next')], 'Next answer')
    await settle(phone)
    expect(phone.seen()).toEqual(['Question', 'Answer', 'Next', 'Next answer'])
    expect(openStreams()).toBe(1)
  })
})

describe('live', () => {
  it('two pictures of 1.65 MB each arrive as references, the stream goes on, and each can be loaded', async () => {
    const phone = await startApp()
    await phone.show()
    // CodeX repeats both in item/started, item/completed and turn/completed. Each of these is over the limit of 4 MiB.
    app.pc.codex.begin([text('Look'), image(1_650_000, 1), image(1_650_000, 2)])
    app.pc.codex.say('Two pictures')
    app.pc.codex.finish()
    await settle(phone)
    expect(phone.seen()).toEqual(['Look +2', 'Two pictures'])
    expect(phone.get().selectedSession?.running).toBe(false)
    expect(largest()).toBeLessThan(20_000)
    const { images } = phone.row('Look')
    expect(images!.map(({ uri, bytes }) => [uri, bytes])).toEqual([[undefined, 1_650_000], [undefined, 1_650_000]])
    const loaded = Promise.all(images!.map(picture => phone.load(picture)))
    await settle(phone)
    expect((await loaded).map(uri => uri === `data:image/png;base64,${png(1_650_000, 1)}` ? 1 : uri === `data:image/png;base64,${png(1_650_000, 2)}` ? 2 : 0)).toEqual([1, 2])
    expect(largest()).toBeLessThan(1024 * 1024)
    // The stream has survived all of it.
    app.pc.codex.turn([text('Thanks')], 'Welcome')
    await settle(phone)
    expect(phone.seen()).toEqual(['Look +2', 'Two pictures', 'Thanks', 'Welcome'])
  })

  it('pictures that leave the screen while they load make room for the next ones, and for a prompt', async () => {
    const phone = await startApp()
    await phone.show()
    const sizes = [1_340_000, 1_430_000, 1_550_000]
    app.pc.codex.turn([text('Look'), ...sizes.map(image)], 'Three pictures')
    await settle(phone)
    const pictures = phone.row('Look').images!
    /** The user goes on when the first request for the picture is on its way. */
    const pass = async (picture: ChatImage) => {
      const left = new AbortController()
      const loading = phone.load(picture, left.signal).catch(({ code }) => code)
      await Promise.resolve()
      await Promise.resolve()
      left.abort()
      return loading
    }
    for (const picture of pictures.slice(0, 2)) {
      const passed = pass(picture)
      await settle(phone)
      expect(await passed).toBe('RPC_ABORTED')
    }
    // Also when nothing had the time to come back in between.
    for (let time = 0; time < 5; time += 1) expect(await pass(pictures[time % 3]!)).toBe('RPC_ABORTED')
    const loaded = phone.load(pictures[2]!)
    await settle(phone)
    expect(await loaded === `data:image/png;base64,${png(1_550_000, 2)}`).toBe(true)
    expect(await phone.send('And this one?', [picked(72_000, 4)])).toBe('sent')
  })

  // Each of these pictures is more than one answer holds, so the PC keeps the rest until it has been fetched.
  it.each(['open', 'chunk', 'commit', 'read'])('a picture that nobody wants any more during "%s" leaves nothing behind on the PC', async step => {
    const phone = await startApp()
    await phone.show()
    app.pc.codex.turn([text('Look'), ...[1, 2, 3].map(fill => image(1_650_000, fill))], 'Three pictures')
    await settle(phone)
    const [first, second, third] = phone.row('Look').images!
    for (const picture of [first!, second!]) {
      const left = new AbortController()
      app.pc.before = async method => { if (method === `codex.app.transfer.${step}`) left.abort(); return undefined }
      const loading = phone.load(picture, left.signal).catch(({ code }) => code)
      await settle(phone)
      expect(left.signal.aborted).toBe(true)
      expect(await loading).toBe('RPC_ABORTED')
    }
    app.pc.before = undefined
    const loaded = phone.load(third!)
    await settle(phone)
    expect(await loaded === `data:image/png;base64,${png(1_650_000, 3)}`).toBe(true)
    expect(await phone.send('And this one?', [picked(72_000, 4)])).toBe('sent')
  })

  it('a connection that breaks in the middle of an answer goes on where it had stopped', async () => {
    const phone = await startApp()
    for (let round = 1; round <= 5; round += 1) app.pc.codex.turn([text(`Question ${round}`)], `${round} `.repeat(4_000))
    await phone.show()
    await phone.send('And now?')
    const answer = app.pc.codex.answer()
    answer.more('One ')
    await settle(phone)
    expect(phone.seen().slice(-2)).toEqual(['And now?', 'One  …'])
    // The next update is lost together with the connection.
    app.pc.loseAfter = 0
    answer.more('two ')
    await settle(phone)
    answer.more('three')
    app.pc.codex.tool({ type: 'commandExecution', command: 'ls', status: 'completed', aggregatedOutput: 'a b c', exitCode: 0 })
    app.pc.sent.length = 0
    await phone.show()
    expect(phone.seen().slice(-3)).toEqual(['And now?', 'One two three …', '[ls]'])
    expect(phone.rows()).toHaveLength(13)
    // The five long answers were not sent again.
    expect(bytesSent()).toBeLessThan(8_000)
    answer.done()
    app.pc.codex.finish()
    await settle(phone)
    expect(phone.seen().slice(-3)).toEqual(['And now?', 'One two three', '[ls]'])
    expect(phone.get().selectedSession?.running).toBe(false)
  })

  it('a turn that is taken back disappears, and what comes instead has its place', async () => {
    const phone = await startApp()
    await phone.show()
    for (const round of [1, 2]) app.pc.codex.turn([text(`Question ${round}`), image(72_000, round)], `Answer ${round}`)
    await settle(phone)
    const [, second] = phone.rows().flatMap(row => row.kind === 'message' ? row.images ?? [] : [])
    // What is missing right after its end may not be written yet.
    await vi.advanceTimersByTimeAsync(3_000)
    app.pc.codex.turns.splice(-1)
    app.pc.codex.turn([text('Question 2'), image(72_000, 9)], 'Another answer')
    await settle(phone)
    await phone.show()
    expect(phone.seen()).toEqual(['Question 1 +1', 'Answer 1', 'Question 2 +1', 'Another answer'])
    // The picture has the same place and size, but another content.
    const replaced = phone.row('Question 2').images![0]!
    expect(replaced.attachmentId).not.toBe(second!.attachmentId)
    const loaded = phone.load(replaced)
    await settle(phone)
    expect(await loaded === `data:image/png;base64,${png(72_000, 9)}`).toBe(true)
  })

  it('after an update that does not fit the chat is loaded again', async () => {
    const phone = await startApp()
    await phone.show()
    app.pc.codex.turn([text('Question')], 'Answer')
    await settle(phone)
    phone.get().handleCodexFrames([{ method: 'dsh/timeline', params: { epoch: 'other', base: 5, revision: 6, activeTurnId: null, changes: [] } }])
    app.pc.codex.turn([text('Next')], 'Next answer')
    await vi.advanceTimersByTimeAsync(1_000)
    await settle(phone)
    expect(phone.seen()).toEqual(['Question', 'Answer', 'Next', 'Next answer'])
    expect(phone.get().codexReadySessionId).toBe(SESSION)
  })

  it('a very long message is shortened until all of it is wanted', async () => {
    let phone = await startApp()
    await phone.show()
    const words = 'word '.repeat(200_000).trim()
    const answer = 'answer '.repeat(150_000).trim()
    app.pc.codex.turn([text(words), image(3_000, 1)], answer)
    app.pc.codex.turn([text('Next')], 'Answer')
    await settle(phone)
    const load = async (row: ChatMessage, signal = new AbortController().signal) => {
      const loading = phone.get().loadWholeMessage(row, signal).then(() => 'loaded', ({ code }) => code ?? 'failed')
      await settle(phone)
      return loading
    }
    const start = async () => { phone = await phone.startAgain(); await app.pc.restart(); await phone.show(); await phone.showAll() }
    for (const begin of [async () => {}, start]) {
      await begin()
      const before = phone.rows() as ChatMessage[]
      const [long, longAnswer] = before
      for (const [row, all] of [[long!, words], [longAnswer!, answer]] as const) {
        expect(row.text.length).toBeLessThan(300_000)
        expect(all.startsWith(row.text.slice(0, 200_000))).toBe(true)
        expect(row.remoteDetail).toBeDefined()
      }
      // Twice the user leaves while it is on its way.
      for (let time = 0; time < 2; time += 1) {
        const left = new AbortController()
        const passed = load(long!, left.signal)
        await Promise.resolve()
        left.abort()
        expect(await passed).toBe('RPC_ABORTED')
      }
      // Once the connection breaks. The rows that are left can still be read, and tell that there is more.
      const broken = load(long!)
      await app.pc.disconnect()
      expect(await broken).not.toBe('loaded')
      expect(await load(long!)).not.toBe('loaded')
      expect(phone.rows()).toEqual(before)
      await phone.show()
      expect(await load(long!)).toBe('loaded')
      expect(await load(longAnswer!)).toBe('loaded')
      const [whole, wholeAnswer, ...others] = phone.rows() as ChatMessage[]
      expect([whole!.id, wholeAnswer!.id]).toEqual([long!.id, longAnswer!.id])
      expect([whole!.text === words, wholeAnswer!.text === answer]).toEqual([true, true])
      expect([whole!.remoteDetail, wholeAnswer!.remoteDetail, whole!.images]).toEqual([undefined, undefined, long!.images])
      expect(others.map(({ text: value }) => value)).toEqual(['Next', 'Answer'])
    }
  })
})

describe('prompts', () => {
  it('an added instruction stands where CodeX has taken it up', async () => {
    let phone = await startApp()
    await phone.show()
    await phone.send('Build it')
    app.pc.codex.say('Working')
    await settle(phone)
    expect(await phone.send('And test it', [picked(3_000, 5)])).toBe('sent')
    app.pc.codex.say('Testing')
    app.pc.codex.finish()
    await settle(phone)
    const expected = ['Build it', 'Working', 'And test it +1', 'Testing']
    expect(phone.seen()).toEqual(expected)
    expect(promptsAtCodex().map(({ method }) => method)).toEqual(['turn/start', 'turn/steer'])
    phone = await phone.startAgain()
    await app.pc.restart()
    await phone.show()
    expect(phone.seen()).toEqual(expected)
  })

  it.each(HOSTS)('with %s a prompt that meets a turn of another device joins it, and is shown once', async (_name, options) => {
    // With an earlier Host the app does not learn which turn that is, so it cannot add to it.
    const more = options.timeline ? ['And this'] : []
    // The answer of CodeX is faster than what it reports, or slower.
    for (const delay of [0, 200]) {
      await setUp(options)
      let phone = await startApp()
      await phone.show()
      const server = app.pc.codex.app
      const { call } = server
      server.call = async (method, params) => {
        if (method !== 'turn/start') return call.call(server, method, params)
        app.pc.codex.begin([text('From the PC')])
        const result = await call.call(server, method, params)
        await new Promise(resolve => setTimeout(resolve, delay))
        return result
      }
      for (const prompt of ['From the phone', ...more]) expect(await phone.send(prompt)).toBe('sent')
      app.pc.codex.say('All done')
      app.pc.codex.finish()
      await settle(phone)
      for (const look of [async () => {}, () => phone.show(), async () => { phone = await phone.startAgain(); await phone.show() }]) {
        await look()
        expect(phone.seen()).toEqual(['From the PC', 'From the phone', ...more, 'All done'])
        expect(phone.get().selectedSession?.running).toBe(false)
      }
      expect(promptsAtCodex().map(({ method }) => method)).toEqual(['turn/start', ...more.map(() => 'turn/steer')])
    }
  })

  it('a prompt that the PC shows has arrived, even if the answer to it never comes', async () => {
    const phone = await startApp()
    await phone.show()
    const server = app.pc.codex.app
    const { call } = server
    server.call = async (method, params) => {
      const result = await call.call(server, method, params)
      return method === 'turn/start' ? new Promise(() => {}) : result
    }
    const sent = phone.get().sendMessage('Do it')
    await settle(phone)
    expect(phone.seen()).toEqual(['Do it'])
    expect(phone.pending()).toEqual([])
    await vi.advanceTimersByTimeAsync(40_000)
    expect(await sent).toBe('kept')
    app.pc.codex.say('Done')
    app.pc.codex.finish()
    await settle(phone)
    expect(phone.seen()).toEqual(['Do it', 'Done'])
    expect(phone.pending()).toEqual([])
  })

  it('wherever the connection breaks while a prompt is sent, it arrives once or not at all, and is shown once', async () => {
    const outcomes = new Set<string>()
    for (let messages = 0; messages < 8; messages += 1) {
      await setUp()
      const phone = await startApp()
      await phone.show()
      app.pc.loseAfter = messages
      const result = await phone.send('Do it')
      app.pc.loseAfter = undefined
      await phone.show()
      const arrived = promptsAtCodex().length
      outcomes.add(`${result}, ${arrived} at CodeX`)
      expect(phone.seen()).toEqual(arrived === 1 ? ['Do it'] : [])
      expect(phone.pending()).toEqual([])
      if (arrived === 1) app.pc.codex.finish()
      await settle(phone)
      expect(await phone.send('Go on')).toBe('sent')
      expect(phone.seen()).toEqual(arrived === 1 ? ['Do it', 'Go on'] : ['Go on'])
      phone.kill()
    }
    // It was lost on the way there, on the way back, and not at all.
    expect([...outcomes].sort()).toEqual(['kept, 1 at CodeX', 'rejected, 0 at CodeX', 'sent, 1 at CodeX'])
  })

  it.each(HOSTS)('with %s a prompt without an answer stays there once, whatever comes after it', async (_name, options) => {
    await setUp(options)
    let phone = await startApp()
    await phone.show()
    app.pc.before = async (_method, params) => params?.method === 'turn/start' ? new Promise(() => {}) : undefined
    const sent = phone.get().sendMessage('Do it')
    await settle(phone)
    await app.pc.disconnect()
    expect(await sent).toBe('kept')
    app.pc.before = undefined
    await phone.show()
    const others: string[] = []
    const start = async () => { phone = await phone.startAgain() }
    for (const step of [async () => {}, start, async () => { await start(); await app.pc.restart() }]) {
      app.pc.codex.turn([text('Question')], 'Answer')
      await settle(phone)
      others.push('Question', 'Answer')
      await step()
      await phone.show()
      const rows = phone.seen()
      expect(rows.filter(row => row.startsWith('Do it'))).toEqual(['Do it (unconfirmed)'])
      expect(rows.filter(row => !row.startsWith('Do it'))).toEqual(others)
    }
    expect(promptsAtCodex()).toEqual([])
  })

  it('an app that ends while it sends finds out later what became of the prompt', async () => {
    const outcomes = new Set<string>()
    for (let moments = 0; moments < 16; moments += 1) {
      await setUp()
      let phone = await startApp()
      await phone.show()
      void phone.get().sendMessage('Do it')
      for (let moment = 0; moment < moments; moment += 1) await vi.advanceTimersByTimeAsync(0)
      phone.kill()
      await app.pc.disconnect()
      // The PC program starts again as well. It still knows which prompts it has taken.
      await app.pc.codex.settled()
      await app.pc.restart()
      phone = await startApp()
      await phone.show()
      const arrived = app.pc.codex.turns.length
      const waiting = phone.pending().map(prompt => prompt.text)
      outcomes.add(`${arrived} at CodeX, ${waiting.length} without an answer`)
      // It stands in the chat, or in the list of prompts for which the user decides. It is never sent again by itself.
      expect(phone.seen()).toEqual(arrived === 1 ? ['Do it'] : [])
      expect(waiting).toEqual(arrived === 1 ? [] : waiting.slice(0, 1))
      expect(promptsAtCodex()).toEqual([])
      phone.kill()
    }
    expect([...outcomes].sort()).toEqual(['0 at CodeX, 1 without an answer', '1 at CodeX, 0 without an answer'])
  })
})

describe('approvals', () => {
  const ask = (id: number) => app.pc.codex.app.inbound({ kind: 'request', id, method: 'item/commandExecution/requestApproval', params: {
    threadId: 'thread-1', turnId: app.pc.codex.last().id, itemId: app.pc.codex.last().items.at(-1)!.live.id, command: 'rm file',
  } })
  const answers = () => app.pc.codex.calls.filter(({ method }) => method === 'respond').map(({ params }) => params)

  it('a request follows its command, survives a new connection, and is answered once', async () => {
    const phone = await startApp()
    await phone.show()
    await phone.send('Clean up')
    app.pc.codex.tool({ type: 'commandExecution', command: 'rm file', status: 'completed', aggregatedOutput: '', exitCode: 0 })
    ask(1)
    app.pc.codex.say('I have asked')
    await settle(phone)
    const waiting = ['Clean up', '[rm file]', '[approval]', 'I have asked']
    expect(phone.seen()).toEqual(waiting)
    await app.pc.disconnect()
    await phone.show()
    expect(phone.seen()).toEqual(waiting)
    const [request] = phone.rows().flatMap(row => row.kind === 'approval' ? [row.approvalId] : [])
    const answered = phone.get().answerCodex(SESSION, request!, { decision: 'accept' })
    await settle(phone)
    await answered
    expect(answers()).toEqual([{ id: 1, result: { decision: 'accept' } }])
    expect(phone.rows().filter(row => row.kind === 'approval' && row.outcome === undefined)).toEqual([])
    app.pc.codex.finish()
    await settle(phone)
    expect(phone.get().selectedSession?.running).toBe(false)
  })

  it('a request that was not answered ends with its turn', async () => {
    const phone = await startApp()
    await phone.show()
    await phone.send('Clean up')
    app.pc.codex.tool({ type: 'commandExecution', command: 'rm file', status: 'completed', aggregatedOutput: '', exitCode: 0 })
    ask(1)
    await settle(phone)
    await app.pc.disconnect()
    app.pc.codex.finish('interrupted')
    await phone.show()
    expect(phone.rows().filter(row => row.kind === 'approval' && row.outcome === undefined)).toEqual([])
    expect(phone.get().selectedSession?.running).toBe(false)
    expect(answers()).toEqual([])
  })
})

it('a phone that may not see the workspace any more gets nothing of the chat', async () => {
  const phone = await startApp()
  await phone.show()
  app.pc.codex.turn([text('Question')], 'Answer')
  await settle(phone)
  app.pc.codex.root = '/other'
  await app.pc.disconnect()
  app.pc.sent.length = 0
  await phone.connect()
  const opened = phone.open()
  app.pc.codex.turn([text('Secret question')], 'Secret answer')
  await settle(phone)
  await opened
  expect(phone.get().codexReadySessionId).toBeUndefined()
  expect(JSON.stringify(phone.rows())).not.toContain('Secret')
  expect(JSON.stringify(app.pc.sent)).not.toContain('dsh/timeline')
})
