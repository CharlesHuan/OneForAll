import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatItem, ChatMessage, HistoryEntry, RemoteSession } from '../src/types'
import { browseKey, browseScope, saveSessionMessagesSnapshot, useBrowseMemory } from '../src/services/browse-memory'

const { proxy, transport, storage, authenticate, acp, codex } = vi.hoisted(() => ({
  proxy: {
    sessionHistory: vi.fn(), messageFeedbackList: vi.fn(), sessionModels: vi.fn(),
    sessionList: vi.fn(), sessionCreate: vi.fn(), hostDescribe: vi.fn(), workspaceList: vi.fn(),
    workspaceArchiveSession: vi.fn(), sessionSelectPermission: vi.fn(), sessionPrompt: vi.fn(), sessionUpdateQueue: vi.fn(),
  },
  transport: {
    connect: vi.fn(), close: vi.fn(), checkHealth: vi.fn(), refreshBackends: vi.fn(),
    hasCodex: vi.fn(), hasCursor: vi.fn(), hasAntigravity: vi.fn(), hasPi: vi.fn(),
    hasOpencode: vi.fn(), hasClaude: vi.fn(), hasHermes: vi.fn(), hasKimi: vi.fn(), requireClaude: vi.fn(), requireHermes: vi.fn(), requireKimi: vi.fn(),
  },
  acp: {
    call: vi.fn(), transferCall: vi.fn(), openStream: vi.fn(), prompt: vi.fn(),
    sessionModels: vi.fn(), selectModel: vi.fn(), archiveSession: vi.fn(), createSession: vi.fn(),
  },
  storage: {
    saveRecentWorkspaces: vi.fn(), saveLastConnectedDeviceId: vi.fn(), loadCodexPermissionPresets: vi.fn(), saveCodexPermissionPreset: vi.fn(),
  },
  codex: { request: vi.fn(), subscribe: vi.fn() },
  authenticate: vi.fn(),
}))

vi.mock('expo-haptics', () => ({ impactAsync: async () => undefined, ImpactFeedbackStyle: { Light: 'light' } }))
vi.mock('../src/services/network-route', () => ({ resolveAutomaticPreferredTransports: async () => ['relay'] }))
vi.mock('../src/services/connection', () => ({
  AndroidRemoteConnection: class {
    async configureHistory() {}
    requireProxy() { return proxy }
    connect = transport.connect
    close = transport.close
    checkHealth = transport.checkHealth
    refreshBackends = transport.refreshBackends
    hasCodex = transport.hasCodex
    requireCodex() { return codex }
    hasCursor = transport.hasCursor
    hasPi = transport.hasPi
    hasAntigravity = transport.hasAntigravity
    hasOpencode = transport.hasOpencode
    hasClaude = transport.hasClaude
    hasHermes = transport.hasHermes
    hasKimi = transport.hasKimi
    requireCursor() { return acp }
    requireAntigravity() { return acp }
    requirePi() { return acp }
    requireOpencode() { return acp }
    requireClaude() { transport.requireClaude(); return acp }
    requireHermes() { transport.requireHermes(); return acp }
    requireKimi() { transport.requireKimi(); return acp }
    getNetworkDetails() { return Promise.resolve(undefined) }
    getStats() { return { mode: 'Relay', connected: true } }
  },
}))
vi.mock('../src/services/storage', () => storage)
vi.mock('../src/services/login', () => ({}))
vi.mock('../src/services/server-session', () => ({ serverSession: { authenticate } }))

import { useAppStore } from '../src/state/store'
import { mergeHistoryAndLive, prependHistory } from '../src/state/message-helpers'
import { foldHistory } from '../src/state/event-reducer'
import { mergeCodexLive } from '../src/services/codex'
import { formatUploadedFilesReferencePrompt } from '../src/screens/chat-files'
import { formatUploadedChatFiles } from '../src/screens/chat/submitted-files'

const harnessSession: RemoteSession = {
  sessionId: 's-harness', backend: 'harness', updatedAt: 10, running: false, blank: false,
}

const hermesSession: RemoteSession = {
  sessionId: 'hermes:s-hermes', nativeId: 's-hermes', backend: 'hermes', updatedAt: 20, running: false, blank: false,
}

const codexSession: RemoteSession = {
  sessionId: 'codex:s-codex', nativeId: 's-codex', backend: 'codex', updatedAt: 30, running: false, blank: false,
}

const cachedMsg: ChatItem = {
  id: 'cached-1', sessionId: 's-harness', kind: 'message', role: 'assistant', text: 'Cached offline message', createdAt: 1000,
}

describe('Session Instant Open & Flicker-free Realignment', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    transport.checkHealth.mockResolvedValue(true)
    transport.hasCodex.mockReturnValue(true)
    transport.hasHermes.mockReturnValue(true)
    acp.openStream.mockResolvedValue({ streamId: 'stream-1', close: async () => undefined })
    codex.subscribe.mockResolvedValue({ streamId: 'codex-stream-1', close: async () => undefined })
    proxy.sessionList.mockResolvedValue([harnessSession])
    proxy.workspaceList.mockResolvedValue({ items: [], archivedSessionIds: [] })
    proxy.hostDescribe.mockResolvedValue({})
    storage.loadCodexPermissionPresets.mockResolvedValue({})
    useBrowseMemory.setState({
      entries: {}, catalogs: {}, hostModes: {}, resume: false, notifications: true, autoConnectHost: true, ready: true,
    })
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      selectedDevice: { deviceId: 'dev-1', identityKey: 'key-1' } as never,
      config: { baseUrl: 'https://example.com', account: 'test' },
      sessions: [harnessSession, hermesSession, codexSession],
      connection: { phase: 'connected', stats: { mode: 'Relay', connected: true } },
    })
  })

  it('instant open in offline/disconnected mode renders cached messages immediately and enables read-only', async () => {
    const store = useAppStore.getState()
    const scope = browseScope(store)
    saveSessionMessagesSnapshot(scope, 's-harness', [cachedMsg])

    useAppStore.setState({
      connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false } },
      selectedSession: undefined,
      messages: {},
    })

    const opened = await useAppStore.getState().openSession(harnessSession)
    expect(opened).toBe(true)

    const state = useAppStore.getState()
    expect(state.selectedSession?.sessionId).toBe('s-harness')
    expect(state.messages['s-harness']).toBeDefined()
    expect(state.messages['s-harness']).toHaveLength(1)
    expect((state.messages['s-harness']![0] as ChatMessage).text).toBe('Cached offline message')
    expect(state.busyAction).toBeUndefined()
  })

  it('connected Harness openSession retains existing/cached messages while authoritative history loads and in-place merges', async () => {
    let resolveHistory!: (val: unknown) => void
    const historyPromise = new Promise(resolve => { resolveHistory = resolve })
    proxy.sessionHistory.mockReturnValue(historyPromise)
    proxy.messageFeedbackList.mockResolvedValue([])

    const scope = browseScope(useAppStore.getState())
    saveSessionMessagesSnapshot(scope, 's-harness', [cachedMsg])

    useAppStore.setState({
      selectedSession: undefined,
      messages: {},
    })

    const openPromise = useAppStore.getState().openSession(harnessSession)

    // Synchronously, the cached message is already on screen (no white flash!)
    const intermediateState = useAppStore.getState()
    expect(intermediateState.selectedSession?.sessionId).toBe('s-harness')
    expect(intermediateState.messages['s-harness']).toBeDefined()
    expect((intermediateState.messages['s-harness']![0] as ChatMessage).text).toBe('Cached offline message')
    expect(intermediateState.busyAction).toBe('session:s-harness')

    // Authoritative history returns from Host
    const authEvent: HistoryEntry = {
      event: {
        type: 'user/message', seq: 2, time: 2000,
        data: { message: { role: 'user', content: [{ type: 'text', text: 'Authoritative prompt' }] } },
      },
    }
    resolveHistory({ events: [authEvent], throughSeq: 2, hasMore: false })
    const ok = await openPromise
    expect(ok).toBe(true)

    const finalState = useAppStore.getState()
    expect(finalState.busyAction).toBeUndefined()
    expect(finalState.messages['s-harness']).toBeDefined()
    // Authoritative message in-place replaced without gap
    expect(finalState.messages['s-harness']!.some(m => m.kind === 'message' && (m as ChatMessage).text.includes('Authoritative prompt'))).toBe(true)

    // Snapshot is updated in browse memory
    const cached = useBrowseMemory.getState().entries[browseKey(scope, 's-harness')]?.messages
    expect(cached).toBeDefined()
    expect(cached!.some(m => m.kind === 'message' && (m as ChatMessage).text.includes('Authoritative prompt'))).toBe(true)
  })

  it('ACP backend (Hermes) openSession preserves existing messages without clearing to []', async () => {
    let resolveAcpHistory!: (val: unknown) => void
    const acpHistoryPromise = new Promise(resolve => { resolveAcpHistory = resolve })
    acp.transferCall.mockReturnValue(acpHistoryPromise)

    const existingLiveMsg: ChatItem = {
      id: 'live-1', sessionId: 'hermes:s-hermes', kind: 'message', role: 'user', text: 'In flight hermes prompt', createdAt: 3000,
    }

    useAppStore.setState({
      selectedSession: hermesSession,
      messages: { 'hermes:s-hermes': [existingLiveMsg] },
    })

    const openPromise = useAppStore.getState().openSession(hermesSession)

    // The live message must NOT be cleared to [] while history is pending
    const intermediateState = useAppStore.getState()
    expect(intermediateState.messages['hermes:s-hermes']).toBeDefined()
    expect(intermediateState.messages['hermes:s-hermes']).toHaveLength(1)
    expect((intermediateState.messages['hermes:s-hermes']![0] as ChatMessage).text).toBe('In flight hermes prompt')

    // Resolve ACP history
    resolveAcpHistory({
      events: [
        {
          event: {
            type: 'user/message', seq: 1, time: 1000,
            data: { message: { role: 'user', content: [{ type: 'text', text: 'Old Hermes message' }] } },
          },
        },
      ],
    })

    await openPromise
    const finalState = useAppStore.getState()
    expect(finalState.messages['hermes:s-hermes']).toBeDefined()
    expect(finalState.messages['hermes:s-hermes']!.length).toBeGreaterThanOrEqual(1)
  })

  it('Codex backend openSession retains cached messages and merges in-place', async () => {
    let resolveCodexPage!: (val: unknown) => void
    const codexPagePromise = new Promise(resolve => { resolveCodexPage = resolve })
    const thread = { id: 's-codex', cwd: '/project', status: { type: 'active', activeFlags: [] }, createdAt: 1, updatedAt: 2 }
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread }
      if (method === 'dsh/sessionHistory') return codexPagePromise
      return {}
    })

    const scope = browseScope(useAppStore.getState())
    const codexCached: ChatItem = {
      id: 'codex-c1', sessionId: 'codex:s-codex', kind: 'message', role: 'assistant', text: 'Codex cached text', createdAt: 1000,
    }
    saveSessionMessagesSnapshot(scope, 'codex:s-codex', [codexCached])

    useAppStore.setState({
      selectedSession: undefined,
      messages: {},
    })

    const openPromise = useAppStore.getState().openSession(codexSession)

    // Cached message is immediately visible
    expect(useAppStore.getState().messages['codex:s-codex']).toBeDefined()
    expect((useAppStore.getState().messages['codex:s-codex']![0] as ChatMessage).text).toBe('Codex cached text')

    // Authoritative history resolves
    resolveCodexPage({
      header: { id: 'codex:s-codex' },
      records: [
        {
          type: 'event',
          event: {
            type: 'user/message', seq: 1, time: 2000,
            data: { message: { role: 'user', content: [{ type: 'text', text: 'Authoritative Codex prompt' }] } },
          },
        },
      ],
      hasMore: false,
    })

    await openPromise
    const finalState = useAppStore.getState()
    expect(finalState.messages['codex:s-codex']!.some(m => m.kind === 'message' && (m as ChatMessage).text.includes('Authoritative Codex prompt'))).toBe(true)
  })

  it('repairs old Codex cache aliases and drops a stale tail even when its original prompt has paged out', async () => {
    const sessionId = codexSession.sessionId
    const scope = browseScope(useAppStore.getState())
    const prompt: ChatMessage = { kind: 'message', id: 'q:1', sessionId, role: 'user', text: 'old', nativeSeq: 0, createdAt: 1 }
    const cached: ChatMessage = { ...prompt, id: sessionId + ':turn-1:q:1', nativeSeq: undefined, turn: 'turn-1' }
    const anchor: ChatMessage = { ...prompt, id: 'a2', role: 'assistant', text: 'reply', nativeSeq: 4 }
    const retry: ChatMessage = { ...prompt, id: 'local:retry', nativeSeq: undefined, sendState: 'failed' }
    const messages = () => useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.messages
    const alias = { ...cached, id: sessionId + ':turn-2:q:1', turn: 'turn-2' }
    saveSessionMessagesSnapshot(scope, sessionId, [cached, prompt, alias, anchor, retry])
    expect(messages()?.map(row => row.id)).toEqual(['q:1', 'a2', 'local:retry'])
    expect(messages()?.[0]?.nativeSeq).toBe(0)

    // Simulate the 30-row disk tail after the ordered original has fallen out.
    // These native live rows are newer than the latest history response.
    const fresh = { ...cached, id: 'q3', text: 'new question', turn: 'turn-3' }
    const reply = { ...anchor, id: 'a3', text: 'new reply', nativeSeq: undefined, turn: 'turn-3' }
    saveSessionMessagesSnapshot(scope, sessionId, [anchor, cached, retry, fresh, reply])
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
      if (method === 'dsh/sessionHistory') return {
        header: { id: sessionId }, hasMore: true,
        records: [{ type: 'event', event: { type: 'assistant/message', seq: 4, time: 2000,
          data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'reply' }] } },
        } }],
      }
      return {}
    })
    await useAppStore.getState().openSession(codexSession)
    const rows = useAppStore.getState().messages[sessionId]!
    expect(rows.map(row => row.id).sort()).toEqual(['a2', 'a3', 'local:retry', 'q3'])
    expect(messages()?.map(row => row.id).sort()).toEqual(['a2', 'a3', 'local:retry', 'q3'])
  })

  it.each(['disk', 'memory', 'replay', 'missing echo'])('keeps old Codex prompts out of the latest reply after %s', async source => {
    const sessionId = codexSession.sessionId
    const scope = browseScope(useAppStore.getState())
    const origin: ChatMessage = { kind: 'message', role: 'user', sessionId, id: 'live-1', text: 'repeat', turn: 'turn-1', createdAt: 10 }
    const cached: ChatItem[] = [
      origin,
      { ...origin, role: 'assistant', id: 'answer-1', nativeSeq: 3, text: 'first reply' },
    ]
    if (source === 'disk') saveSessionMessagesSnapshot(scope, sessionId, cached)
    if (source === 'memory') useAppStore.setState({ messages: { [sessionId]: cached } })
    const records = [1, 2].flatMap(turn => {
      const id = 'turn-' + turn
      const event = (type: string, seq: number, data: object) => ({
        type: 'event', event: { type, seq: 4 * (turn - 1) + seq, time: turn * 10, data },
      })
      return [
        event('turn/start', 1, { turn, nativeTurnId: id }),
        event('user/message', 2, { id: 'history-' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'repeat' }] }),
        event('assistant/message', 3, { turn, codexTurnId: id, step: 1, message: {
          id: 'answer-' + turn, role: 'assistant', content: [{ type: 'text', text: 'answer ' + turn }],
        } }),
        event('turn/end', 4, { turn, nativeTurnId: id, reason: 'completed' }),
      ]
    })
    let published = source === 'missing echo' ? records.slice(0, 4) : records
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
      if (method === 'dsh/sessionHistory') return { header: { id: sessionId }, hasMore: true, records: published }
      if (method === 'turn/start') return { turn: { id: 'turn-2' } }
      return {}
    })
    const store = useAppStore.getState
    expect(await store().openSession(codexSession)).toBe(true)
    if (source === 'missing echo') {
      expect(await store().sendMessage('repeat')).toBe('sent')
      expect(store().messages[sessionId]!.at(-1)).toMatchObject({ codexTurnId: 'turn-2' })
      published = records
      expect(await store().openSession(codexSession)).toBe(true)
    }
    const ids = () => store().messages[sessionId]!.map(row => row.id)
    const ordered = ['history-1', 'answer-1', 'history-2', 'answer-2']
    const echo = (turn: string, id: string, text = 'repeat') => store().handleCodexFrame({
      method: 'item/completed', params: {
        turnId: turn, threadId: 's-codex', item: { type: 'userMessage', id, content: [{ type: 'text', text }] },
      },
    })
    if (source === 'replay') echo('turn-1', 'live-1')
    expect(ids()).toEqual(ordered)
    expect(useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.messages?.map(row => row.id)).toEqual(ordered)
    // A replay for the closed turn must not consume an identical new prompt.
    useAppStore.setState({ messages: { [sessionId]: [...store().messages[sessionId]!, { ...origin, id: 'local:next', turn: undefined }] } })
    echo('turn-2', 'live-2')
    expect(ids()).toEqual([...ordered, 'local:next'])
    echo('turn-3', 'live-3')
    expect(ids()).toEqual([...ordered, 'live-3'])
    // A genuine steer can appear late, even after a closed turn has been read.
    echo('turn-2', 'steer-2', 'different instruction')
    expect(ids()).toContain('steer-2')
  })

  it.each(['cache', 'replay', 'stream'])('merges rebuilt Codex assistant IDs after %s without dropping a second reply', async source => {
    const sessionId = codexSession.sessionId
    const turn = { turn: 1, nativeTurnId: 't' }
    const records = [
      { type: 'turn/start', data: turn },
      { type: 'user/message', data: { id: 'item-0', source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] } },
      { type: 'assistant/message', data: { turn: 1, codexTurnId: 't', step: 1, message: {
        id: 'item-1', role: 'assistant', content: [{ type: 'text', text: 'answer' }],
      } } },
      { type: 'turn/end', data: { ...turn, reason: { kind: 'completed' } } },
    ].map((entry, seq) => ({ type: 'event', event: { ...entry, seq, time: seq + 1 } }))
    const history = foldHistory(records, sessionId)
    const echo: ChatMessage = { kind: 'message', sessionId, role: 'assistant', id: 'live-a', text: 'answer', turn: 't', createdAt: 2 }
    if (source === 'cache') {
      useAppStore.setState({ messages: { [sessionId]: [history[0]!, echo] } })
    }
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
      if (method === 'dsh/sessionHistory') return { header: { id: sessionId }, hasMore: true, records }
      return {}
    })
    const store = useAppStore.getState
    expect(await store().openSession(codexSession)).toBe(true)
    const ids = () => store().messages[sessionId]!.map(row => row.id)
    const replay = (id: string) => store().handleCodexFrame({
      method: 'item/completed', params: {
        turnId: 't', threadId: 's-codex', item: { type: 'agentMessage', id, status: 'completed', text: 'answer' },
      },
    })
    if (source === 'stream') store().handleCodexFrame({
      method: 'item/agentMessage/delta', params: { turnId: 't', threadId: 's-codex', itemId: 'live-a', delta: 'ans' },
    })
    if (source !== 'cache') replay('live-a')
    expect(ids()).toEqual(['item-0', 'item-1'])
    if (source !== 'cache') {
      replay('live-b')
      expect(ids()).toEqual(['item-0', 'item-1', 'live-b'])
      replay('live-a')
      expect(ids()).toEqual(['item-0', 'item-1', 'live-b'])
    }
    expect(mergeHistoryAndLive(history, [echo, { ...echo, id: 'live-b' }]).map(row => row.id)).toEqual(['item-0', 'item-1', 'live-b'])
    expect(mergeHistoryAndLive(history, [{ ...echo, turn: 'other' }])).toHaveLength(3)
    expect(mergeHistoryAndLive(history, [{ ...echo, images: [{ attachmentId: 'file' }] }])).toHaveLength(3)
    expect(mergeHistoryAndLive(history, [{ ...echo, reasoning: 'extra' }])).toHaveLength(3)
    expect(mergeHistoryAndLive(foldHistory(records.slice(0, -1), sessionId), [echo])).toContain(echo)
    expect(mergeHistoryAndLive(history.slice(0, 1), [echo])).toContain(echo)
  })

  it.each(['resume', 'open', 'restart'].flatMap(path => ['image', 'upload'].flatMap(kind =>
    [false, true].map(replay => ({ path, kind, replay })))))('restores a sent $kind after $path with live echo=$replay', async ({ path, kind, replay }) => {
    const sessionId = codexSession.sessionId
    const store = useAppStore.getState
    const upload = kind === 'upload' ? [{ name: 'deck.pdf', path: 'deck.pdf', bytes: 88_888 }] : []
    const files = formatUploadedChatFiles(upload)
    const images = kind === 'image'
      ? [{ uri: 'file:///shot.png', mediaType: 'image/png' as const, data: 'AAAA', bytes: 3, width: 1, height: 1 }] : []
    const text = formatUploadedFilesReferencePrompt('read this', upload)
    const content = [{ type: 'text', text }, ...images.map(image => ({ type: 'image', url: 'data:image/png;base64,' + image.data }))]
    const records = [1, 2].flatMap(turn => {
      const turnData = { turn, nativeTurnId: 'turn-' + turn }
      return [
        { type: 'turn/start', data: turnData },
        { type: 'user/message', data: { id: 'item-' + turn, source: { kind: 'user' }, content: turn === 1 ? [{ type: 'text', text: 'first' }] : content } },
        { type: 'assistant/message', data: { turn, codexTurnId: turnData.nativeTurnId, step: 1, message: {
          id: 'answer-' + turn, role: 'assistant', content: [{ type: 'text', text: 'answer ' + turn }],
        } } },
        { type: 'turn/end', data: { ...turnData, reason: { kind: 'completed' } } },
      ]
    }).map((entry, seq) => ({ type: 'event', event: { ...entry, seq, time: seq + 1 } }))
    let published = records.slice(0, 4)
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
      if (method === 'dsh/sessionHistory') return { header: { id: sessionId }, hasMore: false, records: published }
      if (method === 'turn/start') return { turn: { id: 'turn-2' } }
      return {}
    })
    expect(await store().openSession(codexSession)).toBe(true)
    expect(await store().sendMessage(text, images, undefined, files)).toBe('sent')
    if (replay) store().handleCodexFrame({ method: 'item/completed', params: {
      turnId: 'turn-2', threadId: 's-codex', item: { type: 'userMessage', id: 'live', content },
    } })
    if (path === 'restart') {
      saveSessionMessagesSnapshot(browseScope(store()), sessionId, store().messages[sessionId]!)
      useAppStore.setState({ messages: {}, selectedSession: undefined })
    }
    published = records
    if (path !== 'resume') expect(await store().openSession(codexSession)).toBe(true)
    else {
      await store().resumeConnection()
      await vi.waitFor(() => expect(store().selectedSession?.running).toBe(false))
    }
    const rows = store().messages[sessionId]!
    expect(rows.map(row => row.id)).toEqual(['item-1', 'answer-1', 'item-2', 'answer-2'])
    expect(rows[2]).toMatchObject(kind === 'upload' ? { files } : { images: [{ uri: 'data:image/png;base64,AAAA' }] })
    if (kind === 'upload') {
      useAppStore.setState({ selectedSession: { ...codexSession, running: true } })
      await store().resumeConnection()
      await vi.waitFor(() => expect(store().selectedSession?.running).toBe(false))
      expect(store().messages[sessionId]![2]).toMatchObject({ files })
    }
  })

  it.each(['resume', 'open', 'restart'].flatMap(path => [false, true].map(replay => ({ path, replay }))))(
    'places the Codex opener before its reply across split image pages after $path with echo=$replay', async ({ path, replay }) => {
      const sessionId = codexSession.sessionId
      const store = useAppStore.getState
      const image = { uri: 'file:///shot.png', mediaType: 'image/png' as const, data: 'AAAA'.repeat(35000), bytes: 105000, width: 1, height: 1 }
      const url = 'data:image/png;base64,' + image.data
      const contentSha256 = createHash('sha256').update(url).digest('base64url')
      const text = 'read image'
      const records = [
        { type: 'turn/start', data: { turn: 1, nativeTurnId: 't' } },
        { type: 'user/message', data: { id: 'item-1', codexTurnId: 't', codexTurnOpener: true, source: { kind: 'user' }, content: [
          { type: 'text', text }, { type: 'image', contentSha256, attachment: { attachmentId: 'history-image', bytes: image.bytes } },
        ] } },
        { type: 'assistant/message', data: { turn: 1, codexTurnId: 't', step: 1, message: {
          id: 'item-2', role: 'assistant', content: [{ type: 'text', text: 'reply' }],
        } } },
        { type: 'turn/end', data: { turn: 1, nativeTurnId: 't', reason: { kind: 'completed' } } },
      ].map((entry, seq) => ({ type: 'event', event: { ...entry, seq: seq + 1, time: seq + 1 } }))
      let published = false
      codex.request.mockImplementation(async (method: string, params: { beforeSeq?: number }) => {
        if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
        if (method === 'dsh/sessionHistory') {
          const before = params.beforeSeq
          return { header: { id: sessionId }, hasMore: published && before !== 2,
            records: !published ? [] : before === 2 ? records.slice(0, 1) : before === 3 ? records.slice(1, 2) : records.slice(2) }
        }
        if (method === 'turn/start') return { turn: { id: 't' } }
        return {}
      })
      expect(await store().openSession(codexSession)).toBe(true)
      expect(await store().sendMessage(text, [image])).toBe('sent')
      if (replay) store().handleCodexFrame({ method: 'item/completed', params: {
        turnId: 't', threadId: 's-codex', item: { type: 'userMessage', id: 'live', content: [{ type: 'text', text }, { type: 'image', url }] },
      } })
      if (path === 'restart') {
        saveSessionMessagesSnapshot(browseScope(store()), sessionId, store().messages[sessionId]!)
        useAppStore.setState({ messages: {}, selectedSession: undefined })
      }
      published = true
      if (path === 'resume') {
        await store().resumeConnection()
        await vi.waitFor(() => expect(store().selectedSession?.running).toBe(false))
      } else expect(await store().openSession(codexSession, { fillCompletedTurn: false })).toBe(true)
      const rows = () => store().messages[sessionId]!
      expect(rows().map(row => row.kind === 'message' && row.role)).toEqual(['user', 'assistant'])
      await store().loadOlderHistory()
      expect(rows().map(row => row.id)).toEqual(['item-1', 'item-2'])
      expect(rows()[0]).toMatchObject({ codexTurnId: 't', images: [{ contentSha256, attachmentId: 'history-image' }] })
      await store().loadOlderHistory()
      expect(rows().map(row => row.id)).toEqual(['item-1', 'item-2'])
    })

  it('keeps same-turn steers and unproven image matches separate when prepending a Codex page', () => {
    const sessionId = codexSession.sessionId
    const reply: ChatMessage = { kind: 'message', sessionId, id: 'answer', role: 'assistant', text: 'ok',
      codexTurnId: 't', createdAt: 3, nativeSeq: 3, turnEnd: { reason: 'completed', time: 4 } }
    const prompt: ChatMessage = { ...reply, role: 'user', text: 'read this', turnEnd: undefined,
      id: 'item-1', nativeSeq: 2, codexTurnOpener: true, images: [{ contentSha256: 'A'.repeat(43) }] }
    const live = { ...prompt, id: 'live', nativeSeq: undefined }
    const steer = { ...live, id: 'steer', codexTurnOpener: false }
    expect(mergeHistoryAndLive([reply], [steer])).toEqual([reply, steer])
    expect(prependHistory([prompt], [steer, reply])).toContain(steer)
    expect(prependHistory([prompt], [live, reply])).toEqual([prompt, reply])
    expect(prependHistory([prompt], [live, { ...reply, turnEnd: undefined }])).toContain(live)
    expect(prependHistory([prompt], [live, { ...reply, sessionId: 'codex:other' }])).toContain(live)
    expect(prependHistory([prompt], [live, { ...reply, codexTurnId: 'other' }])).toContain(live)
    const other = { ...live, images: [{ contentSha256: 'B'.repeat(43) }] }
    expect(prependHistory([prompt], [other, reply])).toContain(other)
  })

  it.each(['memory', 'disk'])('aligns Codex upload references after a %s read and retains sizes on the next open', async source => {
    const sessionId = codexSession.sessionId
    const scope = browseScope(useAppStore.getState())
    const turn = { turn: 1, nativeTurnId: 'upload-turn' }
    const text = 'read this\n\n@"dir/my deck.pdf"'
    const files = [{ path: 'dir/my deck.pdf', name: 'my deck.pdf', bytes: 88_888, source: 'upload' as const }]
    const echo: ChatMessage = { kind: 'message', role: 'user', sessionId, id: 'live', turn: turn.nativeTurnId, text, createdAt: 1, files }
    const records = [
      { type: 'turn/start', data: turn },
      { type: 'user/message', data: { id: 'item-0', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { type: 'turn/end', data: { ...turn, reason: { kind: 'completed' } } },
    ].map((entry, seq) => ({ type: 'event', event: { ...entry, seq, time: seq + 1 } }))
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
      if (method === 'dsh/sessionHistory') return { header: { id: sessionId }, hasMore: false, records }
      return {}
    })
    if (source === 'disk') saveSessionMessagesSnapshot(scope, sessionId, [echo])
    else useAppStore.setState({ messages: { [sessionId]: [echo] } })
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await useAppStore.getState().openSession(codexSession)).toBe(true)
      expect(useAppStore.getState().messages[sessionId]).toMatchObject([{ id: 'item-0', files }])
      expect(useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.messages).toMatchObject([{ id: 'item-0', files }])
      useAppStore.setState({ messages: {} })
    }
    const history = foldHistory(records, sessionId)
    const other = { ...echo, files: [{ ...files[0]!, path: 'other/my deck.pdf' }] }
    expect(mergeHistoryAndLive(history, [other])).toContain(other)
    expect(mergeHistoryAndLive(history, [echo])).toMatchObject([{ id: 'item-0', files }])
    expect(history[0]).not.toHaveProperty('files')
  })

  it.each(['interrupted', 'error'])('retires the Codex echo if a turn ended with %s before any assistant output', kind => {
    const sessionId = codexSession.sessionId
    const turn = { turn: 1, nativeTurnId: 't' }
    const events = [
      { type: 'turn/start', data: turn },
      { type: 'user/message', data: { id: 'q', source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] } },
      { type: 'turn/end', data: { ...turn, reason: { kind } } },
    ].map((entry, seq) => ({ event: { ...entry, seq, time: seq + 1 } }))
    const echo: ChatMessage = {
      kind: 'message', role: 'user', sessionId, id: 'live', turn: 't', text: 'question', createdAt: 2,
    }
    const rows = foldHistory(events, sessionId)
    expect(mergeHistoryAndLive(rows, [echo])).toEqual(rows)
    if (kind === 'error') expect(rows.at(-1)).toMatchObject({ role: 'assistant', turnEnd: { reason: 'failed' } })
    const replay = { ...echo, id: 'q', images: [{ attachmentId: 'late' }] }
    expect(mergeCodexLive(rows, [replay])[0]).toMatchObject({ id: 'q', images: replay.images })
    const open = foldHistory(events.slice(0, -1), sessionId)
    expect(mergeHistoryAndLive(open, [echo])).toContain(echo)
    const mismatched = foldHistory([...events.slice(0, -1), {
      event: { type: 'turn/end', seq: 3, time: 4, data: { turn: 2, nativeTurnId: 'other', reason: { kind } } },
    }], sessionId)
    expect(mergeHistoryAndLive(mismatched, [echo])).toContain(echo)
  })

  it('requires the actual Codex prompt, not just a closed turn, to retire a live row', () => {
    const sessionId = codexSession.sessionId
    const input: ChatMessage = {
      kind: 'message', sessionId, role: 'user', id: 'history-user', text: 'same', createdAt: 1,
      codexTurnId: 'turn-1', nativeSeq: 1,
    }
    const reply: ChatMessage = {
      ...input, role: 'assistant', id: 'answer', text: 'reply', nativeSeq: 2, turnEnd: { reason: 'completed', time: 2 },
    }
    const echo: ChatMessage = {
      kind: 'message', sessionId, role: 'user', id: 'live-user', text: 'same', turn: 'turn-1', createdAt: 1,
    }
    const steer = { ...echo, id: 'steer', text: 'also test' }
    const ids = (page: ChatItem[], live: ChatItem[]) => mergeHistoryAndLive(page, live).map(row => row.id)
    // Byte-limited pages can start mid-turn, before the answer but after its prompt.
    expect(ids([reply], [echo])).toContain('live-user')
    expect(ids([input, reply], [echo, steer])).toEqual(['history-user', 'answer', 'steer'])
    expect(ids([input, reply], [echo, { ...steer, text: 'same' }])).toEqual(['history-user', 'answer', 'steer'])
    expect(ids([input, reply], [{ ...echo, id: 'local:retry', sendState: 'failed' }])).toContain('local:retry')
    expect(ids([{ ...input, requestRpcId: 'first' }, reply], [{ ...echo, requestRpcId: 'second' }])).toContain('live-user')
    expect(ids([input, reply], [{ ...echo, images: [{ attachmentId: 'other' }] }])).toContain('live-user')
    const uri = 'data:image/png;base64,AAAA'
    const pictured = { ...input, text: '', images: [{ attachmentId: 'host', uri, sessionId }] }
    const outgoing = { ...echo, text: '', images: [{ uri }] }
    expect(ids([pictured, reply], [outgoing])).toEqual(['history-user', 'answer'])
    expect(ids([pictured, reply], [{ ...outgoing, images: [{ uri: 'data:image/png;base64,AABB' }] }])).toContain('live-user')
    const picked = { uri: 'file:///shot.png', mediaType: 'image/png' as const, data: 'AABB', bytes: 3, width: 1, height: 1 }
    expect(ids([pictured, reply], [{ ...outgoing, images: [{ uri: picked.uri }], promptImages: [picked] }])).toContain('live-user')
    // An exact live ID already accounts for this one historical prompt.
    expect(ids([input, reply], [echo, { ...echo, id: input.id }])).toContain('live-user')
    expect(ids([input, reply], [{ ...echo, turn: 'turn-2' }])).toContain('live-user')
    expect(ids([input, { ...reply, turnEnd: undefined }], [echo])).toContain('live-user')
    const pending = { ...echo, id: 'local:next', turn: undefined, codexTurnId: 'turn-2' }
    expect(mergeCodexLive([pending], [echo])).toEqual([pending, echo])
    expect(mergeCodexLive([pending], [{ ...echo, turn: 'turn-2' }])).toHaveLength(1)
  })

  it('settles stale pending approvals when reopening an idle ACP or Codex session', async () => {
    const staleAcpApproval: ChatItem = {
      id: 'cursor-approval:req-1',
      kind: 'approval',
      sessionId: 'hermes:s-hermes',
      approvalId: 'req-1',
      toolName: 'bash',
      createdAt: 1000,
    }
    acp.transferCall.mockResolvedValue({
      events: [
        { event: { type: 'user/message', seq: 1, time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: 'Old' }] } } } },
      ],
      running: false,
    })
    useAppStore.setState({
      selectedSession: hermesSession,
      messages: { 'hermes:s-hermes': [staleAcpApproval] },
    })
    await useAppStore.getState().openSession(hermesSession)
    const acpApproval = useAppStore.getState().messages['hermes:s-hermes']?.find(item => item.kind === 'approval')
    expect(acpApproval).toMatchObject({ kind: 'approval', outcome: 'unavailable' })

    const staleCodexApproval: ChatItem = {
      id: 'codex:s-codex:t1:req-2',
      kind: 'approval',
      sessionId: 'codex:s-codex',
      approvalId: 'req-2',
      toolName: 'bash',
      createdAt: 1000,
    }
    codex.request.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: { id: 's-codex', cwd: '/project', status: { type: 'idle' }, createdAt: 1, updatedAt: 2 } }
      if (method === 'dsh/sessionHistory') return { header: { id: 'codex:s-codex' }, records: [], hasMore: false }
      return {}
    })
    useAppStore.setState({
      selectedSession: codexSession,
      messages: { 'codex:s-codex': [staleCodexApproval] },
    })
    await useAppStore.getState().openSession(codexSession)
    const codexApproval = useAppStore.getState().messages['codex:s-codex']?.find(item => item.kind === 'approval')
    expect(codexApproval).toMatchObject({ kind: 'approval', outcome: 'unavailable' })
  })
})
