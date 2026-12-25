import { afterEach, expect, it, vi } from 'vitest'

const f=vi.hoisted(() => ({
  state:{} as any,
  memory:{ready:true,notifications:true,entries:{}} as any,
  phase:'active',
  changed:()=>{},
  appStateChanged:undefined as ((p: string) => void) | undefined,
  notify:vi.fn(),
  live:vi.fn(),
  clearLive:vi.fn(),
  clearAlerts:vi.fn(async()=>{}),
  flush:vi.fn(),
}))
vi.mock('react-native', () => ({Platform:{OS:'android'},AppState:{
  get currentState(){return f.phase},
  addEventListener:(_ev: string, fn: (p: string) => void)=>{f.appStateChanged=fn; return{remove(){f.appStateChanged=undefined}}},
}}))
vi.mock('../src/state/store', () => ({useAppStore:{getState:()=>f.state,subscribe:(fn:()=>void)=>{f.changed=fn;return()=>{}}}}))
vi.mock('../src/services/foreground-service', () => ({foregroundService:{setWorkspace:vi.fn().mockResolvedValue(undefined),notifyTask:f.notify,updateLiveTask:f.live,clearLiveTask:f.clearLive,clearAttentionAlerts:f.clearAlerts}}))
vi.mock('../src/services/browse-memory', () => ({
  browseScope:()=> 'scope',browseKey:(s:string,id:string)=>s+id,useBrowseMemory:{getState:()=>f.memory,subscribe:()=>()=>{}},
  updateBrowseEntry:(s:string,id:string,p:unknown)=>{f.memory.entries[s+id]={...f.memory.entries[s+id],...p as object}},
  saveBrowseCatalog(){},browsePreference(){},flushBrowseMemory:()=>f.flush(),
}))
import { createAttentionRpcTransport, createRemoteAttentionClient, RemoteClientCore } from '@dsh-remote/client-core'
import {
  createRpcError, createRpcResponse, decodeMessage, encodeMessage, type RemoteMessage, type RpcRequestPayload,
} from '@dsh-remote/protocol'
import {pickActiveLiveTask, startBrowseTracking} from '../src/services/browse-tracking'
import {deriveAttentionDigest, useAttentionStore} from '../src/state/attention-store'
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();vi.clearAllMocks()})

it('keeps the Android live task for a newer local turn while the host inbox still shows the last result', async () => {
  vi.useFakeTimers()
  f.phase = 'active'
  f.memory = { ready: true, notifications: true, entries: {} }
  const session = { sessionId: 'codex:live', backend: 'codex', nativeId: 'live', title: 'Test', running: true, updatedAt: 10 }
  const previous = useAttentionStore.getState()
  useAttentionStore.setState({
    supported: true,
    items: [{ id: 'old', mode: 'agent', backend: 'codex', sessionId: session.sessionId, sessionTitle: 'Test',
      status: 'completed_unread', updatedAt: 30 }],
  })
  const lifecycle = { running: true, startedAt: 20 }
  f.state = {
    selectedDevice: { deviceId: 'host' }, connection: { phase: 'connected' },
    sessions: [session], selectedSession: session, workspaces: [], messages: {},
    sessionLifecycles: { [session.sessionId]: lifecycle },
  }
  const stop = startBrowseTracking()
  const tick = async () => { f.changed(); await vi.advanceTimersByTimeAsync(800) }
  try {
    // A newer terminal status beats stale local state.
    await tick()
    expect(f.live).not.toHaveBeenCalled()
    lifecycle.startedAt = 40
    await tick()
    expect(f.live).toHaveBeenCalledTimes(1)
    lifecycle.running = false
    await tick()
    expect(f.clearLive).toHaveBeenCalledTimes(1)
    // A Codex timeline can stream before a lifecycle or attention update arrives.
    f.state.sessionLifecycles = {}
    await tick()
    expect(f.live).toHaveBeenCalledTimes(1)
    f.state.messages[session.sessionId] = [
      { kind: 'message', role: 'assistant', streaming: true, createdAt: 50 },
      { kind: 'message', role: 'assistant', turnEnd: { reason: 'completed', time: 60 } },
    ]
    await tick()
    expect(f.live).toHaveBeenCalledTimes(1)
    f.state.messages[session.sessionId] = [{ kind: 'message', role: 'assistant', streaming: true, createdAt: 50 }]
    await tick()
    expect(f.live).toHaveBeenCalledTimes(2)
    session.running = false
    await tick()
    expect(f.clearLive).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    useAttentionStore.setState(previous, true)
  }
})

it('neither withdraws nor repeats alerts while the inbox is read again after a lost connection', async () => {
  vi.useFakeTimers()
  f.phase = 'background'
  f.memory = { ready: true, notifications: true, entries: {} }
  const session = { sessionId: 'codex:run', backend: 'codex', nativeId: 'run', title: 'Run', running: true, updatedAt: 1 }
  f.state = {
    selectedDevice: { deviceId: 'host' }, connection: { phase: 'connected' }, sessions: [session], workspaces: [],
    messages: {}, sessionLifecycles: { [session.sessionId]: { running: true, startedAt: 1 } },
  }
  const item = (id: string, status: string) => ({
    id, mode: 'agent', backend: 'codex', sessionId: id, sessionTitle: id, status, updatedAt: 5,
  })
  const approval = item('approval', 'waiting_approval')
  const done = item('done', 'completed_unread')
  const previous = useAttentionStore.getState()
  const stop = startBrowseTracking()
  const settle = () => vi.advanceTimersByTimeAsync(0)
  let generation = 0
  const connect = (follow: () => Promise<unknown>, advertisedSupported = true) => {
    f.state = { ...f.state, connection: { phase: 'connected' } }
    void useAttentionStore.getState().attachConnection({
      hostId: 'host', generation: ++generation, advertisedSupported, client: { follow } as never,
    })
    return settle()
  }
  const inbox = (...items: unknown[]) => ({ initial: { revision: 1, digest: null, items }, stop: async () => {} })
  const lose = async () => {
    f.state = { ...f.state, connection: { phase: 'offline' } }
    void useAttentionStore.getState().detachConnection()
    await settle()
  }
  const alerts = () => [f.notify.mock.calls.length, f.clearAlerts.mock.calls.length]
  try {
    await connect(async () => inbox(approval, done))
    expect(alerts()).toEqual([2, 0])
    await lose()
    let answer!: (value: unknown) => void
    await connect(() => new Promise(resolve => { answer = resolve }))
    // An unread list is not an empty one.
    f.changed()
    await vi.advanceTimersByTimeAsync(800)
    expect(alerts()).toEqual([2, 0])
    answer(inbox(approval, done))
    await settle()
    expect(alerts()).toEqual([2, 0])
    // The inbox cannot be read. That does not answer the approval.
    await lose()
    await connect(async () => { throw new Error('timeout') })
    await vi.advanceTimersByTimeAsync(800)
    expect(alerts()).toEqual([2, 0])
    await lose()
    await connect(async () => inbox(done))
    expect(alerts()).toEqual([2, 1])
    // A turn that ended while a dead connection was replaced.
    await connect(async () => inbox({ ...done, updatedAt: 6 }))
    expect(alerts()).toEqual([3, 1])
    // A Host without an inbox: the failed attempt itself brings the running task back.
    await lose()
    f.live.mockClear()
    await connect(async () => { throw new Error('unsupported') }, false)
    expect(f.live).toHaveBeenCalledTimes(1)
  } finally {
    stop()
    useAttentionStore.setState(previous, true)
  }
})

/** The inbox of a PC whose clock is `ahead` of the one of the phone. Without a list, it cannot be read. */
function pcInbox(ahead: number, items?: any[]) {
  let receive = (_data: Uint8Array) => {}
  const core = new RemoteClientCore({
    async connect() {}, async close() {}, getStats: () => ({ mode: 'Relay', connected: true }),
    onMessage(handler) { receive = handler; return () => {} },
    async send(data) {
      const { id, payload } = decodeMessage(data) as RemoteMessage<RpcRequestPayload>
      const answer = payload.method !== 'attention.follow' ? createRpcResponse(id, {})
        : items === undefined ? createRpcError(id, 'INTERNAL_ERROR', 'unavailable')
          : createRpcResponse(id, { revision: 1, digest: deriveAttentionDigest(items, 1), items })
      setTimeout(() => receive(encodeMessage({ ...answer, timestamp: Date.now() + ahead })), 40)
    },
  })
  void core.connect()
  // Like the app, which asks what the Host can do before anything else.
  void core.rpc('harness.transport.describe', {})
  return createRemoteAttentionClient(createAttentionRpcTransport(core))
}

/** A phone in the background, with a chat that was open before. */
function startPhone(sessionId: string, backend: string) {
  vi.useFakeTimers()
  f.phase = 'background'
  f.memory = { ready: true, notifications: true, entries: { ['scope' + sessionId]: { visitedAt: 1 } } }
  f.state = {
    selectedDevice: { deviceId: 'host' }, connection: { phase: 'connected' }, workspaces: [], messages: {},
    sessions: [{ sessionId, backend, nativeId: 's', title: 'Chat', running: true, updatedAt: 1 }],
    sessionLifecycles: { [sessionId]: { running: true, startedAt: 1 } },
  }
  const previous = useAttentionStore.getState()
  const stop = startBrowseTracking()
  let generation = 0
  return {
    item: (id: string, status: string, updatedAt = 1) => ({
      id, mode: 'agent', backend: backend === 'claude' ? 'acp' : backend, sessionId, sessionTitle: 'Chat', status, summary: id, updatedAt,
    }),
    /**
     * Without a list, the inbox of the new connection cannot be read, which is clear after `ms`.
     * The clock of the PC is `ahead` of the one of the phone, or not known.
     */
    async connect(items?: unknown[], { lost = true, ms = 0, ahead }: { lost?: boolean; ms?: number; ahead?: number } = {}) {
      if (lost) {
        f.state = { ...f.state, connection: { phase: 'offline' } }
        void useAttentionStore.getState().detachConnection()
        f.state = { ...f.state, connection: { phase: 'connected' } }
      }
      void useAttentionStore.getState().attachConnection({
        hostId: 'host', generation: ++generation, advertisedSupported: true,
        client: ahead !== undefined ? pcInbox(ahead, items) : { async follow() {
          await new Promise(resolve => setTimeout(resolve, ms))
          if (items === undefined) throw new Error('timeout')
          return { initial: { revision: 1, digest: null, items }, stop: async () => {} }
        } } as never,
      })
      await vi.advanceTimersByTimeAsync(800)
    },
    async show(...cards: unknown[]) {
      f.state = { ...f.state, messages: { [sessionId]: cards } }
      f.changed()
      await vi.advanceTimersByTimeAsync(800)
    },
    async turn(running: boolean, status?: string) {
      const finished = status === 'failed_unread' ? 'failed' : undefined
      f.state = { ...f.state, sessionLifecycles: { [sessionId]: { running, startedAt: 1, finished } } }
      f.changed()
      await vi.advanceTimersByTimeAsync(800)
    },
    /** The last part of each text that was announced. */
    announced: () => f.notify.mock.calls.map(call => call[3].split(' · ').at(-1)),
    stop() {
      stop()
      useAttentionStore.setState(previous, true)
    },
  }
}

it.each([
  ['codex:s', 'codex', 'codex:approval:', { kind: 'approval' }],
  ['claude:s', 'claude', 'acp:claude:approval:', { kind: 'approval' }],
  ['claude:s', 'claude', 'acp:claude:approval:', { kind: 'question' }],
  ['s', 'harness', 'harness:approval:', { kind: 'approval' }],
  ['s', 'harness', 'harness:question:', { kind: 'question' }],
  ['s', 'harness', 'harness:question:s:', { kind: 'question', callId: true }],
])('announces a request once, whether the inbox or only the phone lists it (%s, %s, %s)', async (sessionId, backend, prefix, row) => {
  const phone = startPhone(sessionId, backend)
  const item = (handle: string) => phone.item(prefix + handle, row.kind === 'approval' ? 'waiting_approval' : 'waiting_question')
  const card = (handle: string, outcome?: string) => ({
    ...row, id: 'card-' + handle, sessionId, createdAt: 1, approvalId: handle, frameRpcId: handle,
    toolName: prefix + handle, questions: [{ question: prefix + handle }], ...('callId' in row ? { callId: handle } : {}), outcome,
  })
  const [first, second] = [prefix + 'first', prefix + 'second']
  try {
    await phone.connect([item('first')])
    await phone.show(card('first'))
    await phone.connect()
    expect(phone.announced()).toEqual([first])
    // Without the inbox, the phone still notices a new request and its own answer.
    await phone.show(card('first'), card('second'))
    expect(phone.announced()).toEqual([first, second])
    await phone.connect([item('first'), item('second')])
    await phone.connect()
    expect(phone.announced()).toEqual([first, second])
    expect(f.clearAlerts).not.toHaveBeenCalled()
    await phone.show(card('first', 'cancelled'), card('second', 'cancelled'))
    expect(f.clearAlerts.mock.calls).toEqual([['host', []]])
    await phone.connect([])
    expect(phone.announced()).toEqual([first, second])
    // The connection is lost before the inbox knows about the answer.
    await phone.connect([item('third')])
    await phone.show(card('third', 'cancelled'))
    expect(f.clearAlerts).toHaveBeenCalledTimes(1)
    await phone.connect()
    expect(f.clearAlerts).toHaveBeenCalledTimes(2)
    // The chat was read again, without a request that is answered.
    await phone.show(card('fourth'))
    await phone.show()
    expect(f.clearAlerts).toHaveBeenCalledTimes(3)
    // The same while the phone still tries to read the inbox. That its project is muted does not answer a request.
    f.state.workspaces = [{ workspaceId: 'w', title: 'W', sessionIds: [sessionId] }]
    await phone.show(card('fifth'))
    f.memory.mutedProjects = [JSON.stringify(['host', 'w'])]
    await phone.show(card('fifth'))
    expect(f.clearAlerts).toHaveBeenCalledTimes(3)
    await phone.connect(undefined, { ms: 2_000 })
    await phone.show()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.clearAlerts).toHaveBeenCalledTimes(4)
    expect(phone.announced()).toEqual([first, second, prefix + 'third', prefix + 'fourth', prefix + 'fifth'])
  } finally {
    phone.stop()
  }
})

it.each([
  ['codex:s', 'codex', 'codex:approval:a', 1],
  // Harness drops a request that still waits when its event stream is opened again.
  ['s', 'harness', 'harness:approval:a', 2],
])('takes a request that the inbox no longer lists for answered (%s, %s)', async (sessionId, backend, id, announcements) => {
  const phone = startPhone(sessionId, backend)
  try {
    await phone.connect([phone.item(id, 'waiting_approval')])
    // The chat is not open, so the card does not show an answer on the PC.
    await phone.show({ kind: 'approval', id: 'card', sessionId, approvalId: 'a', frameRpcId: 'a', toolName: id, createdAt: 1 })
    await phone.connect([])
    expect(f.clearAlerts.mock.calls).toEqual([['host', []]])
    await phone.connect()
    expect(phone.announced()).toEqual(Array(announcements).fill(id))
  } finally {
    phone.stop()
  }
})

it('announces a finished turn once, whether the inbox or only the phone reports it', async () => {
  const phone = startPhone('codex:s', 'codex')
  const done = (minutes = 0) => phone.item('codex:session:codex:s', 'completed_unread', Date.now() + minutes * 60_000)
  const announced = () => phone.announced().length
  try {
    await phone.connect()
    await phone.turn(false)
    expect(announced()).toBe(1)
    // The clock of the PC is a little ahead.
    await phone.connect([done(0.5)])
    expect(announced()).toBe(1)
    await phone.connect([done(5)])
    expect(announced()).toBe(2)
    // The phone sees the next turn as well, and then the connection is replaced so quickly that nobody is told.
    await phone.turn(true)
    await phone.turn(false)
    await phone.connect(undefined, { lost: false })
    expect(announced()).toBe(2)
    // Turns whose end only the phone can see, also while it still tries to read the inbox.
    await phone.turn(true)
    await phone.turn(false)
    expect(announced()).toBe(3)
    await phone.turn(true)
    await phone.connect(undefined, { ms: 2_000 })
    await phone.turn(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(announced()).toBe(4)
  } finally {
    phone.stop()
  }
})

// The inbox keeps one item for all finished turns of a chat and does not name the turn. The next two tests are a pair:
// this phone announces a turn by itself and loses the connection, and then the inbox names a later turn or the same one.
// The texts do not help: two turns may end with the same words, and this phone may have loaded only an older answer.
const clocks = [0, 30_000, -300_000, 7_200_000].flatMap(ahead => [
  { ahead, sessionId: 'claude:s', backend: 'claude', status: 'completed_unread' },
  { ahead, sessionId: 's', backend: 'harness', status: 'completed_unread' },
  { ahead, sessionId: 's', backend: 'harness', status: 'failed_unread' },
])
const answer = (text: string) => ({ kind: 'message', id: 'm', role: 'assistant', text, createdAt: 1 })

it.each(clocks)('announces a later turn that ended during a short interruption (PC $ahead ms ahead, $sessionId, $status)', async ({ ahead, sessionId, backend, status }) => {
  const phone = startPhone(sessionId, backend)
  try {
    await phone.connect(undefined, { ahead })
    await phone.show(answer('Done.'))
    await phone.turn(false, status)
    expect(phone.announced()).toEqual(['Done.'])
    await vi.advanceTimersByTimeAsync(10_000)
    const second = { ...phone.item('inbox', status, Date.now() + ahead), summary: 'Done.' }
    // The phone does not know yet that the connection is lost.
    await phone.show(answer('Done.'))
    await phone.connect([second], { ahead })
    expect(phone.announced()).toEqual(['Done.', 'Done.'])
    await phone.connect([second], { ahead })
    expect(phone.announced()).toHaveLength(2)
  } finally {
    phone.stop()
  }
})

it.each(clocks)('does not announce the same turn again after an interruption (PC $ahead ms ahead, $sessionId, $status)', async ({ ahead, sessionId, backend, status }) => {
  const phone = startPhone(sessionId, backend)
  try {
    await phone.connect(undefined, { ahead })
    await phone.show(answer('An older answer'))
    // The PC may date the turn a moment after the phone was told.
    const first = { ...phone.item('inbox', status, Date.now() + ahead + 2_000), summary: 'Done.' }
    await phone.turn(false, status)
    expect(phone.announced()).toEqual(['An older answer'])
    await vi.advanceTimersByTimeAsync(15_000)
    await phone.connect([first], { ahead })
    expect(phone.announced()).toHaveLength(1)
  } finally {
    phone.stop()
  }
})

it.each([
  { status: 'completed_unread', text: 'second', announced: ['first', 'second'] },
  { status: 'completed_unread', text: 'first', announced: ['first'] },
  { status: 'completed_unread', text: undefined, announced: ['first'] },
  // The inbox quotes the error of a failed turn, and the phone the last answer.
  { status: 'failed_unread', text: 'error', announced: ['first'] },
])('compares the texts of two turns if the clock of the PC is not known ($status, $text)', async ({ status, text, announced }) => {
  const phone = startPhone('claude:s', 'claude')
  try {
    await phone.connect()
    await phone.show(answer('first'))
    await phone.turn(false, status)
    expect(phone.announced()).toEqual(['first'])
    await phone.connect([{ ...phone.item('inbox', status, Date.now() + 30_000), summary: text }])
    expect(phone.announced()).toEqual(announced)
  } finally {
    phone.stop()
  }
})

it('keeps in mind which turns this phone has announced until the inbox can be read', async () => {
  const phone = startPhone('s', 'harness')
  const ended = () => phone.item('inbox', 'completed_unread', Date.now())
  const announced = () => phone.announced().length
  try {
    await phone.connect(undefined, { ahead: 0 })
    const first = ended()
    await phone.turn(false)
    expect(announced()).toBe(1)
    // The list of the phone starts anew, and the inbox cannot be read again.
    f.state.sessions = [{ ...f.state.sessions[0], running: false }]
    f.state.sessionLifecycles = {}
    await phone.connect(undefined, { ahead: 0 })
    await phone.connect([first], { ahead: 0 })
    expect(announced()).toBe(1)
    // Two more turns, the latter while the phone still tries to read the inbox.
    await phone.turn(true)
    await phone.connect(undefined, { ahead: 0 })
    await phone.turn(false)
    await phone.turn(true)
    await phone.turn(false)
    expect(announced()).toBe(3)
    await phone.connect(undefined, { ms: 5_000 })
    await phone.turn(true)
    await phone.turn(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(announced()).toBe(4)
    // The turn is marked as read, which the PC does not learn.
    await phone.turn(true)
    await phone.connect(undefined, { ahead: 0 })
    const last = ended()
    await phone.turn(false)
    expect(announced()).toBe(5)
    await useAttentionStore.getState().ackAllUnread()
    await phone.connect([last], { ahead: 0 })
    expect(announced()).toBe(5)
  } finally {
    phone.stop()
  }
})

it('leaves a finished turn to the inbox if the chat was never opened on this phone', async () => {
  const phone = startPhone('s', 'harness')
  f.memory.entries = {}
  try {
    await phone.connect(undefined, { ahead: 0 })
    const first = phone.item('inbox', 'completed_unread', Date.now())
    await phone.turn(false)
    expect(phone.announced()).toHaveLength(0)
    await phone.connect([first], { ahead: 0 })
    expect(phone.announced()).toHaveLength(1)
  } finally {
    phone.stop()
  }
})

it('notifies once for confirmed completion and live questions, respecting foreground and preference', () => {
  vi.useFakeTimers();f.phase='active';f.memory={ready:true,notifications:true,entries:{}}
  const session={sessionId:'s',backend:'codex',nativeId:'n',title:'Task',running:true,updatedAt:1}
  f.state={selectedDevice:{deviceId:'host'},connection:{phase:'connected'},sessions:[session],selectedSession:session,
    workspaces:[],messages:{s:[]},sessionLifecycles:{s:{running:true}}}
  const stop=startBrowseTracking(),tick=()=>{f.changed();vi.advanceTimersByTime(800)}
  f.phase='background';delete f.state.sessionLifecycles.s;session.running=false;tick();expect(f.notify).not.toHaveBeenCalled()
  f.state.sessionLifecycles.s={running:false};tick();tick();expect(f.notify).toHaveBeenCalledTimes(1)
  f.state.messages.s=[{kind:'approval',id:'q',approvalId:'h'}];tick();tick();expect(f.notify).toHaveBeenCalledTimes(2)
  f.state.sessionLifecycles.s.running=true;tick();f.phase='active';f.state.sessionLifecycles.s.running=false;tick();expect(f.notify).toHaveBeenCalledTimes(2)
  f.memory.notifications=false;f.phase='background';f.state.sessionLifecycles.s.running=true;tick();f.state.sessionLifecycles.s.running=false;tick();expect(f.notify).toHaveBeenCalledTimes(2)
  stop()
})

it('flushes pending observe() before flushBrowseMemory on background and unmount', () => {
  vi.useFakeTimers()
  f.phase = 'active'
  f.memory = { ready: true, notifications: true, entries: {} }
  const s1 = { sessionId: 's1', backend: 'antigravity', nativeId: 'n1', title: 'S1', running: false, updatedAt: 1 }
  const s2 = { sessionId: 's2', backend: 'hermes', nativeId: 'n2', title: 'S2', running: false, updatedAt: 2 }
  f.state = {
    selectedDevice: { deviceId: 'host' },
    connection: { phase: 'connected' },
    sessions: [s1, s2],
    selectedSession: s1,
    workspaces: [],
    sessionLifecycles: {},
    messages: { s1: [{ kind: 'message', id: 'm1', role: 'user', text: 'hello' }], s2: [{ kind: 'message', id: 'm2', role: 'user', text: 'world' }] },
  }
  const stop = startBrowseTracking()

  // Update selected session without waiting 800ms, then go to background
  f.state = { ...f.state, selectedSession: s2 }
  f.changed()
  f.phase = 'background'
  f.appStateChanged?.('background')
  expect(f.memory.entries['scopes2']?.messages).toHaveLength(1)
  expect(f.flush).toHaveBeenCalledTimes(1)

  // Update messages without waiting 800ms, then unmount
  const nextMsgs = [{ kind: 'message', id: 'm2', role: 'user', text: 'world' }, { kind: 'message', id: 'm3', role: 'assistant', text: 'done' }]
  f.state = { ...f.state, messages: { ...f.state.messages, s2: nextMsgs } }
  f.changed()
  stop()
  expect(f.memory.entries['scopes2']?.messages).toHaveLength(2)
  expect(f.flush).toHaveBeenCalledTimes(2)
})

it('triggers background notification and lock-screen live task for ACP approvals and questions without frameRpcId', () => {
  vi.useFakeTimers()
  f.phase = 'active'
  f.memory = { ready: true, notifications: true, entries: {} }
  const agy = { sessionId: 'antigravity:a1', backend: 'antigravity', nativeId: 'a1', title: 'AGY', running: true, updatedAt: 10 }
  const hermes = { sessionId: 'hermes:h1', backend: 'hermes', nativeId: 'h1', title: 'Hermes', running: true, updatedAt: 20 }
  f.memory.entries['scope' + hermes.sessionId] = { visitedAt: 1 }
  f.state = {
    selectedDevice: { deviceId: 'host' },
    connection: { phase: 'connected' },
    sessions: [agy, hermes],
    selectedSession: agy,
    workspaces: [],
    sessionLifecycles: {},
    messages: { [agy.sessionId]: [], [hermes.sessionId]: [] },
  }

  const stop = startBrowseTracking()
  f.phase = 'background'
  f.state.messages[agy.sessionId] = [{ kind: 'approval', id: 'cursor-approval:req-1', approvalId: 'req-1' }]
  f.changed()
  vi.advanceTimersByTime(800)
  expect(f.notify).toHaveBeenCalledTimes(1)
  expect(pickActiveLiveTask(f.state)).toMatchObject({ sessionId: agy.sessionId, isWaitingInput: true })

  f.state.messages[hermes.sessionId] = [{ kind: 'question', id: 'q-no-rpc', outcome: undefined, questionState: 'open' }]
  f.changed()
  vi.advanceTimersByTime(800)
  expect(f.notify).toHaveBeenCalledTimes(2)
  expect(pickActiveLiveTask({ ...f.state, selectedSession: hermes })).toMatchObject({ sessionId: hermes.sessionId, isWaitingInput: true })
  stop()
})
