import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { RouteManager, parseConfig, readConfig, routeBinding } from '../src/route-manager.ts'

function route(id, kind, priority = 10, realm_id = 'alpha') {
  return {
    id, kind, priority, realm_id, name: 'Route ' + id, endpoint: 'https://localhost/' + id,
    force_relay: kind === 'relay', ca_pem: '', enabled: true,
  }
}
const lan = route('local', 'lan', 100)
const vpn = route('vpn', 'zerotier', 50)
const wan = route('public', 'public', 1)
const relay = route('relay', 'relay', 0)
const other = route('elsewhere', 'lan', 1, 'beta')
const config = (routes, provisions = []) => ({ remote_enabled: true, selection: 'auto', routes, provisions })

test('only a direct, consistent link to an enabled primary may identify a paired relay', () => {
  const node = { ...other, identity_realm: lan.realm_id }
  const nodeAlias = { ...route('node-alias', 'public', 10, 'beta'), identity_realm: lan.realm_id }
  assert.equal(parseConfig(config([node, nodeAlias, lan])).routes[0].identity_realm, lan.realm_id)
  assert.notEqual(routeBinding([node]), routeBinding([other]))
  const third = { ...route('third', 'public', 10, 'gamma'), identity_realm: node.realm_id }
  for (const invalid of [
    [node], [node, { ...lan, enabled: false }], [node, { ...lan, identity_realm: node.realm_id }],
    [node, third, lan], [node, { ...nodeAlias, identity_realm: undefined }, lan],
    [lan, { ...node, identity_realm: node.realm_id }], [lan, { ...node, endpoint: lan.endpoint }],
  ]) assert.throws(() => parseConfig(config(invalid)), /Invalid EVA Remote configuration/)
})

async function setup(t, overrides = {}) {
  const folder = await mkdtemp(fileURLToPath(new URL('./.tmp-routes-', import.meta.url)))
  const configPath = join(folder, 'remote-config.json')
  const events = []
  const unavailable = new Set()
  let time = Date.now()
  const manager = new RouteManager({
    configPath, intervalMs: 60000, stableMs: 15000,
    now: () => time,
    probe: async r => !unavailable.has(r.id),
    connect: async (r, group, signal) => {
      assert.ok(group.every(peer => peer.realm_id === r.realm_id))
      events.push('start ' + r.id)
      return {
        online: () => true,
        async stop() {
          assert.ok(signal.aborted)
          events.push('stop ' + r.id)
        },
      }
    },
    ...overrides,
  })
  t.after(async () => {
    await manager.stop()
    await rm(folder, { recursive: true, force: true })
  })
  return {
    manager, unavailable, events, configPath,
    advance: ms => { time += ms },
    load: () => readConfig(configPath),
    save: value => writeFile(configPath, JSON.stringify(value), { mode: 0o600 }),
  }
}

async function eventually(predicate) {
  const deadline = Date.now() + 3000
  while (!predicate() && Date.now() < deadline) await wait(10)
  assert.ok(predicate())
}

test('a failing transport cannot strand other realms or keep backends alive on disable', async t => {
  const events = []
  const { manager } = await setup(t, {
    connect: async r => ({
      online: () => true,
      async stop() {
        if (r.id === lan.id) throw new Error('simulated stop failure')
        await wait(10)
        events.push('other transport closed')
      },
    }),
    retire: async next => { if (!next.remote_enabled) events.push('backends closed') },
  })
  await manager.reload(config([lan, other]))
  await manager.checkNow()
  await assert.rejects(manager.stop(), /transport shutdown failed/)
  assert.deepEqual(events, ['other transport closed', 'backends closed'])
  assert.equal(manager.status().state, 'disabled')
})

test('probes fan out within a realm, and a slow realm does not block another', async t => {
  const seen = []
  let release
  const slow = new Promise(resolve => { release = resolve })
  const { manager, events } = await setup(t, {
    probe: async r => {
      seen.push(r.id)
      return r.id === lan.id ? slow : true
    },
  })
  const faster = route('faster', 'lan', 99)
  await manager.reload(config([wan, lan, relay, other, vpn, faster, { ...route('unused', 'lan', 0), enabled: false }]))
  const cycle = manager.checkNow()
  await eventually(() => events.includes('start elsewhere'))
  assert.deepEqual(seen.sort(), ['elsewhere', 'faster', 'local', 'public', 'relay', 'vpn'])
  assert.deepEqual(events, ['start elsewhere'])
  release(true)
  await cycle
  assert.deepEqual(events, ['start elsewhere', 'start faster'])
  const status = manager.status()
  assert.equal(status.state, 'online')
  assert.deepEqual(status.routes.filter(r => r.active).map(r => r.id).sort(), ['elsewhere', 'faster'])
  for (const r of status.routes) {
    assert.deepEqual(Object.keys(r).sort(), [
      'active', 'id', 'kind', 'last_error', 'name', 'online', 'reachable', 'realm_id', 'rtt_ms', 'state',
    ])
    assert.ok(Number.isInteger(r.rtt_ms))
  }
})

test('three consecutive probe failures switch to zerotier, failback requires stability and idle', async t => {
  let busy = false
  const { manager, events, unavailable, advance } = await setup(t, { busy: () => busy })
  await manager.reload(config([relay, wan, vpn, lan]))
  await manager.checkNow()
  unavailable.add('local')
  await manager.checkNow()
  await manager.checkNow()
  assert.deepEqual(events, ['start local'])
  busy = true
  await manager.checkNow()
  assert.deepEqual(events, ['start local', 'stop local', 'start vpn'])
  const fallback = manager.status()
  assert.equal(fallback.state, 'online')
  assert.equal(fallback.last_error, '')
  assert.equal(fallback.routes.find(r => r.id === 'local').last_error, 'probe_failed')
  unavailable.clear()
  await manager.checkNow()
  advance(14999)
  await manager.checkNow()
  assert.equal(manager.status().active_route_id, 'vpn')
  unavailable.add('local')
  await manager.checkNow()
  unavailable.clear()
  advance(5000)
  await manager.checkNow()
  busy = false
  await manager.checkNow()
  assert.equal(manager.status().active_route_id, 'vpn')
  busy = true
  advance(15000)
  await manager.checkNow()
  assert.equal(manager.status().active_route_id, 'vpn')
  busy = false
  await manager.checkNow()
  assert.deepEqual(events, ['start local', 'stop local', 'start vpn', 'stop vpn', 'start local'])
  assert.equal(manager.status().state, 'online')
})

test('a reachable public fallback keeps all realms online without hiding LAN telemetry', async t => {
  const { manager, unavailable } = await setup(t)
  unavailable.add(lan.id)
  await manager.reload(config([other, lan, wan]))
  await manager.checkNow()
  const { state, last_error, routes } = manager.status()
  assert.equal(state, 'online')
  assert.equal(last_error, '')
  assert.deepEqual(routes.filter(r => r.online).map(r => r.id), [other.id, wan.id])
  assert.deepEqual(routes.find(r => r.id === lan.id), {
    id: lan.id, name: lan.name, kind: lan.kind, realm_id: lan.realm_id, state: 'offline',
    reachable: false, rtt_ms: 0, last_error: 'probe_failed', active: false, online: false,
  })
})

test('a realm without any reachable route degrades the host even when another is online', async t => {
  const { manager, unavailable } = await setup(t)
  unavailable.add(lan.id)
  unavailable.add(wan.id)
  await manager.reload(config([other, lan, wan]))
  await manager.checkNow()
  const { state, last_error, routes } = manager.status()
  assert.equal(state, 'degraded')
  assert.equal(last_error, 'probe_failed')
  assert.deepEqual(routes.filter(r => r.online).map(r => r.id), [other.id])
  assert.deepEqual(routes.filter(r => r.last_error === 'probe_failed').map(r => r.id), [lan.id, wan.id])
})

test('scheduled checks automatically switch on real control failures even with healthy HTTP probes', async t => {
  let failures = 0
  const events = []
  const { manager, advance } = await setup(t, {
    intervalMs: 10,
    connect: async r => {
      events.push('start ' + r.id)
      return {
        online: () => r.id !== lan.id || failures === 0,
        failures: () => failures,
        stop: async () => events.push('stop ' + r.id),
      }
    },
  })
  await manager.reload(config([relay, wan, lan]))
  await eventually(() => manager.status().state === 'online')
  failures = 2
  await wait(60)
  assert.deepEqual(events, ['start local'])
  failures = 3
  await eventually(() => manager.status().active_route_id === 'public')
  failures = 0
  await manager.checkNow()
  advance(30000)
  await eventually(() => manager.status().active_route_id === 'local')
  assert.deepEqual(events, ['start local', 'stop local', 'start public', 'stop public', 'start local'])
})

test('connection setup errors are redacted and back off before trying a healthy alternate', async t => {
  const events = []
  const sensitive = randomUUID()
  const { manager, advance } = await setup(t, {
    connect: async r => {
      events.push(r.id)
      if (r.id === lan.id) throw new Error(sensitive)
      return { online: () => true, stop: async () => {} }
    },
  })
  await manager.reload(config([lan, relay]))
  await manager.checkNow()
  await manager.checkNow()
  assert.deepEqual(events, ['local'])
  assert.equal(manager.status().last_error, 'connection_failed')
  assert.ok(!JSON.stringify(manager.status()).includes(sensitive))
  advance(2000)
  await manager.checkNow()
  advance(4000)
  await manager.checkNow()
  assert.deepEqual(events, ['local', 'local', 'local', 'relay'])
})

test('metadata reload preserves the connection, endpoint changes restart it, disable stops it', async t => {
  const { manager, events, save, load } = await setup(t)
  assert.equal((await load()).remote_enabled, false)
  await save(config([lan]))
  await manager.reload()
  await manager.checkNow()
  await save(config([{ ...lan, name: 'Renamed', priority: 0 }]))
  await manager.reload()
  await manager.checkNow()
  assert.equal(manager.status().active_route_label, 'Renamed')
  assert.deepEqual(events, ['start local'])
  await save(config([{ ...lan, endpoint: 'https://localhost/new' }]))
  await manager.reload()
  await manager.checkNow()
  await save({ remote_enabled: false })
  await manager.reload()
  assert.equal(manager.status().state, 'disabled')
  assert.equal(manager.status().active_route_id, '')
  assert.deepEqual(events, ['start local', 'stop local', 'start local', 'stop local'])
})

test('disable cancels a pending probe even if the transport ignores abort', async t => {
  let signal
  const { manager, events } = await setup(t, {
    probe: async (_r, abort) => {
      signal = abort
      return new Promise(() => {})
    },
  })
  await manager.reload(config([lan]))
  const pending = manager.checkNow()
  await manager.reload(parseConfig({ remote_enabled: false }))
  await pending
  assert.ok(signal.aborted)
  assert.deepEqual(events, [])
})

test('a connector resolving after cancellation is stopped before another starts', async t => {
  const events = []
  let starting
  const started = new Promise(resolve => { starting = resolve })
  const { manager } = await setup(t, {
    connect: async (_r, _group, signal) => {
      if (!events.length) {
        starting()
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      }
      events.push('start')
      return { online: () => true, stop: async () => events.push('stop') }
    },
  })
  await manager.reload(config([lan]))
  const pending = manager.checkNow()
  await started
  await manager.reload(config([lan]))
  await pending
  await manager.checkNow()
  assert.deepEqual(events, ['start', 'stop', 'start'])
})

test('a stalled LAN probe expires after four seconds and a healthy alternate is selected', { timeout: 8000 }, async t => {
  let pending
  const { manager } = await setup(t, {
    probe: async (r, signal) => {
      if (r.id !== lan.id) return true
      pending = signal
      return new Promise(() => {})
    },
  })
  await manager.reload(config([lan, wan]))
  const start = performance.now()
  await manager.checkNow()
  assert.ok(performance.now() - start >= 3000)
  assert.ok(pending.aborted)
  assert.equal(manager.status().active_route_id, 'public')
})

function provision(realm_id, ttl = 600) {
  return { id: randomUUID(), realm_id, expires_at: Math.floor(Date.now() / 1000) + ttl, register_code: randomUUID() }
}

test('simultaneous realm authorizations scrub only consumed and expired codes, preserving Hub metadata', async t => {
  const provisions = [provision('alpha'), provision('beta'), provision('gamma', -1), provision('delta')]
  const authorized = []
  const { manager, save, configPath } = await setup(t, {
    authorize: async (r, _group, code) => {
      assert.ok(provisions.some(p => p.realm_id === r.realm_id && p.register_code === code))
      authorized.push(r.realm_id)
    },
  })
  await save({ ...config([lan, wan, other], provisions), revision: 'unchanged', desired_remote_version: '' })
  await manager.reload()
  await manager.checkNow()
  assert.deepEqual(authorized.sort(), ['alpha', 'beta'])
  const disk = JSON.parse(await readFile(configPath, 'utf8'))
  assert.equal(disk.provisions.length, 1)
  assert.equal(disk.provisions[0].realm_id, 'delta')
  assert.equal(disk.desired_remote_version, '')
  assert.equal(disk.revision, 'unchanged')
  await manager.reload()
  await manager.checkNow()
  assert.equal(authorized.length, 2)
})

test('failed registration keeps the code for retry, and a concurrent Hub revision survives cleanup', async t => {
  const original = provision('alpha')
  const newer = provision('alpha')
  let attempt = 0
  const { manager, save, load, advance } = await setup(t, {
    authorize: async (_r, _group, code) => {
      if (++attempt === 1) throw new Error(code)
      await save(config([lan, wan], [newer]))
    },
  })
  await save(config([lan], [original]))
  await manager.reload()
  await manager.checkNow()
  assert.equal(manager.status().last_error, 'authorization_failed')
  assert.ok(!JSON.stringify(manager.status()).includes(original.register_code))
  assert.equal((await load()).provisions[0].id, original.id)
  advance(3000)
  await manager.checkNow()
  const disk = await load()
  assert.equal(disk.routes.length, 2)
  assert.equal(disk.provisions[0].id, newer.id)
})

test('a fresh provision is usable immediately during backoff from a rejected previous code', async t => {
  const original = provision('alpha')
  const newer = provision('alpha')
  const { manager, save, load, events } = await setup(t, {
    authorize: async (_r, _group, code) => {
      if (code === original.register_code) throw new Error('Rejected')
      assert.ok(code === newer.register_code)
    },
  })
  await save(config([lan], [original]))
  await manager.reload()
  await manager.checkNow()
  assert.equal(manager.status().last_error, 'authorization_failed')
  await save(config([lan], [newer]))
  await manager.reload()
  await manager.checkNow()
  assert.deepEqual(events, ['start local'])
  assert.equal((await load()).provisions.length, 0)
})

test('a new provision wakes a terminally disconnected control channel without waiting for its old retry', async t => {
  const events = []
  let authorized = false
  const { manager, save } = await setup(t, {
    authorize: async () => {
      events.push('authorize')
      authorized = true
    },
    connect: async () => {
      events.push('connect')
      return { online: () => authorized, failures: () => 3, stop: async () => events.push('stop') }
    },
  })
  await save(config([lan]))
  await manager.reload()
  await manager.checkNow()
  await save(config([lan], [provision('alpha')]))
  await manager.reload()
  await manager.checkNow()
  assert.deepEqual(events, ['connect', 'stop', 'authorize', 'connect'])
  assert.equal(manager.status().state, 'online')
})

test('one-time delivery survives an offline poll only for the same enabled destinations', async t => {
  for (const mode of ['same', 'changed', 'disabled', 'expired']) {
    const original = provision('alpha')
    let attempts = 0
    const { manager, save, unavailable, advance } = await setup(t, {
      authorize: async (_r, _group, code) => {
        assert.ok(code === original.register_code)
        attempts++
      },
    })
    unavailable.add(lan.id)
    await save(config([lan], [original]))
    await manager.reload()
    await manager.checkNow()
    if (mode === 'disabled') await manager.reload(parseConfig({ remote_enabled: false }))
    if (mode === 'expired') advance(601000)
    await save(config([mode === 'changed' ? { ...lan, endpoint: wan.endpoint } : lan]))
    await manager.reload()
    unavailable.clear()
    await manager.checkNow()
    assert.equal(attempts, mode === 'same' ? 1 : 0, mode)
  }
})

test('config validation rejects ambiguous routes, credential-bearing URLs and non-CA trust material', () => {
  assert.throws(() => parseConfig(config([wan, wan])), /Invalid EVA Remote/)
  assert.throws(() => parseConfig({ ...config([wan]), selection: 'manual' }), /Invalid EVA Remote/)
  for (const endpoint of ['ws://localhost', 'https://' + randomUUID() + '@example.invalid', 'http://localhost?q=1', 'https://localhost#f']) {
    assert.throws(() => parseConfig(config([{ ...wan, endpoint }])), /Invalid EVA Remote/)
  }
  assert.throws(() => parseConfig(config([{ ...wan, ca_pem: randomUUID() }])), /Invalid EVA Remote/)
})

test('setup permits HTTP only on loopback or explicitly selected private networks', () => {
  const route = (endpoint, allow_http = false) => parseConfig(config([{ ...relay, endpoint, allow_http }]))
  assert.doesNotThrow(() => route('https://relay.example.invalid'))
  assert.doesNotThrow(() => route('http://localhost:8181'))
  assert.doesNotThrow(() => route('http://[::1]:8181'))
  assert.throws(() => route('http://[fd00::1]:8181'))
  assert.doesNotThrow(() => route('http://[fd00::1]:8181', true))
  assert.throws(() => route('http://relay.example.invalid', true))
  assert.throws(() => route('http://203.0.113.1', true))
  assert.throws(() => parseConfig({ ...config([relay]), password: randomUUID() }))
})
