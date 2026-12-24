import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { IdentityStore, IdentityInvalidError } from '../src/identity-store.ts'
import { acquireInstanceLock } from '../src/instance-lock.ts'
import { importPairing } from '../src/import-pairing.ts'
import { NodeGrantPending, resolveRealmStorage } from '../src/realm-storage.ts'
import { trustPhone } from '../src/trust-phone.ts'
import { generateKeyPair } from '../src/vendor/crypto/index.ts'

const route = (port, realm_id = 'one') => ({ realm_id, endpoint: 'https://127.0.0.1:' + port })
const sha256 = input => createHash('sha256').update(input).digest('hex')
const fingerprint = key => sha256(Buffer.from(key, 'base64url')).slice(0, 12).toUpperCase().match(/.{4}/g).join(' ')
const scope = (home, r) => join(home, 'realms', sha256(r.realm_id))
const save = (dir, file, value) => writeFile(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
async function temporaryHome(t) {
  const dir = await mkdtemp(fileURLToPath(new URL('../.tmp-home-', import.meta.url)))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'profile')
}
function peer() {
  const { publicKey } = generateKeyPair()
  return { deviceId: randomUUID(), name: 'Mobile', platform: 'android', publicKey, fingerprint: fingerprint(publicKey), trustedAt: Date.now() }
}
async function legacy(dir) {
  await mkdir(dir, { recursive: true })
  const { privateKey, publicKey } = generateKeyPair()
  const device = { schemaVersion: 1, deviceId: randomUUID(), name: 'Original name', publicKey }
  const phone = peer()
  await save(dir, 'device.json', device)
  await save(dir, 'device.key', privateKey + '\n')
  await save(dir, 'trusted-peers.json', { schemaVersion: 1, peers: [phone] })
  return { device, phone }
}
async function credentials(dir, serverUrl, deviceId) {
  await mkdir(dir, { recursive: true })
  await save(dir, 'server-credentials.json', {
    schemaVersion: 1, serverUrl, deviceId, authorizationMethod: 'account',
    accessToken: randomBytes(32).toString('base64url'), refreshToken: randomBytes(32).toString('base64url'),
    accessTokenExpiresAt: Date.now() + 120000, refreshTokenExpiresAt: Date.now() + 240000,
  })
}

test('only the explicit profile is used, with durable pinning and endpoint-bound credentials', async t => {
  const home = await temporaryHome(t)
  const main = route(9201)
  const alternate = route(9202)
  const { device } = await legacy(join(home, 'ds-harness-remote'))
  const storage = await resolveRealmStorage(home, [main])
  assert.equal(storage.identities.directory, scope(home, main))
  const host = storage.identities.current()
  assert.notEqual(host.deviceId, device.deviceId)
  assert.notEqual(host.publicKey, device.publicKey)
  const added = peer()
  await storage.identities.trustPeer(added)
  await credentials(storage.realm, main.endpoint, host.deviceId)
  const restart = await resolveRealmStorage(home, [main])
  assert.equal(restart.identities.current().fingerprint, host.fingerprint)
  assert.ok(await restart.identities.lookupPeer(added.deviceId))
  await assert.rejects(restart.identities.trustPeer({ ...peer(), deviceId: added.deviceId }), IdentityInvalidError)
  await assert.rejects(resolveRealmStorage(home, [alternate]), IdentityInvalidError)
  await assert.rejects(resolveRealmStorage(home, [main, alternate]), IdentityInvalidError)
  await assert.rejects(resolveRealmStorage(home, [{ ...main, ca_pem: 'changed' }]), IdentityInvalidError)
})

test('a refused phone stays untrusted until its exact request is approved', async t => {
  const home = await temporaryHome(t)
  const open = async () => (await resolveRealmStorage(home, [route(9201)])).identities
  const running = await open()
  assert.equal(await running.hasTrustedPeer(), false)
  await running.trustPeer(peer())
  // A pin from before the restart counts, even while no connection has loaded it.
  const restarted = await open()
  assert.deepEqual(restarted.listTrustedPeers(), [])
  assert.ok(await restarted.hasTrustedPeer())

  const ask = async phone => {
    const { fingerprint: _, trustedAt: __, ...input } = phone
    await running.requestTrust(input, route(9201).endpoint)
    return input
  }
  const phone = await ask({ ...peer(), membershipId: 'account:one' })
  const newest = async () => (await restarted.peerRequests())[0].id
  const id = await newest()
  // Trying again keeps the ID, which the owner may have copied by now. A request that says something else gets another.
  for (const change of [{ name: 'Other' }, { platform: 'ios' }, { membershipId: 'account:two' }, { membershipId: undefined },
    { deviceId: randomUUID() }]) {
    await ask({ ...phone, ...change })
    assert.notEqual(await newest(), id)
    assert.equal(await trustPhone(home, phone.publicKey, id), undefined)
    await ask(phone)
    assert.equal(await newest(), id)
  }
  assert.equal((await running.peerRequests()).length, 1)
  await new Promise(resolve => setTimeout(resolve, 2))
  const other = await ask(peer())
  const otherId = await newest()
  // Neither the key nor the ID is enough on its own, and both have to belong together.
  for (const [key, request] of [[phone.publicKey], [phone.publicKey, ''], [phone.publicKey, id.slice(1)], [phone.publicKey, otherId],
    [other.publicKey, id], ['', id], [phone.deviceId, id], [phone.name, id], [phone.publicKey.slice(0, 20), id]]) {
    assert.equal(await trustPhone(home, key, request), undefined)
  }
  assert.equal(await running.lookupPeer(phone.deviceId), undefined)
  assert.match(await trustPhone(home, phone.publicKey, id), /^Approved Mobile in realm one on https:\/\/127\.0\.0\.1:9201\./)
  assert.equal(await running.lookupPeer(other.deviceId), undefined)
  assert.match(await trustPhone(home, other.publicKey, otherId), /^Approved /)
  // The running store sees a pin which another process has written.
  const { fingerprint: shown, trustedAt, ...saved } = await running.lookupPeer(phone.deviceId)
  assert.deepEqual(saved, phone)
  assert.equal(shown, fingerprint(phone.publicKey))
  assert.deepEqual(await running.peerRequests(), [])

  // Anyone with the password can ask, so old requests make room for new ones.
  const asked = []
  for (let i = 0; i < 22; i++) {
    asked.push((await ask({ ...peer(), name: 'n'.repeat(500), platform: 'p'.repeat(60) })).publicKey)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  const waiting = await running.peerRequests()
  assert.deepEqual(waiting.map(request => request.publicKey), asked.slice(2).reverse())
  assert.deepEqual([waiting[0].name.length, waiting[0].platform.length], [80, 40])
})

test('an approval reaches only the realm it was given for, even if both share one relay address', async t => {
  const { fingerprint: _, trustedAt: __, ...phone } = peer()
  const realms = ['one', 'two']
  for (const order of [[0, 1], [1, 0]]) {
    const home = await temporaryHome(t)
    const stores = []
    for (const realm of realms) {
      const { identities } = await resolveRealmStorage(home, [route(9203, realm)])
      await identities.requestTrust(phone, route(9203).endpoint)
      stores.push(identities)
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    const ids = (await Promise.all(stores.map(store => store.peerRequests()))).map(([request]) => request.id)
    const list = await trustPhone(home, 'list')
    for (const [i, realm] of realms.entries()) {
      assert.ok(list.includes(' in realm ' + realm + ' on ' + route(9203).endpoint + ', '))
      assert.ok(list.includes('--trust-phone=' + phone.publicKey + ' --request=' + ids[i] + '\n'))
    }
    const approved = async () => (await Promise.all(stores.map(store => store.lookupPeer(phone.deviceId)))).map(Boolean)
    const expected = [false, false]
    for (const i of order) {
      assert.ok((await trustPhone(home, phone.publicKey, ids[i])).startsWith('Approved Mobile in realm ' + realms[i] + ' on '))
      expected[i] = true
      assert.deepEqual(await approved(), expected)
      // Running the same line again must not fall back to the other realm.
      assert.equal(await trustPhone(home, phone.publicKey, ids[i]), undefined)
      assert.deepEqual(await approved(), expected)
    }
  }
})

test('a paired node can never adopt or become an unrelated local identity', async t => {
  const home = await temporaryHome(t)
  const primary = await resolveRealmStorage(home, [route(9100)])
  const unrelated = await resolveRealmStorage(home, [route(9101, 'other')])
  const node = { ...route(9102, 'node'), identity_realm: 'one' }
  const pair = (r = node, owner = primary.identities, granted = true) =>
    resolveRealmStorage(home, [r], undefined, granted, owner)
  await assert.rejects(pair(node, primary.identities, false), NodeGrantPending)
  await assert.rejects(pair(node, unrelated.identities), IdentityInvalidError)
  await assert.rejects(pair({ ...node, realm_id: 'other' }), IdentityInvalidError)
  const joined = await pair()
  assert.ok(joined.identities === primary.identities)
  assert.ok(!existsSync(join(joined.realm, 'device.key')) && !existsSync(join(joined.realm, 'device.json')))
  await assert.rejects(pair({ ...node, identity_realm: 'other' }, unrelated.identities), IdentityInvalidError)
  await assert.rejects(resolveRealmStorage(home, [route(9102, 'node')]), IdentityInvalidError)
  assert.ok((await pair(node, primary.identities, false)).identities === primary.identities)
})

test('a partial pair, wrong key, orphan trust list or deleted bound identity fails closed', async t => {
  const home = await temporaryHome(t)
  const r = route(9401)
  const dir = scope(home, r)
  const { device } = await legacy(dir)
  await resolveRealmStorage(home, [r])
  await save(dir, 'device.key', generateKeyPair().privateKey)
  await assert.rejects(resolveRealmStorage(home, [r]), IdentityInvalidError)
  await rm(join(dir, 'device.key'))
  await assert.rejects(resolveRealmStorage(home, [r]), IdentityInvalidError)
  assert.equal(JSON.parse(await readFile(join(dir, 'device.json'), 'utf8')).deviceId, device.deviceId)
  await rm(join(dir, 'device.json'))
  await assert.rejects(resolveRealmStorage(home, [r]), IdentityInvalidError)
  await assert.rejects(new IdentityStore({directory:dir}).loadOrCreate('new'), IdentityInvalidError)
  assert.ok(!existsSync(join(dir, 'device.key')))
  assert.ok(!existsSync(join(dir, 'device.json')))
})

test('same-origin path realms never borrow another realm authorization or duplicate the private key', async t => {
  const home = await temporaryHome(t)
  const one = route(9501, 'path-a')
  const two = { ...route(9501, 'path-b'), endpoint: one.endpoint + '/other' }
  const first = await resolveRealmStorage(home, [one])
  const second = await resolveRealmStorage(home, [two])
  const host = first.identities.current()
  assert.notEqual(second.identities.current().deviceId, host.deviceId)
  await credentials(first.identities.directory, one.endpoint, host.deviceId)
  assert.ok(await first.store.load(one.endpoint, host.deviceId))
  assert.ok(!await second.store.load(one.endpoint, host.deviceId))
  assert.notEqual(second.identities.current().publicKey, host.publicKey)
  const restart = await resolveRealmStorage(home, [two])
  assert.ok(!await restart.store.load(one.endpoint, host.deviceId))
})

async function legacyPairing(t) {
  const base = await temporaryHome(t)
  const original = join(base, 'old')
  const home = join(base, 'remote-host')
  const config = join(base, 'remote-config.json')
  const r = { ...route(9323), id: 'local', name: 'Local', kind: 'relay', priority: 1 }
  const origin = sha256(new URL(r.endpoint).origin).slice(0, 24)
  const src = join(original, 'ds-harness-remote', 'servers', origin, 'host')
  const binding = join(original, 'eva-remote-host', sha256(r.realm_id))
  const { device, phone } = await legacy(src)
  phone.membershipId = 'account:local'
  const tablet = { ...peer(), membershipId: phone.membershipId }
  await save(src, 'trusted-peers.json', { schemaVersion: 1, peers: [phone] })
  const pins = join(binding, 'eva-pins', device.deviceId)
  await mkdir(pins, { recursive: true })
  await save(pins, sha256(tablet.deviceId) + '.json', tablet)
  await credentials(src, r.endpoint, device.deviceId)
  const record = { identity: origin, credentials: origin, url: r.endpoint, deviceId: device.deviceId }
  await save(binding, 'binding.json', record)
  const configure = routes => save(base, 'remote-config.json', { remote_enabled: true, routes })
  await configure([r])
  const migrate = () => importPairing(original, home, r.realm_id, config)
  return { migrate, configure, r, original, src, home, base, device, phone, tablet, record, pins, binding }
}

test('explicit migration verifies both pin layouts, preserves the source and never imports authorization', async t => {
  const { migrate, r, src, home, device, phone, tablet } = await legacyPairing(t)
  const before = sha256(await readFile(join(src, 'server-credentials.json')))
  assert.equal(await migrate(), 2)
  assert.equal(sha256(await readFile(join(src, 'server-credentials.json'))), before)
  assert.equal(existsSync(join(scope(home, r), 'server-credentials.json')), false)
  await assert.rejects(migrate())
  const wrong = { ...r, endpoint: route(9324).endpoint }
  await assert.rejects(resolveRealmStorage(home, [wrong], undefined, true), IdentityInvalidError)
  const result = await resolveRealmStorage(home, [r], undefined, true)
  assert.equal(result.identities.current().deviceId, device.deviceId)
  assert.ok(result.identities.current().publicKey === device.publicKey)
  for (const p of [phone, tablet]) {
    const saved = await result.identities.lookupPeer(p.deviceId)
    assert.ok(saved.publicKey === p.publicKey && saved.membershipId === p.membershipId)
  }
  assert.equal(await result.store.load(r.endpoint, device.deviceId), undefined)
  // Stand in for a successful fresh enrollment. After that, regular binding
  // rules apply, including explicit reapproval for a changed endpoint.
  await result.store.save({ deviceId: device.deviceId, serverUrl: r.endpoint, authorizationMethod: 'account',
    accessToken: randomBytes(24).toString('base64url'), refreshToken: randomBytes(24).toString('base64url'),
    accessTokenExpiresAt: Date.now() + 5000, refreshTokenExpiresAt: Date.now() + 10000 })
  await resolveRealmStorage(home, [r])
  await assert.rejects(resolveRealmStorage(home, [wrong]), IdentityInvalidError)
  const next = await resolveRealmStorage(home, [wrong], undefined, true)
  assert.equal(await next.store.load(wrong.endpoint, device.deviceId), undefined)
})

test('migration refuses conflicting realms, endpoints, active service, credentials, keys and altered pins', async t => {
  const { migrate, configure, r, original, src, home, base, device, tablet, record, pins } = await legacyPairing(t)
  const lock = await acquireInstanceLock(join(base, 'remote-host.lock'))
  try { await assert.rejects(migrate(), { code: 'ELOCKED' }) } finally { await lock.release() }
  await configure([{ ...r, realm_id: 'other' }])
  await assert.rejects(migrate())
  await configure([{ ...r, endpoint: route(9324).endpoint }])
  await assert.rejects(migrate())
  await configure([r, { ...r, id: 'second', endpoint: route(9324).endpoint }])
  await assert.rejects(migrate())
  await configure([r])
  const duplicate = join(original, 'eva-remote-host', sha256('other'))
  await mkdir(duplicate)
  await save(duplicate, 'binding.json', record)
  await assert.rejects(migrate())
  await rm(duplicate, { recursive: true })
  await credentials(src, r.endpoint, randomUUID())
  await assert.rejects(migrate())
  await credentials(src, r.endpoint, device.deviceId)
  await save(src, 'device.json', { ...device, publicKey: tablet.publicKey })
  await assert.rejects(migrate())
  await save(src, 'device.json', device)
  await save(pins, sha256(tablet.deviceId) + '.json', { ...tablet, fingerprint: 'wrong' })
  await assert.rejects(migrate())
  assert.equal(existsSync(scope(home, r)), false)
})
