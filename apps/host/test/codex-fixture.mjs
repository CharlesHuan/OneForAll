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

export async function codexFixture({ threadId = THREAD, paged = true } = {}) {
  const turns = []
  const calls = []
  const logs = []
  let clock = 1_700_000_000_000
  let liveIds = 0
  let diskIds = 0
  let loaded = true
  const now = () => (clock += 1000)
  const last = () => turns.at(-1)
  const running = () => last()?.status === 'inProgress'
  const time = turn => ({
    startedAt: Math.floor(turn.startedAt / 1000),
    ...(turn.completedAt === undefined ? {} : { completedAt: Math.floor(turn.completedAt / 1000) }),
    ...(turn.error === undefined ? {} : { error: turn.error }),
  })
  const stored = turn => ({ id: turn.id, status: turn.status, ...time(turn), itemsView: 'full', items: turn.items.map(item => item.disk) })
  const summary = () => ({
    id: threadId, cwd: ROOT, projectId: 'project', name: 'Demo thread', preview: '', createdAt: 1_700_000_000, updatedAt: Math.floor(clock / 1000),
    status: !loaded ? { type: 'notLoaded' } : running() ? { type: 'active', activeFlags: [] } : { type: 'idle' },
  })
  const emit = (method, params) => app.inbound({ kind: 'notification', method, params: structuredClone({ threadId, ...params }) })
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
        case 'project/list': return { data: [{ id: 'project', name: 'Demo', roots: [{ path: ROOT }] }] }
        case 'thread/list': return { data: [summary()] }
        case 'thread/read': return { thread: params.includeTurns ? { ...summary(), turns: turns.map(stored) } : summary() }
        case 'thread/turns/list': if (paged) return { data: turns.map(stored) }; break
        case 'thread/items/list': if (paged) return { data: stored(turns.find(turn => turn.id === params.turnId)).items }; break
        case 'thread/goal/get': return { goal: null }
        case 'thread/unsubscribe': loaded = false; return { status: 'notLoaded' }
        case 'thread/resume': loaded = true; return { thread: summary() }
        case 'model/list': return { data: [{ model: 'model-1' }] }
        case 'turn/start': return { turn: { id: fixture.begin(params.input).id, status: 'inProgress', items: [] } }
        case 'turn/steer': fixture.steer(params.input); return { turnId: last().id }
        case 'turn/interrupt': void setImmediate().then(() => fixture.finish('interrupted')); return {}
      }
      throw Object.assign(new Error(`Unexpected Codex call ${method}`), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32601 })
    },
  }
  const content = input => input.map(part => part.type === 'image' && part.data !== undefined
    ? { type: 'image', url: `data:${part.mediaType};base64,${part.data}` } : part)
  const append = (live, disk) => {
    const turn = last()
    const item = { live: { id: `live-${++liveIds}`, ...live }, disk: { id: `item-${++diskIds}`, ...live, ...disk } }
    turn.items.push(item)
    return item
  }
  const report = (item, method = 'item/completed') => emit(method, { turnId: last().id, item: item.live })
  const fixture = {
    turns, calls, logs, app, last,
    /** A user starts a turn: turn/started and the message with everything it contains. */
    begin(input) {
      turns.push({ id: `turn-${turns.length + 1}`, status: 'inProgress', startedAt: now(), items: [] })
      emit('turn/started', { turn: { id: last().id, status: 'inProgress', items: [], ...time(last()) } })
      fixture.steer(input)
      return last()
    },
    steer(input) {
      const item = append({ type: 'userMessage', content: content(input) })
      report(item, 'item/started')
      report(item)
    },
    /** An answer that arrives in parts. */
    say(value, parts = 1) {
      const item = append({ type: 'agentMessage', text: '' })
      report(item, 'item/started')
      const size = Math.ceil(value.length / parts)
      for (let index = 0; index < value.length; index += size) {
        item.live.text = value.slice(0, index + size)
        emit('item/agentMessage/delta', { turnId: last().id, itemId: item.live.id, delta: value.slice(index, index + size) })
      }
      item.disk.text = value
      report(item)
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
    /** Waits until everything reported so far has passed the domain. */
    async settled() {
      do await setImmediate()
      while (domain.inboundChains.size > 0)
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
