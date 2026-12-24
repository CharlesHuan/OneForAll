import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: vi.fn() }, Platform: { OS: 'android' } }))
vi.mock('expo-modules-core', () => ({}))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}))
vi.mock('expo-application', () => ({ applicationId: 'app.eva.remote.clean' }))
vi.mock('expo-device', () => ({ modelName: 'TestPhone' }))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
  randomUUID: () => globalThis.crypto.randomUUID(),
}))
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/',
  getInfoAsync: async () => ({ exists: false }),
  readAsStringAsync: async () => '',
  writeAsStringAsync: async () => undefined,
  moveAsync: async () => undefined,
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}))
vi.mock('../src/services/rpc-id', () => ({ createNativeRpcId: () => 'rpc-test-1' }))

import { registerAcpBackendId } from '../src/lib/session-backend'
import { AgentAcpClient } from '@dsh-remote/client-core'
import { browseScope, hydrateBrowseMemory, updateBrowseEntry } from '../src/services/browse-memory'
import { pendingPrompts } from '../src/services/pending-prompts'
import { strings as zhCN } from '../src/locales/i18n'
import { acpUnavailableMessage } from '../src/state/acp-backend-helpers'
import { createPromptActions } from '../src/state/prompt-actions'
import { createSessionActions } from '../src/state/session-actions'
import type { ChatItem, RemoteSession } from '../src/types'

describe('prompt-actions ACP dispatch', () => {
  it('drains an idle queued row once and queries the Host after losing its acknowledgement', async () => {
    await hydrateBrowseMemory()
    const session = { backend: 'kimi', sessionId: 'kimi:example', nativeId: 'example', running: true, blank: false }
    const scope = browseScope({})
    const id = 'request-abc-123'
    updateBrowseEntry(scope, session.sessionId, { pending: [{ id, state: 'next', text: 'queued' }] })
    let state: Record<string, any> = { selectedSession: session, sessions: [session], connection: { phase: 'connected' }, messages: {} }
    const dispatch = vi.fn(async () => { throw new Error('ack lost') })
    const lookup = vi.fn().mockResolvedValueOnce({ state: 'unknown' }).mockResolvedValueOnce({ state: 'accepted' })
    const client = new AgentAcpClient({ rpc: dispatch } as never)
    const runtime = {
      connectionGeneration: 1, sessionLoadGeneration: 1,
      flushPendingMuxFrames: vi.fn(), ensureCursorStream: vi.fn(async () => undefined),
      connection: { capabilities: () => ['ofa.prompt.receipts.v1'], rpc: lookup, requireKimi: () => client },
    }
    const actions = createPromptActions({
      get: () => state as never,
      set: updater => { state = { ...state, ...(typeof updater === 'function' ? updater(state as never) : updater) } },
      runtime: runtime as never,
    })
    Object.assign(state, actions)
    expect(await actions.sendMessage('queued', [], id)).toBe('rejected')
    expect(dispatch).not.toHaveBeenCalled()
    state.selectedSession = { ...session, running: false }
    const first = actions.sendMessage('queued', [], id)
    expect(state.busyAction).toBe('send-message')
    expect(await actions.sendMessage('queued', [], id)).toBe('rejected')
    expect(await first).toBe('kept')
    expect(dispatch).toHaveBeenCalledWith('agent.acp.call', {
      method: 'session/prompt', params: { backend: 'kimi', sessionId: 'example', clientPromptId: id,
        prompt: [{ type: 'text', text: 'queued' }] },
    }, undefined, expect.any(Number))
    expect(pendingPrompts(scope, session.sessionId)).toEqual([{ id, state: 'unknown', text: 'queued' }])
    state.selectedSession = { ...session, running: false }
    expect(await actions.sendMessage('queued', [], id)).toBe('rejected')
    runtime.connectionGeneration++
    expect(await actions.retrySendMessage('local:' + id)).toBe(false)
    expect(lookup).toHaveBeenCalledWith('ofa.prompt.status', { requestId: id })
    expect(await actions.retrySendMessage('local:' + id)).toBe(true)
    expect(dispatch).toHaveBeenCalledOnce()
    expect(pendingPrompts(scope, session.sessionId)).toEqual([])
    expect(state.messages[session.sessionId][0].sendState).toBeUndefined()
    // An app background transition during stream setup must leave only an
    // editable draft, with no second dispatch or optimistic retry control.
    const { AppState } = await import('react-native')
    const nextId = 'request-abc-456'
    updateBrowseEntry(scope, session.sessionId, { pending: [{ id: nextId, state: 'next', text: 'later' }] })
    runtime.ensureCursorStream.mockImplementationOnce(async () => { AppState.currentState = 'background' })
    try {
      expect(await actions.sendMessage('later', [], nextId)).toBe('rejected')
      expect(pendingPrompts(scope, session.sessionId)).toEqual([{ id: nextId, state: 'saved', text: 'later' }])
      expect(dispatch).toHaveBeenCalledOnce()
      expect(state.messages[session.sessionId]).toHaveLength(1)
    } finally { AppState.currentState = 'active' }
  })

  it('steers only the active Codex turn and never sends a read-only Harness prompt', async () => {
    await hydrateBrowseMemory()
    const session = { backend: 'codex', sessionId: 'codex:demo', nativeId: 'demo', running: true, blank: false }
    let state: Record<string, any> = { selectedSession: session, sessions: [session], connection: { phase: 'connected' },
      codexReadySessionId: session.sessionId, messages: {} }
    const request = vi.fn(async () => ({}))
    const runtime = {
      connectionGeneration: 1, sessionLoadGeneration: 1, activeCodexStream: {},
      activeCodexTimeline: { session, activeTurnId: 'turn1' }, flushPendingMuxFrames: vi.fn(),
      connection: { capabilities: () => ['ofa.prompt.receipts.v1', 'ofa.codex.steer.v1', 'ofa.harness.read-only.v1'],
        requireCodex: () => ({ request }) },
    }
    const actions = createPromptActions({
      get: () => state as never,
      set: updater => { state = { ...state, ...(typeof updater === 'function' ? updater(state as never) : updater) } },
      runtime: runtime as never,
    })
    expect(await actions.sendMessage('also test')).toBe('sent')
    expect(state.messages[session.sessionId][0]).toMatchObject({ codexTurnId: 'turn1' })
    expect(request).toHaveBeenCalledWith('turn/steer', { threadId: 'demo', expectedTurnId: 'turn1',
      clientPromptId: 'rpc-test-1', input: [{ type: 'text', text: 'also test' }] })
    state.selectedSession = { backend: 'harness', sessionId: 'h1', running: false }
    expect(await actions.sendMessage('read only')).toBe('rejected')
    expect(request).toHaveBeenCalledOnce()
  })

  it.each(['kimi', 'my-agent'] as const)(
    'routes sendMessage, stopSession, respondApproval, and respondQuestion through %s ACP client',
    async backend => {
      registerAcpBackendId('my-agent')
      const session: RemoteSession = {
        sessionId: `${backend}:native-1`,
        nativeId: 'native-1',
        backend,
        updatedAt: 1,
        running: false,
        blank: false,
      }
      const approvalItem: ChatItem = {
        id: 'approval-1',
        kind: 'approval',
        sessionId: session.sessionId,
        approvalId: 'req-app-1',
        frameRpcId: 'rpc-app-1',
        toolName: 'bash',
        reason: 'echo hi',
        createdAt: 1,
      }
      const questionItem: ChatItem = {
        id: 'question-1',
        kind: 'question',
        sessionId: session.sessionId,
        frameRpcId: 'rpc-q-1',
        questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes', description: 'Continue' }] }],
        createdAt: 2,
      }
      let state: Record<string, any> = {
        connection: { phase: 'connected' },
        selectedSession: session,
        sessions: [session],
        messages: { [session.sessionId]: [approvalItem, questionItem] },
        busyAction: undefined,
        acpReadOnlySessionId: undefined,
        error: undefined,
        commandResult: undefined,
      }
      const set = (updater: any) => {
        const patch = typeof updater === 'function' ? updater(state) : updater
        state = { ...state, ...patch }
      }
      const client = {
        prompt: vi.fn(async () => ({ accepted: true, stopReason: 'in_progress' })),
        cancel: vi.fn(async () => undefined),
        respond: vi.fn(async () => undefined),
      }
      const requireKimi = vi.fn(() => client)
      const requireAcpBackend = vi.fn(() => client)
      const actions = createPromptActions({
        get: () => state as never,
        set,
        runtime: {
          sessionLoadGeneration: 1,
          flushPendingMuxFrames: vi.fn(),
          ensureCursorStream: vi.fn(async () => undefined),
          connection: {
            requireKimi,
            requireAcpBackend,
          },
        } as never,
      })

      expect(await actions.sendMessage('hello world')).toBe('sent')
      expect(client.prompt).toHaveBeenCalledWith('native-1', 'hello world', undefined, [], backend)

      await actions.stopSession()
      expect(client.cancel).toHaveBeenCalledWith('native-1')

      await actions.respondApproval('approval-1', 'allowed-once', session.sessionId)
      expect(client.respond).toHaveBeenCalledWith('req-app-1', 'allow-once')

      await actions.respondQuestion('question-1', { q1: ['Yes'] })
      expect(client.respond).toHaveBeenCalledWith('rpc-q-1', 'allow-once', {
        answers: [{ id: 'q1', selected: ['Yes'] }],
      })

      if (backend === 'kimi') {
        expect(requireKimi).toHaveBeenCalledTimes(4)
        expect(requireAcpBackend).not.toHaveBeenCalled()
        expect(acpUnavailableMessage('kimi')).toBe(zhCN.runtime.kimiUnavailable)
      } else {
        expect(requireAcpBackend).toHaveBeenCalledTimes(4)
        expect(requireAcpBackend).toHaveBeenCalledWith('my-agent')
        expect(requireKimi).not.toHaveBeenCalled()
        expect(acpUnavailableMessage('my-agent')).toBe(zhCN.runtime.cursorUnavailable)
      }

      // Issue #5: selectModel routes custom ACP and kimi through shared acpClientForBackend + selectAcpModel.
      const selectModelCall = vi.fn(async () => ({
        selected: { provider: backend, model: 'm1' },
      }))
      const sessionModelsCall = vi.fn(async () => ({
        current: { provider: backend, model: 'm1' },
        routable: true,
        groups: [{ id: backend, name: backend, models: [{ id: 'm1', name: 'M1' }] }],
      }))
      const acpModelClient = { selectModel: selectModelCall, sessionModels: sessionModelsCall }
      const sessionActions = createSessionActions({
        get: () => ({
          ...state,
          selectedSession: session,
          sessions: [session],
          sessionModels: {
            current: { provider: backend, model: 'm0' },
            routable: true,
            groups: [{ id: backend, name: backend, models: [{ id: 'm0', name: 'M0' }, { id: 'm1', name: 'M1' }] }],
            failures: [],
          },
          modelSelecting: false,
        }) as never,
        set,
        runtime: {
          connectionGeneration: 1,
          sessionLoadGeneration: 1,
          connection: {
            requireKimi: () => acpModelClient,
            requireAcpBackend: () => acpModelClient,
          },
        } as never,
      })
      expect(await sessionActions.selectModel({ provider: backend, model: 'm1' })).toBe(true)
      expect(selectModelCall).toHaveBeenCalledWith('native-1', backend, { provider: backend, model: 'm1' })
    },
  )

  it('settles stale approval to unavailable on APPROVAL_NOT_FOUND errors and keeps pending on transient errors', async () => {
    const scenarios = [
      { name: 'ACP CURSOR_APPROVAL_NOT_FOUND', backend: 'cursor' as const, code: 'CURSOR_APPROVAL_NOT_FOUND', expectedOutcome: 'unavailable' },
      { name: 'Codex CODEX_APPROVAL_NOT_FOUND', backend: 'codex' as const, code: 'CODEX_APPROVAL_NOT_FOUND', expectedOutcome: 'unavailable' },
      { name: 'Harness APPROVAL_NOT_FOUND', backend: 'harness' as const, code: 'APPROVAL_NOT_FOUND', expectedOutcome: 'unavailable' },
      { name: 'decision followed by missing RPC', backend: 'harness' as const, decided: true, code: 'APPROVAL_NOT_FOUND', expectedOutcome: 'rejected' },
      { name: 'decision followed by success', backend: 'codex' as const, decided: true, code: '', expectedOutcome: 'rejected' },
      { name: 'transient error keeps pending', backend: 'cursor' as const, code: 'TIMEOUT', expectedOutcome: undefined },
    ]

    for (const scenario of scenarios) {
      const session: RemoteSession = {
        sessionId: `${scenario.backend}:s1`,
        nativeId: 's1',
        backend: scenario.backend,
        updatedAt: 1,
        running: false,
        blank: false,
      }
      const approvalItem: ChatItem = {
        id: 'approval-1',
        kind: 'approval',
        sessionId: session.sessionId,
        approvalId: 'req-1',
        frameRpcId: 'rpc-1',
        toolName: 'bash',
        createdAt: 1,
      }
      let state: Record<string, any> = {
        connection: { phase: 'connected' },
        selectedSession: session,
        sessions: [session],
        messages: { other: [{ ...approvalItem, sessionId: 'other' }], [session.sessionId]: [approvalItem] },
        busyAction: undefined,
        error: undefined,
      }
      const set = (updater: any) => {
        const patch = typeof updater === 'function' ? updater(state) : updater
        state = { ...state, ...patch }
      }
      const err = Object.assign(new Error(`failed: ${scenario.code}`), { code: scenario.code })
      const respond = vi.fn(async () => {
        if (scenario.decided) state.messages[session.sessionId] = [{ ...approvalItem, outcome: 'rejected' }]
        if (scenario.code) throw err
      })
      const actions = createPromptActions({
        get: () => state as never,
        set,
        runtime: {
          flushPendingMuxFrames: vi.fn(),
          connection: {
            requireCursor: () => ({ respond }),
            requireCodex: () => ({ respond }),
            requireProxy: () => ({ respondApproval: respond }),
          },
        } as never,
      })

      await actions.respondApproval('approval-1', 'allowed-once', session.sessionId)
      expect(state.busyAction).toBeUndefined()
      expect(respond).toHaveBeenCalledOnce()
      expect(state.messages.other[0].outcome).toBeUndefined()
      if (scenario.decided) expect(state.error).toBeUndefined()
      else expect(state.error).toBeTruthy()
      const updated = state.messages[session.sessionId][0] as Extract<ChatItem, { kind: 'approval' }>
      expect(updated.outcome, scenario.name).toBe(scenario.expectedOutcome)
    }
  })
})
