import { writePrivateFile } from './private-file.js'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fromBase64Url, generateKeyPair } from '@dsh-remote/crypto'
import { z } from 'zod'
import { uuidV7 } from './ids.js'

const identitySchema = z.object({
  schemaVersion: z.literal(1),
  deviceId: z.string().uuid(),
  name: z.string().min(1).max(80),
  publicKey: z.string().min(1),
}).strict()

export const trustedPeerSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1).max(80),
  platform: z.string().min(1).max(40),
  publicKey: z.string().min(1),
  fingerprint: z.string().min(1),
  trustedAt: z.number().int().nonnegative(),
  membershipId: z.string().min(1).optional(),
}).strict()

const peerRequestSchema = trustedPeerSchema.omit({ fingerprint: true, trustedAt: true })
  .extend({ requestedAt: z.number().int().nonnegative(), realm: z.string().min(1), relay: z.string().min(1) })

const trustedPeersSchema = z.object({
  schemaVersion: z.literal(1),
  // Discovery can persist multiple pages; reading must accept every record we write.
  peers: z.array(trustedPeerSchema),
}).strict()

export interface HostIdentity {
  schemaVersion: 1
  deviceId: string
  name: string
  publicKey: string
  privateKey: string
  fingerprint: string
}

export interface TrustedPeer {
  deviceId: string
  name: string
  platform: string
  publicKey: string
  fingerprint: string
  trustedAt: number
  membershipId?: string
}

export type PeerInput = Omit<TrustedPeer, 'fingerprint' | 'trustedAt'>
export type PeerRequest = PeerInput & { id: string, requestedAt: number, realm: string, relay: string }
const MAX_PEER_REQUESTS = 20

export interface IdentityStoreOptions {
  directory: string
  /** The realm this identity is registered in, as its owner knows it. Saved with approval requests. */
  realm?: string
}

export type IdentityErrorCode = 'IDENTITY_INVALID' | 'IDENTITY_LOCKED' | 'STORAGE_CONFLICT'

export class IdentityInvalidError extends Error {
  constructor(
    message: string,
    readonly code: IdentityErrorCode = 'IDENTITY_INVALID',
  ) {
    super(message)
  }
}

/** Host-only store. No migration, reset, client self-healing or pin rotation. */
export class IdentityStore {
  readonly directory: string
  private readonly realm?: string
  private identity?: HostIdentity
  private readonly peers = new Map<string, TrustedPeer>()

  constructor(options: IdentityStoreOptions) {
    this.directory = options.directory
    this.realm = options.realm
  }

  async loadOrCreate(deviceName: string, allowCreate = true): Promise<HostIdentity> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    return withIdentityLock(this.directory, async () => {
      let identity = await this.loadExisting()
      if (!identity) {
        if (!allowCreate) throw new IdentityInvalidError('Expected existing device identity')
        for (const name of ['trusted-peers.json', 'server-credentials.json', 'authorization-generation.json', 'eva-pins']) {
          if (await exists(join(this.directory, name))) throw new IdentityInvalidError('Missing original device identity')
        }
        const keys = generateKeyPair()
        const record = { schemaVersion: 1, deviceId: uuidV7(), name: deviceName, publicKey: keys.publicKey }
        // Never replace an existing file, even if another writer ignores device.lock.
        const create = (file: string, text: string) => writeFile(join(this.directory, file), text + '\n', { flag: 'wx', mode: 0o600 })
        await writePrivateFile(join(this.directory, 'device.key'), keys.privateKey + '\n', undefined, true)
        await create('device.json', JSON.stringify(record))
        await create('trusted-peers.json', JSON.stringify({ schemaVersion: 1, peers: [] }))
        identity = await this.loadExisting()
        if (!identity) throw new IdentityInvalidError('Cannot load new device identity')
      }
      await this.loadPins(this.directory)
      this.identity = identity
      return identity
    })
  }

  /**
   * Read and verify an existing identity without creating files, mutating
   * device metadata, or triggering client self-heal. Returns `undefined` when
   * neither identity file exists yet.
   */
  async loadExisting(): Promise<HostIdentity | undefined> {
    const devicePath = join(this.directory, 'device.json')
    const keyPath = join(this.directory, 'device.key')
    const [hasDevice, hasKey] = await Promise.all([exists(devicePath), exists(keyPath)])
    if (!hasDevice && !hasKey) return undefined
    if (hasDevice !== hasKey) {
      throw new IdentityInvalidError('device identity is incomplete; repair it explicitly before reconnecting')
    }
    await assertPrivateMode(keyPath)
    try {
      const record = identitySchema.parse(JSON.parse(await readFile(devicePath, 'utf8')))
      const privateKey = (await readFile(keyPath, 'utf8')).trim()
      const regenerated = generateKeyPair(fromBase64Url(privateKey))
      if (regenerated.publicKey !== record.publicKey) {
        throw new IdentityInvalidError('device public and private keys do not match')
      }
      return { ...record, privateKey, fingerprint: fingerprint(record.publicKey) }
    } catch (error: unknown) {
      if (error instanceof IdentityInvalidError) throw error
      throw new IdentityInvalidError('Device identity is invalid')
    }
  }

  current(): HostIdentity {
    if (this.identity === undefined) throw new Error('identity store has not been loaded')
    return this.identity
  }

  listTrustedPeers(): TrustedPeer[] {
    return [...this.peers.values()].map(peer => ({ ...peer }))
  }

  trustedPeer(deviceId: string): TrustedPeer | undefined {
    const peer = this.peers.get(deviceId)
    return peer === undefined ? undefined : { ...peer }
  }

  isTrusted(deviceId: string, publicKey: string): boolean {
    return this.peers.get(deviceId)?.publicKey === publicKey
  }

  async loadPins(directory: string) {
    const path = join(directory, 'trusted-peers.json')
    if (!await exists(path)) return
    const parsed = trustedPeersSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    const ids = new Set<string>()
    for (const peer of parsed.peers) {
      if (ids.has(peer.deviceId)) throw new IdentityInvalidError('Duplicate trust record')
      ids.add(peer.deviceId)
      this.addPin(peer)
    }
  }

  private addPin(peer: TrustedPeer) {
    const existing = this.peers.get(peer.deviceId)
    if (peer.fingerprint !== fingerprint(peer.publicKey) || existing && existing.publicKey !== peer.publicKey) {
      throw new IdentityInvalidError('Conflicting peer identity')
    }
    this.peers.set(peer.deviceId, peer)
  }

  async trustPeer(input: PeerInput): Promise<TrustedPeer> {
    const existing = this.peers.get(input.deviceId)
    if (existing && existing.publicKey !== input.publicKey) throw new IdentityInvalidError('Peer key mismatch')
    if (existing) return existing
    const peer = trustedPeerSchema.parse({ ...input, fingerprint: fingerprint(input.publicKey), trustedAt: Date.now() })
    // New pins live separately. The legacy list is immutable even on first connection.
    const pin = this.peerPath('eva-pins', input.deviceId)
    await mkdir(dirname(pin), { recursive: true, mode: 0o700 })
    try {
      await writeFile(pin, JSON.stringify(peer), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'EEXIST') throw error
      const saved = trustedPeerSchema.parse(JSON.parse(await readFile(pin, 'utf8')))
      if (saved.deviceId !== peer.deviceId || saved.publicKey !== peer.publicKey) throw new IdentityInvalidError('Peer key mismatch')
    }
    this.addPin(peer)
    return peer
  }

  private peerPath(folder: 'eva-pins' | 'eva-requests', id?: string) {
    const directory = join(this.directory, folder, this.current().deviceId)
    return id === undefined ? directory : join(directory, createHash('sha256').update(id).digest('hex') + '.json')
  }

  /** Includes pins which no connection has loaded since the last restart. */
  async hasTrustedPeer(): Promise<boolean> {
    return this.peers.size > 0 || (await listJson(this.peerPath('eva-pins'))).length > 0
  }

  /** Remember a refused phone and the relay it used, so its owner can approve the key on this computer. */
  async requestTrust(input: PeerInput, relay: string): Promise<void> {
    const request = peerRequestSchema.parse({ ...input, realm: this.realm, relay, requestedAt: Date.now(),
      name: input.name.slice(0, 80), platform: input.platform.slice(0, 40) })
    await mkdir(this.peerPath('eva-requests'), { recursive: true, mode: 0o700 })
    await writeFile(this.peerPath('eva-requests', input.publicKey), JSON.stringify(request), { mode: 0o600 })
    // Anyone with the password can ask, so only keep the latest requests.
    for (const { publicKey } of (await this.peerRequests()).slice(MAX_PEER_REQUESTS)) {
      await rm(this.peerPath('eva-requests', publicKey), { force: true })
    }
  }

  /**
   * Realms may share a relay address, so a phone's key and that address do not tell its requests apart.
   * The ID does. It stays the same while the phone keeps trying, and changes with the Host identity
   * that would trust the phone or with anything that would be saved about it.
   */
  private requestId({ deviceId, publicKey, membershipId, name, platform }: PeerInput): string {
    const host = this.current()
    return createHash('sha256').update(JSON.stringify([basename(this.directory), host.deviceId, host.publicKey,
      deviceId, publicKey, membershipId ?? null, name, platform])).digest('hex').slice(0, 16)
  }

  /** Refused phones, newest first. */
  async peerRequests(): Promise<PeerRequest[]> {
    const directory = this.peerPath('eva-requests')
    const records = await Promise.all((await listJson(directory)).map(async name => {
      try {
        const request = peerRequestSchema.parse(JSON.parse(await readFile(join(directory, name), 'utf8')))
        return { ...request, id: this.requestId(request) }
      } catch { return undefined } // Removed or rewritten by the running Host.
    }))
    return records.filter(record => record !== undefined).sort((a, b) => b.requestedAt - a.requestedAt)
  }

  /** Trust exactly what this request says. Its key must have been compared with the phone's own screen. */
  async approvePeer({ deviceId, publicKey, membershipId, name, platform }: PeerRequest): Promise<TrustedPeer> {
    const peer = await this.trustPeer({ deviceId, publicKey, membershipId, name, platform })
    await rm(this.peerPath('eva-requests', publicKey), { force: true })
    return peer
  }

  async lookupPeer(deviceId: string) {
    const pin = this.peerPath('eva-pins', deviceId)
    if (await exists(pin)) {
      const saved = trustedPeerSchema.parse(JSON.parse(await readFile(pin, 'utf8')))
      if (saved.deviceId !== deviceId) throw new IdentityInvalidError('Peer identity mismatch')
      this.addPin(saved)
    }
    return this.trustedPeer(deviceId)
  }
}

export function fingerprint(publicKey: string): string {
  const compact = createHash('sha256').update(fromBase64Url(publicKey)).digest('hex').slice(0, 12).toUpperCase()
  return compact.match(/.{1,4}/g)!.join(' ')
}

async function assertPrivateMode(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const mode = (await stat(path)).mode & 0o777
  if ((mode & 0o077) !== 0) {
    throw new IdentityInvalidError(`private key permissions must be 0600, got ${mode.toString(8).padStart(3, '0')}`)
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === 'ENOENT') return false
    throw error
  }
}

async function listJson(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter(name => name.endsWith('.json'))
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === 'ENOENT') return []
    throw error
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

/**
 * Serialize every read-create-verify cycle that touches `directory`.
 */
const LOCK_FILE_NAME = 'device.lock'
const LOCK_TIMEOUT_MS = 15_000
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200

async function withIdentityLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = join(directory, LOCK_FILE_NAME)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let delay = LOCK_RETRY_INITIAL_MS
  for (;;) {
    try {
      await writeFile(lockPath, `${process.pid}
`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      break
    } catch (error: unknown) {
      if (!(await isLockContention(error, lockPath))) throw error
      if (await takeOverLockOfExitedOwner(lockPath)) continue
    }
    if (Date.now() >= deadline) {
      throw new IdentityInvalidError(
        'device identity is locked by another process; stop other Host instances and retry',
        'IDENTITY_LOCKED',
      )
    }
    await new Promise(resolve => setTimeout(resolve, delay))
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }
  try {
    return await operation()
  } finally {
    await rm(lockPath, { force: true })
  }
}

/** Whether an exclusive create failed because the lock already exists. */
async function isLockContention(error: unknown, lockPath: string): Promise<boolean> {
  if (!isNodeError(error)) return false
  if (error.code === 'EEXIST') return true
  // Windows reports a held exclusive create as EPERM; confirm by looking.
  if (error.code !== 'EPERM' || process.platform !== 'win32') return false
  return exists(lockPath)
}

/**
 * Remove a lock whose recorded owner is proven gone, and report whether this
 * call did it. An unreadable or malformed record is not proof of anything and
 * is left alone for its owner or an operator to resolve.
 */
const MAX_LOCK_TAKEOVER_DEPTH = 8

async function takeOverLockOfExitedOwner(
  lockPath: string,
  depth = 0,
  reclaimed?: Set<string>,
): Promise<boolean> {
  if (depth >= MAX_LOCK_TAKEOVER_DEPTH) return false
  const record = await readLockRecord(lockPath)
  if (record === undefined || !ownerExited(record)) return false
  const lockName = basename(lockPath)
  const claimInput = lockName === LOCK_FILE_NAME ? record : `${lockName}\n${record}`
  const claimPath = join(
    dirname(lockPath),
    `${LOCK_FILE_NAME}.takeover-${createHash('sha256').update(claimInput).digest('hex').slice(0, 16)}`,
  )
  if (claimPath === lockPath) return false
  if (!(await acquireTakeoverClaim(claimPath, depth, reclaimed))) return false
  try {
    if (await readLockRecord(lockPath) !== record || !ownerExited(record)) return false
    await rm(lockPath, { force: true })
    reclaimed?.add(lockPath)
    return true
  } finally {
    await rm(claimPath, { force: true }).catch(() => undefined)
  }
}

async function acquireTakeoverClaim(
  claimPath: string,
  depth: number,
  reclaimed?: Set<string>,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(claimPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return true
    } catch (error: unknown) {
      if (!(await isLockContention(error, claimPath))) throw error
      // Another live contender is reclaiming this same record; let it finish.
      if (attempt > 0 || !(await takeOverLockOfExitedOwner(claimPath, depth + 1, reclaimed))) return false
    }
  }
  return false
}

async function readLockRecord(lockPath: string): Promise<string | undefined> {
  try {
    return await readFile(lockPath, 'utf8')
  } catch {
    return undefined
  }
}

/** Whether the owner a `<pid>\n` record names is proven gone. */
function ownerExited(record: string): boolean {
  if (!/^\d+\n$/.test(record)) return false
  const pid = Number(record.trim())
  if (pid === 0 || pid > 2147483647) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error: unknown) {
    return isNodeError(error) && error.code === 'ESRCH'
  }
}
