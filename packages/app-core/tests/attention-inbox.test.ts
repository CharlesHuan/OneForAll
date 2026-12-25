import { buildSortedHostEntries, computeNextCountdownDelayMs, formatDetachedCountdown,
  buildDigestBreakdownDescriptors, resolveRemoteHintKind } from '../src/screens/attention-inbox-model'
import type { HostAttentionOverview } from '../src/state/attention-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRemoteAttentionClient,
  RemoteClientCore,
  type AttentionRpcTransport,
} from '@dsh-remote/client-core'
import {
  MAX_ATTENTION_TITLE_CHARS,
  createRpcResponse,
  decodeMessage,
  encodeMessage,
  type AttentionDigest,
  type AttentionFollowEvent,
  type AttentionItem,
} from '@dsh-remote/protocol'
import {
  AttentionDeepLinkBuffer,
  buildAttentionDeepLinkUrl,
  buildConversationDeepLinkUrl,
  parseAttentionDeepLink,
} from '../src/lib/attention-deeplink'
import {
  filterAttentionItemsByBackend,
  resolveAttentionBackendIdentity,
  selectAttentionBackendFilters,
} from '../src/lib/attention-backend'
import { RemoteServerApi } from '../src/services/api'
import { reconcileTrustedDevices, type DeviceDirectoryApi } from '../src/services/device-directory'
import {
  createLiveSurfaceController,
  syncPushTokensIfSupported,
  type LiveSurfaceForegroundBridge,
  type LiveSurfaceSnapshot,
} from '../src/services/live-surface'
import {
  deriveAttentionDigest,
  deriveLegacyAttentionItems,
  resolveHostAttentionOverview,
  selectAttentionCounts,
  selectAttentionGroups,
  selectCrossHostAttentionCounts,
  useAttentionStore,
} from '../src/state/attention-store'
import type { BotState } from '../src/services/bot-catalog'
import { strings } from '../src/locales/i18n'
import type { RemoteDevice } from '../src/types'

const VALID_TOKEN = '0123456789abcdef0123456789abcdef'

function makeDigest(overrides: Partial<AttentionDigest> = {}): AttentionDigest {
  return {
    revision: 1,
    pendingApprovals: 0,
    pendingQuestions: 0,
    runningSessions: 0,
    completedUnread: 0,
    urgentKind: null,
    urgency: 'silent',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeItem(overrides: Partial<AttentionItem> & Pick<AttentionItem, 'id' | 'sessionId' | 'status'>): AttentionItem {
  return {
    backend: 'harness',
    mode: 'agent',
    sessionTitle: 'Session',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function createFakeAttentionTransport() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const calls: Array<{ method: string; params: unknown }> = []
  let callHandler: (method: string, params: unknown) => Promise<unknown> = async () => ({})

  const transport: AttentionRpcTransport = {
    call: async (method, params) => {
      calls.push({ method, params })
      return callHandler(method, params)
    },
    onEvent: (event, listener) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    },
  }

  return {
    transport,
    calls,
    setHandler(fn: (method: string, params: unknown) => Promise<unknown>) {
      callHandler = fn
    },
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) {
        listener(payload)
      }
    },
  }
}

afterEach(() => {
  useAttentionStore.getState().reset()
  vi.restoreAllMocks()
})

describe('attention deep link parser and cold-start buffer', () => {
  it('parses evaclean://attention with and without valid opaque token', () => {
    const withToken = parseAttentionDeepLink(buildAttentionDeepLinkUrl('host-1', VALID_TOKEN))
    expect(withToken).toEqual({
      kind: 'attention',
      hostId: 'host-1',
      token: VALID_TOKEN,
      rawUrl: `evaclean://attention?host=host-1&token=${VALID_TOKEN}`,
    })

    const withoutToken = parseAttentionDeepLink('evaclean://attention?host=host-2')
    expect(withoutToken).toEqual({
      kind: 'attention',
      hostId: 'host-2',
      rawUrl: 'evaclean://attention?host=host-2',
    })
  })

  it('rejects invalid attention tokens and untrusted schemes fail-closed', () => {
    expect(parseAttentionDeepLink('evaclean://attention?host=host-1&token=not-hex')).toBeNull()
    expect(parseAttentionDeepLink('evaclean://attention?host=host-1&token=ABCDEF0123456789ABCDEF0123456789')).toBeNull()
    expect(parseAttentionDeepLink('https://example.com/attention?host=host-1')).toBeNull()
    expect(parseAttentionDeepLink('evaclean://unknown?host=host-1')).toBeNull()
    expect(parseAttentionDeepLink('evaclean://attention')).toBeNull()
    expect(parseAttentionDeepLink('not a url')).toBeNull()
  })

  it('rejects retired Bot deep links and preserves explicit/default agent conversations', () => {
    expect(() => buildConversationDeepLinkUrl('host-1', 'bot-sess', 'bot')).toThrow()
    expect(parseAttentionDeepLink('evaclean://conversation?host=host-1&session=bot-sess&mode=bot')).toBeNull()
    expect(parseAttentionDeepLink('evaclean://conversation?host=host-1&session=s1&mode=agent')).toMatchObject({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 's1',
      mode: 'agent',
    })
    expect(parseAttentionDeepLink('evaclean://conversation?host=host-1&session=s1')).toMatchObject({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 's1',
      mode: 'agent',
    })
    expect(parseAttentionDeepLink('evaclean://conversation?host=host-1&session=s1&mode=admin')).toBeNull()
  })

  it('buffers and deduplicates duplicate cold-start links', () => {
    const buffer = new AttentionDeepLinkBuffer()
    const url = buildAttentionDeepLinkUrl('host-1', VALID_TOKEN)
    expect(buffer.enqueueUrl(url)).not.toBeNull()
    expect(buffer.enqueueUrl(url)).toBeNull()
    expect(buffer.peek()?.kind).toBe('attention')
    const taken = buffer.take()
    expect(taken?.kind).toBe('attention')
    expect(buffer.peek()).toBeUndefined()
  })
})

describe('cross-host presence attentionDigest parsing and reconciliation', () => {
  it('parses valid digest for online hosts, ignores invalid digests, and clears offline digests', async () => {
    const validDigest = makeDigest({
      revision: 4,
      pendingApprovals: 1,
      runningSessions: 2,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: VALID_TOKEN,
    })

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v1/devices')) {
        return new Response(JSON.stringify({
          items: [
            {
              deviceId: 'host-online',
              name: 'MacBook',
              platform: 'darwin',
              role: 'host',
              membershipId: 'm1',
              online: true,
              attentionDigest: validDigest,
            },
            {
              deviceId: 'host-bad-digest',
              name: 'Linux',
              platform: 'linux',
              role: 'host',
              membershipId: 'm2',
              online: true,
              attentionDigest: { ...validDigest, leakedPlaintext: 'secret' },
            },
            {
              deviceId: 'host-offline',
              name: 'Windows',
              platform: 'win32',
              role: 'host',
              membershipId: 'm3',
              online: false,
              attentionDigest: validDigest,
            },
          ],
        }), { status: 200 })
      }
      if (url.endsWith('/presence')) {
        return new Response(JSON.stringify({
          deviceId: 'host-online',
          online: true,
          attentionDigest: validDigest,
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const api = new RemoteServerApi('https://remote.example.com', 'access-token', fetchMock as unknown as typeof fetch)
    const listed = await api.listDevices()
    expect(listed.find(d => d.deviceId === 'host-online')?.attentionDigest).toEqual(validDigest)
    expect(listed.find(d => d.deviceId === 'host-bad-digest')?.attentionDigest).toBeUndefined()
    expect(listed.find(d => d.deviceId === 'host-offline')?.attentionDigest).toBeUndefined()

    const presence = await api.getPresence('host-online')
    expect(presence.attentionDigest).toEqual(validDigest)

    const trusted: RemoteDevice[] = [
      {
        deviceId: 'host-1',
        name: 'Desk',
        platform: 'linux',
        identityKey: 'k1',
        membershipId: 'm1',
        online: true,
        trusted: true,
        attentionDigest: validDigest,
      },
    ]
    const dirApi: DeviceDirectoryApi = {
      listDevices: async () => [{
        deviceId: 'host-1',
        name: 'Desk',
        platform: 'linux',
        role: 'host',
        membershipId: 'm1',
        identityKey: '',
        online: false,
        trusted: false,
      }],
      deviceFor: async () => ({
        deviceId: 'host-1',
        name: 'Desk',
        role: 'host',
        platform: 'linux',
        identityKey: 'k1',
        membershipId: 'm1',
        online: false,
      }),
      getPresence: async () => ({ deviceId: 'host-1', online: false }),
    }
    const reconciled = await reconcileTrustedDevices(dirApi, trusted)
    expect(reconciled.devices[0]?.online).toBe(false)
    expect(reconciled.devices[0]?.attentionDigest).toBeUndefined()
  })
})

describe('clock of the Host', () => {
  it('follows the quickest answer and notices when a clock is set', async () => {
    vi.useFakeTimers()
    try {
      let ahead = 300_000
      let delay = 0
      let receive = (_data: Uint8Array) => {}
      const wait = () => new Promise(resolve => setTimeout(resolve, delay))
      const core = new RemoteClientCore({
        async connect() {}, async close() {}, getStats: () => ({ mode: 'Relay', connected: true }),
        onMessage(handler) { receive = handler; return () => {} },
        async send(data) {
          await wait()
          const answer = encodeMessage({ ...createRpcResponse(decodeMessage(data).id, {}), timestamp: Date.now() + ahead })
          await wait()
          receive(answer)
        },
      })
      /** By how much the phone overrates the clock of the Host after an answer that needed `ms` in each direction. */
      const ask = async (ms: number) => {
        delay = ms
        const answer = core.rpc('attention.list', {})
        await vi.advanceTimersByTimeAsync(2 * ms)
        await answer
        return core.hostNow()! - Date.now() - ahead
      }
      await core.connect()
      expect(core.hostNow()).toBeUndefined()
      expect(await ask(300)).toBe(300)
      expect(await ask(50)).toBe(50)
      expect(await ask(2_000)).toBe(50)
      ahead += 3_600_000
      expect(await ask(80)).toBe(80)
      ahead -= 7_200_000
      expect(await ask(100)).toBe(100)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('attentionStore', () => {
  it('follows Noise stream events, rejects stale connection generations, and acks unread items', async () => {
    const fake1 = createFakeAttentionTransport()
    const initialApproval = makeItem({
      id: 'item-approval',
      sessionId: 's-approval',
      status: 'waiting_approval',
      updatedAt: 200,
    })
    const completedItem = makeItem({
      id: 'item-done',
      sessionId: 's-done',
      status: 'completed_unread',
      updatedAt: 100,
    })
    fake1.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 1,
          digest: makeDigest({ revision: 1, pendingApprovals: 1, completedUnread: 1 }),
          items: [completedItem, initialApproval],
        }
      }
      if (method === 'attention.ackUnread') {
        return { ok: true, revision: 3 }
      }
      if (method === 'attention.resolveToken') {
        return {
          kind: 'session',
          backend: 'ds-bot',
          mode: 'bot',
          sessionId: 'bot-s1',
          itemId: 'item-approval',
        }
      }
      return {}
    })

    const client1 = createRemoteAttentionClient(fake1.transport)
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: client1,
    })

    expect(useAttentionStore.getState().supported).toBe(true)
    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-approval', 'item-done'])

    // Upsert a waiting_question -> jumps to top priority
    const questionItem = makeItem({
      id: 'item-q',
      sessionId: 's-q',
      status: 'waiting_question',
      updatedAt: 150,
    })
    fake1.emit('attention.follow.event', {
      type: 'upsert',
      revision: 2,
      digest: makeDigest({ revision: 2, pendingApprovals: 1, pendingQuestions: 1, completedUnread: 1 }),
      item: questionItem,
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-q', 'item-approval', 'item-done'])

    // ackUnread removes completed_unread locally and calls RPC
    await useAttentionStore.getState().ackUnread(['item-done'])
    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-q', 'item-approval'])
    expect(fake1.calls.some(c => c.method === 'attention.ackUnread')).toBe(true)

    // A Bot upsert is hidden from the client cache/counts and is never acked.
    fake1.emit('attention.follow.event', {
      type: 'upsert', revision: 3,
      digest: makeDigest({ revision: 3, pendingApprovals: 2, pendingQuestions: 1, attentionToken: VALID_TOKEN }),
      item: makeItem({ id: 'retired-bot', sessionId: 'bot-s1', mode: 'bot', backend: 'ds-bot', status: 'waiting_approval' }),
    } satisfies AttentionFollowEvent)
    expect(useAttentionStore.getState().items.some(item => item.id === 'retired-bot')).toBe(false)
    expect(useAttentionStore.getState().cachedByHost['host-1']?.items.some(item => item.id === 'retired-bot')).toBe(false)
    expect(useAttentionStore.getState().digest?.pendingApprovals).toBe(1)
    expect(useAttentionStore.getState().digest?.attentionToken).toBeUndefined()
    // A valid old token resolving to Bot cannot reopen it as an Agent session.
    const resolved = await useAttentionStore.getState().resolveToken(VALID_TOKEN)
    expect(resolved).toEqual({ kind: 'inbox' })
    expect(await useAttentionStore.getState().resolveToken('bad')).toEqual({ kind: 'inbox' })

    // Attach generation 2 -> stale callbacks from generation 1 MUST be ignored
    const fake2 = createFakeAttentionTransport()
    fake2.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 1,
          digest: makeDigest({ revision: 1 }),
          items: [],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-2',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake2.transport),
    })

    fake1.emit('attention.follow.event', {
      type: 'upsert',
      revision: 99,
      digest: makeDigest({ revision: 99, pendingApprovals: 1 }),
      item: makeItem({ id: 'stale-item', sessionId: 's-stale', status: 'waiting_approval', updatedAt: 999 }),
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().items).toEqual([])
  })

  it('falls back gracefully on legacy Hosts and includes DS-Bot approvals, questions, and work', async () => {
    const fake = createFakeAttentionTransport()
    fake.setHandler(async () => {
      throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' })
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'legacy-host',
      generation: 1,
      advertisedSupported: false,
      client: createRemoteAttentionClient(fake.transport),
    })

    expect(useAttentionStore.getState().supported).toBe(false)
    expect(await useAttentionStore.getState().resolveToken(VALID_TOKEN)).toEqual({ kind: 'inbox' })

    const botState: BotState = {
      bots: [{
        id: 'bot-1',
        sessionId: 'bot-sess-1',
        name: 'Research Bot',
        role: 'Analyst',
        instructions: '',
        model: 'ds',
        effort: 'medium',
        main: true,
      }],
      rooms: [{
        id: 'room-1',
        sessionId: 'room-sess-1',
        name: 'Core Room',
        members: ['bot-1'],
        notice: '',
        admin: 'bot-1',
      }],
      agents: [],
      exchangeTurns: {},
      btwCards: {},
      btwSupported: false,
      sideChats: {},
      activity: {},
      work: {
        bots: {},
        rooms: { 'room-1': { running: true, updatedAt: 500 } },
        waiting: {},
        turns: {},
        steered: {},
      },
      questions: {
        'bot-sess-1': { id: 'q-bot-1', question: 'Confirm deploy target?', updatedAt: 700 },
      },
      views: {},
      closedCards: {},
      imVia: {},
      connectorRequests: {},
      mailRequests: {},
      approvals: [
        { id: 'apr-bot-1', botId: 'bot-1', sessionId: 'bot-sess-2', answerable: true, toolName: 'bash', updatedAt: 600 },
      ],
      models: [],
    }

    const derived = deriveLegacyAttentionItems({
      sessions: [
        { sessionId: 's-codex', backend: 'codex', title: 'Fix tests', running: false, blank: false, updatedAt: 400 },
        { sessionId: 's-done', backend: 'harness', title: 'Build report', running: false, blank: false, updatedAt: 300 },
        { sessionId: 's-fail', backend: 'claude', title: 'Deploy', running: false, blank: false, updatedAt: 350 },
      ],
      sessionLifecycles: {
        's-done': { seq: 5, running: false, finished: 'completed' },
        's-fail': { seq: 6, running: false, finished: 'failed' },
      },
      messages: {
        's-codex': [{ id: 'a1', kind: 'approval', sessionId: 's-codex', createdAt: 400, approvalId: 'a1', toolName: 'shell' }],
      },
      botState,
      now: 1000,
    })

    const groups = selectAttentionGroups(derived)
    expect(groups.attention.map(i => i.status)).toEqual([
      'waiting_question',
      'waiting_approval',
      'waiting_approval',
      'failed_unread',
    ])
    expect(groups.attention[0]).toMatchObject({ backend: 'ds-bot', mode: 'bot', sessionTitle: 'Research Bot' })
    expect(groups.finished.map(i => i.sessionId)).toEqual(['s-done'])
    expect(groups.running.map(i => ({ backend: i.backend, sessionId: i.sessionId }))).toEqual([
      { backend: 'ds-bot', sessionId: 'room-sess-1' },
    ])

    const counts = selectAttentionCounts(derived)
    expect(counts).toEqual({
      pendingApprovals: 2,
      pendingQuestions: 1,
      runningSessions: 1,
      completedUnread: 1,
      failedUnread: 1,
      totalUrgent: 3,
      totalActive: 6,
    })
  })
})

describe('legacy attention requests', () => {
  it('lists every request that waits, with the id of the inbox', () => {
    const card = { createdAt: 1, toolName: 'shell', questions: [] }
    const derived = (sessionId: string, backend: string, cards: object[], ackedIds: string[] = []) => deriveLegacyAttentionItems({
      sessions: [{ sessionId, backend: backend as never, title: 'Chat', running: true, blank: false, updatedAt: 1 }],
      messages: { [sessionId]: cards.map((row, index) => ({ ...card, id: 'card-' + index, sessionId, ...row }) as never) },
      ackedIds,
    }).map(item => [item.status, item.id]).sort()
    const two = [
      { kind: 'approval', approvalId: 'a' }, { kind: 'approval', approvalId: 'b' }, { kind: 'approval', approvalId: 'c', outcome: 'rejected' },
    ]
    expect(derived('codex:s', 'codex', two)).toEqual([['waiting_approval', 'codex:approval:a'], ['waiting_approval', 'codex:approval:b']])
    // The Host said before that the first one is answered.
    expect(derived('codex:s', 'codex', two, ['codex:approval:a'])).toEqual([['waiting_approval', 'codex:approval:b']])
    expect(derived('codex:s', 'codex', two, ['codex:approval:a', 'codex:approval:b'])).toEqual([['running', 'legacy:running:codex:s']])
    expect(derived('claude:s', 'claude', [{ kind: 'approval', approvalId: 'a' }, { kind: 'question', frameRpcId: 'q' }])).toEqual([
      ['waiting_approval', 'acp:claude:approval:a'], ['waiting_question', 'acp:claude:approval:q'],
    ])
    expect(derived('s', 'harness', [
      { kind: 'approval', approvalId: 'a', frameRpcId: 'a' },
      { kind: 'question', frameRpcId: 'q' },
      { kind: 'question', frameRpcId: 'timed', callId: 'call', questionState: 'open' },
    ])).toEqual([
      ['waiting_approval', 'harness:approval:a'], ['waiting_question', 'harness:question:q'], ['waiting_question', 'harness:question:s:call'],
    ])
  })
})

describe('legacy attention display titles', () => {
  it('never surfaces a bare session id for DS-Bot, ACP (<backend>:<nativeId> / acp:<backend>:<nativeId>), or truncated long ids', async () => {
    const longId = `session-${'a'.repeat(200)}`
    const cases: Array<{ sessionId: string; backend: string; title: string; expectedTitle: string }> = [
      { sessionId: 'session-bb1328c8', backend: 'ds-bot', title: '', expectedTitle: 'DS-Bot' },
      { sessionId: 'session-bb1328c8', backend: 'ds-bot', title: 'session-bb1328c8', expectedTitle: 'DS-Bot' },
      { sessionId: 'claude:0195a3', backend: 'claude', title: '0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'claude:0195a3', backend: 'claude', title: 'claude:0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'acp:claude:0195a3', backend: 'claude', title: '0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'antigravity:session-123', backend: 'antigravity', title: ' session-123 ', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: longId, backend: 'harness', title: longId.slice(0, MAX_ATTENTION_TITLE_CHARS), expectedTitle: strings.comfort.liveTaskDefaultTitle },
    ]
    for (const c of cases) {
      const derived = deriveLegacyAttentionItems({
        sessions: [{ sessionId: c.sessionId, backend: c.backend as never, title: c.title, running: true, blank: false, updatedAt: 100 }],
        botState: undefined,
        now: 1000,
      })
      expect(derived.find(item => item.status === 'running')?.sessionTitle).toBe(c.expectedTitle)
    }

    // Live attention.follow snapshots also normalize ACP bare nativeId titles
    const fake = createFakeAttentionTransport()
    fake.setHandler(async method => method === 'attention.follow'
      ? {
          revision: 1,
          digest: makeDigest({ revision: 1, runningSessions: 1 }),
          items: [makeItem({
            id: 'acp-1',
            backend: 'acp',
            acpAdapter: 'claude',
            sessionId: 'claude:0195a3',
            sessionTitle: '0195a3',
            status: 'running',
          })],
        }
      : {})
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-acp',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })
    expect(useAttentionStore.getState().items[0]?.sessionTitle).toBe(strings.comfort.liveTaskDefaultTitle)
  })

  it('falls back to DS-Bot when bot/room names are empty, whitespace, or bare session ids (including questions & part sessions)', () => {
    for (const badName of ['', '   ', 'bot-sess-1']) {
      const botState = {
        bots: [{ id: 'bot-1', sessionId: 'bot-sess-1', parts: ['bot-part-1'], name: badName, preview: '预览', role: 'Analyst', instructions: '', model: 'ds', effort: 'medium', main: true }],
        rooms: [{ id: 'room-1', sessionId: 'room-sess-1', name: badName === 'bot-sess-1' ? 'room-sess-1' : badName, members: ['bot-1'], notice: '', admin: 'bot-1' }],
        agents: [],
        exchangeTurns: {}, btwCards: {}, btwSupported: false, sideChats: {}, activity: {},
        work: {
          bots: { 'bot-1': { running: true, updatedAt: 500 } },
          rooms: { 'room-1': { running: true, updatedAt: 400 } },
          waiting: {}, turns: {}, steered: {},
        },
        questions: {
          'bot-part-1': { id: 'q-part-1', sessionId: 'bot-part-1', question: 'Continue?', updatedAt: 700 },
        },
        approvals: [{ id: 'apr-1', botId: 'bot-1', sessionId: 'bot-sess-2', answerable: true, toolName: 'bash', updatedAt: 600 }],
        views: {}, closedCards: {}, imVia: {}, connectorRequests: {}, mailRequests: {},
      } as unknown as BotState
      const derived = deriveLegacyAttentionItems({ botState, now: 1000 })
      expect(derived.find(i => i.id === 'legacy:bot:approval:apr-1')?.sessionTitle).toBe('DS-Bot')
      expect(derived.find(i => i.id === 'legacy:bot:question:q-part-1')?.sessionTitle).toBe('DS-Bot')
      expect(derived.find(i => i.id === 'legacy:bot:running:bot-sess-1')?.sessionTitle).toBe('DS-Bot')
      expect(derived.find(i => i.id === 'legacy:bot:running:room-sess-1')?.sessionTitle).toBe('DS-Bot')
    }
  })

  it('uses the bot preview as the summary of a running DS-Bot bot entry', () => {
    const botState = {
      bots: [{ id: 'bot-1', sessionId: 'bot-sess-1', name: 'Research Bot', preview: '最后一次回复摘要', role: 'Analyst', instructions: '', model: 'ds', effort: 'medium', main: true }],
      rooms: [],
      agents: [],
      exchangeTurns: {}, btwCards: {}, btwSupported: false, sideChats: {}, activity: {},
      work: { bots: { 'bot-1': { running: true, updatedAt: 500 } }, rooms: {}, waiting: {}, turns: {}, steered: {} },
      questions: {}, views: {}, closedCards: {}, imVia: {}, connectorRequests: {}, mailRequests: {},
    } as unknown as BotState
    const derived = deriveLegacyAttentionItems({
      sessions: [{ sessionId: 'bot-sess-1', backend: 'ds-bot', title: '', running: true, blank: false, updatedAt: 100 }],
      botState,
      now: 1000,
    })
    const running = derived.find(item => item.sessionId === 'bot-sess-1' && item.status === 'running')
    expect(running?.sessionTitle).toBe('Research Bot')
    expect(running?.summary).toBe('最后一次回复摘要')
  })
})

describe('live-surface unified bridge', () => {
  it('normalizes bare session ids, ACP native ids, DS-Bot titles, handoff markers, and overlong titles across live tasks and alerts', async () => {
    const overlong = 'T'.repeat(MAX_ATTENTION_TITLE_CHARS + 20)
    const cases: Array<{ item: AttentionItem; expectedTitle: string }> = [
      {
        item: makeItem({ id: 'run-h', sessionId: 'session-bb1328c8', sessionTitle: 'session-bb1328c8', status: 'running' }),
        expectedTitle: strings.comfort.liveTaskDefaultTitle,
      },
      {
        item: makeItem({ id: 'run-acp', backend: 'acp', acpAdapter: 'claude', sessionId: 'claude:0195a3', sessionTitle: '0195a3', status: 'running' }),
        expectedTitle: strings.comfort.liveTaskDefaultTitle,
      },
      {
        item: makeItem({ id: 'run-bot', backend: 'ds-bot', mode: 'bot', sessionId: 'bot-sess-1', sessionTitle: 'bot-sess-1', status: 'running' }),
        expectedTitle: 'DS-Bot',
      },
      {
        item: makeItem({ id: 'run-bot-empty', backend: 'ds-bot', mode: 'bot', sessionId: 'bot-sess-2', sessionTitle: '   ', status: 'running' }),
        expectedTitle: 'DS-Bot',
      },
      {
        item: makeItem({ id: 'run-handoff', sessionId: 's-ho', sessionTitle: '<!-- dsh-handoff:v1 {"sourceBackend":"codex","targetBackend":"claude"} -->', status: 'running' }),
        expectedTitle: 'Codex → Claude',
      },
      {
        item: makeItem({ id: 'run-long', sessionId: 's-long', sessionTitle: overlong, status: 'running' }),
        expectedTitle: overlong.slice(0, MAX_ATTENTION_TITLE_CHARS),
      },
    ]
    for (const c of cases) {
      for (const useV2 of [false, true]) {
        const updates: unknown[][] = []
        const alerts: unknown[][] = []
        const foreground: LiveSurfaceForegroundBridge = {
          notifyTask(...args: unknown[]) { alerts.push(args) },
          ...(useV2 ? { notifyAttention(...args: unknown[]) { alerts.push(args) } } : {}),
          async updateLiveTask(...args: unknown[]) { updates.push(args) },
          ...(useV2 ? { async updateLiveTaskV2(...args: unknown[]) { updates.push(args) } } : {}),
          async clearLiveTask() {},
        }
        const controller = createLiveSurfaceController({ foreground, getReactNative: () => ({ Platform: { OS: 'android' } }) })
        await controller.sync({
          hostId: 'host', connected: true, notificationsEnabled: true, appState: 'background',
          items: [{ ...c.item, status: 'waiting_approval' }],
          digest: null,
        })
        if (c.item.mode === 'bot' || c.item.backend === 'ds-bot') {
          expect(updates).toHaveLength(0)
          expect(alerts).toHaveLength(0)
          continue
        }
        expect(updates).toHaveLength(1)
        expect(updates[0]?.[3]).toBe(c.expectedTitle)
        expect(alerts).toHaveLength(1)
        expect(alerts[0]?.[useV2 ? 3 : 2]).toBe(c.expectedTitle)
      }
    }
  })

  it('clears a queued Android task when the Host disconnects before the first update settles', async () => {
    const calls: string[] = []
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      async updateLiveTask() { calls.push('update') },
      async clearLiveTask() { calls.push('clear') },
    }
    const controller = createLiveSurfaceController({ foreground, getReactNative: () => ({ Platform: { OS: 'android' } }) })
    const snapshot = { hostId: 'host', connected: true, notificationsEnabled: true, appState: 'active',
      items: [makeItem({ id: 'run', sessionId: 's', status: 'running' })], digest: null }
    await Promise.all([controller.sync(snapshot), controller.sync({ ...snapshot, connected: false })])
    expect(calls).toEqual(['update', 'clear'])
  })

  it('includes a failed unread turn in the local digest and iOS activity with or without that digest', async () => {
    const items = [makeItem({ id: 'fail', sessionId: 's', status: 'failed_unread' })]
    const digest = deriveAttentionDigest(items, 1)
    expect(digest).toMatchObject({ completedUnread: 1, urgentKind: 'turn_failed' })
    for (const snapshotDigest of [null, digest]) {
      const update = vi.fn()
      const controller = createLiveSurfaceController({ getReactNative: () => ({
        Platform: { OS: 'ios' }, NativeModules: { DshRemoteLiveActivity: { update } },
      }) })
      await controller.sync({ hostId: 'host', connected: true, notificationsEnabled: true, appState: 'background',
        items, digest: snapshotDigest })
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ completedUnread: 1 }), expect.any(String))
    }
  })

  it('updates Android LiveTaskV2 with extraCount & deep link, deduplicates alerts, and clears alerts when approvals resolve', async () => {
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      clearAttentionAlerts: vi.fn(async () => undefined),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }

    const controller = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'android' }, NativeModules: {} }),
    })

    const approval = makeItem({
      id: 'item-a1',
      sessionId: 's1',
      backend: 'codex',
      mode: 'agent',
      sessionTitle: 'PR Review',
      status: 'waiting_approval',
      summary: 'Run git push',
      updatedAt: 2000,
    })
    const running = makeItem({
      id: 'item-r1',
      sessionId: 's2',
      backend: 'ds-bot',
      mode: 'bot',
      sessionTitle: 'Research Bot',
      status: 'running',
      updatedAt: 1500,
    })
    const digest = makeDigest({
      revision: 2,
      pendingApprovals: 1,
      runningSessions: 1,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: VALID_TOKEN,
    })

    // 1. The Codex approval remains actionable while the retired Bot item/token is filtered.
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running, approval],
      digest,
    })

    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledWith(
      'host-1',
      'evaclean://conversation?host=host-1&session=s1&mode=agent',
      'X',
      'PR Review',
      expect.any(String),
      true,
      2000,
      'Run git push',
      0,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)
    expect(foreground.notifyAttention).toHaveBeenCalledWith(
      'host-1',
      'evaclean://conversation?host=host-1&session=s1&mode=agent',
      'attention:host-1:s1',
      'PR Review',
      expect.stringMatching(/^Codex · .*Run git push/),
    )

    // 2. Identical sync -> deduplicated (no duplicate alert or redundant LiveTaskV2 update)
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running, approval],
      digest,
    })
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)

    // 3. Approval resolved on Desktop -> pending approvals drop to 0 -> clearAttentionAlerts(hostId) called!
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running],
      digest: makeDigest({ revision: 3, runningSessions: 1 }),
    })

    expect(foreground.clearAttentionAlerts).toHaveBeenCalledTimes(1)
    expect(foreground.clearAttentionAlerts).toHaveBeenCalledWith('host-1', [])
    expect(foreground.clearLiveTask).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)

    // 4. Foregrounded on exact session -> suppresses new alert
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      activeSessionId: 's2',
      activeMode: 'bot',
      items: [makeItem({
        id: 'item-done-s2',
        sessionId: 's2',
        backend: 'ds-bot',
        mode: 'bot',
        sessionTitle: 'Research Bot',
        status: 'completed_unread',
        updatedAt: 3000,
      })],
      digest: makeDigest({ revision: 4, completedUnread: 1 }),
    })
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)

    await controller.dispose()
  })

  it('keeps alerts over a lost connection and announces only what happened meanwhile', () => {
    const shade = new Set<string>()
    let announced: string[] = []
    const controller = createLiveSurfaceController({
      foreground: {
        notifyTask: vi.fn(),
        notifyAttention: (_host, _link, tag) => { announced.push(tag); shade.add(tag) },
        async clearAttentionAlerts(hostId, keepTags) {
          for (const tag of shade) if (tag.startsWith(`attention:${hostId}:`) && !keepTags.includes(tag)) shade.delete(tag)
        },
        // The notification of the running task is slow. The alerts do not wait for it.
        updateLiveTask: () => new Promise(() => undefined),
        clearLiveTask: () => new Promise(() => undefined),
      },
      getReactNative: () => ({ Platform: { OS: 'android' } }),
    })
    let connection = 1
    const inbox = (items: AttentionItem[], extra: Partial<LiveSurfaceSnapshot> = {}) => {
      announced = []
      void controller.sync({
        hostId: 'pc', connected: true, connection, items, digest: null, appState: 'background', notificationsEnabled: true, ...extra,
      })
      const short = (tags: Iterable<string>) => [...tags].map(tag => tag.replace('attention:', '')).sort()
      return { announced: short(announced), shown: short(shade) }
    }
    const lose = (extra: Partial<LiveSurfaceSnapshot> = {}) => {
      connection += 1
      return inbox([], { connected: false, ...extra })
    }
    const approval = makeItem({ id: 'approval', sessionId: 'a', status: 'waiting_approval', updatedAt: 5 })
    const done = makeItem({ id: 'session', sessionId: 'b', status: 'completed_unread', updatedAt: 5 })
    const both = ['pc:a', 'pc:b']
    expect(inbox([approval, done])).toEqual({ announced: both, shown: both })

    expect(lose()).toEqual({ announced: [], shown: both })
    // The Host changes the time of an approval when its phone is gone. It is still the same approval.
    expect(inbox([{ ...approval, updatedAt: 6 }, done])).toEqual({ announced: [], shown: both })
    // With a live connection the inbox itself reports each turn, a new title is none.
    expect(inbox([approval, { ...done, updatedAt: 7 }])).toEqual({ announced: [], shown: both })
    // The connection was replaced so quickly that nobody was told about the loss.
    connection += 1
    expect(inbox([approval, { ...done, updatedAt: 9 }])).toEqual({ announced: ['pc:b'], shown: both })

    // Only the answered approval disappears, although another one waits.
    lose()
    const seen = { ...done, updatedAt: 9 }
    const next = makeItem({ id: 'next', sessionId: 'c', status: 'waiting_approval', updatedAt: 10 })
    expect(inbox([seen, next])).toEqual({ announced: ['pc:c'], shown: ['pc:b', 'pc:c'] })
    // The inbox cannot be read. What the phone finds out by itself does not replace it.
    lose()
    expect(inbox([], { fallback: true })).toEqual({ announced: [], shown: ['pc:b', 'pc:c'] })
    expect(inbox([seen])).toEqual({ announced: [], shown: ['pc:b'] })

    // An approval that was only visible in its open chat is announced once the chat is no longer visible.
    expect(inbox([seen, next], { appState: 'active', activeSessionId: 'c' })).toEqual({ announced: [], shown: ['pc:b'] })
    lose()
    expect(inbox([seen, next], { activeSessionId: 'c' })).toEqual({ announced: ['pc:c'], shown: ['pc:b', 'pc:c'] })

    // Without the Host nobody would withdraw the alert of an approval any more.
    lose()
    expect(lose({ hostId: undefined })).toEqual({ announced: [], shown: ['pc:b'] })
    expect(inbox([approval], { hostId: 'laptop' })).toEqual({ announced: ['laptop:a'], shown: ['laptop:a', 'pc:b'] })
    expect(inbox([])).toEqual({ announced: [], shown: ['pc:b'] })
    void controller.dispose()
  })

  it('names a request in the notification of its chat until it is answered', () => {
    const shade = new Map<string, string>()
    let sounds: string[] = []
    const controller = createLiveSurfaceController({
      foreground: {
        notifyTask: vi.fn(),
        notifyAttention(_host, _link, tag, _title, body, silent) {
          const text = body.split(' · ').at(-1)!
          if (!silent) sounds.push(text)
          if (!silent || shade.has(tag)) shade.set(tag, text)
        },
        async clearAttentionAlerts(_host, keepTags) {
          for (const tag of shade.keys()) if (!keepTags.includes(tag)) shade.delete(tag)
        },
        updateLiveTask: async () => undefined,
        clearLiveTask: async () => undefined,
      },
      getReactNative: () => ({ Platform: { OS: 'android' } }),
    })
    /** What sounds, and which notifications are visible afterwards. */
    const inbox = (items: AttentionItem[], extra: Partial<LiveSurfaceSnapshot> = {}) => {
      sounds = []
      void controller.sync({
        hostId: 'pc', connected: true, connection: 1, items, digest: null, appState: 'background', notificationsEnabled: true, ...extra,
      })
      return [sounds, [...shade.values()]]
    }
    const request = (id: string, sessionId = 's') =>
      makeItem({ id, sessionId, status: 'waiting_approval', summary: id, updatedAt: id.charCodeAt(0) })
    const [a, b, c, other] = [request('A'), request('B'), request('C'), request('D', 'other')]
    const result = makeItem({ id: 'turn', sessionId: 's', status: 'failed_unread', summary: 'result' })

    expect(inbox([a])).toEqual([['A'], ['A']])
    expect(inbox([a, b])).toEqual([['B'], ['B']])
    // B is answered and A still waits. That is no news, so there is no sound.
    expect(inbox([a])).toEqual([[], ['A']])
    expect(inbox([a, other])).toEqual([['D'], ['A', 'D']])
    expect(inbox([other])).toEqual([[], ['D']])
    expect(inbox([])).toEqual([[], []])

    // Two at once make one sound, and the second one follows when the first is answered.
    expect(inbox([a, b])).toEqual([['B'], ['B']])
    expect(inbox([a])).toEqual([[], ['A']])
    // The answer and the next request arrive together.
    expect(inbox([c])).toEqual([['C'], ['C']])

    // A request also comes back after a result, but a result that may have been read does not come back.
    expect(inbox([c, result])).toEqual([['result'], ['result']])
    expect(inbox([c])).toEqual([[], ['C']])
    expect(inbox([result])).toEqual([['result'], ['result']])
    expect(inbox([a, result])).toEqual([['A'], ['A']])
    expect(inbox([result])).toEqual([[], []])

    // Nor does anything that the user dismissed or saw in the open chat.
    expect(inbox([a, b])).toEqual([['B'], ['B']])
    shade.clear()
    expect(inbox([a])).toEqual([[], []])
    expect(inbox([c], { appState: 'active', activeSessionId: 's' })).toEqual([[], []])
    expect(inbox([a, c])).toEqual([['A'], ['A']])
    expect(inbox([c])).toEqual([[], []])

    // Nobody would withdraw the notification of a request after a change to another Host.
    expect(inbox([a, result])).toEqual([['A'], ['A']])
    expect(inbox([], { hostId: 'laptop' })).toEqual([[], []])
    void controller.dispose()
  })

  it('guards iOS Live Activity safely when native module is absent and invokes it when linked', async () => {
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      clearAttentionAlerts: vi.fn(async () => undefined),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }

    // Native iOS module absent -> zero crash!
    const absentController = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'ios' }, NativeModules: {} }),
    })
    await expect(absentController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      items: [makeItem({ id: 'r1', sessionId: 's1', status: 'running', updatedAt: 100 })],
      digest: makeDigest({ runningSessions: 1 }),
    })).resolves.toBeUndefined()
    await expect(absentController.dispose()).resolves.toBeUndefined()

    // Native iOS module linked -> calls update and end
    const iosUpdate = vi.fn(async () => undefined)
    const iosEnd = vi.fn(async () => undefined)
    const linkedController = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({
        Platform: { OS: 'ios' },
        NativeModules: {
          DshRemoteLiveActivity: { update: iosUpdate, end: iosEnd },
        },
      }),
    })
    await linkedController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      taskDetail: () => ({ statusText: 'Thinking', startedAtMs: 42, isWaitingInput: false }),
      items: [makeItem({ id: 'r1', sessionId: 's1', status: 'running', updatedAt: 100 })],
      digest: makeDigest({ runningSessions: 1 }),
    })
    expect(iosUpdate).toHaveBeenCalledTimes(1)
    expect(iosUpdate).toHaveBeenCalledWith({
      hostId: 'host-1',
      hostName: 'host-1',
      pendingApprovals: 0,
      pendingQuestions: 0,
      runningSessions: 1,
      completedUnread: 0,
      attentionToken: undefined,
      phase: 'Thinking', startedAtMs: 42, paused: expect.any(String),
    }, null)
    await linkedController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      items: [],
      digest: makeDigest(),
    })
    expect(iosEnd).toHaveBeenCalledWith('host-1')
  })

  it('gates push target sync strictly on push.wake.v1 capability', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204, body: null }))

    const skipped = await syncPushTokensIfSupported({
      baseUrl: 'https://remote.example.com',
      accessToken: 'token-123',
      pushWakeSupported: false,
      pushTarget: { platform: 'ios', pushToken: 'apns-token' },
      fetchImpl: fetchMock,
    })
    expect(skipped).toEqual({ skippedUnsupported: true })
    expect(fetchMock).not.toHaveBeenCalled()

    const synced = await syncPushTokensIfSupported({
      baseUrl: 'https://remote.example.com',
      accessToken: 'token-123',
      pushWakeSupported: true,
      hostId: 'host-1',
      pushTarget: { platform: 'ios', pushToken: 'apns-token', environment: 'production' },
      liveActivity: { activityPushToken: 'la-token', environment: 'production' },
      fetchImpl: fetchMock,
    })
    expect(synced.skippedUnsupported).toBe(false)
    expect(synced.pushTarget).toEqual({ ok: true })
    expect(synced.liveActivity).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith('https://remote.example.com/api/v1/devices/self/push-target',
      expect.objectContaining({ redirect: 'error', credentials: 'omit', cache: 'no-store' }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('attention platform differentiation and cross-host switching state', () => {
  it('resolves distinct labels, glyphs, filters, and notification prefixes for every agent backend', async () => {
    const samples: Array<{
      item: AttentionItem
      expectedKey: string
      expectedLabel: string
      expectedBadge: string
    }> = [
      { item: makeItem({ id: '1', sessionId: 's1', backend: 'harness', status: 'running' }), expectedKey: 'harness', expectedLabel: 'DeepSeek Harness', expectedBadge: 'D' },
      { item: makeItem({ id: '2', sessionId: 's2', backend: 'codex', status: 'waiting_approval' }), expectedKey: 'codex', expectedLabel: 'Codex', expectedBadge: 'X' },
      { item: makeItem({ id: '3', sessionId: 's3', backend: 'acp', acpAdapter: 'antigravity', status: 'waiting_question' }), expectedKey: 'antigravity', expectedLabel: 'Antigravity', expectedBadge: 'A' },
      { item: makeItem({ id: '4', sessionId: 's4', backend: 'acp', acpAdapter: 'hermes', status: 'running' }), expectedKey: 'hermes', expectedLabel: 'Hermes', expectedBadge: 'H' },
      { item: makeItem({ id: '11', sessionId: 's11', backend: 'acp', acpAdapter: 'kimi', status: 'running' }), expectedKey: 'kimi', expectedLabel: 'Kimi', expectedBadge: 'K' },
      { item: makeItem({ id: '5', sessionId: 's5', backend: 'acp', acpAdapter: 'cursor', status: 'completed_unread' }), expectedKey: 'cursor', expectedLabel: 'Cursor', expectedBadge: 'U' },
      { item: makeItem({ id: '6', sessionId: 's6', backend: 'acp', acpAdapter: 'claude', status: 'running' }), expectedKey: 'claude', expectedLabel: 'Claude', expectedBadge: 'C' },
      { item: makeItem({ id: '7', sessionId: 's7', backend: 'acp', acpAdapter: 'opencode', status: 'running' }), expectedKey: 'opencode', expectedLabel: 'OpenCode', expectedBadge: 'O' },
      { item: makeItem({ id: '8', sessionId: 's8', backend: 'acp', acpAdapter: 'pi', status: 'running' }), expectedKey: 'pi', expectedLabel: 'Pi', expectedBadge: 'P' },
      { item: makeItem({ id: '9', sessionId: 's9', backend: 'ds-bot', mode: 'bot', status: 'running' }), expectedKey: 'ds-bot', expectedLabel: 'DS-Bot', expectedBadge: 'B' },
      { item: makeItem({ id: '10', sessionId: 's10', backend: 'acp', acpAdapter: 'my-custom-agent', status: 'running' }), expectedKey: 'acp:my-custom-agent', expectedLabel: 'My Custom Agent', expectedBadge: 'M' },
    ]

    for (const sample of samples) {
      const resolved = resolveAttentionBackendIdentity(sample.item)
      expect(resolved.key).toBe(sample.expectedKey)
      expect(resolved.label).toBe(sample.expectedLabel)
      expect(resolved.shortBadge).toBe(sample.expectedBadge)
    }

    const filters = selectAttentionBackendFilters(samples.map(s => s.item))
    expect(filters.map(f => f.label)).toEqual([
      'DeepSeek Harness',
      'Codex',
      'Antigravity',
      'Hermes',
      'Kimi',
      'Cursor',
      'Claude',
      'OpenCode',
      'Pi',
      'DS-Bot',
      'My Custom Agent',
    ])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'hermes').map(i => i.id)).toEqual(['4'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'kimi').map(i => i.id)).toEqual(['11'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'all')).toHaveLength(11)

    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }
    const controller = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'android' }, NativeModules: {} }),
    })
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      items: [makeItem({ id: 'ag1', sessionId: 'agy:1', backend: 'acp', acpAdapter: 'antigravity', status: 'waiting_approval', summary: 'Run build' })],
      digest: makeDigest({ pendingApprovals: 1 }),
    })
    expect(foreground.notifyAttention).toHaveBeenCalledWith(
      'host-1',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.stringMatching(/^Antigravity · .*Run build/),
    )
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledWith(
      'host-1',
      expect.any(String),
      'A',
      expect.any(String),
      expect.stringMatching(/^Antigravity · /),
      true,
      expect.any(Number),
      'Run build',
      0,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )
    await controller.dispose()
  })

  it('retains per-host snapshots across host switches while respecting Server digest freshness and sign-out eviction', async () => {
    const fakeA = createFakeAttentionTransport()
    const itemA = makeItem({
      id: 'hermes-approval',
      backend: 'acp',
      acpAdapter: 'hermes',
      sessionId: 'hermes:s1',
      sessionTitle: 'Hermes task on Host A',
      status: 'waiting_approval',
      updatedAt: 500,
    })
    fakeA.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 4,
          digest: makeDigest({ revision: 4, pendingApprovals: 1, urgentKind: 'approval_needed', urgency: 'critical' }),
          items: [itemA],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-a',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeA.transport),
    })

    // Switching away detaches host-a active items synchronously while keeping cachedByHost['host-a']
    const detachPromise = useAttentionStore.getState().detachConnection()
    expect(useAttentionStore.getState().hostId).toBeUndefined()
    expect(useAttentionStore.getState().items).toEqual([])
    await detachPromise
    expect(useAttentionStore.getState().cachedByHost['host-a']?.items.map(i => i.id)).toEqual(['hermes-approval'])

    const fakeB = createFakeAttentionTransport()
    const itemB = makeItem({
      id: 'cursor-run',
      backend: 'acp',
      acpAdapter: 'cursor',
      sessionId: 'cursor:s2',
      sessionTitle: 'Cursor task on Host B',
      status: 'running',
      updatedAt: 600,
    })
    fakeB.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 2,
          digest: makeDigest({ revision: 2, runningSessions: 1 }),
          items: [itemB],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-b',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeB.transport),
    })

    const cachedA = useAttentionStore.getState().cachedByHost['host-a']
    const deviceA: RemoteDevice = {
      deviceId: 'host-a',
      name: 'Workstation-A',
      platform: 'darwin',
      identityKey: 'key-a',
      membershipId: 'm-a',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 4, pendingApprovals: 1, urgentKind: 'approval_needed', urgency: 'critical' }),
    }
    const deviceB: RemoteDevice = {
      deviceId: 'host-b',
      name: 'Lab-Linux',
      platform: 'linux',
      identityKey: 'key-b',
      membershipId: 'm-b',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 99, pendingQuestions: 9, runningSessions: 9 }),
    }
    const deviceC: RemoteDevice = {
      deviceId: 'host-c',
      name: 'Cloud-Worker',
      platform: 'linux',
      identityKey: 'key-c',
      membershipId: 'm-c',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 1, pendingQuestions: 1, urgentKind: 'question_needed', urgency: 'critical' }),
    }
    const deviceUntrusted: RemoteDevice = {
      deviceId: 'host-d',
      name: 'Untrusted',
      platform: 'linux',
      identityKey: 'key-d',
      membershipId: 'm-d',
      online: true,
      trusted: false,
      attentionDigest: makeDigest({ revision: 1, pendingApprovals: 5 }),
    }

    // Connected host B ignores spoofed/stale REST digest and uses live E2EE items
    expect(resolveHostAttentionOverview({
      device: deviceB,
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: useAttentionStore.getState().cachedByHost['host-b'],
    })).toMatchObject({ freshness: 'live', totalActive: 1, runningSessions: 1 })

    // Other host A matches digest rev 4 -> digest-match with cached Hermes preview item
    expect(resolveHostAttentionOverview({
      device: deviceA,
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-match', pendingApprovals: 1, items: [itemA] })

    // Newer server revision marks cached snapshot stale
    expect(resolveHostAttentionOverview({
      device: { ...deviceA, attentionDigest: makeDigest({ revision: 5, pendingApprovals: 2 }) },
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-stale', pendingApprovals: 2, items: [itemA] })

    // Server cleared (0 active) suppresses stale cached preview cards
    expect(resolveHostAttentionOverview({
      device: { ...deviceA, attentionDigest: makeDigest({ revision: 6, urgentKind: 'clear' }) },
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-cleared', totalActive: 0, items: [] })

    // Cross-host pill counts combine connected host-b + trusted online host-a + host-c (excluding untrusted host-d)
    expect(selectCrossHostAttentionCounts({
      devices: [deviceB, deviceA, deviceC, deviceUntrusted],
      connectedHostId: 'host-b',
      activeItems: [itemB],
    })).toEqual({
      pendingApprovals: 1,
      pendingQuestions: 1,
      runningSessions: 1,
      completedUnread: 0,
      failedUnread: 0,
      totalUrgent: 2,
      totalActive: 3,
      otherHostsUrgent: 2,
      otherHostsActive: 2,
    })

    // evictHost drops only that host; reset drops everything
    useAttentionStore.getState().evictHost('host-a')
    expect(useAttentionStore.getState().cachedByHost['host-a']).toBeUndefined()
    expect(useAttentionStore.getState().cachedByHost['host-b']).toBeDefined()
    useAttentionStore.getState().reset()
    expect(useAttentionStore.getState().cachedByHost).toEqual({})
  })

  it('ignores prototype property names when resolving custom ACP adapter metadata', () => {
    expect(resolveAttentionBackendIdentity({ backend: 'acp', acpAdapter: 'constructor' })).toMatchObject({
      key: 'acp:constructor',
      label: 'Constructor',
      shortBadge: 'C',
    })
    expect(resolveAttentionBackendIdentity({ backend: 'acp', acpAdapter: 'toString' })).toMatchObject({
      key: 'acp:tostring',
      label: 'toString',
      shortBadge: 'T',
    })
  })
})

// Adapted from liguobao/ds-harness-remote @ 6824dfd150424836baed18084ff431b996478987 (MIT, see LICENSE).
describe('attention-inbox model', () => {
  function makeDevice(overrides: Partial<RemoteDevice> & Pick<RemoteDevice, 'deviceId' | 'name'>): RemoteDevice {
    return {
      platform: 'darwin',
      identityKey: `key-${overrides.deviceId}`,
      membershipId: `mem-${overrides.deviceId}`,
      role: 'host',
      online: true,
      trusted: true,
      ...overrides,
    }
  }

  function makeOverview(overrides: Partial<HostAttentionOverview> = {}): HostAttentionOverview {
    return {
      deviceId: 'host-1',
      isConnectedHost: false,
      pendingApprovals: 0,
      pendingQuestions: 0,
      runningSessions: 0,
      completedUnread: 0,
      failedUnread: 0,
      totalUrgent: 0,
      totalActive: 0,
      hasFailedSignal: false,
      freshness: 'none',
      items: [],
      ...overrides,
    }
  }

  describe('buildSortedHostEntries', () => {
    it('enforces the 5-level host sort order and deduplicates by deviceId', () => {
      const devices: RemoteDevice[] = [
        makeDevice({ deviceId: 'offline-idle', name: 'Alpha Offline', online: false }),
        makeDevice({
          deviceId: 'online-active-low',
          name: 'Beta Online',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 1 }),
        }),
        makeDevice({
          deviceId: 'online-active-high',
          name: 'Gamma Online',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 3 }),
        }),
        makeDevice({
          deviceId: 'online-tie-b',
          name: 'Zeta Tie',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 2 }),
        }),
        makeDevice({
          deviceId: 'online-tie-a',
          name: 'Delta Tie',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 2 }),
        }),
        makeDevice({
          deviceId: 'offline-urgent',
          name: 'Urgent Offline',
          online: false,
        }),
        makeDevice({
          deviceId: 'online-urgent',
          name: 'Urgent Online',
          online: true,
          attentionDigest: makeDigest({ pendingQuestions: 1, urgentKind: 'question_needed', urgency: 'critical' }),
        }),
        makeDevice({ deviceId: 'connected-host', name: 'Zulu Connected', online: true }),
        // Duplicate deviceId with different name must be ignored (first occurrence wins)
        makeDevice({ deviceId: 'connected-host', name: 'Duplicate Connected', online: true }),
      ]

      const entries = buildSortedHostEntries({
        devices,
        connectedHostId: 'connected-host',
        activeItems: [],
        cachedByHost: {
          'offline-urgent': {
            hostId: 'offline-urgent',
            items: [makeItem({ id: 'u1', sessionId: 's-u1', status: 'waiting_approval' })],
            digest: null,
            revision: 1,
            supported: true,
            syncedAt: 1_700_000_000_000,
          },
        },
      })

      expect(entries.map(e => e.device.deviceId)).toEqual([
        'connected-host',
        'online-urgent',
        'offline-urgent',
        'online-active-high',
        'online-tie-a',
        'online-tie-b',
        'online-active-low',
        'offline-idle',
      ])
      expect(entries[0]?.device.name).toBe('Zulu Connected')
    })

    it('falls back to selectedDevice when devices list is empty', () => {
      const selected = makeDevice({ deviceId: 'solo', name: 'Solo Host' })
      const entries = buildSortedHostEntries({
        devices: [],
        selectedDevice: selected,
        connectedHostId: 'solo',
        activeItems: [makeItem({ id: 'i1', sessionId: 's1', status: 'running' })],
        cachedByHost: {},
      })

      expect(entries).toHaveLength(1)
      expect(entries[0]?.device.deviceId).toBe('solo')
      expect(entries[0]?.overview.isConnectedHost).toBe(true)
      expect(entries[0]?.overview.runningSessions).toBe(1)

      expect(buildSortedHostEntries({
        devices: [],
        activeItems: [],
        cachedByHost: {},
      })).toEqual([])
    })
  })

  describe('formatDetachedCountdown', () => {
    it('formats expired, seconds, minutes, exact hours, and hours+minutes boundaries', () => {
      const now = 1_000_000
      expect(formatDetachedCountdown(now - 5_000, now)).toBe('0s')
      expect(formatDetachedCountdown(now, now)).toBe('0s')
      expect(formatDetachedCountdown(now + 1, now)).toBe('1s')
      expect(formatDetachedCountdown(now + 59_000, now)).toBe('59s')
      expect(formatDetachedCountdown(now + 59_001, now)).toBe('1m')
      expect(formatDetachedCountdown(now + 60_000, now)).toBe('1m')
      expect(formatDetachedCountdown(now + 61_000, now)).toBe('2m')
      expect(formatDetachedCountdown(now + 59 * 60_000, now)).toBe('59m')
      expect(formatDetachedCountdown(now + 60 * 60_000, now)).toBe('1h')
      expect(formatDetachedCountdown(now + (2 * 60 + 5) * 60_000, now)).toBe('2h 5m')
    })
  })

  describe('computeNextCountdownDelayMs', () => {
    it('returns undefined when expired and aligns delays at second and minute boundaries', () => {
      const now = 1_000_000
      expect(computeNextCountdownDelayMs(now, now)).toBeUndefined()
      expect(computeNextCountdownDelayMs(now - 100, now)).toBeUndefined()

      // Under or equal to 60s: tick on second boundaries with 250ms minimum floor
      expect(computeNextCountdownDelayMs(now + 100, now)).toBe(250)
      expect(computeNextCountdownDelayMs(now + 450, now)).toBe(450)
      expect(computeNextCountdownDelayMs(now + 1_000, now)).toBe(1_000)
      expect(computeNextCountdownDelayMs(now + 60_000, now)).toBe(1_000)

      // Over 60s: tick on minute boundaries with 1000ms minimum floor
      expect(computeNextCountdownDelayMs(now + 60_200, now)).toBe(1_000)
      expect(computeNextCountdownDelayMs(now + 65_000, now)).toBe(5_000)
      expect(computeNextCountdownDelayMs(now + 120_000, now)).toBe(60_000)
    })
  })

  describe('buildDigestBreakdownDescriptors', () => {
    it('returns empty for connected host or missing overview', () => {
      expect(buildDigestBreakdownDescriptors(undefined, false)).toEqual([])
      expect(buildDigestBreakdownDescriptors(makeOverview({ pendingApprovals: 2 }), true)).toEqual([])
    })

    it('emits non-zero breakdown descriptors in canonical order and distinguishes failed signal', () => {
      expect(buildDigestBreakdownDescriptors(
        makeOverview({
          pendingApprovals: 2,
          pendingQuestions: 1,
          runningSessions: 3,
          completedUnread: 4,
          hasFailedSignal: false,
        }),
        false,
      )).toEqual([
        { key: 'approval', kind: 'approval', count: 2 },
        { key: 'question', kind: 'question', count: 1 },
        { key: 'running', kind: 'running', count: 3 },
        { key: 'completed', kind: 'completed', count: 4 },
      ])

      expect(buildDigestBreakdownDescriptors(
        makeOverview({
          completedUnread: 2,
          hasFailedSignal: true,
        }),
        false,
      )).toEqual([
        { key: 'completed', kind: 'failed', count: 2 },
      ])
    })
  })

  describe('resolveRemoteHintKind', () => {
    const sampleItem = makeItem({ id: 'i1', sessionId: 's1', status: 'running' })

    it('selects the right hint kind based on trust, online status, freshness, and cached items', () => {
      expect(resolveRemoteHintKind(undefined, { trusted: true, online: true }, false)).toBe('none')
      expect(resolveRemoteHintKind(makeOverview(), undefined, false)).toBe('none')
      expect(resolveRemoteHintKind(makeOverview(), { trusted: true, online: true }, true)).toBe('none')

      // Untrusted takes precedence over offline
      expect(resolveRemoteHintKind(makeOverview(), { trusted: false, online: false }, false)).toBe('untrusted')
      expect(resolveRemoteHintKind(makeOverview(), { trusted: true, online: false }, false)).toBe('offline')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-cleared' }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-cleared')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-match', items: [sampleItem] }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-recent')
      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-match', items: [] }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-stale', items: [sampleItem] }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-stale')
      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-stale', items: [] }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-only' }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')
    })
  })
})
