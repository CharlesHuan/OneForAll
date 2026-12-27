// A scripted Codex app server for the real Codex domain. As with the real one, an item has
// another id while it is reported live than after it has been read back from the disk.
import { setImmediate } from 'node:timers/promises'
import { CodexRemoteDomain } from '../src/codex/domain.ts'
import { createEvent, encodeMessage, MAX_SECURE_MESSAGE_BYTES } from '../src/vendor/protocol/index.ts'

export const THREAD = 'thread-1'
const ROOT = '/project'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

/** A PNG of exactly `bytes` bytes; `fill` makes its content differ. */
export const png = (bytes, fill = 7) => Buffer.concat([PNG, Buffer.alloc(bytes - PNG.length, fill)]).toString('base64')
export const image = (bytes, fill) => ({ type: 'image', url: `data:image/png;base64,${png(bytes, fill)}` })
export const text = value => ({ type: 'text', text: value })

let liveIds = 0

/** With the `turns` of another fixture this is the same PC after a restart: only what is stored is left. */
export async function codexFixture({ threadId = THREAD, paged = true, turns = [] } = {}) {
  const calls = []
  const logs = []
  let clock = Math.max(1_700_000_000_000, ...turns.map(turn => turn.completedAt ?? turn.startedAt))
  // Codex never uses the id of a turn or of a reported item again.
  let turnIds = Math.max(0, ...turns.map(turn => Number(turn.id.replace(/\D/g, ''))))
  let loaded = true
  let read = Promise.resolve()
  const now = () => (clock += 1000)
  const last = () => turns.at(-1)
  const running = () => last()?.status === 'inProgress'
  const time = turn => ({
    startedAt: Math.floor(turn.startedAt / 1000),
    ...(turn.completedAt === undefined ? {} : { completedAt: Math.floor(turn.completedAt / 1000) }),
    ...(turn.error === undefined ? {} : { error: turn.error }),
  })
  // What is read back has the number of its place in the thread, which comes again when turns were taken back.
  const stored = turn => {
    const before = turns.slice(0, turns.indexOf(turn)).reduce((count, { items }) => count + items.length, 0)
    return {
      id: turn.id, status: turn.status, ...time(turn), itemsView: 'full',
      items: turn.items.map((item, index) => ({ id: `item-${before + index + 1}`, ...item.disk })),
    }
  }
  const summary = () => ({
    id: threadId, cwd: ROOT, projectId: 'project', name: 'Demo thread', preview: '', createdAt: 1_700_000_000, updatedAt: Math.floor(clock / 1000),
    status: !loaded ? { type: 'notLoaded' } : running() ? { type: 'active', activeFlags: [] } : { type: 'idle' },
  })
  const emit = (method, params) => { if (!fixture.silent) app.inbound({ kind: 'notification', method, params: structuredClone({ threadId, ...params }) }) }
  const app = {
    ready: false,
    inbound: () => {},
    lost: () => {},
    async start() { this.ready = true },
    async close() { this.ready = false },
    isReady() { return this.ready },
    onInbound(handler) { this.inbound = handler; return () => {} },
    onUnavailable(handler) { this.lost = handler; return () => {} },
    async respond(id, result) { calls.push({ method: 'respond', params: { id, result } }) },
    async respondError() {},
    async call(method, params = {}) {
      calls.push({ method, params })
      switch (method) {
        case 'account/read': return { requiresOpenaiAuth: false }
        case 'project/list': return { data: [{ id: fixture.root === ROOT ? 'project' : 'other', name: 'Demo', roots: [{ path: fixture.root }] }] }
        case 'thread/list': return { data: fixture.root === ROOT ? [summary()] : [] }
        case 'thread/read': return { thread: params.includeTurns ? { ...summary(), turns: turns.map(stored) } : summary() }
        case 'thread/turns/list': {
          if (!paged) break
          const data = structuredClone(turns.map(stored))
          await read
          for (let turn = 0; turn < fixture.lag; turn += 1) await setImmediate()
          return { data }
        }
        case 'thread/items/list': if (paged) return { data: stored(turns.find(turn => turn.id === params.turnId)).items.map(item => ({ item })) }; break
        case 'thread/goal/get': return { goal: null }
        case 'thread/unsubscribe': loaded = false; return { status: 'notLoaded' }
        case 'thread/resume': loaded = true; return { thread: summary() }
        case 'model/list': return { data: [{ model: 'model-1' }] }
        case 'turn/start': {
          // CodeX adds the prompt to a turn that runs already. Then nothing else ever has the id it returns.
          if (running()) fixture.steer(params.input)
          return { turn: { id: running() ? `turn-${++turnIds}` : fixture.begin(params.input).id, status: 'inProgress', items: [] } }
        }
        case 'turn/steer':
          if (!running() || params.expectedTurnId !== last().id) throw Object.assign(new Error('no active turn to steer'), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32600 })
          fixture.steer(params.input)
          return { turnId: last().id }
        case 'turn/interrupt': void setImmediate().then(() => fixture.finish('interrupted')); return {}
      }
      throw Object.assign(new Error(`Unexpected Codex call ${method}`), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32601 })
    },
  }
  const content = input => input.map(part => part.type === 'image' && part.data !== undefined
    ? { type: 'image', url: `data:${part.mediaType};base64,${part.data}` } : part)
  const append = (live, disk) => {
    const turn = last()
    const item = { live: { id: `live-${++liveIds}`, ...live }, disk: { ...live, ...disk } }
    turn.items.push(item)
    return item
  }
  const start = () => turns.push({ id: `turn-${++turnIds}`, status: 'inProgress', startedAt: now(), items: [] })
  const report = (item, method = 'item/completed') => emit(method, { turnId: last().id, item: item.live })
  const fixture = {
    turns, calls, logs, app, last,
    /** The workspace that phones may see. Another one takes the chat away from them. */
    root: ROOT,
    /** Codex goes on, but its notifications are lost. */
    silent: false,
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
    finish(status = 'completed', error) {
      Object.assign(last(), { status, completedAt: now(), ...(error === undefined ? {} : { error }) })
      emit('turn/completed', { turn: { id: last().id, status, ...time(last()), items: last().items.map(item => item.live) } })
    },
    /** One whole turn. */
    turn(input, answer) {
      fixture.begin(input)
      fixture.say(answer)
      fixture.finish()
    },
    /** Another program writes a turn. Nothing reports it. */
    elsewhere(input, answer) {
      start()
      append({ type: 'userMessage', content: content(input) })
      append({ type: 'agentMessage', text: answer })
      Object.assign(last(), { status: 'completed', completedAt: now() })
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
        while (timeline.reading !== undefined) await timeline.reading.catch(() => {})
        await Promise.all([...timeline.followers].map(follower => follower.flush()))
      }
    },
    async close() { await domain.close() },
  }
  const log = level => (message, detail) => { logs.push({ level, message, detail }) }
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' },
    { info: log('info'), warn: log('warn'), debug() {}, error: log('error') }, () => app, [0], 0, 0, 300,
    undefined, undefined, async () => ({ state: 'not_detected', processes: [] }))
  fixture.domain = domain
  await domain.start()
  return fixture
}
