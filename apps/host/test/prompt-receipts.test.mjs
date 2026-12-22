import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpPeerBridge } from '../src/acp/peer-bridge.ts'
import { CodexPeerBridge } from '../src/codex/peer-bridge.ts'
import { PromptReceipts } from '../src/prompt-receipts.ts'
import { HostBackends } from '../src/service.ts'

async function context(t) {
  const root = await mkdtemp(fileURLToPath(new URL('./.tmp-receipts-', import.meta.url)))
  t.after(() => rm(root, { recursive: true, force: true }))
  const peer = randomUUID()
  const requestId = randomUUID()
  const receipts = new PromptReceipts(root)
  const envelope = { method: 'turn/start', params: {
    clientPromptId: requestId, threadId: 'example-thread', input: [{ type: 'text', text: 'example-prompt' }],
  } }
  const cold = () => new PromptReceipts(root).forPeer(peer)
  return { peer, receipts, requestId, envelope, root, cold }
}

test('Codex dispatch records admission before work and deduplicates across reconnect and restart', async t => {
  const { peer, receipts, requestId, envelope, root, cold } = await context(t)
  let calls = 0
  const events = new EventEmitter()
  const entered = once(events, 'entered')
  const bridge = new CodexPeerBridge({ call: async (connectionId, message) => {
    calls++
    events.emit('entered')
    assert.equal(connectionId, 'one')
    assert.equal(message.params.clientPromptId, undefined)
    assert.equal(message.params.threadId, 'example-thread')
    await once(events, 'finish')
    return { turn: { id: 'turn-1' } }
  } }, { connectionId: 'one' }, () => {})
  bridge.receipts = receipts.forPeer(peer)
  const first = bridge.call(envelope)
  await entered
  try {
    assert.deepEqual(await bridge.receipts.status({ requestId }), { state: 'sending' })
    assert.deepEqual(await cold().status({ requestId }), { state: 'unknown' })
    await assert.rejects(bridge.call(envelope), { code: 'REQUEST_CONFLICT' })
    await assert.rejects(cold().invoke('codex', envelope, async () => { calls++ }), { code: 'REQUEST_CONFLICT' })
  } finally { events.emit('finish') }
  assert.deepEqual(await first, { turn: { id: 'turn-1' } })
  bridge.receipts = cold()
  assert.deepEqual(await bridge.receipts.status({ requestId }), { state: 'accepted' })
  assert.deepEqual(await bridge.call(envelope), { accepted: true, duplicate: true })
  assert.deepEqual(await receipts.forPeer(randomUUID()).status({ requestId }), { state: 'unknown' })
  await assert.rejects(bridge.call({ ...envelope, method: 'turn/steer' }), { code: 'REQUEST_CONFLICT' })
  await assert.rejects(bridge.call({ ...envelope, params: { ...envelope.params, threadId: 'different' } }),
    { code: 'REQUEST_CONFLICT' })
  assert.equal(calls, 1)
  const contents = await readFile(join(root, 'prompt-receipts.json'), 'utf8')
  for (const text of [peer, requestId, 'example-prompt', 'example-thread', 'turn-1']) assert.ok(!contents.includes(text))
})

test('concurrent DSH FIFO writes persist all peers even when one command loses its result', async t => {
  const { root, receipts, peer, envelope } = await context(t)
  const commands = [peer, randomUUID(), peer].map(owner => ({ owner, id: randomUUID() }))
  const results = await Promise.allSettled(commands.map(({ owner, id }, index) =>
    receipts.forPeer(owner).invoke('codex', { ...envelope, params: { ...envelope.params, clientPromptId: id } }, async () => {
      if (index === 1) throw new Error('result lost')
      return { accepted: true }
    })))
  assert.deepEqual(results.map(value => value.status), ['fulfilled', 'rejected', 'fulfilled'])
  const restored = new PromptReceipts(root)
  const states = await Promise.all(commands.map(({ owner, id }) => restored.forPeer(owner).status({ requestId: id })))
  assert.deepEqual(states.map(value => value.state), ['accepted', 'unknown', 'accepted'])
})

test('ACP unconfirmed calls survive restart without automatic replay, legacy calls still work', async t => {
  const { requestId, cold } = await context(t)
  const input = { method: 'session/prompt', params: { sessionId: 'agent1', clientPromptId: requestId,
    prompt: [{ type: 'text', text: 'hello' }] } }
  let calls = 0
  const bridge = new AcpPeerBridge({ call: async (_, message) => {
    calls++
    assert.equal(message.params.clientPromptId, undefined)
    if (calls === 1) throw new Error('connection closed')
    return { accepted: true }
  } }, { connectionId: 'two' }, () => {})
  bridge.receipts = cold()
  await assert.rejects(bridge.call(input), /connection closed/)
  bridge.receipts = cold()
  assert.deepEqual(await bridge.receipts.status({ requestId }), { state: 'unknown' })
  await assert.rejects(bridge.call(input), { code: 'REQUEST_CONFLICT' })
  await assert.rejects(bridge.call({ ...input, method: 'session/cancel' }), { code: 'INVALID_MESSAGE' })
  await assert.rejects(bridge.receipts.status({ requestId, peer: 'another' }))
  assert.equal(calls, 1)
  assert.deepEqual(await bridge.call({ method: 'session/prompt', params: { sessionId: 'agent1', prompt: [] } }), { accepted: true })
  assert.equal(calls, 2)
})

test('runtime capability advertisement requires both a ready backend and its policy', () => {
  const backends = Object.assign(Object.create(HostBackends.prototype), {
    config: { terminal: { enabled: false } },
    codex: { isAvailable: () => true }, acp: { enabledBackends: () => ['kimi'] },
  })
  const baseline = backends.hostCapabilities()
  assert.ok(baseline.includes('ofa.harness.read-only.v1') && baseline.includes('ofa.codex.steer.v1'))
  assert.ok(!baseline.includes('ofa.codex.full-access.v1') && !baseline.includes('ofa.acp.auto-approve.v1'))
  backends.policy = { codex_full_access: true, acp_auto_approve: true }
  const enabled = backends.hostCapabilities()
  assert.ok(enabled.includes('ofa.codex.full-access.v1') && enabled.includes('ofa.acp.auto-approve.v1'))
  backends.codex.isAvailable = () => false
  backends.acp.enabledBackends = () => []
  const offline = backends.hostCapabilities()
  assert.ok(!offline.includes('ofa.codex.steer.v1') && !offline.includes('ofa.codex.full-access.v1'))
  assert.ok(!offline.includes('ofa.acp.auto-approve.v1'))
})
