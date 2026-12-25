import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, link, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { acpApprovalItemId, codexApprovalItemId } from '../src/attention-tracker.ts'
import { loadHostPolicy, setHostPolicy } from '../src/host-policy.ts'
import { RemoteEngine } from '../src/engine.ts'
import { generateKeyPair } from '../src/vendor/crypto/index.ts'

async function fixture(t) {
  const dshHome = await mkdtemp(fileURLToPath(new URL('./.tmp-backends-', import.meta.url)))
  const engine = new RemoteEngine({ dshHome, configPath: join(dshHome, 'config.json'), backends: false })
  t.after(async () => {
    try { await engine.close() }
    finally { await rm(dshHome, { recursive: true, force: true }) }
  })
  // Exercise real preparation, storage and retirement without opening sockets.
  t.mock.method(engine.routes.options, 'probe', async () => false)
  const configure = (...ids) => engine.routes.reload({
    remote_enabled: true,
    routes: ids.map(id => ({ id, realm_id: id, name: id, kind: 'relay', priority: 1, endpoint: 'https://localhost/' + id })),
  })
  assert.equal(engine.backends, undefined)
  await configure('first', 'second')
  const [first, second] = [...engine.realms.values()].map(realm => realm.runtime)
  return { engine, first, second, configure, dshHome }
}

test('concurrent realms start one backend bundle, count host work once and retire it with the last realm', async t => {
  const { engine, first, second, configure, dshHome } = await fixture(t)
  const { backends } = first
  assert.equal(second.backends, backends)
  assert.equal(second.acpWorkspaces, first.acpWorkspaces)
  assert.notEqual(second.identities, first.identities)
  assert.notEqual(second.connections, first.connections)
  const services = [backends.codex, backends.acp, backends.attention]
  const starts = services.map(service => t.mock.method(service, 'start'))
  const stops = services.map(service => t.mock.method(service, 'close'))
  await Promise.all([first.start(), second.start()])
  assert.deepEqual(starts.map(start => start.mock.callCount()), [1, 1, 1])

  t.mock.method(backends.codex, 'activity', () => ({ active_turns: 1, pending_approvals: 2 }))
  t.mock.method(backends.acp, 'activity', () => ({ active_turns: 3, pending_approvals: 4 }))
  t.mock.method(first.connections, 'transferActivity', () => ({ uploads: 1, downloads: 3 }))
  t.mock.method(second.connections, 'transferActivity', () => ({ uploads: 2, downloads: 5 }))
  const reservation = await backends.uploadBudget.reserve(dshHome, 0, 1)
  assert.deepEqual(engine.activity.snapshot().busy_detail, {
    active_turns: 4, pending_approvals: 6, active_uploads: 4, active_downloads: 8, active_terminals: 0,
  })
  reservation.release()

  const digests = []
  for (const runtime of [first, second]) {
    runtime.connection = { publishAttentionDigest: digest => digests.push(digest.revision), async stop() {} }
  }
  backends.attention.onSessionCompleted({ backend: 'codex', mode: 'agent', sessionId: randomUUID(), failed: true })
  assert.deepEqual(digests, [1, 1])
  await configure('second')
  await second.start()
  second.publishDigest()
  assert.deepEqual(digests, [1, 1, 1])
  assert.deepEqual(starts.map(start => start.mock.callCount()), [1, 1, 1])
  assert.deepEqual(stops.map(stop => stop.mock.callCount()), [0, 0, 0])
  assert.deepEqual(engine.activity.snapshot().busy_detail, {
    active_turns: 4, pending_approvals: 6, active_uploads: 2, active_downloads: 5, active_terminals: 0,
  })
  await configure()
  assert.deepEqual(stops.map(stop => stop.mock.callCount()), [1, 1, 1])
  assert.equal(engine.activity.snapshot().active_tasks, 0)
  await configure('second')
  assert.notEqual(engine.backends, backends)
  const close = t.mock.method(engine.backends.acp, 'close')
  await engine.close()
  assert.equal(close.mock.callCount(), 1)
})

// Without the inbox, the phone lists the requests by itself under the same ids (requestId in its attention-store.ts).
test('the inbox gives each request the id by which the phone knows it', async t => {
  const { attention } = (await fixture(t)).first.backends
  assert.equal(codexApprovalItemId('a'), 'codex:approval:a')
  assert.equal(acpApprovalItemId('claude', 'a'), 'acp:claude:approval:a')
  const ask = (event, eventId, request) => attention.handleHarnessEventFrame({ type: 'waterfall', event, eventId, agentId: 's', request })
  ask('approval/request', 'a', {})
  ask('user-questions/request', 'q', {})
  ask('user-questions/request', 'timed', { wait: { callId: 'call' } })
  assert.deepEqual(attention.list().items.map(({ id }) => id).sort(), [
    'harness:approval:a', 'harness:question:q', 'harness:question:s:call',
  ])
})

test('identical Noise connection IDs on different relays have isolated trust and backend peer keys', async t => {
  const { first, second, configure, dshHome } = await fixture(t)
  const { codex, acp, attention } = first.backends
  const resolveCodex = t.mock.method(codex, 'resolveThreadWorkspace', async () => dshHome)
  const resolveAcp = t.mock.method(acp, 'resolveUploadWorkspace', () => dshHome)
  const connectionId = randomUUID()
  const deviceId = randomUUID()
  const keys = []
  for (const [id, runtime] of [['first', first], ['second', second]]) {
    const { publicKey } = generateKeyPair()
    await runtime.identities.trustPeer({ deviceId, publicKey, name: 'test', platform: 'test' })
    const server = runtime.connections.forServer(id)
    const channel = {
      security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', membershipId: randomUUID(), connectionId },
      mode: 'LAN', peerDeviceId: deviceId, peerIdentityKey: publicKey,
      onMessage: () => () => {}, async send() {}, async close() {},
    }
    if (runtime === second) {
      await assert.rejects(first.connections.forServer('first').accept(channel), { code: 'PEER_IDENTITY_MISMATCH' })
    }
    await server.accept(channel)
    const { router } = runtime.connections.active.get(connectionId)
    const key = id + ':' + connectionId
    keys.push(key)
    assert.equal(router.lanUpload.owner.connectionId, connectionId)
    assert.equal(router.lanUpload.owner.identity(), runtime.identities.current())
    const owner = codex.peerDeviceIds.get(key)
    assert.equal(router.harnessRemote.terminal.deviceId, owner)
    assert.equal(acp.workspaceTools.get(key).terminal.deviceId, owner)
    router.attention.follow()
    const signal = new AbortController().signal
    await router.workspaceUpload.resolveRoot('codex:thread', signal)
    await router.workspaceUpload.resolveRoot('antigravity:session', signal)
    assert.equal(resolveCodex.mock.calls.at(-1).arguments[0], key)
    assert.equal(resolveAcp.mock.calls.at(-1).arguments[0], key)
  }
  const registries = [codex.peers, acp.peers, attention.followers]
  for (const peers of registries) assert.deepEqual([...peers.keys()], keys)
  assert.notEqual(codex.peerDeviceIds.get(keys[0]), codex.peerDeviceIds.get(keys[1]))
  await configure('second')
  for (const peers of registries) assert.deepEqual([...peers.keys()], [keys[1]])
})

test('the same owner-protected switches configure managed and standalone backends, defaulting to restricted', async t => {
  const { dshHome } = await fixture(t)
  const policy = await loadHostPolicy(dshHome)
  assert.deepEqual(policy, { codex_full_access: false, acp_auto_approve: false, remote_terminal: false })
  const enabled = await setHostPolicy(dshHome, 'remote_terminal,acp_auto_approve')
  for (const [flags, backends, expected] of [[policy, true, false], [enabled, true, true], [enabled, false, false]]) {
    const engine = new RemoteEngine({ dshHome, configPath: join(dshHome, 'config.json'), policy: flags, backends })
    const bundle = engine.createBackends(dshHome)
    assert.equal(bundle.config.terminal.enabled, expected)
    assert.equal(bundle.codex.allowFullAccess, false)
    assert.equal(bundle.acp.allowAutoApprove, flags.acp_auto_approve)
    await Promise.all([bundle.attention.close(), bundle.codex.close(), bundle.acp.close()])
    await engine.close()
  }
  await writeFile(join(dshHome, 'other.json'), JSON.stringify({ remote_terminal: true }))
  const path = join(dshHome, 'host-policy.json')
  await rm(path)
  await link(join(dshHome, 'other.json'), path)
  await assert.rejects(loadHostPolicy(dshHome))
  await rm(path)
  await writeFile(path, JSON.stringify({ codex_full_access: true }), { mode: 0o644 })
  if (process.platform !== 'win32') await chmod(path, 0o644)
  await assert.rejects(loadHostPolicy(dshHome))
})
