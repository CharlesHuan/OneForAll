// A scripted Codex app server for the real Codex domain. As with the real one, an item has
// another id while it is reported live than after it has been read back from the disk.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { CodexRemoteDomain } from '../src/codex/domain.ts'
import {
  applyCodexTimelineUpdate, codexTimelineCursor, createCodexTimelineJoiner, createEvent, encodeMessage, MAX_SECURE_MESSAGE_BYTES,
  prependCodexTimelinePage,
} from '../src/vendor/protocol/index.ts'

export const THREAD = 'thread-1'
const ROOT = '/project'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

/** A PNG of exactly `bytes` bytes; `fill` makes its content differ. */
export const png = (bytes, fill = 7) => Buffer.concat([PNG, Buffer.alloc(bytes - PNG.length, fill)]).toString('base64')
export const image = (bytes, fill) => ({ type: 'image', url: `data:image/png;base64,${png(bytes, fill)}` })
export const text = value => ({ type: 'text', text: value })

let liveIds = 0

const unknownMethod = method => Object.assign(new Error(`Unexpected Codex call ${method}`), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32601 })
const VIEWS = {
  full: items => items,
  notLoaded: () => [],
  summary: items => [items.find(({ type }) => type === 'userMessage'), items.findLast(({ type }) => type === 'agentMessage')].filter(Boolean),
}
/** One page of rows and the cursor for the next one. As in Codex, the row that a cursor names has to be there. */
function pageOf(rows, { cursor, limit = 25 }, most = 100) {
  const { anchor } = cursor ? JSON.parse(cursor) : {}
  const from = anchor === undefined ? 0 : rows.findIndex(({ id }) => id === anchor) + 1
  if (anchor !== undefined && from === 0) throw Object.assign(new Error('invalid cursor: anchor turn is no longer present'), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32600 })
  const data = structuredClone(rows.slice(from, from + Math.min(limit, most)))
  return { data, nextCursor: from + data.length < rows.length ? JSON.stringify({ anchor: data.at(-1).id }) : null }
}

/**
 * With the `turns` of another fixture this is the same PC after a restart: only what is stored is left.
 * Codex cannot read single items of an older chat (`legacy`). A page has at most `pageTurns` turns.
 * Without `directions` every page begins with the oldest turn. The ids of turns are numbers here, or as in Codex `uuids`.
 * The `others` are chats with the same turns. By their ids, `folders` gives chats real folders to work in.
 * `attention` is told what waits for the user.
 */
export async function codexFixture({ threadId = THREAD, attention, others = [], paged = true, legacy = false, directions = true, uuids = false, pageTurns = 100, folders = {}, turns = [] } = {}) {
  const calls = []
  const logs = []
  let clock = Math.max(1_700_000_000_000, ...turns.map(turn => turn.completedAt ?? turn.startedAt))
  // Codex never uses the id of a turn or of a reported item again.
  let turnIds = uuids ? 0 : Math.max(0, ...turns.map(turn => Number(turn.id.replace(/\D/g, ''))))
  const newTurnId = () => uuids ? randomUUID() : `turn-${++turnIds}`
  let loaded = true
  let read = Promise.resolve()
  let requests = 0
  const waiting = new Set()
  const now = () => (clock += 1000)
  const last = () => turns.at(-1)
  const running = () => last()?.status === 'inProgress'
  const time = turn => ({
    startedAt: turn.startedAt === null ? null : Math.floor(turn.startedAt / 1000),
    ...(turn.completedAt === undefined ? {} : { completedAt: Math.floor(turn.completedAt / 1000) }),
    ...(turn.error === undefined ? {} : { error: turn.error }),
  })
  // What is read back has the number of its place in the thread, which comes again when turns were taken back.
  const stored = turn => {
    const before = turns.slice(0, turns.indexOf(turn)).reduce((count, { items }) => count + items.length, 0)
    return {
      id: turn.id, status: turn.status, ...time(turn), itemsView: 'full',
      items: turn.items.filter(({ disk }) => disk !== null).map((item, index) => ({ ...item.disk, id: item.disk.id ?? `item-${before + index + 1}` })),
    }
  }
  const summary = id => ({
    id: others.includes(id) ? id : threadId, path: fixture.path, cwd: folders[others.includes(id) ? id : threadId] ?? ROOT, projectId: 'project', name: 'Demo thread', preview: '', createdAt: 1_700_000_000, updatedAt: Math.floor(clock / 1000),
    status: !loaded ? { type: 'notLoaded' } : running() ? { type: 'active', activeFlags: [] } : { type: 'idle' },
  })
  const emit = (method, params) => { if (!fixture.silent) app.inbound({ kind: 'notification', method, params: structuredClone({ threadId, ...params }) }) }
  const resolved = id => { if (waiting.delete(id) && fixture.confirms) emit('serverRequest/resolved', { requestId: id }) }
  const app = {
    ready: false,
    inbound: () => {},
    lost: () => {},
    async start() { this.ready = true },
    async close() { this.ready = false },
    isReady() { return this.ready },
    onInbound(handler) { this.inbound = handler; return () => {} },
    onUnavailable(handler) { this.lost = handler; return () => {} },
    async respond(id, result) { calls.push({ method: 'respond', params: { id, result } }); resolved(id) },
    async respondError(id, code) { calls.push({ method: 'respondError', params: { id, code } }); resolved(id) },
    async call(method, params = {}) {
      calls.push({ method, params })
      switch (method) {
        case 'account/read': return { requiresOpenaiAuth: false }
        case 'project/list': return { data: [{ id: fixture.root === ROOT ? 'project' : 'other', name: 'Demo', roots: [fixture.root, ...fixture.root === ROOT ? Object.values(folders) : []].map(path => ({ path })) }] }
        case 'thread/list': return { data: fixture.root === ROOT ? [threadId, ...others].map(summary) : [] }
        case 'thread/read': return { thread: { ...summary(params.threadId), ...params.includeTurns ? { turns: turns.map(stored) } : {} } }
        case 'thread/turns/list': {
          if (!paged) break
          const rows = turns.map(stored)
          const { itemsView = 'summary', sortDirection = 'desc' } = params
          const page = pageOf(directions && sortDirection === 'desc' ? rows.reverse() : rows, params, pageTurns)
          for (const turn of page.data) Object.assign(turn, { itemsView, items: VIEWS[itemsView](turn.items) })
          await read
          for (let turn = 0; turn < fixture.lag; turn += 1) await setImmediate()
          return page
        }
        case 'thread/items/list': {
          if (!paged || legacy) break
          const { data, nextCursor } = pageOf(stored(turns.find(turn => turn.id === params.turnId)).items, params)
          return { data: data.map(item => ({ item })), nextCursor }
        }
        case 'thread/goal/get': return { goal: null }
        case 'thread/unsubscribe': loaded = false; return { status: 'notLoaded' }
        case 'thread/resume': loaded = true; return { thread: summary(params.threadId) }
        case 'model/list': return { data: [{ model: 'model-1' }] }
        case 'turn/start': {
          // CodeX adds the prompt to a turn that runs already. Then nothing else ever has the id it returns.
          if (running()) fixture.steer(params.input)
          return { turn: { id: running() ? newTurnId() : fixture.begin(params.input).id, status: 'inProgress', items: [] } }
        }
        case 'turn/steer':
          if (!running() || params.expectedTurnId !== last().id) throw Object.assign(new Error('no active turn to steer'), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32600 })
          fixture.steer(params.input)
          return { turnId: last().id }
        case 'turn/interrupt': void setImmediate().then(() => fixture.finish('interrupted')); return {}
      }
      throw unknownMethod(method)
    },
  }
  const content = input => input.map(part => part.type === 'image' && part.data !== undefined
    ? { type: 'image', url: `data:${part.mediaType};base64,${part.data}` } : part)
  const append = (live, disk) => {
    const turn = last()
    const item = { live: { id: `live-${++liveIds}`, ...live }, disk: disk === null ? null : { ...live, ...disk } }
    turn.items.push(item)
    return item
  }
  const start = () => turns.push({ id: newTurnId(), status: 'inProgress', startedAt: now(), items: [] })
  const report = (item, method = 'item/completed') => emit(method, { turnId: last().id, item: item.live })
  const fixture = {
    threadId, turns, calls, logs, app, last,
    /** The workspace that phones may see. Another one takes the chat away from them. */
    root: ROOT,
    /** The file in which Codex says it keeps the chat. */
    path: null,
    /** Codex goes on, but its notifications are lost. */
    silent: false,
    /** Codex says when it no longer waits for an answer. */
    confirms: true,
    /** For so many rounds of the event loop an answer from the disk is on its way. */
    lag: 0,
    /** A user starts a turn: turn/started and the message with everything it contains. */
    begin(input) {
      start()
      emit('turn/started', { turn: { id: last().id, status: 'inProgress', items: [], ...time(last()) } })
      fixture.steer(input)
      return last()
    },
    steer(input) {
      const item = append({ type: 'userMessage', content: content(input) })
      report(item, 'item/started')
      report(item)
    },
    /** An answer that is still being written. The disk has it when it is complete, or what is stored of it before. */
    answer() {
      const item = append({ type: 'agentMessage', text: '' })
      report(item, 'item/started')
      return {
        more(delta) {
          item.live.text += delta
          emit('item/agentMessage/delta', { turnId: last().id, itemId: item.live.id, delta })
        },
        store() { item.disk.text = item.live.text },
        done() {
          this.store()
          report(item)
        },
      }
    },
    /** A complete answer that arrives in parts. */
    say(value, parts = 1) {
      const answer = fixture.answer()
      const size = Math.ceil(value.length / parts)
      for (let index = 0; index < value.length; index += size) answer.more(value.slice(index, index + size))
      answer.done()
    },
    tool(live) {
      const item = append(live)
      report({ live: { ...item.live, status: 'inProgress' } }, 'item/started')
      report(item)
    },
    /** Questions that do not stop Codex. An older chat gives them back under a number, or not at all (`null`). */
    ask(questions, disk) {
      const text = questions.map(({ title, options }) => [title, ...(options ?? []).map(option => `- ${option}`)].join('\n')).join('\n\n')
      const item = append({ id: `call_${++liveIds}`, type: 'agentMessage', text, phase: 'final_answer', delivery: 'async', questions }, disk)
      report(item, 'item/started')
      report(item)
      return item.live.id
    },
    /** Codex stops until it has an answer. It says when it no longer waits, also if the turn ends without one. */
    request(method, params) {
      const id = ++requests
      waiting.add(id)
      app.inbound({ kind: 'request', id, method, params: structuredClone({ threadId, turnId: last()?.id, itemId: `call-${id}`, ...params }) })
      return { id, get answers() { return calls.flatMap(({ method, params }) => method.startsWith('respond') && params.id === id ? [params.code ?? params.result] : []) } }
    },
    finish(status = 'completed', error) {
      for (const id of waiting) resolved(id)
      Object.assign(last(), { status, completedAt: now(), ...(error === undefined ? {} : { error }) })
      emit('turn/completed', { turn: { id: last().id, status, ...time(last()), items: last().items.map(item => item.live) } })
    },
    /** One whole turn. */
    turn(input, answer) {
      fixture.begin(input)
      fixture.say(answer)
      fixture.finish()
    },
    /** Another program writes a turn. Nothing reports it. An earlier version does not write when it began (`timed`). */
    elsewhere(input, answer, timed = true) {
      start()
      append({ type: 'userMessage', content: content(input) })
      append({ type: 'agentMessage', text: answer })
      Object.assign(last(), { status: 'completed', completedAt: now() }, timed ? {} : { startedAt: null })
    },
    /** What is read from the disk now arrives only after the returned function was called. */
    slowDisk() {
      let release
      read = new Promise(resolve => { release = resolve })
      return () => { read = Promise.resolve(); release() }
    },
    emit,
    domain: undefined,
    /** An authenticated phone connection. */
    connect(connectionId = 'first', peerDeviceId = 'phone') {
      const events = []
      const peer = domain.createPeer({ connectionId, peerDeviceId }, async (event, data) => {
        const bytes = encodeMessage(createEvent(event, data)).byteLength
        if (bytes > MAX_SECURE_MESSAGE_BYTES) throw Object.assign(new Error('Message too large'), { code: 'RESPONSE_TOO_LARGE' })
        events.push({ event, data, bytes })
      })
      return { peer, events, frames: () => events.filter(entry => entry.event === 'codex.app.frame').map(entry => entry.data.frame) }
    },
    /** Waits until everything reported so far has passed the domain and has been sent. */
    async settled() {
      do await setImmediate()
      while (domain.inboundChains.size > 0)
      for (const timeline of domain.timelines.timelines.values()) {
        for (let reading; (reading = timeline.nextReading ?? timeline.reading) !== undefined;) await reading.catch(() => {})
        await Promise.all([...timeline.followers].map(follower => follower.flush()))
      }
    },
    async close() { await domain.close() },
  }
  const log = level => (message, detail) => { logs.push({ level, message, detail }) }
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' },
    { info: log('info'), warn: log('warn'), debug() {}, error: log('error') }, () => app, [0], 0, 0, 300,
    attention, undefined, async () => ({ state: 'not_detected', processes: [] }))
  fixture.domain = domain
  await domain.start()
  return fixture
}

/** A phone that keeps exactly what the PC sends, as the app does. A newer one also says that it shows what CodeX asks (`more`). */
export function timelinePhone(codex, connectionId = 'first', peerDeviceId = 'phone', more = {}) {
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
      const opened = await peer.openStream({ streamId: `stream-${++streams}`, threadId: codex.threadId, timeline: cursor ?? {}, ...more })
      assert.equal(opened.timeline, true)
      return phone.take()
    },
    close: () => peer.closeStream({ streamId: `stream-${streams}` }),
    async older() {
      const { epoch, turnId, at } = codexTimelineCursor(phone.view)
      let page
      try {
        page = await peer.call({ method: 'dsh/timeline', params: { threadId: codex.threadId, before: { epoch, turnId, at } } })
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
    call: (method, params) => peer.call({ method, params: { threadId: codex.threadId, ...params } }),
  }
  return phone
}
