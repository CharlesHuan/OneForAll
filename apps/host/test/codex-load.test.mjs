import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { get } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ActivityTracker } from '../src/activity-tracker.ts'
import { startIpcServer } from '../src/ipc-server.ts'
import { codexFixture, image, png, text, THREAD } from './codex-fixture.mjs'

/** The Windows service asks for the status every two seconds, and ends the Host if three answers in a row need longer than this. */
const PROBE_TIMEOUT_MS = 1_500
/**
 * Time passes with the work that is done, not with the speed of this computer. So long it takes to look at one part
 * of a chat or at the bytes of a picture, or to write so many characters as JSON.
 */
const WORK_MS = 1
const CHARACTERS = 2_000

/** Does some work next to the status server of the Host, and fails if that could not have answered in time. */
async function probed(t) {
  const dir = await mkdtemp(join(fileURLToPath(new URL('../', import.meta.url)), '.tmp-load-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ipcFile = join(dir, 'ipc.json')
  const server = await startIpcServer({
    ipcFile, version: '0', serviceMode: 'user_daemon', activity: new ActivityTracker(() => ({})), reload: async () => {}, shutdown: async () => {},
    status: () => ({ state: 'online', routes: [], active_route_id: '', active_route_label: '', host_device_id: '', host_fingerprint: '', connected_clients: 1, last_error: '' }),
  })
  t.after(() => server.close())
  const { port, token } = JSON.parse(await readFile(ipcFile, 'utf8'))
  const status = () => new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path: '/status', headers: { Authorization: `Bearer ${token}` } }, response => {
      assert.equal(response.statusCode, 200)
      response.resume().on('end', () => resolve(1))
    }).on('error', reject)
  })
  return async work => {
    let done = false
    let answers = 0
    let longest = 0
    // Every request is a new connection, and a computer does not have very many of them.
    const asking = (async () => { while (answers < 20 && (!done || answers === 0)) answers += await status() })()
    // The server gets its turn once in every round of the event loop.
    const watching = (async () => {
      for (let last = performance.now(); !done;) {
        await setImmediate()
        const now = performance.now()
        longest = Math.max(longest, now - last)
        last = now
      }
    })()
    try { return await work() } finally {
      done = true
      await Promise.all([asking, watching])
      assert.ok(longest < PROBE_TIMEOUT_MS, `nothing was answered for ${Math.round(longest)} ms`)
      assert.ok(answers > 1, 'the status was only answered after the work')
    }
  }
}

/** From now on time passes with every part of the chat that somebody works on. Returns how much work that was. */
function countWork(t, codex) {
  const now = performance.now.bind(performance)
  const { stringify } = JSON
  let work = 0
  t.mock.method(performance, 'now', () => now() + work)
  t.mock.method(JSON, 'stringify', (...values) => {
    const written = stringify(...values)
    work += WORK_MS * (written?.length ?? 0) / CHARACTERS
    return written
  })
  const watch = value => {
    if (typeof value !== 'object' || value === null) return
    for (const child of Object.values(value)) watch(child)
    for (const name of ['type', 'url', 'data']) {
      const part = value[name]
      if (typeof part === 'string') Object.defineProperty(value, name, { enumerable: true, get() { work += WORK_MS; return part } })
    }
  }
  const { call } = codex.app
  codex.app.call = async (...request) => {
    const answer = await call.apply(codex.app, request)
    if (request[0].startsWith('thread/')) watch(answer)
    return answer
  }
  return () => work
}

const TURNS = 300
const chats = {
  'a picture in every message': codex => {
    for (let turn = 0; turn < TURNS; turn += 1) codex.elsewhere([text(`Q${turn}`), image(200, turn % 6)], `A${turn}`)
  },
  'pictures and long texts in the results of tools': codex => {
    for (let turn = 0; turn < TURNS; turn += 1) {
      codex.elsewhere([text(`Q${turn}`)], `A${turn}`)
      const call = { type: 'mcpToolCall', server: 'browser', tool: 'screenshot', status: 'completed', arguments: {},
        result: { content: [{ type: 'text', text: 'x'.repeat(5_000) }, { type: 'image', mimeType: 'image/png', data: png(200, turn % 6) }] } }
      codex.last().items.splice(1, 0, { live: call, disk: call })
    }
  },
  'one turn with very many pictures and steps': codex => {
    codex.elsewhere([text('Q'), ...Array.from({ length: 400 }, (_, fill) => image(200, fill))], 'A')
    const step = { type: 'commandExecution', command: 'npm test', status: 'completed', aggregatedOutput: 'ok\n'.repeat(700), exitCode: 0 }
    codex.last().items.splice(1, 0, ...Array.from({ length: 2_000 }, () => ({ live: step, disk: step })))
  },
}
/** Each request of a phone arrives as a message of its own. */
const ask = async (peer, method, params) => {
  await setImmediate()
  return peer.call({ method, params: { threadId: THREAD, ...params } })
}
const phones = {
  'a phone': async ({ peer, frames }) => {
    await peer.openStream({ streamId: 'stream', threadId: THREAD, timeline: {} })
    const parts = [frames().map(({ params }) => params.changes)]
    const { epoch, changes: [first] } = frames()[0].params
    let before = { epoch, turnId: first.turnId, at: first.at }
    for (let hasMore = frames()[0].params.hasMore; hasMore;) {
      const page = await ask(peer, 'dsh/timeline', { before })
      parts.unshift(page.turns);
      ({ hasMore } = page)
      before = { epoch, turnId: page.turns[0].turnId, at: page.turns[0].from }
    }
    return parts
  },
  // For every page that it shows the whole chat is read.
  'an earlier phone': async ({ peer }) => {
    const parts = []
    for (let page; parts.length < 3 && (page === undefined || page.hasMore);) {
      page = await ask(peer, 'dsh/sessionHistory', page && { beforeSeq: page.records[0].event.seq })
      parts.unshift(page.records)
    }
    return parts
  },
}

for (const [content, fill] of Object.entries(chats)) {
  for (const [who, read] of Object.entries(phones)) {
    test(`the Host answers the Windows service while ${who} reads a chat with ${content}`, async t => {
      const codex = await codexFixture()
      t.after(() => codex.close())
      fill(codex)
      const watched = await probed(t)
      const work = countWork(t, codex)
      const parts = await watched(() => read(codex.connect()))
      // In one go this would have been too long.
      assert.ok(work() > PROBE_TIMEOUT_MS * 2, `only ${work()} ms of work`)
      const shown = JSON.stringify(parts)
      for (const { items } of who === 'a phone' ? codex.turns : codex.turns.slice(-1)) {
        assert.ok(shown.includes(`"${items.at(-1).disk.text}"`))
      }
    })
  }
}

test('an earlier phone hears in time what happens while the whole chat is read', async t => {
  const codex = await codexFixture({ pageTurns: 25 })
  t.after(() => codex.close())
  chats['a picture in every message'](codex)
  const phone = codex.connect()
  await phone.peer.openStream({ streamId: 'stream', threadId: THREAD })
  const watched = await probed(t)
  countWork(t, codex)
  let longest = 0
  let words = 0
  const answer = await watched(async () => {
    let reading = true
    const read = phones['an earlier phone'](phone).finally(() => { reading = false })
    codex.begin([text('And now?')])
    const said = codex.answer()
    while (reading) {
      const known = phone.events.length
      const at = performance.now()
      said.more(`word ${++words} `)
      while (phone.events.length === known) await setImmediate()
      longest = Math.max(longest, performance.now() - at)
    }
    await read
    said.done()
    codex.finish()
    await codex.settled()
    return said
  })
  assert.ok(answer)
  assert.ok(words > 10, `only ${words} words`)
  assert.ok(longest < PROBE_TIMEOUT_MS, `a word took ${Math.round(longest)} ms`)
  const { records } = await ask(phone.peer, 'dsh/sessionHistory')
  assert.ok(JSON.stringify(records.at(-3)).includes(`word ${words} `))
})

test('earlier phones that open a chat at the same time share one reading', async t => {
  const codex = await codexFixture({ pageTurns: 25 })
  t.after(() => codex.close())
  chats['a picture in every message'](codex)
  const watched = await probed(t)
  countWork(t, codex)
  const pages = await watched(() => Promise.all(['one', 'two', 'three'].map(id =>
    ask(codex.connect(id, id).peer, 'dsh/sessionHistory'))))
  assert.deepEqual(pages[1], pages[0])
  assert.deepEqual(pages[2], pages[0])
  assert.ok(JSON.stringify(pages[0]).includes(`"A${TURNS - 1}"`))
  const cursors = codex.calls.filter(({ method }) => method === 'thread/turns/list').map(({ params }) => params.cursor)
  assert.deepEqual(cursors, [...new Set(cursors)])
})
