import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { generateKeyPair, identityFingerprint } from '../packages/crypto/dist/index.js'
import { RemoteServerApi } from '../packages/app-core/src/services/api'
import { AndroidRemoteConnection } from '../packages/app-core/src/services/connection'
import { friendlyError } from '../packages/app-core/src/lib/errors'
import { strings } from '../packages/app-core/src/locales/i18n'
import { promptFeatures } from '../packages/app-core/src/lib/prompt-features'

vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
vi.mock('../packages/app-core/src/services/storage', () => ({ loadCompactionRecords: async () => ({}) }))

// Credentials and the empty workspace belong only to the ephemeral Python harness.
it.skipIf(!process.env.EVA_E2E_WORKSPACE)('opens a Codex thread, approves a turn and talks to Antigravity', async () => {
  const workspace = process.env.EVA_E2E_WORKSPACE!
  const base = 'http://127.0.0.1:' + Number(process.env.EVA_E2E_PORT)
  const api = new RemoteServerApi(base, undefined, fetch)
  const login = await api.loginAccount(process.env.EVA_E2E_ACCOUNT!, process.env.EVA_E2E_PASSWORD!)
  const identity = { ...generateKeyPair(), deviceId: randomUUID(), name: 'Mobile', platform: 'android' as const }
  const { accessToken } = await api.registerDevice(identity, login.token)
  const devices = new RemoteServerApi(base, accessToken, fetch)
  const hosts = await devices.listDevices()
  expect(hosts.map(h => [h.deviceId, h.online])).toEqual([[process.env.EVA_E2E_HOST, true]])
  const peer = await devices.deviceFor(hosts[0]!.deviceId)
  expect(identityFingerprint(peer.identityKey)).toBe(process.env.EVA_E2E_FINGERPRINT)
  const host = { ...hosts[0]!, identityKey: peer.identityKey, trusted: true }
  const connection = new AndroidRemoteConnection()
  try {
    await connection.connect(base, identity, host, accessToken, () => {}, { forceRelay: true })
    expect(connection.getStats()).toMatchObject({ connected: true, mode: 'Relay' })
    expect(connection.hasCodex()).toBe(true)
    const codex = connection.requireCodex()
    expect(await codex.request('project/list', {})).toMatchObject({
      data: [{ name: 'Demo', roots: [{ path: workspace }] }],
    })
    const { sessions } = await codex.threads()
    expect(sessions).toMatchObject([{ cwd: workspace, title: 'Demo conversation' }])
    const threadId = sessions[0]!.nativeId
    // Opening a chat first reads its summary over the ordinary (single-message) channel.
    await expect(codex.request('thread/read', { threadId, includeTurns: false }))
      .resolves.toMatchObject({ thread: { id: threadId, turns: [] } })
    expect(promptFeatures(connection, 'codex').fullAccess).toBe(false)
    const checkDenied = async (operation: Promise<unknown>) => {
      await expect(operation).rejects.toMatchObject({code: 'PERMISSION_DENIED', details: {reason: 'host-policy'}})
      await expect(operation.catch(friendlyError)).resolves.toBe(strings.errors.hostFullAccessDenied)
    }
    await checkDenied(codex.request('thread/start', {cwd: workspace, permissionPreset: 'danger-full-access'}))
    await checkDenied(codex.request('thread/resume', {threadId, permissionPreset: 'danger-full-access'}))
    await expect(codex.request('thread/start', {cwd: workspace, permissionPreset: 'workspace-write'}))
      .resolves.toMatchObject({thread: {id: 'new-thread'}, sandbox: 'workspace-write', approvalPolicy: 'on-request'})
    await expect(codex.request('thread/resume', {threadId, permissionPreset: 'workspace-write'}))
      .resolves.toMatchObject({sandbox: {type: 'workspaceWrite'}, approvalPolicy: 'on-request'})
    const history = await codex.request('dsh/sessionHistory', { threadId }) as { records: Array<{ event: { type: string; data: any } }> }
    expect(history).toMatchObject({ records: expect.arrayContaining([
      expect.objectContaining({ event: expect.objectContaining({ type: 'assistant/message' }) }),
    ]) })
    // The history refers to the pictures, and each is read for itself.
    const [, first, second] = history.records.find(({ event }) => event.type === 'user/message')!.event.data.content
    expect(second.attachment.bytes).toBe(1_650_000)
    const { data } = await codex.request('dsh/sessionAttachment', { threadId, attachmentId: first.attachment.attachmentId }) as { data: string }
    expect(Buffer.from(data, 'base64').byteLength).toBe(1_650_000)
    expect((await codex.resume(threadId)).nativeId).toBe(threadId)
    const frames = vi.fn()
    const stream = await codex.subscribe(threadId, frames)
    const event = (method: string) => frames.mock.calls.find(([frame]) => frame.method === method)?.[0].params
    try {
      await codex.prompt(threadId, 'continue')
      const approval = 'item/fileChange/requestApproval'
      await vi.waitFor(() => expect(event(approval)?.requestHandle).toBeTypeOf('string'), { timeout: 5000 })
      expect(event('turn/completed')).toBeUndefined()
      const handle = event(approval).requestHandle
      await codex.respond(handle, 'accept')
      await vi.waitFor(() => expect(event('turn/completed')?.turn.status).toBe('completed'), { timeout: 5000 })
      expect(event('item/completed')?.item.text).toBe('Approved: continue')
      await expect(codex.respond(handle, 'accept')).rejects.toMatchObject({ code: 'CODEX_APPROVAL_NOT_FOUND' })
    } finally {
      await stream.close()
    }
    const updates = vi.fn()
    const ordered = await codex.subscribe(threadId, updates, undefined, undefined, {})
    await ordered.close()
    expect(ordered.timeline).toBe(true)
    expect(updates.mock.calls.map(([{ method, params }]) => [method, params.changes.map((change: { records: unknown[] }) => change.records.length)]))
      .toEqual([['dsh/timeline', [4, 4]]])
    expect((await codex.history(threadId)).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'history reply' }),
      expect.objectContaining({ text: 'Approved: continue' }),
    ]))

    expect(connection.hasAntigravity()).toBe(true)
    const acp = connection.requireAntigravity()
    const backend = 'antigravity'
    await acp.createWorkspace(workspace, backend, 'Demo')
    expect(await acp.listWorkspaces(backend)).toContainEqual(expect.objectContaining({ path: workspace }))
    const prior = await acp.listSessions(workspace, backend)
    expect(prior).toMatchObject([{ conversationId: 'agy-demo', title: 'Demo ACP' }])
    const previous = await acp.loadSessionHistory(prior[0]!.conversationId, backend)
    expect(previous.find(record => (record as { event?: { type: string } }).event?.type === 'assistant/message')).toMatchObject({ event: {
      type: 'assistant/message', data: { message: { content: [{ text: 'previous ACP reply' }] } },
    } })
    const session = await acp.createSession(workspace, undefined, backend)
    await checkDenied(acp.selectPermission(session.sessionId, backend, 'danger-full-access'))
    await expect(acp.selectPermission(session.sessionId, backend, 'workspace-write')).resolves.toEqual({preset: 'workspace-write'})
    const answers = vi.fn()
    const subscription = await acp.openStream(session.sessionId, answers)
    try {
      await acp.prompt(session.sessionId, 'hello', undefined, [], backend)
      await vi.waitFor(() => expect(answers.mock.calls.some(([message]) =>
        message.frame.params?.update?.content?.text === 'ACP: hello')).toBe(true), { timeout: 5000 })
    } finally {
      await subscription.close()
    }
    expect(await connection.checkHealth()).toBe(true)
  } finally {
    await connection.close()
  }
}, 45_000)
