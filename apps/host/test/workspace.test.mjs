import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ActivityTracker } from '../src/activity-tracker.ts'
import { resolveConfig } from '../src/config.ts'
import { SafeLogger } from '../src/logging.ts'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.ts'
import { WorkspaceUploadBudget } from '../src/workspace-upload-budget.ts'
import { HostPluginRuntime } from '../src/service.ts'
import {
  BINARY_UPLOAD_CAPABILITY, BINARY_UPLOAD_CHUNK_BYTES, HARNESS_API_TRANSFER_CHUNK_BYTES,
  LAN_UPLOAD_CAPABILITY, MAX_ALPHA_STREAMS_PER_CONNECTION, createRpcRequest, decodeMessage, encodeMessage,
} from '../src/vendor/protocol/index.ts'

const sessionId = 'codex:sample'

test('optional per-file ceiling and free-space reservations apply across workspace transports', async t => {
  const old = process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES
  t.after(() => {
    if (old === undefined) delete process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES
    else process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES = old
  })
  delete process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES
  const large = 2 ** 32 + 1
  let free = large + 32
  const make = () => new WorkspaceUploadBudget({ active: 4, diskFreeBytes: 32 }, async () => free)
  const elastic = make()
  const reservation = await elastic.reserve('a', 1, large)
  await assert.rejects(elastic.reserve('b', 1, 1), { code: 'UPLOAD_LIMIT' })
  const other = await elastic.reserve('c', 2, 1)
  other.release()
  free--
  await assert.rejects(reservation.checkDisk(), { code: 'UPLOAD_LIMIT' })
  reservation.release()
  assert.equal(elastic.count, 0)
  process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES = '1024'
  const bounded = make()
  const fits = await bounded.reserve('a', 1, 1024)
  fits.commit()
  await assert.rejects(bounded.reserve('a', 1, 1025), { code: 'UPLOAD_LIMIT' })
  assert.equal(bounded.count, 0)
  for (const value of ['invalid', '-1', '0', '1.5', '9007199254740992']) {
    process.env.EVA_WORKSPACE_UPLOAD_MAX_BYTES = value
    await assert.rejects(make().reserve('a', 1, 1), { code: 'UPLOAD_LIMIT' })
  }
})

const upload = () => ({ sessionId, uploadId: randomUUID() })
const binary = (scope, totalBytes) => ({ ...scope, name: 'data.bin', totalBytes, encoding: 'binary-v1' })
const call = (endpoint, args) => ({ endpoint, payload: { args: { sessionId, ...args } } })

test('standalone mobile subscriptions stay open, respect quotas and never dispatch native methods', async () => {
  const events = []
  const bridge = new HarnessRemoteBridge(async (...event) => { events.push(event) }, {}, { async closeAll() {} }, '')
  const open = (endpoint, streamId, args = {}) => bridge.openStream({ endpoint, streamId, payload: { args }, transferFrames: true })
  const rpc = (endpoint, args) => bridge.call({ endpoint, payload: { args } })
  assert.deepEqual(await rpc('session/list', { _request: {} }), { ok: true, value: { items: [] } })
  assert.deepEqual(await rpc('session/canOpenWorkspacePath', {}), { ok: true, value: false })
  await assert.rejects(rpc('session/create', {}), { code: 'METHOD_NOT_ALLOWED' })
  await assert.rejects(rpc('session/list', { _request: { path: 'x' } }))
  await assert.rejects(open('session/unknown', 'unknown'), { code: 'METHOD_NOT_ALLOWED' })
  await assert.rejects(open('session/follow', 'unknown', { request: { address: { kind: 'session', sessionId: '../outside' } } }))
  await assert.rejects(open('session/control', 'bad', { action: 'write' }))
  for (let i = 0; i < MAX_ALPHA_STREAMS_PER_CONNECTION; i++) {
    const streamId = String(i)
    assert.deepEqual(await open(i % 2 ? '$events' : 'session/control', streamId), { opened: true, streamId })
  }
  await assert.rejects(open('$events', '0'), { code: 'REQUEST_CONFLICT' })
  await assert.rejects(open('workspace/follow', 'next'), { code: 'RATE_LIMITED' })
  assert.deepEqual(events, [])
  assert.equal(bridge.closeStream({ streamId: '0' }).closed, true)
  await open('workspace/follow', 'next')
  assert.deepEqual(events, [['harness.remote.frame', {
    streamId: 'next', hasValue: true,
    value: { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } },
  }]])
  await bridge.closeAll()
  assert.equal(bridge.closeStream({ streamId: '1' }).closed, false)
  assert.equal(bridge.closeStream({ streamId: 'next' }).closed, false)
  await assert.rejects(open('$events', 'new'))
})

test('engine OTA reads native DSH workspaces and history under the installed Windows supervisor', async t => {
  const user = await mkdtemp(join(fileURLToPath(new URL('../', import.meta.url)), '.tmp-workspace-'))
  const state = join(user, '.eva-hub', 'remote-host')
  const env = { HOME: user, USERPROFILE: user, DSH_HOME: state, EVA_DSH_HOME: '' }
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]])
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(user, { recursive: true, force: true })
  })
  const home = join(user, '.dsh')
  await mkdir(state, { recursive: true })
  const events = []
  const bridge = new HarnessRemoteBridge(async (_, data) => { events.push(data.value) }, {}, { async closeAll() {} })
  t.after(() => bridge.closeAll())
  const query = () => bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
  assert.deepEqual((await query()).value.items, [])
  const sessionId = 'session-' + randomUUID()
  const folder = join(home, 'sessions', 'bucket', sessionId)
  await mkdir(folder, { recursive: true })
  await mkdir(join(home, 'storages'))
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['p'] }, tables: { workspaces: { p: { path: 'p', sessionIds: [sessionId] } } },
  }))
  await writeFile(join(folder, 'session.jsonl'), JSON.stringify({ type: 'session', id: sessionId }) + '\n' +
    JSON.stringify({ type: 'user/message', seq: 1, time: 1,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } }))
  await bridge.openStream({ endpoint: 'workspace/follow', streamId: 'native', payload: { args: {} } })
  assert.deepEqual(events[0].value.items.map(item => item.sessionIds), [[sessionId]])
  assert.deepEqual((await query()).value.items.map(item => item.sessionId), [sessionId])
  const request = { address: { kind: 'session', sessionId } }
  const page = await bridge.call({ endpoint: 'session/page', payload: { args: { request } } })
  assert.equal(page.value.records.length, 1)
  assert.deepEqual(await readdir(state), [])
})

test('DSH catalog reads both projection formats and restricts history to catalog sessions', async t => {
  const home = await mkdtemp(join(fileURLToPath(new URL('../', import.meta.url)), '.tmp-workspace-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const store = join(home, 'storages')
  const cache = join(store, 'session_projcache', 'sessions')
  await mkdir(cache, { recursive: true })
  const [first, second, missing, outside] = Array.from({ length: 4 }, () => 'session-' + randomUUID())
  const file = join(store, 'workspace.json')
  await writeFile(file, JSON.stringify({
    global: { workspaceIds: ['b', 'a'], archivedSessionIds: [second], pinnedSessionIds: [first] },
    tables: { workspaces: {
      a: { path: 'a', sessionIds: [first, second, '../outside', first] },
      b: { path: 'b', sessionIds: [missing] },
    } },
  }))
  const rec = name => ({ identity: { cwd: 'project', createdAt: 100 },
    rows: { title: { val: name }, permissions: { val: 'internal' }, sessionListMetadata: { val: { lastPromptAt: 200, blank: false } } } })
  await writeFile(join(store, 'session_projcache.json'), JSON.stringify({
    tables: { sessions: { [first]: rec('old'), [second]: rec('legacy'), [outside]: rec('other') } },
  }))
  await writeFile(join(cache, first + '.json'), JSON.stringify({ record: rec('current') }))
  const events = []
  const bridge = new HarnessRemoteBridge(async (_, data) => { events.push(data.value) }, {}, { async closeAll() {} }, home)
  t.after(() => bridge.closeAll())
  const query = () => bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
  const { value: { items } } = await query()
  assert.deepEqual(items.map(item => item.sessionId), [missing, first, second])
  assert.deepEqual(items[1], { sessionId: first, title: 'current', cwd: 'project', updatedAt: 200, blank: false, running: false })
  assert.equal(items[2].title, 'legacy')
  await bridge.openStream({ endpoint: 'workspace/follow', streamId: 'a', payload: { args: {} } })
  assert.deepEqual(events[0].value.items.map(item => item.sessionIds), [[missing], [first, second]])
  const payload = { args: { request: { address: { kind: 'session', sessionId: outside } } } }
  await assert.rejects(bridge.call({ endpoint: 'session/page', payload }), { code: 'WORKSPACE_UNAVAILABLE' })
  await assert.rejects(bridge.openStream({ endpoint: 'session/follow', streamId: 'b', payload }), { code: 'WORKSPACE_UNAVAILABLE' })
  await writeFile(file, '{')
  await assert.rejects(query(), { code: 'WORKSPACE_UNAVAILABLE' })
})

async function fixture(t) {
  const dir = await mkdtemp(join(fileURLToPath(new URL('../', import.meta.url)), '.tmp-workspace-'))
  const root = join(dir, 'project')
  const other = join(dir, 'unrelated')
  await mkdir(root)
  await mkdir(other)
  const roots = new Map([['sample', root]])
  const activity = new ActivityTracker(() => runtime.activity())
  const runtime = new HostPluginRuntime(
    resolveConfig({ deviceName: 'test', codex: { enabled: false }, acp: { enabled: false },
      terminal: { enabled: false } }, {}),
    { directory: join(dir, 'state'), isTrusted: (id, key) => id === 'phone' && key === 'test-peer' },
    new SafeLogger({ error() {} }, 'error'),
    () => assert.fail('unexpected subprocess'), activity,
  )
  t.after(async () => {
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  })
  // Only substitute the backend's workspace lookup. All workspace checks,
  // file IO, framing, routing, transfer bookkeeping and peer teardown are real.
  t.mock.method(runtime.codex, 'resolveThreadWorkspace', async (connection, thread) => {
    assert.equal(connection, 'test-connection')
    return roots.get(thread)
  })
  let receive
  const pending = new Map()
  const channel = {
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', membershipId: 'test', connectionId: 'test-connection' },
    peerDeviceId: 'phone', peerIdentityKey: 'test-peer', mode: 'LAN',
    onMessage(handler) { receive = handler; return () => { receive = undefined } },
    async send(message) {
      const response = decodeMessage(encodeMessage(message))
      const id = response.payload.requestId
      pending.get(id)?.resolve(response)
      pending.delete(id)
    },
    async close() {
      for (const { reject } of pending.values()) reject(new Error('peer disconnected'))
      pending.clear()
    },
  }
  await assert.rejects(runtime.connections.accept({ ...channel, peerIdentityKey: 'untrusted' }),
    { code: 'PEER_IDENTITY_MISMATCH' })
  await runtime.connections.accept(channel)
  assert.equal(runtime.connections.connectionCount(), 1)
  async function rpc(method, params, expectedError) {
    const request = createRpcRequest(method, params)
    const response = await new Promise((resolve, reject) => {
      pending.set(request.id, { resolve, reject })
      receive(decodeMessage(encodeMessage(request)))
    })
    if (expectedError) {
      assert.equal(response.type, 'rpc.error', method)
      assert.equal(response.payload.code, expectedError, method)
      return
    }
    assert.equal(response.type, 'rpc.response', method + ' ' + (response.payload.code ?? ''))
    return response.payload.result
  }
  return { rpc, runtime, activity, root, other, roots }
}

test('phone RPC binary upload and chunked download cross the 4 MiB read boundary during drain',
  { timeout: 20_000 }, async t => {
  const { rpc, activity, root } = await fixture(t)
  const { capabilities } = await rpc('harness.transport.describe', {})
  assert.ok(capabilities.includes(BINARY_UPLOAD_CAPABILITY))
  assert.ok(capabilities.includes(LAN_UPLOAD_CAPABILITY))
  const page = 4 * 1024 * 1024
  const contents = randomBytes(page + 8193)
  const scope = upload()
  // LAN tickets require a real non-loopback interface. A loopback proposal
  // must stay on the authenticated carrier without opening a side listener.
  await rpc('workspace.upload.lan.open', { ...scope, address: '127.0.0.1' }, 'FEATURE_NOT_SUPPORTED')
  const opened = await rpc('workspace.upload.open', binary(scope, contents.length))
  assert.equal(opened.encoding, 'binary-v1')
  assert.equal(opened.chunkBytes, BINARY_UPLOAD_CHUNK_BYTES)
  assert.equal(activity.snapshot().busy_detail.active_uploads, 1)
  assert.equal((await activity.drain()).can_update, false)
  await rpc('workspace.upload.open', binary(upload(), 1), 'HOST_BUSY')
  await rpc('harness.remote.call', call('terminal/write', { data: 'test' }), 'HOST_BUSY')
  await rpc('codex.app.call', { method: 'turn/start', params: {} }, 'HOST_BUSY')
  await rpc('agent.acp.call', { method: 'session/prompt', params: {} }, 'HOST_BUSY')
  for (let offset = 0; offset < contents.length; offset += opened.chunkBytes) {
    const data = contents.subarray(offset, offset + opened.chunkBytes)
    const ack = await rpc('workspace.upload.chunk.binary', { ...scope, offset, data })
    assert.equal(ack.receivedBytes, offset + data.length)
  }
  const published = await rpc('workspace.upload.commit', scope)
  assert.deepEqual(published, { name: 'data.bin', path: './data.bin', bytes: contents.length })
  assert.deepEqual(await rpc('workspace.upload.commit', scope), published)
  assert.deepEqual(await readdir(root), ['data.bin'])
  assert.ok((await readFile(join(root, 'data.bin'))).equals(contents))
  assert.equal(activity.snapshot().can_update, true)
  activity.resume()

  const read = offset => call('workspaceFiles/readBytes', {
    path: published.path, options: { range: { offset, length: page } },
  })
  const transferId = randomUUID()
  const request = Buffer.from(JSON.stringify(read(0)))
  await rpc('harness.remote.transfer.open', { transferId, totalBytes: request.length, totalChunks: 1 })
  assert.equal(activity.snapshot().busy_detail.active_uploads, 1)
  await rpc('harness.remote.transfer.chunk', { transferId, index: 0, data: request.toString('base64') })
  const response = await rpc('harness.remote.transfer.commit', { transferId })
  assert.equal(response.kind, 'chunked')
  assert.equal(response.totalChunks, Math.ceil(response.totalBytes / HARNESS_API_TRANSFER_CHUNK_BYTES))
  const busy = await activity.drain()
  assert.equal(busy.can_update, false)
  assert.equal(busy.busy_detail.active_downloads, 1)
  await rpc('harness.remote.call', read(page), 'HOST_BUSY')
  const chunks = []
  for (let index = 0; index < response.totalChunks; index++) {
    const chunk = await rpc('harness.remote.transfer.read', { transferId, index })
    assert.equal(chunk.index, index)
    chunks.push(Buffer.from(chunk.data, 'base64'))
  }
  assert.ok((await rpc('harness.remote.transfer.close', { transferId })).closed)
  assert.equal(activity.snapshot().can_update, true)
  activity.resume()
  const first = JSON.parse(Buffer.concat(chunks).toString()).value
  const last = (await rpc('harness.remote.call', read(page))).value
  assert.equal(first.eof, false)
  assert.equal(last.eof, true)
  assert.equal(last.offset, page)
  assert.equal(last.version, first.version)
  assert.ok(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(last.data, 'base64')]).equals(contents))
})

test('a workspace behind a link serves its files under the path of the session, and nothing else', async t => {
  const { rpc, roots, root, other } = await fixture(t)
  const folder = dirname(root)
  const linked = join(folder, 'linked')
  await symlink(root, linked, 'junction')
  roots.set('sample', linked)
  await mkdir(join(root, '输出 1'))
  await writeFile(join(root, '输出 1', '月度 报告.xlsx'), 'inside')
  await writeFile(join(other, '月度 报告.xlsx'), 'outside')
  await symlink(other, join(root, 'escape'), 'junction')
  const real = await realpath(root)
  const inside = join(real, '输出 1', '月度 报告.xlsx')
  for (const path of [join(linked, '输出 1', '月度 报告.xlsx'), join(root, '输出 1', '月度 报告.xlsx'), join('输出 1', '月度 报告.xlsx')]) {
    const { value } = await rpc('harness.remote.call', call('workspaceFiles/stat', { path }))
    assert.equal(value.absolutePath, inside)
    const read = await rpc('harness.remote.call', call('workspaceFiles/readBytes', { path }))
    assert.equal(Buffer.from(read.value.data, 'base64').toString(), 'inside')
  }
  assert.deepEqual((await rpc('harness.remote.call', call('workspaceFiles/list', { path: linked }))).value.entries.map(entry => entry.name), ['输出 1'])
  for (const path of [
    join(other, '月度 报告.xlsx'), join(linked, '..', 'unrelated', '月度 报告.xlsx'), linked + '-2',
    join(linked, 'escape', '月度 报告.xlsx'), join(root, 'escape', '月度 报告.xlsx'), join(linked, '月度 报告.xlsx'),
  ]) {
    for (const endpoint of ['workspaceFiles/stat', 'workspaceFiles/readBytes']) {
      await rpc('harness.remote.call', call(endpoint, { path }), 'CODEX_WORKSPACE_PATH_DENIED')
    }
  }
})

test('workspace authority rejects forged paths, revocation at commit and orphaned partial files', async t => {
  const { rpc, runtime, activity, roots, root, other } = await fixture(t)
  const outside = join(other, 'sample.txt')
  await writeFile(outside, 'sentinel')
  for (const path of [outside, '../unrelated/sample.txt']) {
    await rpc('harness.remote.call', call('workspaceFiles/readBytes', { path, cwd: other }), 'CODEX_WORKSPACE_PATH_DENIED')
  }
  const open = binary(upload(), 1)
  await rpc('workspace.upload.open', { ...open, cwd: other }, 'INVALID_MESSAGE')
  await rpc('workspace.upload.open', { ...open, name: '../escape' }, 'UPLOAD_INVALID_NAME')
  await rpc('workspace.upload.open', { ...open, sessionId: 'codex:missing' }, 'UPLOAD_WORKSPACE_UNAVAILABLE')
  assert.equal(activity.snapshot().can_update, true)
  const scope = upload()
  await rpc('workspace.upload.open', binary(scope, 1))
  await rpc('workspace.upload.chunk.binary', { ...scope, offset: 0, data: Uint8Array.of(1) })
  roots.set('sample', other)
  await rpc('workspace.upload.commit', scope, 'UPLOAD_WORKSPACE_CHANGED')
  assert.deepEqual(await readdir(root), [])
  assert.deepEqual(await readdir(other), ['sample.txt'])
  assert.equal(await readFile(outside, 'utf8'), 'sentinel')
  assert.equal(activity.snapshot().can_update, true)
  roots.set('sample', root)
  await rpc('workspace.upload.open', binary(upload(), 1))
  assert.equal(activity.snapshot().can_update, false)
  await runtime.connections.close()
  assert.equal(runtime.connections.connectionCount(), 0)
  assert.equal(activity.snapshot().can_update, true)
  assert.deepEqual(await readdir(root), [])
})
