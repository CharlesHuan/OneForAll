import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { CodexAppServerError } from '../src/codex/app-server.ts'
import { PromptReceipts } from '../src/prompt-receipts.ts'
import {
  applyCodexTimelineUpdate, codexTimelineCursor, createCodexTimelineJoiner, prependCodexTimelinePage,
} from '../src/vendor/protocol/index.ts'
import { codexFixture, image, png, text, THREAD } from './codex-fixture.mjs'

/** A phone that keeps exactly what the PC sends, as the app does. */
function timelinePhone(codex, connectionId = 'first', peerDeviceId = 'phone') {
  const { peer, events, frames } = codex.connect(connectionId, peerDeviceId)
  let join = createCodexTimelineJoiner()
  let taken = 0
  let streams = 0
  const phone = {
    peer, events, view: undefined, updates: [], other: [],
    /** Takes what has arrived. An update that does not continue the view would need another snapshot. */
    async take() {
      await codex.settled()
      const arrived = frames().slice(taken)
      taken += arrived.length
      for (const frame of arrived) {
        if (frame.method !== 'dsh/timeline') { phone.other.push(frame); continue }
        const update = join(frame.params)
        if (update === undefined) continue
        phone.updates.push(update)
        phone.view = applyCodexTimelineUpdate(phone.view, update)
        assert.ok(phone.view, `update does not fit: ${JSON.stringify(update).slice(0, 400)}`)
      }
      return phone.view
    },
    /** What had not been taken from the last stream is lost with it. */
    async open(cursor = phone.view && codexTimelineCursor(phone.view)) {
      taken = frames().length
      join = createCodexTimelineJoiner()
      const opened = await peer.openStream({ streamId: `stream-${++streams}`, threadId: THREAD, timeline: cursor ?? {} })
      assert.equal(opened.timeline, true)
      return phone.take()
    },
    close: () => peer.closeStream({ streamId: `stream-${streams}` }),
    async older() {
      const { epoch, turnId, at } = codexTimelineCursor(phone.view)
      let page
      try {
        page = await peer.call({ method: 'dsh/timeline', params: { threadId: THREAD, before: { epoch, turnId, at } } })
      } catch (error) {
        // The order has changed. The new one arrives through the stream.
        if (error.code !== 'REQUEST_CONFLICT') throw error
        await phone.take()
        assert.notEqual(phone.view.epoch, epoch)
        return
      }
      assert.ok(JSON.stringify(page).length < 600 * 1024)
      phone.view = prependCodexTimelinePage(phone.view, page)
      assert.ok(phone.view)
    },
    async all() {
      while (phone.view.hasMore) await phone.older()
      return phone.view
    },
    call: (method, params) => peer.call({ method, params: { threadId: THREAD, ...params } }),
  }
  return phone
}

const words = ({ event }) => (event.data.content ?? event.data.message.content).filter(block => block.type === 'text').map(block => block.text).join('')
/** What a user reads, from top to bottom. */
const spoken = view => view.turns.flatMap(turn => turn.records.filter(({ event }) => event.type.endsWith('/message')).map(words))
const pictures = view => view.turns.flatMap(turn => turn.records.flatMap(({ event }) => event.type === 'user/message' ? event.data.content.filter(block => block.type === 'image') : []))
const ids = view => view.turns.flatMap(turn => turn.records.map(({ event: { type, data } }) => `${type}:${data.id ?? data.callId ?? data.message?.id ?? data.message?.source.callId ?? data.turn}`))
const fresh = async (codex, connectionId = `fresh-${Math.random()}`) => {
  const phone = timelinePhone(codex, connectionId, 'another phone')
  await phone.open()
  await phone.all()
  await phone.close()
  return phone.view
}

test('a chat with many pictures has one order, live, after a phone restart and after a PC restart', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  for (let turn = 1; turn <= 5; turn += 1) {
    const both = turn < 5 ? [image(72_000, 2 * turn), image(72_000, 2 * turn + 1)] : []
    codex.turn([text(`Q${turn}`), ...both], `A${turn}`)
    await phone.take()
  }
  const expected = ['Q1', 'A1', 'Q2', 'A2', 'Q3', 'A3', 'Q4', 'A4', 'Q5', 'A5']
  assert.deepEqual(spoken(phone.view), expected)
  // Ten messages fit on the first page, because the pictures are not part of it.
  assert.ok(phone.events.every(entry => entry.bytes < 8 * 1024))
  const restarted = timelinePhone(codex, 'second')
  await restarted.open()
  assert.deepEqual(restarted.view.turns, phone.view.turns)
  const older = await phone.call('dsh/sessionHistory')
  assert.equal(older.records.filter(({ event }) => event.type === 'user/message').length, 5)
  assert.ok(JSON.stringify(older).length < 16 * 1024)
  for (const [index, picture] of pictures(phone.view).entries()) {
    assert.equal((await phone.call('dsh/sessionAttachment', { attachmentId: picture.attachment.attachmentId })).data, png(72_000, index + 2))
  }
  assert.equal(codex.calls.filter(call => call.method === 'thread/items/list').length, 0)

  // On the disk every item has another id. The phone continues with its cursor and shows each message once.
  const pc = await codexFixture({ turns: codex.turns })
  t.after(() => pc.close())
  const later = timelinePhone(pc)
  later.view = phone.view
  await later.open()
  assert.deepEqual(spoken(later.view), expected)
  assert.equal(new Set(ids(later.view)).size, ids(later.view).length)
  assert.deepEqual(pictures(later.view), pictures(phone.view))
  pc.turn([text('Q6')], 'A6')
  assert.deepEqual(spoken(await later.take()), [...expected, 'Q6', 'A6'])
})

test('twenty rounds of pictures and texts are forty messages, page by page', async t => {
  const live = await codexFixture()
  t.after(() => live.close())
  const expected = []
  for (let round = 1; round <= 20; round += 1) {
    live.turn([text(`Q${round}`), ...round % 3 === 0 ? [] : [image(72_000, round), image(72_000, 100 + round)]], `A${round} ${'word '.repeat(4000)}`)
    expected.push(`Q${round}`, `A${round} ${'word '.repeat(4000)}`)
  }
  await live.settled()
  const pc = await codexFixture({ turns: live.turns })
  t.after(() => pc.close())
  const phone = timelinePhone(pc)
  await phone.open()
  assert.equal(phone.view.hasMore, true)
  assert.deepEqual(spoken(phone.view), expected.slice(-spoken(phone.view).length))
  // The PC program restarts and counts anew. The phone still gets the part it had.
  const kept = spoken(phone.view).length
  await phone.older()
  assert.ok(spoken(phone.view).length > kept)
  const again = timelinePhone(pc, 'second')
  await again.open({ ...codexTimelineCursor(phone.view), epoch: 'before the restart' })
  assert.deepEqual(spoken(again.view), spoken(phone.view))
  await again.all()
  assert.deepEqual(spoken(again.view), expected)
  assert.equal(new Set(ids(again.view)).size, ids(again.view).length)
})

test('an answer arrives as added text, and a gap costs only what was missed', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  for (let turn = 1; turn <= 30; turn += 1) codex.turn([text(`Question ${turn}`)], `Answer ${turn} ${'word '.repeat(500)}`)
  const phone = timelinePhone(codex)
  await phone.open()
  await phone.all()
  codex.begin([text('Tell me')])
  await phone.take()
  assert.equal(phone.view.activeTurnId, codex.last().id)
  const before = phone.updates.length
  const item = codex.answer()
  for (const part of ['One ', 'two ', 'three ']) {
    item.more(part)
    await phone.take()
  }
  assert.equal(spoken(phone.view).at(-1), 'One two three ')
  assert.equal(phone.view.turns.at(-1).records.at(-1).event.data.streaming, true)
  assert.deepEqual(phone.updates.slice(before + 1).flatMap(update => update.changes.map(change => change.append)), [{ length: 4, text: 'two ' }, { length: 8, text: 'three ' }])
  // The connection breaks. The answer goes on, a tool runs, and the user adds something from another device.
  await phone.close()
  item.more('four')
  item.done()
  codex.tool({ type: 'commandExecution', command: 'ls', status: 'completed', aggregatedOutput: 'files', exitCode: 0 })
  codex.steer([text('And quickly')])
  codex.say('Done')
  codex.finish()
  await codex.settled()
  const [seen, bytes] = [phone.updates.length, phone.events.length]
  await phone.open()
  assert.equal(phone.updates.length, seen + 1)
  assert.equal(phone.updates.at(-1).base !== undefined, true)
  assert.ok(phone.events.slice(bytes).every(entry => entry.bytes < 8 * 1024))
  assert.deepEqual(spoken(phone.view).slice(-4), ['Tell me', 'One two three four', 'And quickly', 'Done'])
  assert.equal(phone.view.activeTurnId, null)
  assert.deepEqual(phone.view.turns, (await fresh(codex)).turns)
  // Nothing has changed: the phone hears that, in one small message.
  await phone.close()
  await phone.open()
  assert.deepEqual(phone.updates.at(-1).changes, [])
})

test('the order changes only with a new snapshot: rollback, and turns of another program', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  codex.turn([text('Same')], 'First')
  codex.turn([text('Same')], 'Second')
  await phone.take()
  const { epoch } = phone.view
  codex.elsewhere([text('Same')], 'From the desktop')
  await phone.call('dsh/timeline')
  await phone.take()
  assert.equal(phone.view.epoch, epoch)
  assert.deepEqual(spoken(phone.view), ['Same', 'First', 'Same', 'Second', 'Same', 'From the desktop'])
  codex.turns.splice(1)
  codex.domain.timelines.settleMs = 0
  const cursor = codexTimelineCursor(phone.view)
  await phone.call('dsh/timeline')
  await phone.take()
  assert.notEqual(phone.view.epoch, epoch)
  assert.deepEqual(spoken(phone.view), ['Same', 'First'])
  await assert.rejects(phone.call('dsh/timeline', { before: { epoch, turnId: cursor.turnId, at: cursor.at } }), { code: 'REQUEST_CONFLICT' })
  codex.turn([text('Same')], 'Another way')
  assert.deepEqual(spoken(await phone.take()), ['Same', 'First', 'Same', 'Another way'])
})

test('a page that was read before its part changed is refused, and read again', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  for (let turn = 1; turn <= 40; turn += 1) codex.turn([text(`Q${turn}`)], `A${turn}`)
  await codex.settled()
  const pc = await codexFixture({ turns: codex.turns })
  t.after(() => pc.close())
  const phone = timelinePhone(pc)
  await phone.open()
  const { epoch, turnId, at } = codexTimelineCursor(phone.view)
  const page = await phone.call('dsh/timeline', { before: { epoch, turnId, at } })
  // Another program completes an answer in the part that the phone has not loaded.
  pc.turns[30].items[1].disk.text = 'A31 and more'
  await phone.call('dsh/timeline')
  await phone.take()
  assert.equal(prependCodexTimelinePage(phone.view, page), undefined)
  await phone.all()
  assert.equal(spoken(phone.view)[61], 'A31 and more')
  assert.equal(spoken(phone.view).length, 80)
})

test('prompts keep the number the phone gave them, also with equal texts and additions', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  const numbers = view => view.turns.flatMap(turn => turn.records.filter(({ event }) => event.type === 'user/message').map(({ event }) => event.data.source.rpcId))
  const directory = await mkdtemp(join(tmpdir(), 'codex-timeline-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  phone.peer.receipts = new PromptReceipts(directory).forPeer('phone')
  const prompt = (method, clientPromptId, params) => phone.peer.call({ method, params: { threadId: THREAD, input: [text('Go on')], clientPromptId, ...params } })
  await prompt('turn/start', 'prompt-number-1')
  await prompt('turn/steer', 'prompt-number-2', { expectedTurnId: codex.last().id })
  assert.deepEqual(await prompt('turn/steer', 'prompt-number-2', { expectedTurnId: codex.last().id }), { accepted: true, duplicate: true })
  codex.steer([text('Go on')])
  codex.finish()
  await prompt('turn/start', 'prompt-number-3')
  codex.finish()
  // Another device begins a turn. CodeX adds the prompt of this phone to it, and returns the id of a turn that never comes.
  codex.begin([text('Go on')])
  await codex.settled()
  await prompt('turn/start', 'prompt-number-4')
  codex.finish()
  // Another device can be faster by a moment, and what CodeX reports arrives before its answer or after it.
  const { call, inbound } = codex.app
  const send = async (number, { other, late = false }) => {
    const held = []
    if (late) codex.app.inbound = message => held.push(message)
    codex.app.call = (method, params) => {
      if (method === 'turn/start' && other) codex.begin([text('From another device')])
      return call.call(codex.app, method, params)
    }
    await prompt('turn/start', number)
    Object.assign(codex.app, { call, inbound })
    for (const message of held) inbound(message)
  }
  await send('prompt-number-5', { other: true })
  codex.finish()
  await send('prompt-number-6', { other: true, late: true })
  codex.finish()
  await send('prompt-number-7', { late: true })
  codex.steer([text('Go on')])
  codex.finish()
  await phone.take()
  const expected = ['prompt-number-1', 'prompt-number-2', undefined, 'prompt-number-3', undefined, 'prompt-number-4',
    undefined, 'prompt-number-5', undefined, 'prompt-number-6', 'prompt-number-7', undefined]
  assert.deepEqual(numbers(phone.view), expected)
  // The numbers belong to the turns and also hold for what is read from the disk.
  codex.app.lost('CODEX_EXITED')
  await new Promise(resolve => setTimeout(resolve, 20))
  const again = timelinePhone(codex, 'later')
  await again.open()
  assert.deepEqual(numbers(again.view), expected)
})

/** From now on every page of turns but the first one is on its way for a while. Returns those, and a function that lets all arrive. */
function holdOlderPages({ app }) {
  const { call } = app
  const waiting = []
  app.call = async (method, params, ...rest) => {
    const answer = await call.call(app, method, params, ...rest)
    if (method === 'thread/turns/list' && params.cursor !== undefined) await new Promise(go => waiting.push(go))
    return answer
  }
  return { waiting, release() { app.call = call; for (const go of waiting.splice(0)) go() } }
}
const talk = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => [`Q${from + index}`, `A${from + index}`]).flat()
const pagesOf = codex => codex.calls.filter(call => call.method === 'thread/turns/list')

test('a long chat is there after its first page, goes on while a phone waits for more, and keeps its order', { timeout: 10_000 }, async t => {
  const codex = await codexFixture({ pageTurns: 25 })
  t.after(() => codex.close())
  for (let turn = 1; turn <= 300; turn += 1) codex.elsewhere([text(`Q${turn}`), image(5_000, turn)], `A${turn}`)
  const disk = holdOlderPages(codex)
  const phone = timelinePhone(codex)
  await phone.open()
  assert.deepEqual(spoken(phone.view), talk(293, 300))
  assert.equal(phone.view.hasMore, true)
  assert.equal(pagesOf(codex).length, 1)

  // The user scrolls up, and gets on with the chat.
  const older = phone.older()
  codex.begin([text('Q301')])
  const answer = codex.answer()
  answer.more('A3')
  await phone.take()
  assert.equal(disk.waiting.length, 1)
  assert.deepEqual(spoken(phone.view), [...talk(293, 300), 'Q301', 'A3'])
  disk.release()
  await older
  answer.more('01')
  answer.done()
  codex.finish()
  await phone.take()
  const { epoch } = phone.view
  assert.deepEqual(spoken(await phone.all()), talk(1, 301))
  assert.equal(phone.view.epoch, epoch)
  assert.deepEqual(ids(phone.view), [...new Set(ids(phone.view))])
  // Every part of the chat has been read once.
  const cursors = pagesOf(codex).flatMap(({ params }) => params.cursor ?? [])
  assert.deepEqual(cursors, [...new Set(cursors)])
})

test('reported turns stand in the right place, although only the end of the chat was read', async t => {
  const codex = await codexFixture({ pageTurns: 2 })
  t.after(() => codex.close())
  // Nobody has read the chat when these are reported.
  for (let turn = 1; turn <= 5; turn += 1) codex.turn([text(`Q${turn}`)], `A${turn}`)
  const phone = timelinePhone(codex)
  await phone.open()
  assert.deepEqual(spoken(phone.view), talk(4, 5))
  assert.deepEqual(spoken(await phone.all()), talk(1, 5))

  // Another program goes on after two reported turns. Only its last ones are read with the first page.
  for (const [startedAt, certain] of [
    [turn => turn.startedAt, true],
    [(turn, place) => place === 5 ? null : turn.startedAt, true],
    // CodeX only knows the second in which a turn began, or not even that. Then the order is certain when the turns before were read.
    [(_turn, _place, [first]) => first.startedAt, false],
    [(turn, place) => place > 1 ? null : turn.startedAt, false],
  ]) {
    const both = await codexFixture({ pageTurns: 2 })
    t.after(() => both.close())
    for (let turn = 1; turn <= 2; turn += 1) both.turn([text(`Q${turn}`)], `A${turn}`)
    for (let turn = 3; turn <= 6; turn += 1) both.elsewhere([text(`Q${turn}`)], `A${turn}`)
    for (const [place, time] of both.turns.map(startedAt).entries()) both.turns[place].startedAt = time
    const other = timelinePhone(both)
    await other.open()
    if (certain) assert.deepEqual(spoken(other.view), talk(5, 6))
    await other.all()
    await other.take()
    assert.deepEqual(spoken(await other.all()), talk(1, 6))
  }
})

test('what another program has written or taken back is found without reading the whole chat', async t => {
  const codex = await codexFixture({ pageTurns: 2 })
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  assert.deepEqual(phone.view.turns, [])
  const write = (from, to) => { for (let turn = from; turn <= to; turn += 1) codex.elsewhere([text(`Q${turn}`)], `A${turn}`) }
  const look = async () => {
    const before = pagesOf(codex).length
    await phone.call('dsh/timeline')
    await phone.take()
    return pagesOf(codex).length - before
  }
  write(1, 2)
  await look()
  assert.deepEqual(spoken(phone.view), talk(1, 2))
  write(3, 40)
  // After a few pages without anything known the phone begins again at the end.
  assert.ok(await look() <= 4)
  assert.deepEqual(spoken(phone.view).slice(-2), talk(40, 40))

  // The turn at which the next page begins is gone.
  codex.turns.splice(5)
  write(6, 6)
  await phone.older()
  assert.deepEqual(spoken(await phone.all()), talk(1, 6))
})

test('a page that arrives after its turns were taken back is not shown', async t => {
  const codex = await codexFixture({ pageTurns: 10 })
  t.after(() => codex.close())
  for (let turn = 1; turn <= 30; turn += 1) codex.elsewhere([text(`Q${turn}`)], `A${turn}`)
  const phone = timelinePhone(codex)
  await phone.open()
  const disk = holdOlderPages(codex)
  const older = phone.older()
  while (disk.waiting.length === 0) await setImmediate()
  codex.turns.splice(5)
  codex.elsewhere([text('Q6')], 'A6')
  await phone.call('dsh/timeline')
  await phone.take()
  assert.deepEqual(spoken(phone.view), talk(1, 6))
  disk.release()
  await older
  assert.deepEqual(spoken(await phone.take()), talk(1, 6))
  // Nor does another phone see it at first.
  const other = codex.connect('second', 'second')
  await other.peer.openStream({ streamId: 'stream', threadId: THREAD, timeline: {} })
  assert.deepEqual(spoken(applyCodexTimelineUpdate(undefined, other.frames()[0].params)), talk(1, 6))
})

test('a phone gets what was read for one that has left, and one that comes back the part it had', async t => {
  const codex = await codexFixture({ pageTurns: 10 })
  t.after(() => codex.close())
  for (let turn = 1; turn <= 60; turn += 1) codex.elsewhere([text(`Q${turn}`)], `A${turn}`)
  const release = codex.slowDisk()
  const first = timelinePhone(codex)
  const left = assert.rejects(first.open(), { code: 'CODEX_CONNECTION_CLOSED' })
  while (pagesOf(codex).length === 0) await setImmediate()
  await first.close()
  const phone = timelinePhone(codex, 'second')
  const opened = phone.open()
  release()
  // Another look at the disk takes its time.
  const readAgain = codex.slowDisk()
  while (phone.events.length === 0) await setImmediate()
  readAgain()
  await opened
  await left
  assert.deepEqual(spoken(await phone.all()), talk(1, 60))

  // The PC program starts again, and has only read the end of the chat. The phone keeps its place.
  const pc = await codexFixture({ turns: codex.turns, pageTurns: 10 })
  t.after(() => pc.close())
  const back = Object.assign(timelinePhone(pc), { view: phone.view })
  assert.deepEqual(spoken(await back.open()), talk(1, 60))
})

for (const legacy of [false, true]) {
  test(`a turn that CodeX cannot send as one message does not keep ${legacy ? 'an older' : 'a'} chat closed`, async t => {
    const codex = await codexFixture({ legacy })
    t.after(() => codex.close())
    for (let turn = 1; turn <= 3; turn += 1) codex.elsewhere([text(`Q${turn}`)], `A${turn}`)
    const step = number => ({ type: 'commandExecution', command: `step ${number}`, status: 'completed', aggregatedOutput: 'o'.repeat(1_000), exitCode: 0 })
    codex.turns[1].items.splice(1, 0, ...Array.from({ length: 300 }, (_, number) => ({ live: step(number), disk: step(number) })))
    const { call } = codex.app
    codex.app.call = async (...request) => {
      const answer = await call.apply(codex.app, request)
      if (JSON.stringify(answer).length > 200_000) throw new CodexAppServerError('CODEX_RESPONSE_TOO_LARGE', 'The answer is too large.')
      return answer
    }
    const phone = timelinePhone(codex)
    await phone.open()
    await phone.all()
    const steps = phone.view.turns[1].records.filter(({ event }) => event.type === 'tool/call').length
    assert.equal(steps, legacy ? 0 : 300)
    // An older chat can only be read by turns. It says what is missing.
    const missing = legacy ? ['This turn is too large to be loaded completely. Its steps are left out.'] : []
    assert.deepEqual(spoken(phone.view), ['Q1', 'A1', 'Q2', ...missing, 'A2', 'Q3', 'A3'])
  })
}

test('a picture that is no longer kept costs one page of an older chat', async t => {
  const codex = await codexFixture({ legacy: true, pageTurns: 10 })
  t.after(() => codex.close())
  for (let turn = 1; turn <= 100; turn += 1) codex.elsewhere([text(`Q${turn}`), image(5_000, turn)], `A${turn}`)
  const phone = timelinePhone(codex)
  await phone.open()
  await phone.all()
  codex.domain.payloads.kept.clear()
  const before = pagesOf(codex).length
  const load = async turn => (await phone.call('dsh/sessionAttachment', { attachmentId: pictures(phone.view)[turn - 1].attachment.attachmentId })).data
  assert.equal(await load(40), png(5_000, 40))
  // The next ones that a phone shows with it are there then.
  assert.equal(await load(39), png(5_000, 39))
  assert.equal(pagesOf(codex).length - before, 1)
})

test('large outputs and long texts stay on the PC until a phone asks, and asking for one reads one turn once', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  const output = 'line of output\n'.repeat(20_000)
  const answer = 'Every word counts. '.repeat(60_000)
  codex.turn([text('First')], 'Short')
  codex.begin([text('Run it'), image(72_000, 9)])
  codex.tool({ type: 'commandExecution', command: 'cat log', status: 'completed', aggregatedOutput: output, exitCode: 3 })
  codex.say(answer, 40)
  codex.finish()
  await phone.take()
  assert.ok(Math.max(...phone.events.map(entry => entry.bytes)) < 600 * 1024)
  const records = phone.view.turns[1].records
  const [result] = records.filter(({ event }) => event.type === 'tool/result')
  assert.equal(result.event.data.exitCode, 3)
  assert.equal(result.event.data.message.content[0].text, 'Expand to load tool output')
  const [said] = records.filter(({ event }) => event.type === 'assistant/message')
  assert.ok(words(said).startsWith(answer.slice(0, 256 * 1024)))
  const detail = await phone.call('dsh/historyDetail', result.event.data.remoteDetail)
  assert.equal(detail.view.view.output, output)
  assert.equal(words(await phone.call('dsh/historyDetail', said.event.data.complete)), answer)
  const [picture] = pictures(phone.view)

  // After a restart nothing is in memory. The same ids are found on the disk, whatever the items are called there.
  const pc = await codexFixture({ turns: codex.turns })
  t.after(() => pc.close())
  const later = timelinePhone(pc)
  await later.open()
  await later.all()
  assert.deepEqual(later.view.turns.at(-1).records.find(({ event }) => event.type === 'tool/result').event.data.remoteDetail, result.event.data.remoteDetail)
  pc.domain.payloads.kept.clear()
  const count = () => pc.calls.filter(call => call.method === 'thread/items/list' || call.method === 'thread/turns/list').length
  const before = count()
  const read = await Promise.all([
    later.call('dsh/historyDetail', result.event.data.remoteDetail),
    later.call('dsh/historyDetail', said.event.data.complete),
    later.call('dsh/sessionAttachment', { attachmentId: picture.attachment.attachmentId }),
  ])
  assert.equal(count() - before, 1)
  assert.equal(read[0].view.view.output, output)
  assert.equal(words(read[1]), answer)
  assert.equal(read[2].data, png(72_000, 9))
  await assert.rejects(later.call('dsh/historyDetail', { detailId: 'codex-detail:unknown' }), { code: 'HISTORY_DETAIL_EXPIRED' })

  // A CodeX version that cannot read a single turn is asked for the whole chat.
  const old = await codexFixture({ turns: codex.turns, paged: false })
  t.after(() => old.close())
  assert.equal((await timelinePhone(old).call('dsh/sessionAttachment', { attachmentId: picture.attachment.attachmentId })).data, png(72_000, 9))
})

test('an approval follows its call, and only phones that may see the chat get anything of it', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  await phone.call('turn/start', { input: [text('Change it')] })
  const call = { id: 'live-call', type: 'commandExecution', command: 'rm file', status: 'inProgress' }
  codex.emit('item/started', { turnId: codex.last().id, item: call })
  codex.app.inbound({ kind: 'request', id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: THREAD, turnId: codex.last().id, itemId: 'live-call', command: 'rm file' } })
  await codex.settled()
  const order = phone.events.map(({ data: { frame } }) => frame.method === 'dsh/timeline' && JSON.stringify(frame.params).includes('live-call') ? 'call' : frame.method)
  assert.ok(order.indexOf('call') >= 0 && order.indexOf('call') < order.indexOf('item/commandExecution/requestApproval'))
  await phone.take()
  const [approval] = phone.other.filter(frame => frame.method === 'item/commandExecution/requestApproval')
  assert.equal(approval.params.itemId, 'live-call')
  // Opened again, the chat shows the approval that still waits.
  await phone.close()
  phone.other.length = 0
  await phone.open()
  assert.deepEqual(phone.other.filter(frame => frame.method.endsWith('/requestApproval')), [approval])
  await phone.peer.respond({ requestHandle: approval.params.requestHandle, decision: 'accept' })
  assert.deepEqual(codex.calls.filter(entry => entry.method === 'respond').map(entry => entry.params), [{ id: 7, result: { decision: 'accept' } }])
  codex.emit('item/completed', { turnId: codex.last().id, item: { ...call, status: 'completed', aggregatedOutput: 'x'.repeat(5000), exitCode: 0 } })
  codex.finish()
  await phone.take()
  const { remoteDetail } = phone.view.turns[0].records.find(({ event }) => event.type === 'tool/result').event.data
  const { epoch, turnId, at } = codexTimelineCursor(phone.view)

  // The workspace is taken away. Known ids, positions and everything in memory are worth nothing without the permission.
  await phone.close()
  codex.root = '/other'
  for (const request of [
    () => phone.open(), () => timelinePhone(codex, 'stranger', 'stranger').open(),
    () => phone.call('dsh/timeline'), () => phone.call('dsh/timeline', { before: { epoch, turnId, at } }),
    () => phone.call('dsh/historyDetail', remoteDetail), () => phone.call('dsh/sessionHistory'),
  ]) await assert.rejects(request(), { code: 'CODEX_THREAD_NOT_ALLOWED' })
  codex.root = '/project'
  assert.equal((await phone.call('dsh/historyDetail', remoteDetail)).view.view.output, 'x'.repeat(5000))
})

test('a slow connection gets fewer updates, a failed one a new snapshot, a closed one nothing', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const { peer, frames } = codex.connect('slow')
  let release
  const publish = peer.publish
  await peer.openStream({ streamId: 'stream', threadId: THREAD, timeline: {} })
  peer.publish = async (...frame) => { await new Promise(resolve => { release = resolve }); await publish(...frame) }
  codex.begin([text('Write')])
  const answer = codex.answer()
  const waitFor = async condition => { while (!condition()) await new Promise(resolve => setTimeout(resolve, 1)) }
  await waitFor(() => release)
  for (let part = 0; part < 200; part += 1) answer.more(`${part} `)
  await waitFor(() => codex.domain.inboundChains.size === 0)
  const seen = frames().length
  peer.publish = publish
  release()
  await codex.settled()
  assert.ok(frames().length - seen <= 3)
  // One frame is lost on the way.
  let failed = 0
  peer.publish = async () => { failed += 1; throw new Error('Encrypted send queue exceeds its limit') }
  answer.more('lost?')
  await waitFor(() => failed > 0)
  peer.publish = publish
  answer.more(' no')
  await codex.settled()
  const { base, changes } = frames().at(-1).params
  assert.equal(base, undefined)
  assert.ok(changes.at(-1).records.at(-1).event.data.message.content[0].text.endsWith('199 lost? no'))
  await peer.closeStream({ streamId: 'stream' })
  const total = frames().length
  answer.done()
  codex.finish()
  await codex.settled()
  assert.equal(frames().length, total)
  assert.equal(codex.domain.timelines.get(THREAD).inUse(), false)
})

test('a turn whose end is not reported does not run for ever', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  codex.domain.timelines.settleMs = 5
  const phone = timelinePhone(codex)
  await phone.open()
  const reason = () => phone.view.turns.at(-1).records.at(-1).event.data.reason
  codex.begin([text('One')])
  codex.emit('thread/status/changed', { status: { type: 'idle' } })
  await phone.take()
  // The end usually follows at once and says more.
  codex.finish('failed', { message: 'Usage limit' })
  await phone.take()
  assert.equal(phone.view.activeTurnId, null)
  assert.equal(reason().error.message, 'Usage limit')
  codex.begin([text('Two')])
  await phone.take()
  assert.equal(phone.view.activeTurnId, 'turn-2')
  codex.emit('thread/status/changed', { status: { type: 'systemError' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  await phone.take()
  assert.equal(phone.view.activeTurnId, null)
  assert.equal(reason().kind, 'error')
  codex.begin([text('Three')])
  codex.emit('thread/closed', {})
  await phone.take()
  assert.equal(reason().kind, 'interrupted')
  assert.equal(phone.other.some(frame => frame.method === 'thread/status/changed'), false)
})

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const idle = codex => codex.emit('thread/status/changed', { status: { type: 'idle' } })

test('what CodeX has stored counts once it had the time to write, and not before', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  codex.domain.timelines.settleMs = 25
  const phone = timelinePhone(codex)
  await phone.open()
  // Only the first half of the answer and the idle thread are reported. The disk has all of it.
  codex.begin([text('Tell me')])
  const answer = codex.answer()
  answer.more('first')
  await phone.take()
  codex.silent = true
  answer.more(' and remaining')
  answer.done()
  codex.finish()
  codex.silent = false
  idle(codex)
  await wait(80)
  await phone.take()
  assert.deepEqual(spoken(phone.view), ['Tell me', 'first and remaining'])
  assert.equal(phone.view.activeTurnId, null)
  assert.equal(phone.view.turns[0].records.some(({ event }) => event.data.streaming), false)

  // A finished turn is stored with another text. The number of messages is the same.
  codex.turn([text('And now')], 'As reported')
  await phone.take()
  codex.last().items[1].disk.text = 'As stored'
  await wait(30)
  await phone.call('dsh/timeline')
  assert.deepEqual(spoken(await phone.take()).slice(-2), ['And now', 'As stored'])

  // CodeX is still writing: what was reported is ahead, and is compared again without another request.
  codex.domain.timelines.settleMs = 60
  codex.turn([text('Quick')], 'All of the answer')
  codex.last().items[1].disk.text = 'All of'
  await phone.call('dsh/timeline')
  assert.deepEqual(spoken(await phone.take()).slice(-2), ['Quick', 'All of the answer'])
  codex.last().items[1].disk.text = 'All of the answer, and a source'
  await wait(100)
  assert.deepEqual(spoken(await phone.take()).slice(-2), ['Quick', 'All of the answer, and a source'])
})

test('a turn that already runs when the PC program starts goes on, and ends', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  codex.begin([text('Count')])
  const call = { type: 'commandExecution', command: 'count', aggregatedOutput: '3', exitCode: 0 }
  codex.tool({ ...call, status: 'inProgress' })
  const tool = codex.last().items[1]
  const answer = codex.answer()
  answer.more('a')
  answer.store()
  await codex.settled()
  codex.domain.timelines.clear()
  codex.domain.timelines.settleMs = 25
  const phone = timelinePhone(codex)
  await phone.open()
  assert.equal(phone.view.activeTurnId, 'turn-1')
  assert.deepEqual(spoken(phone.view), ['Count', 'a'])
  answer.more('b')
  answer.more('c')
  Object.assign(tool.live, { status: 'completed' })
  codex.emit('item/completed', { turnId: 'turn-1', item: tool.live })
  codex.steer([text('Count')])
  await phone.take()
  // It goes on where the disk had ended. Each step stays one step, and an equal message is another one.
  assert.deepEqual(spoken(phone.view), ['Count', 'abc', 'Count'])
  assert.equal(phone.view.activeTurnId, 'turn-1')
  assert.deepEqual(phone.view.turns[0].records.map(({ event }) => event.type),
    ['turn/start', 'user/message', 'tool/call', 'tool/result', 'assistant/message', 'user/message'])
  // The rest is not reported, and neither is the end of the turn.
  Object.assign(tool.disk, { status: 'completed' })
  codex.silent = true
  answer.more('d')
  answer.done()
  codex.finish()
  codex.silent = false
  idle(codex)
  await wait(80)
  await phone.take()
  assert.deepEqual(spoken(phone.view), ['Count', 'abcd', 'Count'])
  assert.equal(phone.view.activeTurnId, null)
  assert.deepEqual(phone.view.turns, (await fresh(codex)).turns)
})

test('a turn that ends while the chat is read for the first time has ended', async t => {
  for (const reported of ['its end', 'only the idle thread']) {
    const codex = await codexFixture()
    t.after(() => codex.close())
    codex.begin([text('Quick')])
    const answer = codex.answer()
    answer.more('a')
    answer.store()
    await codex.settled()
    codex.domain.timelines.clear()
    const release = codex.slowDisk()
    const phone = timelinePhone(codex)
    const opened = phone.open()
    while (!codex.calls.some(call => call.method === 'thread/turns/list')) await setImmediate()
    // What is on its way from the disk says that the turn still runs.
    codex.silent = reported !== 'its end'
    answer.more('b')
    answer.done()
    codex.finish()
    if (codex.silent) { codex.silent = false; idle(codex) }
    release()
    await opened
    await phone.take()
    assert.deepEqual(spoken(phone.view), ['Quick', 'ab'], reported)
    assert.equal(phone.view.activeTurnId, null, reported)
  }
})

test('only the last turn can run, and a turn that was taken back before it was written ends', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  codex.domain.timelines.settleMs = 25
  codex.turn([text('One')], 'First')
  codex.turn([text('Two')], 'Second')
  // The PC was switched off in the middle of the first turn, so its end was never written.
  codex.turns[0].status = 'inProgress'
  codex.domain.timelines.clear()
  const phone = timelinePhone(codex)
  await phone.open()
  assert.equal(phone.view.activeTurnId, null)
  assert.deepEqual(phone.view.turns.map(({ records }) => records.at(-1).event.data.reason.kind), ['interrupted', 'completed'])
  codex.begin([text('Three')])
  await phone.take()
  assert.equal(phone.view.activeTurnId, 'turn-3')
  codex.silent = true
  codex.turns.pop()
  codex.silent = false
  await wait(30)
  await phone.call('dsh/timeline')
  await wait(80)
  await phone.take()
  assert.equal(phone.view.activeTurnId, null)
  assert.deepEqual(spoken(phone.view), ['One', 'First', 'Two', 'Second'])
})

test('a phone that saves data gets short tool texts and complete messages', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  phone.peer.compactHistoryEnabled = true
  await phone.open()
  codex.begin([text('Go')])
  codex.tool({ type: 'commandExecution', command: `echo ${'x'.repeat(2000)}`, status: 'completed', aggregatedOutput: 'y'.repeat(2000), exitCode: 0 })
  codex.say('word '.repeat(2000), 5)
  codex.finish()
  await phone.take()
  assert.equal(spoken(phone.view)[1], 'word '.repeat(2000))
  const tools = JSON.stringify(phone.view.turns[0].records.filter(({ event }) => event.type.startsWith('tool/')))
  assert.ok(tools.length < 3000 && tools.includes('Compact history'))
  const page = await phone.call('dsh/timeline', { before: { epoch: phone.view.epoch, turnId: 'turn-1', at: 4 } })
  assert.ok(JSON.stringify(page).includes('Compact history'))
})

test('whatever happens, every phone ends with the chat as the PC has it', async t => {
  for (let seed = 1; seed <= (Number(process.env.SEEDS) || 100); seed += 1) await randomChat(t, seed)
})

async function randomChat(t, seed) {
  let state = seed
  const random = limit => { state = (state * 48271) % 2147483647; return state % limit }
  // Codex cannot read single items of an older chat, and few turns fit into a page if they are large.
  // In every seventh chat Codex ignores the direction of a page.
  const kind = { legacy: seed % 2 === 0, pageTurns: [1, 2, 3, 100][seed % 4], directions: seed % 7 !== 0 }
  let codex = await codexFixture(kind)
  // In every third chat nothing is lost, and the phone always shows what was reported, however slow the disk is.
  const calm = seed % 3 === 0
  const settleMs = calm ? 1000 : random(2) * 4
  Object.assign(codex.domain.timelines, { settleMs, updateIntervalMs: random(2) * 3 })
  const words = () => ['Go on', 'Yes', 'Again', `Text ${random(1000)}`][random(4)]
  // The other program stores no start time in some chats, and in others only for every second turn.
  const timed = () => [false, codex.turns.length % 2 === 0][seed % 5] ?? true
  let answer
  let phones = [timelinePhone(codex, 'one'), timelinePhone(codex, 'two', 'two')]
  const open = new Set()
  const log = []
  const steps = {
    begin() { if (!answer && codex.last()?.status !== 'inProgress') codex.begin([text(words()), ...random(3) ? [] : [image(72_000, random(5))]]) },
    answer() { if (codex.last()?.status === 'inProgress') answer ??= codex.answer() },
    more() { answer?.more(`${words()} `) },
    store() { if (random(2)) answer?.store() },
    done() { answer?.done(); answer = undefined },
    tool() { if (codex.last()?.status === 'inProgress' && !answer) codex.tool({ type: 'commandExecution', command: 'ls', status: 'completed', aggregatedOutput: 'o'.repeat(random(3) * 3000), exitCode: 0 }) },
    steer() { if (codex.last()?.status === 'inProgress' && !answer) codex.steer([text(words())]) },
    finish() { if (codex.last()?.status === 'inProgress' && !answer) codex.finish(['completed', 'interrupted'][random(2)]) },
    elsewhere() { if (codex.last()?.status !== 'inProgress') codex.elsewhere([text(words())], words(), timed()) },
    async rollback() { if (codex.last()?.status !== 'inProgress' && codex.turns.length > 1) { await codex.settled(); codex.turns.splice(-1 - random(2)) } },
    async open() {
      const phone = phones[random(2)]
      if (open.has(phone)) return
      open.add(phone)
      const opened = phone.open()
      // CodeX goes on while the disk is read.
      for (let left = random(4); left > 0; left -= 1) {
        const name = ['begin', 'answer', 'more', 'store', 'done', 'finish'][random(6)]
        log.push(`(${name})`)
        steps[name]()
        await setImmediate()
      }
      await opened
    },
    async close() { const phone = phones[random(2)]; if (open.delete(phone)) await phone.close() },
    async take() {
      for (const phone of open) {
        await phone.take()
        if (calm) assert.deepEqual(spoken(phone.view), said('live').slice(-spoken(phone.view).length), `seed ${seed}: ${log.join(' ')}`)
      }
    },
    async older() { for (const phone of open) { await phone.take(); if (phone.view.hasMore) await phone.older() } },
    async refresh() { for (const phone of open) await phone.call('dsh/timeline') },
    async restart() {
      if (codex.last()?.status === 'inProgress' || random(4)) return
      await codex.settled()
      const { turns } = codex
      await codex.close()
      codex = await codexFixture({ turns, ...kind })
      codex.domain.timelines.settleMs = settleMs
      phones = phones.map((phone, index) => Object.assign(timelinePhone(codex, `after-${index}`, `${index}`), { view: phone.view }))
      open.clear()
    },
    // The PC program starts again while CodeX works, or misses what CodeX reports.
    async forget() {
      if (random(3)) return
      for (const phone of open) await phone.close()
      open.clear()
      codex.domain.timelines.clear()
    },
    silence() { codex.silent = random(3) === 0 },
    lag() { codex.lag = random(4) },
  }
  const said = form => codex.turns.flatMap(turn => turn.items.filter(item => item[form].type !== 'commandExecution')
    .map(item => item[form].text ?? item[form].content[0].text))
  const names = Object.keys(steps).filter(name => !calm || !['elsewhere', 'rollback', 'forget', 'silence'].includes(name))
  for (let step = 0; step < 120; step += 1) {
    const name = [...names, 'more', 'more', 'answer', 'begin', 'finish', 'done'][random(names.length + 6)]
    log.push(name)
    await steps[name]()
  }
  answer?.done()
  if (codex.last()?.status === 'inProgress') codex.finish()
  codex.silent = false
  idle(codex)
  await codex.settled()
  if (!calm) await wait(settleMs + 2)
  const expected = said('disk')
  for (const phone of phones) {
    if (!open.has(phone)) await phone.open()
    await phone.call('dsh/timeline')
    await phone.take()
    await phone.all()
    assert.deepEqual(spoken(phone.view), expected, `seed ${seed}: ${log.join(' ')}`)
    assert.deepEqual(ids(phone.view), [...new Set(ids(phone.view))], `seed ${seed}: ${log.join(' ')}`)
    assert.equal(phone.view.activeTurnId, null, `seed ${seed}: ${log.join(' ')}`)
  }
  assert.deepEqual(phones[0].view.turns, phones[1].view.turns)
  await codex.close()
}
