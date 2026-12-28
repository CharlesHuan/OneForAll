import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { CodexAppServerClient } from '../src/codex/app-server.ts'
import { CodexHistoryReader } from '../src/codex/history-reader.ts'
import { codexNativeHistorySteps } from '../src/codex/virtual-history.ts'
import { RpcError } from '../src/safe-error.ts'

const MB = 1024 * 1024
/** The largest answers that the reader takes in: of several turns or items, and of a single one. */
const MANY = 128 * MB
const ONE = 288 * MB
const refused = () => { throw new RpcError('CODEX_UPSTREAM_ERROR', 'unknown method') }

/**
 * A CodeX with turns that have items of these sizes. It only knows some of the ways to read them. As with the real one a
 * cursor names a row, and the next page has what comes after it in the direction of that request.
 */
function scripted(turns, { legacy = false, directions = true, pages = true, startedAt = turn => turn + 1 } = {}) {
  const asked = []
  const cursors = new Map()
  const rows = turns.map((sizes, turn) => ({
    id: randomUUID(), status: 'completed', startedAt: startedAt(turn),
    items: sizes.map((size, item) => ({ id: `${turn + 1}.${item + 1}`, type: item === 0 ? 'userMessage' : item === sizes.length - 1 ? 'agentMessage' : 'commandExecution', text: 'x'.repeat(size) })),
  }))
  const views = { full: items => items, notLoaded: () => [], summary: items => [items[0], items.at(-1)] }
  const pageOf = (all, { cursor, limit }, direction = 'asc') => {
    const from = cursor == null ? 0 : all.findIndex(({ id }) => id === cursor) + 1
    // The turns on the other side of the same one would be read again.
    if (cursor != null) assert.equal(cursors.get(cursor), direction)
    const data = all.slice(from, from + limit)
    const nextCursor = from + limit < all.length ? data.at(-1).id : null
    if (nextCursor !== null) cursors.set(nextCursor, direction)
    return { data, nextCursor }
  }
  const answers = {
    'thread/turns/list': ({ itemsView, sortDirection, ...place }) => {
      if (!pages) refused()
      const { data, nextCursor } = pageOf(directions && sortDirection === 'desc' ? rows.toReversed() : rows, place, sortDirection)
      return { data: data.map(row => ({ ...row, itemsView, items: views[itemsView](row.items) })), nextCursor }
    },
    'thread/items/list': ({ turnId, ...place }) => {
      if (legacy) refused()
      const { data, nextCursor } = pageOf(rows.find(({ id }) => id === turnId).items, place)
      return { data: data.map(item => ({ item })), nextCursor }
    },
    'thread/read': ({ threadId }) => ({ thread: { id: threadId, turns: rows } }),
  }
  const sizeOf = answer => (answer.data ?? answer.thread.turns).flatMap(row => row.items ?? [row.item]).reduce((sum, { text }) => sum + text.length, 0)
  const failed = []
  /** The place with which each turn was read last. */
  const places = new Map()
  const reader = new CodexHistoryReader('thread', {
    async call(method, { threadId, ...params }, maxBytes = ONE) {
      const answer = answers[method]({ threadId, ...params })
      const size = sizeOf(answer)
      asked.push({ method, params, size, taken: size <= maxBytes })
      if (size > maxBytes) throw new RpcError('CODEX_RESPONSE_TOO_LARGE', 'too large')
      return answer
    },
    * take(turnId, items, place) { places.set(turnId, place); return items },
    failed: stage => failed.push(stage),
  })
  return { reader, asked, failed, places, ids: rows.map(({ id }) => id), items: rows.map(({ items }) => items.map(({ id }) => id)) }
}
const shown = turns => turns.map(({ items }) => items.map(({ id }) => id))
const limits = asked => asked.filter(({ method }) => method === 'thread/turns/list').map(({ params }) => params.limit)

test('a chat is read from its end, with pages that fit its turns', async () => {
  const small = scripted(Array.from({ length: 300 }, () => [10, 10]))
  assert.deepEqual(shown((await small.reader.page()).turns), small.items.slice(-10))
  assert.deepEqual(shown(await small.reader.all()), small.items)
  // CodeX goes through the whole file for every page, so there are few.
  assert.deepEqual(limits(small.asked), [10, 10, 40, 100, 100, 100])

  // One answer is taken in as a whole, and nothing else happens meanwhile.
  const large = scripted(Array.from({ length: 30 }, () => [20 * MB, 10]))
  assert.deepEqual(shown(await large.reader.all()), large.items)
  assert.ok(large.asked.every(({ size, taken }) => !taken || size <= MANY))
  assert.deepEqual(limits(large.asked).slice(0, 4), [10, 3, 3, 3])
  assert.equal(large.asked.filter(({ taken }) => !taken).length, 1)

  // A single turn may be as large as CodeX can send it.
  const single = scripted([[10, 10], [200 * MB, 10], [10, 10]])
  assert.deepEqual(shown(await single.reader.all()), single.items)
})

test('a turn that is too large is read in parts, and an older chat says what is missing', async () => {
  const turns = [[10, 10], [10, ...Array(8).fill(60 * MB), 10], [10, 10]]
  const paged = scripted(turns)
  assert.deepEqual(shown(await paged.reader.all()), paged.items)

  const legacy = scripted(turns, { legacy: true })
  const read = await legacy.reader.all()
  assert.deepEqual(shown(read), [['1.1', '1.2'], ['2.1', 'steps-left-out', '2.10'], ['3.1', '3.2']])
  assert.match(read[1].items[1].text, /too large to be loaded completely/u)

  // Not even what was said fits. The turn still has its place, and the others are there.
  const extreme = scripted([[10, 10], [150 * MB, 10, 150 * MB], [10, 10]], { legacy: true })
  assert.deepEqual(shown(await extreme.reader.all()), [['1.1', '1.2'], ['steps-left-out'], ['3.1', '3.2']])
})

test('a CodeX without pages, or without a direction, is read as well', async () => {
  const turns = Array.from({ length: 120 }, () => [10, 10])
  const ascending = scripted(turns, { directions: false })
  const page = await ascending.reader.page()
  // The newest turns only come after the others, so this page is the whole chat.
  assert.deepEqual(shown(page.turns), ascending.items)
  assert.equal(page.before, undefined)

  const whole = scripted(turns, { pages: false })
  assert.deepEqual(shown(await whole.reader.all()), whole.items)
  assert.deepEqual(whole.failed, ['turns-full', 'turns-notLoaded'])
})

/** Which of the turns have a start time. In a real chat they can be missing in any part of it. */
const TIMES = {
  'all turns': turn => turn + 1,
  'no turn': () => null,
  'only the first turns': turn => turn < 15 ? turn + 1 : null,
  'only the first turn': turn => turn < 1 ? 1 : null,
  'only the last turns': turn => turn < 15 ? null : turn + 1,
  'every second turn': turn => turn % 2 ? null : turn + 1,
  'turns of one second': () => 7,
  'a clock that was set back once': turn => turn < 6 ? 100 + turn : turn,
  'a clock that was set back every time': turn => 1_000 - turn,
}
for (const [times, startedAt] of Object.entries(TIMES)) {
  test(`the order of the turns does not depend on their times: ${times}`, async () => {
    for (const count of [1, 2, 3, 10, 11, 24, 120]) {
      const turns = Array.from({ length: count }, () => [10, 10])
      const chat = scripted(turns, { startedAt })
      const newest = await chat.reader.page()
      assert.deepEqual(shown(newest.turns), chat.items.slice(-10))
      // The first page that somebody scrolls up to stands directly before it.
      if (count > 10) {
        const older = await chat.reader.page(newest.before)
        assert.deepEqual(shown(older.turns), chat.items.slice(0, -10).slice(-older.turns.length))
      } else assert.equal(newest.before, undefined)
      assert.deepEqual(shown(await scripted(turns, { startedAt }).reader.all()), chat.items)

      // A CodeX that ignores the direction sends the oldest turns first. With such a clock that looks like the end of the chat.
      if (times === 'a clock that was set back every time') continue
      const ascending = scripted(turns, { startedAt, directions: false })
      const whole = await ascending.reader.page()
      assert.deepEqual([shown(whole.turns), whole.before], [ascending.items, undefined])

      // Pictures are read again by the place of their turn.
      for (const { reader, places, ids } of [chat, ascending]) {
        const known = new Map(places)
        for (const place of new Set(known.values())) {
          const { turns: again } = await reader.page(place)
          assert.deepEqual(again.map(({ id }) => id), ids.filter(id => known.get(id) === place))
        }
      }
    }
  })
}

test('the direction is only looked up if the times do not show it, and with a small question', async () => {
  const questions = async (turns, startedAt) => {
    const { reader, asked } = scripted(Array.from({ length: turns }, () => [10, 10]), { startedAt })
    await reader.all()
    return asked.map(({ params: { cursor, ...params } }) => ({ ...params, ...(cursor === undefined ? {} : { next: true }) }))
  }
  const first = { limit: 10, sortDirection: 'desc', itemsView: 'full' }
  const second = { limit: 40, sortDirection: 'desc', itemsView: 'full', next: true }
  assert.deepEqual(await questions(24), [first, second])
  assert.deepEqual(await questions(24, TIMES['only the first turns']), [first, { limit: 1, sortDirection: 'asc', itemsView: 'notLoaded' }, second])
  // Nothing can stand in the wrong order here.
  for (const turns of [0, 1]) assert.deepEqual(await questions(turns, TIMES['no turn']), [first])
})

test('a failed page is not the beginning of the chat', async () => {
  const { reader } = scripted(Array.from({ length: 300 }, () => [10, 10]))
  const { call } = reader.access
  let left = 2
  reader.access.call = async (...request) => {
    if (left-- === 0) throw new RpcError('CODEX_REQUEST_TIMEOUT', 'too slow')
    return call(...request)
  }
  await assert.rejects(reader.all(), { code: 'CODEX_REQUEST_TIMEOUT' })
})

/** An app server that answers after `delay` ms with `size` characters. */
async function appServer(t) {
  const client = new CodexAppServerClient('test-codex', undefined, () => spawn(process.execPath, ['-e', `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, params: { size = 0, delay = 0 } = {} } = JSON.parse(line)
      if (id !== undefined) setTimeout(() => process.stdout.write(JSON.stringify({ id, result: 'x'.repeat(size) }) + '\\n'), delay)
    })
  `], { windowsHide: true, env: { NODE_DISABLE_COMPILE_CACHE: '1' } }))
  t.after(() => client.close())
  await client.start()
  const lost = []
  client.onUnavailable(code => lost.push(code))
  return { client, lost }
}

test('an answer that is too large for its request, or too late, leaves the other requests alone', async t => {
  const { client, lost } = await appServer(t)
  const [large, small, exact] = await Promise.allSettled([
    client.call('thread/turns/list', { size: 3 * MB }, undefined, MB),
    client.call('thread/turns/list', { size: 10 }, undefined, MB),
    client.call('thread/turns/list', { size: 3 * MB }),
  ])
  assert.equal(large.reason.code, 'CODEX_RESPONSE_TOO_LARGE')
  assert.equal(small.value.length, 10)
  assert.equal(exact.value.length, 3 * MB)
  await assert.rejects(client.call('thread/turns/list', { size: 3 * MB, delay: 50 }, 1), { code: 'CODEX_REQUEST_TIMEOUT' })
  // The late answer arrives before this one.
  assert.equal((await client.call('thread/turns/list', { size: 20, delay: 100 })).length, 20)
  assert.deepEqual(lost, [])
  assert.equal(client.isReady(), true)
})

test('the history for an earlier phone is built one item after the other', () => {
  const items = Array.from({ length: 500 }, (_, id) => ({ id: `${id}`, type: 'commandExecution', command: 'npm test', status: 'completed', aggregatedOutput: 'ok', exitCode: 0 }))
  const steps = codexNativeHistorySteps({ id: 'thread', turns: [{ id: 'turn', status: 'completed', items }] }, 'codex:thread')
  let pauses = 0
  while (!steps.next().done) pauses += 1
  assert.ok(pauses >= items.length)
})
