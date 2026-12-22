import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { CodexStream } from '@dsh-remote/client-core'
import type { ChatItem, RemoteSession } from '../src/types'

const mocks = vi.hoisted(() => ({
  checkHealth: vi.fn<() => Promise<boolean>>(),
  codexRequest: vi.fn<(method: string, params?: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  codexSubscribe: vi.fn<(
    threadId: string,
    onFrame: (frame: { method: string; params: unknown }) => void,
    signal?: AbortSignal,
    onClose?: (reason: string) => void,
  ) => Promise<CodexStream>>(),
}))

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}))
vi.mock('../src/services/network-route', () => ({
  resolveAutomaticPreferredTransports: async () => ['relay'] as const,
}))
vi.mock('../src/services/server-session', () => ({
  serverSession: {
    authenticate: async () => ({
      api: { turnCredentials: async () => [], discoverHostGateway: async () => 'https://relay.example.test' },
      credentials: { accessToken: 'token-test' },
    }),
  },
}))
vi.mock('../src/services/storage', () => ({
  loadHostGateway: async () => null,
  saveHostGateway: vi.fn(async () => undefined),
  loadCodexPermissionPresets: async () => ({}),
  saveCodexPermissionPreset: vi.fn(async () => undefined),
  saveRecentWorkspaces: vi.fn(async () => undefined),
  saveLastConnectedDeviceId: vi.fn(async () => undefined),
  saveFavoriteWorkspaces: vi.fn(async () => undefined),
}))
vi.mock('../src/services/remote-runtime', () => {
  const proxyClient = {
    hostDescribe: async () => ({}),
    workspaceList: async () => ({ items: [] }),
    sessionList: async () => [],
  }
  const codexClient = {
    request: mocks.codexRequest,
    subscribe: mocks.codexSubscribe,
  }
  return {
    AndroidRemoteRuntime: class {
      async prepareConnection() {}
      async connect() {}
      async close() {}
      async checkHealth() { return mocks.checkHealth() }
      async promoteTransport() {}
      async configureHistory() {}
      async refreshBackends() {}
      async getNetworkDetails() { return undefined }
      getStats() { return { mode: 'Relay' as const, connected: true } }
      requireProxy() { return proxyClient }
      requireCodex() { return codexClient }
      hasSessionEvents() { return true }
      hasWorkspaceGit() { return false }
      hasCodex() { return true }
      hasCursor() { return false }
      hasAntigravity() { return false }
      hasPi() { return false }
      hasOpencode() { return false }
      hasClaude() { return false }
      hasHermes() { return false }
      hasKimi() { return false }
      hasAcpBackend() { return false }
      customAcpBackends() { return [] }
      hasAttentionInbox() { return false }
      getAttentionClient() { return undefined }
    },
  }
})

import { browseKey, browseScope, getCachedSessionMessages, useBrowseMemory } from '../src/services/browse-memory'
import { foldHistory } from '../src/state/event-reducer'
import { reconcileCodexSessionIfNeeded } from '../src/state/codex-reconcile'
import { createConnectionActions } from '../src/state/connection-actions'
import { createSessionActions } from '../src/state/session-actions'
import { createSessionEventActions } from '../src/state/session-event-actions'
import { SessionRuntime } from '../src/state/session-runtime'
import { disconnected, type AppState } from '../src/state/store-state'
import { createWorkspaceActions } from '../src/state/workspace-actions'

function createHarness() {
  let runtime!: SessionRuntime
  const store = createStore<AppState>((set, get) => {
    runtime = new SessionRuntime({
      get: () => store.getState(),
      set: updater => store.setState(updater as never),
    })
    return {
      ...({
        bootPhase: 'ready',
        devices: [],
        config: { baseUrl: 'https://relay.example.test' } as never,
        identity: { publicKey: 'pk-1', secretKey: 'sk-1' } as never,
        connection: disconnected,
        transportPreference: 'relay',
        compactHistory: false,
        defaultPermissionPreset: 'workspace-write',
        workspaces: [],
        sessions: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        favoriteWorkspaces: [],
        recentWorkspaces: [],
        currentWorkSessionIds: [],
        messages: {},
        feedbackBySession: {},
        sessionLifecycles: {},
        sessionProjectionSeqs: {},
        historyHasMore: false,
        historyLoadingOlder: false,
        permissionSelecting: false,
        modelSelecting: false,
        agentPresetLoading: false,
        agentPresetSelecting: false,
        scheduleTasks: [],
        scheduleLoading: false,
        hostSessionEvents: false,
        hostWorkspaceGit: false,
        codexAvailable: true,
        cursorAvailable: false,
        antigravityAvailable: false,
        piAvailable: false,
        opencodeAvailable: false,
        claudeAvailable: false,
        hermesAvailable: false,
        kimiAvailable: false,
        requireReauth: async () => undefined,
        sendMessage: async () => 'sent',
      } as unknown as AppState),
      ...createConnectionActions({ set, get, runtime }),
      ...createSessionActions({ set, get, runtime }),
      ...createSessionEventActions({ set, get, runtime }),
      ...createWorkspaceActions({
        set,
        get,
        connection: runtime.connection,
        getConnectionGeneration: () => runtime.connectionGeneration,
        closeActiveCursorStream: notify => runtime.closeActiveCursorStream(notify),
        reconcileCodexSession: (selected, previousSelected) =>
          reconcileCodexSessionIfNeeded({ get, set, runtime }, selected, previousSelected),
      }),
    }
  })
  return { store, runtime }
}

const completedHistoryPage = (replyText = 'Completed while mobile was backgrounded.') => ({
  header: { version: 1, id: 'codex:thread-1', createdAt: 100 },
  cursor: 3,
  nextTurn: 2,
  hasMore: false,
  records: [
    {
      type: 'event',
      event: {
        seq: 1,
        time: 1_764_300_000_000,
        type: 'user/message',
        data: {
          turn: 1,
          message: {
            id: 'u-1',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Check build' }],
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        seq: 2,
        time: 1_764_300_002_000,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a-1',
            content: [{ type: 'text', text: replyText }],
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        seq: 3,
        time: 1_764_300_002_000,
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    },
  ],
})

const inProgressHistoryPage = (activeTurnId = 'turn-1') => ({
  header: { version: 1, id: 'codex:thread-1', createdAt: 100 },
  cursor: 1,
  nextTurn: 2,
  hasMore: false,
  activeTurnId,
  records: [
    {
      type: 'event',
      event: {
        seq: 1,
        time: 1_764_300_000_000,
        type: 'user/message',
        data: {
          turn: 1,
          message: {
            id: 'u-1',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Check build' }],
          },
        },
      },
    },
  ],
})

const codexSessionFixture = (running = true, updatedAt = 200): RemoteSession => ({
  sessionId: 'codex:thread-1',
  backend: 'codex',
  nativeId: 'thread-1',
  title: 'Thread 1',
  cwd: '/repo',
  blank: false,
  updatedAt,
  running,
})

describe('Codex turn completion recovery (#655)', () => {
  beforeEach(() => {
    mocks.checkHealth.mockReset().mockResolvedValue(true)
    mocks.codexRequest.mockReset()
    mocks.codexSubscribe.mockReset().mockImplementation(async () => ({
      streamId: 'stream-1',
      close: vi.fn(async () => undefined),
    }))
  })

  it('migrates a legacy disk snapshot only after a successful history read and preserves concurrent live rows', async () => {
    await runScenarios(['offline', 'read fails', 'successful read', 'successful read with new live turn'].map(name => ({
      name,
      run: async () => {
        const { store, runtime } = createHarness()
        const session = codexSessionFixture(false)
        const device = { deviceId: 'cache-host', identityKey: 'cache-key' } as never
        store.setState({ selectedDevice: device, sessions: [session],
          connection: name === 'offline' ? disconnected : { phase: 'connected', stats: { mode: 'Relay', connected: true } } })
        const scope = browseScope(store.getState())
        const oldTool = (id: string, kind: string): ChatItem => ({
          kind: 'tool', id, sessionId: session.sessionId, turn: '1', createdAt: 1,
          toolKey: 'codex.subagent', toolName: 'Subagent', state: 'finished',
          arguments: JSON.stringify({ agentThreadId: 'child', kind }),
        })
        const cached: ChatItem[] = [oldTool('start', 'started'), ...foldHistory(
          completedHistoryPage().records.map(record => ({ event: record.event })), session.sessionId,
        ), oldTool('subagent-completed-activity', 'completed')]
        useBrowseMemory.setState({ ready: true, entries: { [browseKey(scope, session.sessionId)]: { messages: cached } } })
        const pending = deferredResponse()
        mocks.codexRequest.mockImplementation(async (method: string) => {
          if (method === 'thread/read') return { thread: { id: 'thread-1', cwd: '/repo', status: { type: 'idle' } } }
          if (method === 'dsh/sessionHistory') return pending.promise
          return {}
        })
        const opening = store.getState().openSession(session)
        if (name === 'offline') {
          expect(await opening).toBe(true)
          expect(store.getState().messages[session.sessionId]).toBe(cached)
          expect(getCachedSessionMessages(scope, session.sessionId)).toBe(cached)
          expect(mocks.codexRequest).not.toHaveBeenCalled()
          return
        }
        await vi.waitFor(() => expect(mocks.codexRequest).toHaveBeenCalledWith(
          'dsh/sessionHistory', expect.anything(), expect.anything(),
        ))
        expect(store.getState().messages[session.sessionId]).toBe(cached)
        expect(getCachedSessionMessages(scope, session.sessionId)).toBe(cached)
        if (name === 'read fails') {
          pending.reject(new Error('History unavailable'))
          expect(await opening).toBe(false)
          expect(store.getState().messages[session.sessionId]).toBe(cached)
          expect(getCachedSessionMessages(scope, session.sessionId)).toBe(cached)
          return
        }
        const nextTurn = name.endsWith('new live turn')
        const newLive: ChatItem = { kind: 'tool', id: 'live-command', sessionId: session.sessionId,
          turn: 'turn-new', createdAt: 2, toolName: 'Command', state: 'running' }
        if (nextTurn) store.setState({ messages: { [session.sessionId]: [...cached, newLive] } })
        const page = completedHistoryPage()
        const toolEvents = [
          { type: 'tool/call', seq: 2, time: 1, data: { turn: 1, callId: 'start', name: 'codex.subagent',
            arguments: JSON.stringify({ agentThreadId: 'child', kind: 'started', activityKind: 'completed' }) } },
          { type: 'tool/result', seq: 3, time: 1, data: { turn: 1, callId: 'start' } },
        ]
        pending.resolve({ ...page, ...(nextTurn ? { activeTurnId: 'turn-new' } : {}), records: [
          page.records[0], ...toolEvents.map(event => ({ type: 'event', event })),
          ...page.records.slice(1).map(record => ({ ...record, event: { ...record.event, seq: record.event.seq + 2 } })),
        ] })
        expect(await opening).toBe(true)
        const actual = store.getState().messages[session.sessionId]!
        expect(actual.map(item => item.id)).not.toContain('subagent-completed-activity')
        expect(actual.find(item => item.id === 'start')).toMatchObject({
          arguments: JSON.stringify({ agentThreadId: 'child', kind: 'started', activityKind: 'completed' }),
        })
        expect(getCachedSessionMessages(scope, session.sessionId)?.map(item => item.id)).not.toContain('subagent-completed-activity')
        if (nextTurn) expect(actual.find(item => item.id === 'live-command')).toMatchObject({ state: 'running' })
        runtime.clearCodexRecoveryTimer()
      },
    })), () => { mocks.codexRequest.mockReset() })
  })

  it('clears stale running state on normal openSession when thread/read is active but dsh/sessionHistory has no activeTurnId', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    const staleThread = {
      id: 'thread-1',
      cwd: '/repo',
      preview: 'Check build',
      status: { type: 'active', activeFlags: [] },
      createdAt: 100,
      updatedAt: 200,
    }
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: staleThread }
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Finished reply from disk.')
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    const cachedRunning = codexSessionFixture(true, 200_000)
    store.setState({ sessions: [cachedRunning] })
    expect(await store.getState().openSession(cachedRunning)).toBe(true)

    expect(store.getState().selectedSession?.running).toBe(false)
    expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(runtime.activeCodexTimeline?.session.status).toBe('idle')
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Finished reply from disk.' }),
    ]))
  })

  it('automatically reopens a session selected while disconnected/connecting once connectDevice finishes', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    store.setState({ selectedDevice: device })

    const cachedRunning = codexSessionFixture(true, 200_000)
    expect(await store.getState().openSession(cachedRunning)).toBe(true)
    expect(runtime.offlineOnlySessionIds.has('codex:thread-1')).toBe(true)

    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') {
        return {
          thread: { id: 'thread-1', cwd: '/repo', status: { type: 'idle' }, createdAt: 100, updatedAt: 200 },
        }
      }
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Loaded after cold start connect.')
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    expect(await store.getState().connectDevice(device)).toBe(true)

    await vi.waitFor(() => {
      expect(runtime.offlineOnlySessionIds.has('codex:thread-1')).toBe(false)
      expect(store.getState().codexReadySessionId).toBe('codex:thread-1')
    })
    expect(store.getState().selectedSession?.running).toBe(false)
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Loaded after cold start connect.' }),
    ]))
  })

  it('reconciles read-only on resumeConnection without closing activeCodexStream, and aborts if a live frame arrives', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    const streamClose = vi.fn(async () => undefined)
    mocks.codexSubscribe.mockResolvedValue({ streamId: 'stream-1', close: streamClose })

    let turnCompletedOnHost = false
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') {
        return {
          thread: { id: 'thread-1', cwd: '/repo', status: { type: 'active', activeFlags: [] }, createdAt: 100, updatedAt: 200 },
        }
      }
      if (method === 'dsh/sessionHistory') {
        return turnCompletedOnHost
          ? completedHistoryPage('Backgrounded turn output.')
          : inProgressHistoryPage('turn-1')
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    store.setState({ sessions: [codexSessionFixture(true, 200_000)] })
    expect(await store.getState().openSession(codexSessionFixture(true, 200_000))).toBe(true)
    expect(store.getState().selectedSession?.running).toBe(true)

    // Guard check: if a live turn frame arrives while dsh/sessionHistory is in flight, abort stale reconciliation.
    let resolveHistory!: (value: unknown) => void
    let historyStarted!: () => void
    const waitForHistory = new Promise<void>(resolve => { historyStarted = resolve })
    mocks.codexRequest.mockImplementation((method: string) => {
      if (method === 'dsh/sessionHistory') {
        historyStarted()
        return new Promise(resolve => { resolveHistory = resolve })
      }
      return Promise.resolve({})
    })
    const resumeRace = store.getState().resumeConnection()
    await waitForHistory
    store.getState().handleCodexFrame({
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-2', status: 'inProgress' } },
    })
    resolveHistory(completedHistoryPage('Stale turn-1 snapshot.'))
    await resumeRace
    await Promise.resolve()
    expect(store.getState().selectedSession?.running).toBe(true)
    expect(streamClose).not.toHaveBeenCalled()

    // Now Host finishes the turn while mobile was backgrounded; resumeConnection settles running=false and loads reply.
    turnCompletedOnHost = true
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'dsh/sessionHistory') return completedHistoryPage('Backgrounded turn output.')
      return {}
    })
    await store.getState().resumeConnection()

    await vi.waitFor(() => {
      expect(store.getState().selectedSession?.running).toBe(false)
      expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    })
    expect(streamClose).not.toHaveBeenCalled()
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Backgrounded turn output.' }),
    ]))
  })

  it('reconciles stuck selectedSession on refreshWorkspaces("codex") when thread/list transitions or remains active, and updates browsePages on non-overlapping reset', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    const staleActiveThread = {
      id: 'thread-1',
      cwd: '/repo',
      preview: 'Check build',
      status: { type: 'active', activeFlags: [] },
      createdAt: 100,
      updatedAt: 200,
    }
    let turnCompletedOnHost = false
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') return { thread: staleActiveThread }
      if (method === 'thread/list') return { data: [staleActiveThread], nextCursor: null }
      if (method === 'project/list') return { data: [] }
      if (method === 'dsh/sessionHistory') {
        return turnCompletedOnHost
          ? { ...completedHistoryPage('Recovered via pull-to-refresh.'), hasMore: true }
          : inProgressHistoryPage('turn-1')
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })

    store.setState({ sessions: [codexSessionFixture(true, 200_000)] })
    expect(await store.getState().openSession(codexSessionFixture(true, 200_000))).toBe(true)
    expect(store.getState().selectedSession?.running).toBe(true)

    // Simulate stale non-overlapping messages + cached browsePages entry from an earlier visit.
    const pageKey = browseKey(`${browseScope(store.getState())}:full`, 'codex:thread-1')
    runtime.browsePages.set(pageKey, { oldestLoadedSeq: 0, historyHasMore: false })
    store.setState(state => ({
      messages: {
        ...state.messages,
        'codex:thread-1': [{
          kind: 'message',
          id: 'old-msg-only',
          sessionId: 'codex:thread-1',
          role: 'user',
          text: 'Old message',
          createdAt: 50,
        }],
      },
    }))

    turnCompletedOnHost = true
    await store.getState().refreshWorkspaces('codex')

    await vi.waitFor(() => {
      expect(store.getState().selectedSession?.running).toBe(false)
      expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    })
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Recovered via pull-to-refresh.' }),
    ]))
    expect(runtime.browsePages.get(pageKey)).toEqual({ oldestLoadedSeq: 1, historyHasMore: true })

    // Subsequent refreshWorkspaces('codex') with stale active thread/list status reconciles back to idle.
    await store.getState().refreshWorkspaces('codex')
    await vi.waitFor(() => {
      expect(store.getState().selectedSession?.running).toBe(false)
      expect(store.getState().sessions.find(s => s.sessionId === 'codex:thread-1')?.running).toBe(false)
    })
  })

  it('settles stale pre-subscribe activeTurnId when openCodexSubscription sees replayTruncated=true', async () => {
    const { store, runtime } = createHarness()
    const device = { deviceId: 'host-1', name: 'Host 1', trusted: true, identityKey: 'ik-1' } as never
    expect(await store.getState().connectDevice(device)).toBe(true)

    let historyCalls = 0
    mocks.codexRequest.mockImplementation(async (method: string) => {
      if (method === 'thread/read') {
        return {
          thread: { id: 'thread-1', cwd: '/repo', status: { type: 'active', activeFlags: [] }, createdAt: 100, updatedAt: 200 },
        }
      }
      if (method === 'dsh/sessionHistory') {
        historyCalls += 1
        return historyCalls === 1
          ? inProgressHistoryPage('turn-1')
          : completedHistoryPage('Finished before subscribe completed.')
      }
      if (method === 'model/list') return { data: [{ model: 'gpt-5' }] }
      return {}
    })
    mocks.codexSubscribe.mockResolvedValue({
      streamId: 'stream-1',
      replayTruncated: true,
      close: vi.fn(async () => undefined),
    })

    expect(await store.getState().openSession(codexSessionFixture(true, 200_000))).toBe(true)
    expect(store.getState().selectedSession?.running).toBe(false)
    expect(runtime.activeCodexTimeline?.activeTurnId).toBeUndefined()
    expect(runtime.activeCodexTimeline?.session.status).toBe('idle')
    expect(store.getState().messages['codex:thread-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'a-1', role: 'assistant', text: 'Finished before subscribe completed.' }),
    ]))
  })
})

function deferredResponse() {
  let resolve!: (value: unknown) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('Codex model catalog refresh', () => {
  beforeEach(() => { mocks.codexRequest.mockReset() })

  it('applies successful model lists without letting stale requests cross lifecycle boundaries', async () => {
    await runScenarios([
      {
        name: 'newer success wins over an older late response',
        run: async () => {
          const { store, runtime } = createHarness()
          const session = codexSessionFixture(false)
          store.setState({ selectedSession: session })
          const older = deferredResponse()
          const newer = deferredResponse()
          mocks.codexRequest.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

          const olderRefresh = runtime.refreshCodexModels(session.sessionId)
          const newerRefresh = runtime.refreshCodexModels(session.sessionId)
          newer.resolve({ data: [{ model: 'gpt-6.2-sol' }], nextCursor: null })
          await newerRefresh
          older.resolve({ data: [{ model: 'gpt-6-astra' }], nextCursor: null })
          await olderRefresh

          expect(store.getState().sessionModels?.groups[0]?.models.map(model => model.id)).toEqual(['gpt-6.2-sol'])
        },
      },
      {
        name: 'newer failure does not discard an older successful response',
        run: async () => {
          const { store, runtime } = createHarness()
          const session = codexSessionFixture(false)
          store.setState({ selectedSession: session })
          const older = deferredResponse()
          const newer = deferredResponse()
          mocks.codexRequest.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

          const olderRefresh = runtime.refreshCodexModels(session.sessionId)
          const newerRefresh = runtime.refreshCodexModels(session.sessionId)
          newer.reject(new Error('temporary model/list failure'))
          await newerRefresh
          older.resolve({ data: [{ model: 'gpt-6.2-astra' }], nextCursor: null })
          await olderRefresh

          expect(store.getState().sessionModels?.groups[0]?.models.map(model => model.id)).toEqual(['gpt-6.2-astra'])
        },
      },
      {
        name: 'connection change rejects a late response',
        run: async () => {
          const { store, runtime } = createHarness()
          const session = codexSessionFixture(false)
          store.setState({ selectedSession: session })
          const pending = deferredResponse()
          mocks.codexRequest.mockReturnValueOnce(pending.promise)

          const refresh = runtime.refreshCodexModels(session.sessionId)
          runtime.connectionGeneration += 1
          store.setState({ connection: disconnected })
          pending.resolve({ data: [{ model: 'gpt-6.2-sol' }], nextCursor: null })
          await refresh

          expect(store.getState().sessionModels).toBeUndefined()
        },
      },
      {
        name: 'session switch rejects a late response',
        run: async () => {
          const { store, runtime } = createHarness()
          const session = codexSessionFixture(false)
          store.setState({ selectedSession: session })
          const pending = deferredResponse()
          mocks.codexRequest.mockReturnValueOnce(pending.promise)

          const refresh = runtime.refreshCodexModels(session.sessionId)
          store.setState({ selectedSession: { ...session, sessionId: 'codex:thread-2', nativeId: 'thread-2' } })
          pending.resolve({ data: [{ model: 'gpt-6.2-sol' }], nextCursor: null })
          await refresh

          expect(store.getState().sessionModels).toBeUndefined()
        },
      },
    ], () => { mocks.codexRequest.mockReset() })
  })
})
