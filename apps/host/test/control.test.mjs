import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { NoiseIkSession, createNoisePrologue, generateKeyPair, toBase64Url, fromBase64Url } from '../src/vendor/crypto/index.ts'
import { WebSocketServer } from 'ws'
import { enrollHost } from '../src/setup.ts'
import { SafeLogger } from '../src/logging.ts'
import { CodexPeerBridge } from '../src/codex/peer-bridge.ts'
import { trustPhone } from '../src/trust-phone.ts'
import {
  createRpcRequest, encodeMessage, decodeMessage, createControlFrame, decodeControlFrame, encodeControlFrame, MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES, PROTOCOL_VERSION,
} from '../src/vendor/protocol/index.ts'

test('stage diagnostics only emit fixed values, UUID prefixes and HTTP status codes', () => {
  const events = []
  const log = new SafeLogger({ stage: line => events.push(JSON.parse(line)) }, 'error')
  const id = randomUUID()
  log.stage('connect.rejected', id, 'AUTH_FAILED', 403)
  log.stage('secure.ready', 'arbitrary', 'arbitrary', 999)
  log.stage('arbitrary', id)
  assert.deepEqual(events, [
    { type: 'connect.rejected', role: 'host', deviceId: id.slice(0, 8), code: 'AUTH_FAILED', status: 403 },
    { type: 'secure.ready', role: 'host' },
  ])
})

// A synthetic Remote server realm may have multiple listening addresses.
// Keep all generated authorization material in this test process and never
// include request bodies, headers or frames in diagnostics.
function realm(id) {
  const email = 'test@example.invalid'
  const password = randomUUID()
  const session = randomUUID()
  let code = randomUUID().toUpperCase()
  let consumed = false
  let loggedIn = false
  const issue = () => ({
    accessToken: randomBytes(32).toString('base64url'), accessTokenExpiresAt: Date.now() + 600000,
    refreshToken: randomBytes(32).toString('base64url'), refreshTokenExpiresAt: Date.now() + 30 * 86400000,
  })
  let tokens = issue()
  const registered = []
  const accepted = []
  const failures = []
  return {
    id, registered, accepted, failures, email, password, renewals: 0,
    get code() { return code },
    // A provision with a fresh code, as the Hub hands it out.
    grant() {
      code = randomUUID().toUpperCase()
      consumed = false
      return { id: randomUUID(), realm_id: id, register_code: code, expires_at: Math.floor(Date.now() / 1000) + 600 }
    },
    refresh(body) {
      const request = JSON.parse(body)
      const { status, code, page } = this.rejection ?? (request.refreshToken === tokens.refreshToken ? {} : { status: 401, code: 'AUTH_INVALID' })
      if (status) return [status, page ?? { error: { code, message: 'Rejected', retryable: status >= 500 } }]
      tokens = issue()
      this.renewals++
      return [200, tokens]
    },
    login(body) {
      const request = JSON.parse(body)
      loggedIn = request.email === email && request.password === password
      return loggedIn ? { token: session } : undefined
    },
    logout(authorization) {
      if (!loggedIn || authorization !== 'Bearer ' + session) failures.push('wrong logout session')
      loggedIn = false
    },
    loggedIn: () => loggedIn,
    owns: token => token === tokens.accessToken,
    getPeer(url, authorization) {
      const peer = this.peer
      if (peer && url === '/api/v1/devices/' + peer.deviceId && authorization === 'Bearer ' + tokens.accessToken) return peer
    },
    register(body, routeId, authorization) {
      const request = JSON.parse(body)
      const device = request.device
      const valid = request.code !== undefined
        ? request.code === code && !consumed && !authorization
        : loggedIn && authorization === 'Bearer ' + session
      if (request.v !== 1 || !valid || device?.role !== 'host' || !device?.deviceId || !device?.identityKey) {
        failures.push('invalid device registration')
        return undefined
      }
      if (request.code !== undefined) consumed = true
      this.rejection = undefined
      registered.push({ routeId, deviceId: device.deviceId, identityKey: device.identityKey })
      return tokens
    },
    acknowledge(socket, raw, routeId) {
      try {
        if (this.rejection) return socket.close(4002, 'AUTH_INVALID')
        const frame = decodeControlFrame(raw.toString())
        if (frame.type !== 'hello' || frame.payload.role !== 'host' ||
            frame.payload.deviceId !== registered[0]?.deviceId || frame.payload.accessToken !== tokens.accessToken ||
            !frame.payload.capabilities.includes('transport.relay')) {
          failures.push('invalid hello or credentials from a different realm')
          socket.terminate()
          return
        }
        accepted.push(routeId)
        this.socket = socket
        socket.send(encodeControlFrame(createControlFrame('hello.ack', {
          protocol: PROTOCOL_VERSION, serverVersion: '1.0.0', connectionSessionId: randomUUID(),
          heartbeatIntervalMs: 30000, maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
          maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES, capabilities: ['transport.relay'],
        })))
      } catch {
        failures.push('invalid control frame')
        socket.terminate()
      }
    },
  }
}

// Several realms may use one relay address. Only the credentials tell which of them a request is for.
function sharedAddress(groups) {
  const signingIn = () => groups.find(group => group.loggedIn())
  return {
    id: 'shared',
    login: body => groups.find(group => group.password === JSON.parse(body).password)?.login(body),
    logout: authorization => signingIn()?.logout(authorization),
    register: (body, routeId, authorization) => signingIn()?.register(body, routeId, authorization),
    getPeer: (url, authorization) => groups.map(group => group.getPeer(url, authorization)).find(Boolean),
    acknowledge: (socket, raw, routeId) =>
      groups.find(group => group.owns(decodeControlFrame(raw.toString()).payload.accessToken))?.acknowledge(socket, raw, routeId),
  }
}

async function endpoint(group, kind) {
  const id = group.id + '-' + kind
  const server = createServer(async (req, res) => {
    const reply = (status, value = {}) => res.writeHead(status, { 'content-type': 'application/json' })
      .end(typeof value === 'string' ? value : JSON.stringify(value))
    if (req.url === '/health' && req.method === 'GET') return reply(listener.healthy ? 200 : 503)
    if (req.url === '/api/v1/auth/logout' && req.method === 'POST') {
      group.logout(req.headers.authorization)
      return reply(200, { status: 'ok' })
    }
    if (req.method === 'POST' && (req.url === '/api/v1/auth/login' || req.url === '/api/v1/devices/register' || req.url === '/api/v1/devices/register-with-code')) {
      try {
        let body = ''
        for await (const chunk of req) body += chunk
        if ((req.url === '/api/v1/devices/register-with-code') !== (JSON.parse(body).code !== undefined)) return reply(400)
        const result = req.url === '/api/v1/auth/login' ? group.login(body)
          : group.register(body, id, req.headers.authorization)
        return reply(result ? 200 : 400, result)
      } catch { return reply(400) }
    }
    if (req.method === 'POST' && req.url === '/api/v1/auth/refresh') {
      let body = ''
      for await (const chunk of req) body += chunk
      return reply(...group.refresh(body))
    }
    const peer = group.getPeer(req.url, req.headers.authorization)
    if (peer) return reply(200, peer)
    reply(404)
  })
  const wss = new WebSocketServer({ server, path: '/ws/v1/connect' })
  wss.on('connection', socket => {
    socket.on('error', () => {})
    if (!listener.healthy) return socket.terminate()
    socket.once('message', raw => group.acknowledge(socket, raw, id))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const listener = {
    healthy: true, clients: wss.clients,
    route: {
      id, name: id, kind, realm_id: group.id, endpoint: 'http://127.0.0.1:' + server.address().port,
      priority: kind === 'lan' ? 20 : 1, force_relay: true, ca_pem: '', enabled: true,
    },
    disconnect() { for (const client of wss.clients) client.terminate() },
    async close() {
      this.disconnect()
      wss.close()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
  return listener
}

async function fixture(t) {
  const dir = await mkdtemp(fileURLToPath(new URL('./.tmp-control-', import.meta.url)))
  const configPath = join(dir, 'remote-config.json')
  const dshHome = join(dir, '.dsh')
  const env = { HOME: dir, USERPROFILE: dir, DSH_HOME: dshHome, CODEX_HOME: join(dir, '.codex'), LOCALAPPDATA: dir }
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const listeners = []
  let engine
  t.after(async () => {
    try { await engine?.close() }
    finally {
      await Promise.all(listeners.map(listener => listener.close()))
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(dir, { recursive: true, force: true })
    }
  })
  const { RemoteEngine } = await import('../src/engine.ts')
  engine = new RemoteEngine({ configPath, dshHome, backends: false, intervalMs: 60000, stableMs: 30 })
  return {
    engine, dshHome,
    async listen(group, kind) {
      const shared = Array.isArray(group)
      const listener = await endpoint(shared ? sharedAddress(group) : group, kind)
      if (shared) listener.routes = group.map(({ id }) => ({ ...listener.route, id: id + '-' + kind, realm_id: id }))
      listeners.push(listener)
      return listener
    },
    async configure(groups, enabled = true, provisions = []) {
      const routes = listeners.flatMap(l => l.routes ?? l.route).sort((a, b) => Number(b.kind === 'lan') - Number(a.kind === 'lan'))
      for (const group of groups) {
        await enrollHost(dshHome, routes.filter(r => r.realm_id === group.id), group.email, group.password)
        assert.equal(group.loggedIn(), false)
      }
      const config = {
        selection: 'auto', remote_enabled: enabled, routes: enabled ? routes : [], provisions,
      }
      await writeFile(configPath, JSON.stringify(config), { mode: 0o600 })
      await engine.routes.reload()
      await engine.routes.checkNow()
    },
    async verifyScrubbed() {
      const disk = await readFile(configPath, 'utf8')
      assert.ok(!/password|token|email|register_code/i.test(disk))
    },
    async until(predicate) {
      const deadline = performance.now() + 8000
      while (performance.now() < deadline) {
        if (await predicate()) return
        await wait(10)
      }
      const { state, last_error } = engine.status()
      assert.fail('Control connection did not settle (' + state + ', ' + last_error + ')')
    },
  }
}

test('managed registration consumes one code, reconnects from disk and keeps the same identity', async t => {
  const { listen, engine, configure, verifyScrubbed, until } = await fixture(t)
  const managed = realm('managed')
  await listen(managed, 'lan')
  await configure([], true, [{
    id: randomUUID(), realm_id: managed.id, register_code: managed.code,
    expires_at: Math.floor(Date.now() / 1000) + 600,
  }])
  await until(() => engine.status().state === 'online')
  await verifyScrubbed()
  const first = engine.status().host_device_id
  assert.ok(first && !JSON.stringify(engine.status()).includes(managed.code))
  await configure([], false)
  await configure([])
  await until(() => engine.status().state === 'online')
  assert.equal(engine.status().host_device_id, first)
  assert.equal(managed.registered.length, 1)
  assert.deepEqual(managed.failures, [])
})

test('a new code brings the Host back when the relay no longer accepts its saved credentials', async t => {
  const { listen, engine, configure, verifyScrubbed, until } = await fixture(t)
  const managed = realm('managed')
  const lan = await listen(managed, 'lan')
  const online = () => engine.status().state === 'online'
  await configure([], true, [managed.grant()])
  await until(online)
  const first = engine.status().host_device_id

  // Credentials that work are kept, whether or not the Hub offers another code.
  await configure([], true, [managed.grant()])
  assert.ok(online())
  assert.equal(managed.registered.length, 1)

  // The account password was changed while the Host was connected.
  managed.rejection = { status: 401, code: 'AUTH_INVALID' }
  lan.disconnect()
  await until(() => !online())
  await configure([], true, [managed.grant()])
  await until(online)
  assert.equal(managed.registered.length, 2)

  // The computer was switched off while its authorization ended.
  for (const [status, code] of [[401, 'TOKEN_EXPIRED'], [403, 'DEVICE_REVOKED'], [404, 'DEVICE_NOT_FOUND']]) {
    await configure([], false)
    managed.rejection = { status, code }
    await configure([], true, [managed.grant()])
    await until(online)
    await verifyScrubbed()
  }
  assert.equal(managed.registered.length, 5)
  assert.equal(engine.status().host_device_id, first)
  assert.deepEqual(managed.failures, [])
})

test('a relay which cannot answer neither uses up the code nor replaces the credentials', async t => {
  const { listen, engine, configure, verifyScrubbed, until } = await fixture(t)
  const managed = realm('managed')
  await listen(managed, 'lan')
  const online = () => engine.status().state === 'online'
  await configure([], true, [managed.grant()])
  await until(online)
  for (const rejection of [{ status: 503, code: 'INTERNAL_ERROR' }, { status: 404, page: '<h1>404 Not Found</h1>' }]) {
    await configure([], false)
    managed.rejection = rejection
    await configure([], true, [managed.grant()])
    assert.ok(!online())
    assert.equal(managed.registered.length, 1)
  }
  managed.rejection = { status: 401, code: 'AUTH_INVALID' }
  await until(async () => {
    await engine.routes.checkNow()
    return online()
  })
  await verifyScrubbed()
  assert.equal(managed.registered.length, 2)
  assert.deepEqual(managed.failures, [])
})

test('a Host which stays connected for weeks renews its credentials in time', async t => {
  const { listen, engine, configure, until } = await fixture(t)
  const { HostServerApi } = await import('../src/server-api.ts')
  const authenticate = t.mock.method(HostServerApi.prototype, 'authenticate')
  const managed = realm('managed')
  const lan = await listen(managed, 'lan')
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  await configure([], true, [managed.grant()])
  await until(() => engine.status().state === 'online')
  for (const renewals of [1, 2, 3]) {
    t.mock.timers.tick(13 * 86400000)
    // The relay counts a renewal before the Host has saved it. The clock goes on when the Host is done.
    await Promise.all(authenticate.mock.calls.map(call => call.result))
    assert.equal(managed.renewals, renewals)
  }
  assert.equal(managed.accepted.length, 1)
  // More than 30 days after its registration it comes back without another code.
  lan.disconnect()
  await until(() => managed.accepted.length === 2)
  assert.equal(managed.registered.length, 1)
  assert.deepEqual(managed.failures, [])
})

test('a new destination cannot borrow an existing registration on hot reload or cold start', async t => {
  const { configure, engine, listen, until } = await fixture(t)
  const managed = realm('managed')
  const original = await listen(managed, 'lan')
  await configure([managed])
  await until(() => engine.status().state === 'online')
  original.route.name = 'Renamed'
  original.route.priority++
  await configure([])
  assert.equal(managed.accepted.length, 1)
  const extra = await listen(managed, 'public')
  await assert.rejects(configure([]), /Relay identity changed/)
  await until(() => original.clients.size === 0)
  await configure([], false)
  await assert.rejects(configure([]), /Unexpected authorization scope/)
  assert.equal(managed.accepted.includes(extra.route.id), false)
  await configure([], true, [{
    id: randomUUID(), realm_id: managed.id, register_code: managed.code,
    expires_at: Math.floor(Date.now() / 1000) + 600,
  }])
  await until(() => engine.status().state === 'online')
  assert.equal(managed.registered.length, 2)
  assert.equal(managed.registered[0].deviceId, managed.registered[1].deviceId)
  await configure([], false)
  await configure([])
  await until(() => engine.status().state === 'online')
  assert.equal(managed.registered.length, 2)
})

test('real registration, control hello, failover and failback reuse one Host authorization', async t => {
  const { listen, engine, configure, verifyScrubbed, until } = await fixture(t)
  const primary = realm('primary')
  const backup = await listen(primary, 'public')
  const lan = await listen(primary, 'lan')
  const online = listener => engine.status().routes.some(r => r.id === listener.route.id && r.active && r.online)
  await configure([primary])
  await until(() => online(lan))
  await verifyScrubbed()
  const initial = engine.status()
  assert.equal(initial.host_device_id, primary.registered[0].deviceId)
  assert.ok(initial.host_fingerprint)
  assert.equal(primary.registered[0].routeId, lan.route.id)
  assert.deepEqual(primary.accepted, [lan.route.id])

  lan.healthy = false
  await engine.routes.checkNow()
  await engine.routes.checkNow()
  assert.ok(online(lan))
  lan.disconnect()
  await engine.routes.checkNow()
  await until(() => online(backup))
  assert.deepEqual(primary.accepted, [lan.route.id, backup.route.id])
  assert.equal(engine.status().host_device_id, initial.host_device_id)
  assert.equal(engine.status().host_fingerprint, initial.host_fingerprint)
  lan.healthy = true
  await engine.routes.checkNow()
  assert.ok(online(backup))
  await until(async () => {
    await wait(50)
    await engine.routes.checkNow()
    return online(lan)
  })
  assert.deepEqual(primary.accepted, [lan.route.id, backup.route.id, lan.route.id])

  await configure([])
  await verifyScrubbed()
  assert.deepEqual(primary.failures, [])
  assert.equal(primary.registered.length, 1)
  assert.deepEqual(primary.accepted, [lan.route.id, backup.route.id, lan.route.id])
  await configure([], false)
  await until(() => !lan.clients.size && !backup.clients.size)
  assert.equal(engine.status().state, 'disabled')
  await configure([])
  await until(() => online(lan))
  assert.equal(engine.status().host_device_id, initial.host_device_id)
  assert.equal(engine.status().host_fingerprint, initial.host_fingerprint)
  assert.deepEqual(primary.failures, [])
  assert.equal(primary.registered.length, 1)
})

test('independent control realms use separate Host identities and credentials', async t => {
  const { listen, engine, configure, verifyScrubbed, until } = await fixture(t)
  const one = realm('one')
  const two = realm('two')
  await listen(one, 'lan')
  await listen(two, 'public')
  await configure([one, two])
  await until(() => engine.status().routes.filter(r => r.online).length === 2)
  await verifyScrubbed()
  for (const group of [one, two]) {
    assert.deepEqual(group.failures, [])
    assert.equal(group.registered.length, 1)
    assert.equal(group.accepted.length, 1)
  }
  assert.ok(one.registered[0].identityKey !== two.registered[0].identityKey)
  assert.ok(one.registered[0].deviceId !== two.registered[0].deviceId)
  const stores = [...engine.realms.values()].map(({ runtime }) => runtime.acpWorkspaces)
  await Promise.all(stores.map((store, index) => store.upsertWorkspace('antigravity', 'workspace-' + index)))
  await configure([], false)
  await configure([])
  for (const { runtime } of engine.realms.values()) {
    const { workspaces } = await runtime.acpWorkspaces.listWorkspaces('antigravity')
    assert.deepEqual(workspaces.map(w => w.path).sort(), ['workspace-0', 'workspace-1'])
  }
})

test('a pending node grant never blocks the primary or reuses its authorization', { timeout: 30000 }, async t => {
  const { listen, engine, configure, until } = await fixture(t)
  const primary = realm('hub')
  const node = realm('node')
  const secondary = await listen(node, 'lan')
  secondary.route.identity_realm = primary.id
  await listen(primary, 'public')
  await configure([primary])
  await until(() => engine.status().routes.some(r => r.realm_id === primary.id && r.online))
  assert.equal(node.registered.length, 0)
  assert.equal(node.accepted.length, 0)
  await configure([], true, [{ id: randomUUID(), register_code: node.code, realm_id: node.id,
    expires_at: Math.floor(Date.now() / 1000) + 600 }])
  await until(() => engine.status().routes.filter(r => r.online).length === 2)
  assert.equal(node.registered[0].deviceId, primary.registered[0].deviceId)
  assert.equal(primary.accepted.length, 1)
  assert.deepEqual(node.failures, [])
  secondary.route.enabled = false
  await configure([])
  await until(() => secondary.clients.size === 0)
  assert.equal(primary.accepted.length, 1)
})

const phone = name => ({ role: 'client', deviceId: randomUUID(), identityKey: generateKeyPair().publicKey,
  name, platform: 'android', membershipId: 'account:one' })

// The command line the owner copies for one phone in one realm.
async function approval(home, { identityKey }, realm) {
  const entry = (await trustPhone(home, 'list')).split('\n\n').find(text => text.includes(identityKey) && text.includes(' in realm ' + realm.id + ' '))
  return entry && /--trust-phone=(\S+) --request=(\S+)$/.exec(entry).slice(1)
}

function phoneConnector({ until }, group) {
  return async peer => {
    // The relay vouches for every device which has signed in with the password.
    group.peer = peer
    await until(() => group.socket?.readyState === 1)
    const { socket } = group
    const next = once(socket, 'message', { signal: AbortSignal.timeout(3000) })
    const connectionId = randomUUID()
    socket.send(encodeControlFrame(createControlFrame('connect.incoming', { connectionId, clientDeviceId: peer.deviceId,
      clientIdentityKey: peer.identityKey, authorization: 'account', preferredTransports: ['relay'] })))
    const { type, payload } = decodeControlFrame((await next)[0].toString())
    assert.equal(payload.connectionId, connectionId)
    return payload.code ?? type
  }
}

test('the account password alone cannot add a second phone', { timeout: 30000 }, async t => {
  const context = await fixture(t)
  const { listen, dshHome, configure, until } = context
  const group = realm('phones')
  const listener = await listen(group, 'relay')
  const [first, second, stranger] = ['First', 'Second', 'Stranger'].map(phone)
  const connect = phoneConnector(context, group)
  await configure([group])
  assert.equal(await connect(first), 'connect.accepted')
  for (const peer of [second, second, stranger]) assert.equal(await connect(peer), 'PIN_REQUIRED')
  // Pins are only read on demand after a restart. The refusal must not depend on that.
  await configure([], false)
  await until(() => listener.clients.size === 0)
  await configure([])
  assert.equal(await connect(second), 'PIN_REQUIRED')

  const waiting = await trustPhone(dshHome, 'list')
  assert.ok(waiting.includes(second.identityKey) && waiting.includes(stranger.identityKey) && !waiting.includes(first.identityKey))
  assert.ok(waiting.includes('Second (android) in realm phones on ' + listener.route.endpoint + ', '))
  const [, id] = await approval(dshHome, second, group)
  assert.equal(await trustPhone(dshHome, stranger.identityKey, id), undefined)
  assert.equal(await connect(second), 'PIN_REQUIRED')
  // The phone has tried again since the owner looked at the list. The line still works.
  assert.match(await trustPhone(dshHome, second.identityKey, id), /^Approved Second in realm phones on /)
  // The running Host accepts it without a reload, and nobody else.
  assert.equal(await connect(second), 'connect.accepted')
  assert.equal(await connect(stranger), 'PIN_REQUIRED')
  assert.equal(await connect({ ...second, identityKey: stranger.identityKey }), 'connect.rejected')
  assert.equal(await connect(first), 'connect.accepted')
  assert.deepEqual(group.failures, [])
})

for (const shared of [false, true]) {
  test('a phone which waits in two independent realms ' + (shared ? 'behind one address' : 'on two relays') +
    ' is approved for each of them separately', { timeout: 30000 }, async t => {
    const context = await fixture(t)
    const { listen, dshHome, configure } = context
    const groups = [realm('one'), realm('two')]
    if (shared) await listen(groups, 'relay')
    else for (const [i, kind] of ['lan', 'public'].entries()) await listen(groups[i], kind)
    const connects = groups.map(group => phoneConnector(context, group))
    const [first, second] = ['First', 'Second'].map(phone)
    const attempt = async peer => [await connects[0](peer), await connects[1](peer)]
    await configure(groups)
    assert.deepEqual(await attempt(first), ['connect.accepted', 'connect.accepted'])
    assert.deepEqual(await attempt(second), ['PIN_REQUIRED', 'PIN_REQUIRED'])
    const lines = await Promise.all(groups.map(group => approval(dshHome, second, group)))

    // The first realm was tried first, so it is not the newest request.
    assert.match(await trustPhone(dshHome, ...lines[0]), /^Approved Second in realm one on /)
    assert.deepEqual(await Promise.all(groups.map(group => approval(dshHome, second, group))), [undefined, lines[1]])
    assert.deepEqual(await attempt(second), ['connect.accepted', 'PIN_REQUIRED'])
    assert.equal(await trustPhone(dshHome, ...lines[0]), undefined)
    assert.deepEqual(await attempt(second), ['connect.accepted', 'PIN_REQUIRED'])
    assert.match(await trustPhone(dshHome, ...lines[1]), /^Approved Second in realm two on /)
    assert.deepEqual(await attempt(second), ['connect.accepted', 'connect.accepted'])
    for (const group of groups) assert.deepEqual(group.failures, [])
  })
}

test('Noise IK relayed mobile RPC survives restart, independent node failover and forged peers', { timeout: 30000 }, async t => {
  const { listen, engine, configure, until } = await fixture(t)
  const group = realm('wire')
  const node = realm('secondary')
  const secondary = await listen(node, 'lan')
  secondary.route.identity_realm = group.id
  const listener = await listen(group, 'relay')
  const keys = generateKeyPair()
  const clientDeviceId = randomUUID()
  group.peer = { role: 'client', deviceId: clientDeviceId, identityKey: keys.publicKey,
    name: 'Synthetic mobile', platform: 'android', membershipId: randomUUID() }
  node.peer = { ...group.peer }
  const requestId = randomUUID()
  let dispatches = 0
  async function round(reject = false, target = listener, server = group) {
    await until(() => engine.status().routes.some(r => r.id === target.route.id && r.online))
    // Exercise the real secure channel, router, bridge and receipt journal.
    // Only the final Codex process is replaced with a deterministic responder.
    engine.backends.codex.createPeer = (peer, publish) => new CodexPeerBridge({
      call: async (_, input) => {
        dispatches++
        assert.equal(input.params.clientPromptId, undefined)
        return { turn: { id: 'test-turn' } }
      },
      detachPeer: async () => {},
    }, peer, publish)
    const [socket] = target.clients
    const connectionId = randomUUID()
    const { deviceId, identityKey } = group.registered[0]
    const send = async (type, payload) => {
      const next = once(socket, 'message', { signal: AbortSignal.timeout(3000) })
      socket.send(encodeControlFrame(createControlFrame(type, { connectionId, ...payload })))
      return decodeControlFrame((await next)[0].toString())
    }
    const response = await send('connect.incoming', { clientDeviceId, clientIdentityKey: server.peer.identityKey,
      authorization: 'account', preferredTransports: ['relay'] })
    if (reject) {
      assert.equal(response.type, 'connect.rejected')
      assert.equal(engine.status().connected_clients, 0)
      return
    }
    assert.equal(response.type, 'connect.accepted')
    const noise = new NoiseIkSession({ role: 'initiator', localPrivateKey: keys.privateKey, localPublicKey: keys.publicKey,
      remotePublicKey: identityKey, prologue: createNoisePrologue(connectionId, deviceId, clientDeviceId) })
    const handshake = await send('secure.handshake', { step: 1, targetDeviceId: deviceId, data: toBase64Url(noise.writeHandshake()) })
    assert.equal(handshake.payload.step, 2)
    noise.readHandshake(fromBase64Url(handshake.payload.data))
    assert.ok(noise.complete)
    const request = createRpcRequest('harness.transport.describe', {})
    const rpc = await send('relay', { targetDeviceId: deviceId, counter: 0,
      ciphertext: toBase64Url(noise.encrypt(encodeMessage(request))) })
    assert.equal(rpc.type, 'relay')
    const reply = decodeMessage(noise.decrypt(fromBase64Url(rpc.payload.ciphertext)))
    assert.equal(reply.payload.requestId, request.id)
    assert.ok(reply.payload.result.capabilities.includes('workspace.upload.v1'))
    assert.ok(!reply.payload.result.capabilities.includes('harness.terminal.v1'))
    assert.ok(reply.payload.result.capabilities.includes('ofa.harness.read-only.v1'))
    assert.ok(reply.payload.result.capabilities.includes('ofa.prompt.receipts.v1'))
    const status = createRpcRequest('ofa.prompt.status', { requestId })
    const checked = await send('relay', { targetDeviceId: deviceId, counter: 1,
      ciphertext: toBase64Url(noise.encrypt(encodeMessage(status))) })
    const result = decodeMessage(noise.decrypt(fromBase64Url(checked.payload.ciphertext)))
    assert.equal(result.payload.requestId, status.id)
    const replay = dispatches > 0
    assert.deepEqual(result.payload.result, { state: replay ? 'accepted' : 'unknown' })
    const prompt = createRpcRequest('codex.app.call', { method: 'turn/start', params: {
      clientPromptId: requestId, threadId: 'test-thread', input: [{ type: 'text', text: 'queue test' }],
    } })
    const delivery = await send('relay', { targetDeviceId: deviceId, counter: 2,
      ciphertext: toBase64Url(noise.encrypt(encodeMessage(prompt))) })
    const responseFrame = decodeMessage(noise.decrypt(fromBase64Url(delivery.payload.ciphertext)))
    assert.equal(responseFrame.payload.requestId, prompt.id)
    assert.deepEqual(responseFrame.payload.result, replay ? { accepted: true, duplicate: true } : { turn: { id: 'test-turn' } })
    assert.equal(dispatches, 1)
    const differentKey = JSON.stringify([clientDeviceId, generateKeyPair().publicKey])
    assert.deepEqual(await engine.backends.receipts.forPeer(differentKey).status({ requestId }), { state: 'unknown' })
    assert.equal(engine.status().connected_clients, 1)
    noise.destroy()
  }
  await configure([], true, [group, node].map(({ id, code }) => ({ id: randomUUID(), realm_id: id,
    register_code: code, expires_at: Math.floor(Date.now() / 1000) + 600 })))
  await until(() => engine.status().routes.filter(r => r.online).length === 2)
  assert.equal(node.registered[0].deviceId, group.registered[0].deviceId)
  assert.ok(node.registered[0].identityKey === group.registered[0].identityKey)
  const primary = engine.realms.get(group.id).storage
  const paired = engine.realms.get(node.id).storage
  assert.ok(primary.identities === paired.identities && primary.store !== paired.store)
  await round(true, secondary, node)
  assert.ok(!await primary.identities.lookupPeer(clientDeviceId))
  await round()
  listener.healthy = false
  await configure([], false)
  await until(() => listener.clients.size === 0 && secondary.clients.size === 0)
  await configure([])
  node.peer.membershipId = randomUUID()
  await round(true, secondary, node)
  node.peer = { ...group.peer, identityKey: generateKeyPair().publicKey }
  await round(true, secondary, node)
  node.peer = { ...group.peer }
  await round(false, secondary, node)
  listener.healthy = true
  for (const changed of [false, true]) {
    await configure([], false)
    await until(() => listener.clients.size === 0)
    if (changed) group.peer.identityKey = generateKeyPair().publicKey
    await configure([])
    await round(changed)
  }
  assert.equal(group.registered.length, 1)
  assert.equal(node.registered.length, 1)
  assert.deepEqual(node.failures, [])
  assert.deepEqual(group.failures, [])
})
