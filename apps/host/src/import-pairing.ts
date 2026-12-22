import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { assertPhysicalPath } from './host-policy.js'
import { IdentityInvalidError, IdentityStore, fingerprint, trustedPeerSchema } from './identity-store.js'
import { acquireInstanceLock } from './instance-lock.js'
import { writePrivateFile } from './private-file.js'
import { readConfig, routeBinding } from './route-manager.js'
import { readPrivateJson } from './server-credentials.js'

const scope = z.union([z.literal('family'), z.string().regex(/^[0-9a-f]{24}$/)])
const legacyBinding = z.object({
  identity: scope, credentials: z.union([scope, z.literal('realm')]),
  url: z.string().url(), deviceId: z.string().uuid(),
}).strict()
const hash = (input: string) => createHash('sha256').update(input).digest('hex')
function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new IdentityInvalidError('Pairing cannot be safely attributed to this relay')
}
async function exists(path: string) {
  try { await lstat(path); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function checkSource(path: string) {
  await assertPhysicalPath(path, false)
  const info = await lstat(path)
  requireMatch(info.size <= 4 * 1024 * 1024 && (process.platform === 'win32' ||
    (info.uid === process.getuid?.() && (info.mode & 0o077) === 0)))
}

async function record(path: string) {
  await checkSource(path)
  return readPrivateJson(path)
}

async function readOriginal(oldHome: string, realm: string, endpoint: string) {
  const bindings = join(oldHome, 'eva-remote-host')
  const original = join(bindings, hash(realm))
  const binding = legacyBinding.parse(await record(join(original, 'binding.json')))
  const origin = hash(new URL(endpoint).origin).slice(0, 24)
  requireMatch(binding.url === endpoint && (binding.identity === origin || binding.identity === 'family') &&
    (binding.credentials === binding.identity || binding.credentials === 'realm'))
  // Old versions could share a signing identity across independently managed
  // relays. A single profile cannot prove which relay owns those peers.
  for (const entry of await readdir(bindings)) {
    if (entry === hash(realm) || !/^[a-f0-9]{64}$/.test(entry)) continue
    const other = legacyBinding.parse(await record(join(bindings, entry, 'binding.json')))
    requireMatch(other.identity !== binding.identity && other.deviceId !== binding.deviceId &&
      other.credentials !== binding.identity)
  }
  const directory = binding.identity === 'family' ? join(oldHome, 'dsh-remote-family-lan') :
    join(oldHome, 'ds-harness-remote', 'servers', origin, 'host')
  // Read only the binding fields. The authorization itself must be renewed
  // via a scoped Hub grant or the normal interactive setup.
  const credentials = binding.credentials === 'realm' ? original : directory
  z.object({ schemaVersion: z.literal(1), serverUrl: z.literal(endpoint), deviceId: z.literal(binding.deviceId) })
    .parse(await record(join(credentials, 'server-credentials.json')))
  for (const name of ['device.key', 'device.json']) await checkSource(join(directory, name))
  const store = new IdentityStore({ directory })
  const identity = await store.loadExisting()
  requireMatch(identity && identity.deviceId === binding.deviceId)
  const privateBytes = Buffer.from(identity.privateKey, 'base64url')
  requireMatch(privateBytes.byteLength === 32 && privateBytes.toString('base64url') === identity.privateKey)
  const list = join(directory, 'trusted-peers.json')
  if (await exists(list)) {
    await checkSource(list)
    await store.loadPins(directory)
  }
  const peers = new Map(store.listTrustedPeers().map(peer => [peer.deviceId, peer]))
  for (const root of [directory, original]) {
    const pins = join(root, 'eva-pins', identity.deviceId)
    if (!await exists(pins)) continue
    await assertPhysicalPath(pins, true)
    for (const name of await readdir(pins)) {
      requireMatch(/^[0-9a-f]{64}\.json$/.test(name))
      const peer = trustedPeerSchema.parse(await record(join(pins, name)))
      const prior = peers.get(peer.deviceId)
      requireMatch(name === hash(peer.deviceId) + '.json' && (!prior ||
        (prior.publicKey === peer.publicKey && prior.membershipId === peer.membershipId)))
      peers.set(peer.deviceId, peer)
    }
  }
  for (const peer of peers.values()) {
    const key = Buffer.from(peer.publicKey, 'base64url')
    requireMatch(z.string().uuid().safeParse(peer.deviceId).success && peer.deviceId !== identity.deviceId &&
      peer.membershipId?.trim() && key.byteLength === 32 && key.some(value => value !== 0) &&
      key.toString('base64url') === peer.publicKey && peer.publicKey !== identity.publicKey &&
      peer.fingerprint === fingerprint(peer.publicKey))
  }
  return { identity, peers: [...peers.values()] }
}

// Local CLI only. No discovery, network access or replacement of a live realm.
export async function importPairing(oldHome: string, home: string, realm: string, configPath: string) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  await assertPhysicalPath(home, true)
  const primary = await acquireInstanceLock(join(home, 'remote-host.lock'))
  let managed: Awaited<ReturnType<typeof acquireInstanceLock>> | undefined
  let staging: string | undefined
  try {
    await assertPhysicalPath(configPath, false)
    if (resolve(home).toLowerCase() === join(dirname(configPath), 'remote-host').toLowerCase()) {
      managed = await acquireInstanceLock(join(dirname(configPath), 'remote-host.lock'))
    }
    const config = await readConfig(configPath)
    const routes = config.routes.filter(r => r.realm_id === realm && r.enabled)
    // An old URL alone cannot establish continuity for a changed CA, a
    // multi-origin realm, or a plaintext network endpoint.
    requireMatch(routes.length === 1 && !routes[0].ca_pem && !routes[0].identity_realm)
    const url = new URL(routes[0].endpoint)
    requireMatch(url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    const parent = join(home, 'realms')
    const target = join(parent, hash(realm))
    requireMatch(!await exists(target))
    const { identity, peers } = await readOriginal(resolve(oldHome), realm, routes[0].endpoint)
    await mkdir(parent, { recursive: true, mode: 0o700 })
    await assertPhysicalPath(parent, true)
    staging = await mkdtemp(join(parent, '.import-'))
    const { schemaVersion, deviceId, name, publicKey } = identity
    const write = (name: string, value: string) => writePrivateFile(join(staging!, name), value + '\n', undefined, true)
    await write('device.key', identity.privateKey)
    await write('device.json', JSON.stringify({ schemaVersion, deviceId, name, publicKey }))
    await write('trusted-peers.json', JSON.stringify({ schemaVersion: 1, peers }))
    await write('pending-pairing.json', JSON.stringify({ binding: routeBinding(routes), deviceId }))
    requireMatch(!await exists(target))
    await rename(staging, target)
    staging = undefined
    return peers.length
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true })
    } finally {
      try { await managed?.release() } finally { await primary.release() }
    }
  }
}
