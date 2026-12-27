import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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

/** A CodeX with turns that have items of these sizes. It only knows some of the ways to read them. */
function scripted(turns, { legacy = false, directions = true, pages = true } = {}) {
  const asked = []
  const rows = turns.map((sizes, turn) => ({
    id: `turn-${turn + 1}`, status: 'completed', startedAt: turn + 1,
    items: sizes.map((size, item) => ({ id: `${turn + 1}.${item + 1}`, type: item === 0 ? 'userMessage' : item === sizes.length - 1 ? 'agentMessage' : 'commandExecution', text: 'x'.repeat(size) })),
  }))
  const views = { full: items => items, notLoaded: () => [], summary: items => [items[0], items.at(-1)] }
  const pageOf = (all, { cursor, limit }) => {
    const from = Number(cursor ?? 0)
    return { data: all.slice(from, from + limit), nextCursor: from + limit < all.length ? String(from + limit) : null }
  }
  const answers = {
    'thread/turns/list': ({ itemsView, sortDirection, ...place }) => {
      if (!pages) refused()
      const { data, nextCursor } = pageOf(directions && sortDirection === 'desc' ? rows.toReversed() : rows, place)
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
  const reader = new CodexHistoryReader('thread', {
    async call(method, { threadId, ...params }, maxBytes = ONE) {
      const answer = answers[method]({ threadId, ...params })
      const size = sizeOf(answer)
      asked.push({ method, params, size, taken: size <= maxBytes })
      if (size > maxBytes) throw new RpcError('CODEX_RESPONSE_TOO_LARGE', 'too large')
      return answer
    },
    * take(_turnId, items) { return items },
    failed: stage => failed.push(stage),
  })
  return { reader, asked, failed, items: rows.map(({ items }) => items.map(({ id }) => id)) }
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
