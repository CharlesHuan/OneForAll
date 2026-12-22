import { replaceFile, writePrivateFile } from './private-file.js'
import { chmod, link, lstat, mkdir, open as openPrivateFile, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { uuidV7 } from './ids.js'
import { CREDENTIALS_LOCK_DIRECTORY_MESSAGE, CREDENTIALS_LOCK_UNSUPPORTED_MESSAGE } from './safe-error.js'

const credentialSchema = z.object({
  schemaVersion: z.literal(1),
  serverUrl: z.string().url(),
  routeBinding: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  deviceId: z.string().min(1),
  authorizationMethod: z.enum(['account', 'host_registration_code']),
  account: z.string().min(1).max(254).optional(),
  accessToken: z.string().min(16),
  accessTokenExpiresAt: z.number().int().positive(),
  refreshToken: z.string().min(16),
  refreshTokenExpiresAt: z.number().int().positive(),
}).strict()

export interface ServerCredentials extends z.infer<typeof credentialSchema> {}

// Distinguish two different saves even when their token responses are identical.
const revisions = new WeakMap<ServerCredentials, string | undefined>()
export function sameCredentialSnapshot(a: ServerCredentials | undefined, b: ServerCredentials): boolean {
  return a !== undefined && revisions.has(a) && revisions.has(b) && a.deviceId === b.deviceId && a.serverUrl === b.serverUrl
    && a.refreshToken === b.refreshToken && a.accessToken === b.accessToken
    && revisions.get(a) === revisions.get(b)
}

export class AuthorizationChangedError extends Error {
  readonly code = 'CONNECTION_CLOSED'
  constructor() { super('Authorization changed during the request.') }
}

export type CredentialLookupFailure = 'credentials_missing' | 'server_url_mismatch' | 'device_id_mismatch'

export class ServerCredentialStore {
  private readonly path: string
  private readonly generationPath: string
  constructor(directory: string, private readonly binding?: string, private readonly singleOrigin = true,
    private readonly identityDirectory = directory) {
    this.path = join(directory, 'server-credentials.json')
    this.generationPath = join(directory, 'authorization-generation.json')
  }

  /** Each process owns one queue record. A dead process cannot hold the queue. */
  async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    return withQueueLock(`${this.path}.refresh-lock`, operation)
  }

  async load(serverUrl: string, deviceId: string, onMissing?: (reason: CredentialLookupFailure) => void): Promise<ServerCredentials | undefined> {
    const generation = await this.authorizationGeneration()
    let parsed: ServerCredentials
    try {
      const raw = await readPrivateJson(this.path)
      if (raw === undefined) {
        onMissing?.('credentials_missing')
        return undefined
      }
      parsed = credentialSchema.parse(raw)
    } catch (error) {
      if (error instanceof ServerCredentialsInvalidError) throw error
      throw new ServerCredentialsInvalidError(`server credentials are invalid: ${safeMessage(error)}`)
    }
    const trusted = parsed.routeBinding === undefined ? this.singleOrigin : this.binding === parsed.routeBinding
    if (parsed.deviceId !== deviceId) {
      onMissing?.('device_id_mismatch')
      return undefined
    }
    if (!trusted || parsed.serverUrl !== serverUrl) {
      onMissing?.('server_url_mismatch')
      return undefined
    }
    revisions.set(parsed, generation)
    return parsed
  }

  async save(credentials: Omit<ServerCredentials, 'schemaVersion'>): Promise<ServerCredentials> {
    const record = credentialSchema.parse({ schemaVersion: 1, ...credentials, routeBinding: this.binding })
    const revision = await this.advanceGeneration()
    revisions.set(record, revision)
    await writePrivateFile(this.path, `${JSON.stringify(record, null, 2)}\n`)
    return record
  }

  private async advanceGeneration(revision = uuidV7()): Promise<string> {
    await atomicWritePrivate(this.generationPath, JSON.stringify(revision))
    return revision
  }

  async authorizationGeneration(): Promise<string | undefined> {
    const value = await readPrivateJson(this.generationPath)
    return z.string().optional().parse(value)
  }

  async requireGeneration(expected: string | undefined): Promise<void> {
    if (await this.authorizationGeneration() !== expected) throw new AuthorizationChangedError()
  }

  async requireIdentity(deviceId: string): Promise<void> {
    const path = join(this.identityDirectory, 'device.json')
    // Only enroll a device while its original public identity is still present.
    const identity = z.object({ deviceId: z.string() }).parse(JSON.parse(await readFile(path, 'utf8')))
    if (identity.deviceId !== deviceId) throw new AuthorizationChangedError()
  }

  async clearWhileLocked(revision?: string): Promise<void> {
    // An outstanding enrollment in another process must observe logout even
    // when there was no credential file to remove.
    await this.advanceGeneration(revision)
    await rm(this.path, { force: true })
  }
}

async function withQueueLock<T>(lock: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 15_000
  await ensureQueueMarker(lock, deadline)
  const id = `${process.pid}-${uuidV7()}`
  const holder = `${lock}.holder-${id}`
  // Publish intent first. A later contender must see this record before it chooses a ticket.
  await publishExclusive(holder, `${id} choosing\n`)
  try {
    const ticket = 1 + (await participants(lock)).reduce((max, entry) => Math.max(max, entry.ticket ?? 0), 0)
    if (!Number.isSafeInteger(ticket)) throw new ServerCredentialsBusyError()
    await atomicWritePrivate(holder, `${id} ${ticket}\n`)
    for (;;) {
      const entries = await participants(lock)
      const preceding = entries.some(entry => entry.id !== id && (entry.ticket === undefined
        || entry.ticket < ticket || (entry.ticket === ticket && entry.id < id)))
      if (!preceding) break
      if (Date.now() >= deadline) throw new ServerCredentialsBusyError()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return await operation()
  } finally {
    await rm(holder, { force: true })
  }
}

export class ServerCredentialsInvalidError extends Error {
  readonly code = 'SERVER_CREDENTIALS_INVALID'
}

export class ServerCredentialsBusyError extends Error {
  readonly code = 'SERVER_CREDENTIALS_BUSY'
  constructor() {
    super('Credential refresh is busy. Stop other instances. Remove a legacy refresh lock only after every instance stops.')
  }
}

export class ServerCredentialsLockUnsupportedError extends Error {
  readonly code = 'SERVER_CREDENTIALS_LOCK_UNSUPPORTED'
  constructor() {
    super(CREDENTIALS_LOCK_UNSUPPORTED_MESSAGE)
  }
}

export class ServerCredentialsLockDirectoryError extends Error {
  readonly code = 'SERVER_CREDENTIALS_LOCK_DIRECTORY'
  constructor() { super(CREDENTIALS_LOCK_DIRECTORY_MESSAGE) }
}

export const SERVER_CREDENTIALS_QUEUE_MARKER = 'DSH_REFRESH_LOCK_V2\n'

async function ensureQueueMarker(lock: string, deadline: number): Promise<void> {
  // Old versions use this path as their lock. Keep them outside the new queue.
  for (;;) {
    try {
      await publishExclusive(lock, SERVER_CREDENTIALS_QUEUE_MARKER)
      return
    } catch (error) {
      if (error instanceof ServerCredentialsLockUnsupportedError) {
        // On Windows a hard link to an occupied directory can fail with EPERM.
        await assertLockIsNotDirectory(lock)
        throw error
      }
      if (!(await isLockContention(error, lock))) throw error
      if (await readQueueMarker(lock) === SERVER_CREDENTIALS_QUEUE_MARKER) return
      if (Date.now() >= deadline) throw new ServerCredentialsBusyError()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

interface QueueParticipant { id: string; ticket?: number }

async function participants(lock: string): Promise<QueueParticipant[]> {
  const prefix = `${basename(lock)}.holder-`
  const entries = await readdir(dirname(lock))
  const result: QueueParticipant[] = []
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    if (name.endsWith('.tmp')) continue
    const id = name.slice(prefix.length)
    if (!/^\d+-[0-9a-f-]{36}$/.test(id)) throw new ServerCredentialsBusyError()
    const path = join(dirname(lock), name)
    const record = await readLockRecord(path)
    if (record === undefined) continue
    const match = new RegExp(`^${id} (choosing|[1-9]\\d*)\\n$`).exec(record)
    if (match === null) throw new ServerCredentialsBusyError()
    const pid = Number(id.slice(0, id.indexOf('-')))
    // A unique path cannot become a new owner's record. Dead records can leave the queue.
    if (await ownerExited(pid)) {
      await rm(path, { force: true })
      continue
    }
    const ticket = match[1] === 'choosing' ? undefined : Number(match[1])
    if (ticket !== undefined && !Number.isSafeInteger(ticket)) throw new ServerCredentialsBusyError()
    result.push({ id, ...(ticket === undefined ? {} : { ticket }) })
  }
  return result
}

const HARD_LINK_UNSUPPORTED_CODES = new Set(['EXDEV', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'])
const HARD_LINK_PERMISSION_CODES = new Set(['EPERM', 'EACCES'])

async function publishExclusive(path: string, record: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${uuidV7()}.tmp`
  await writeFile(temporary, record, { mode: 0o600, flag: 'wx' })
  try {
    try { await link(temporary, path) } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = String(error.code)
        if (HARD_LINK_UNSUPPORTED_CODES.has(code)) {
          throw new ServerCredentialsLockUnsupportedError()
        }
        if (HARD_LINK_PERMISSION_CODES.has(code)) {
          // On Windows, link() onto an already-existing queue marker or directory
          // can reject with EPERM/EACCES instead of EEXIST. Treat only a missing
          // target as lack of hard-link support so existing markers enter normal
          // contention handling instead of permanently halting Host reconnects.
          const metadata = await lstat(path).catch(reason => {
            if (reason instanceof Error && 'code' in reason && reason.code === 'ENOENT') return undefined
            throw reason
          })
          if (metadata?.isDirectory()) throw new ServerCredentialsLockDirectoryError()
          if (metadata === undefined) throw new ServerCredentialsLockUnsupportedError()
        }
      }
      throw error
    }
  } finally { await rm(temporary, { force: true }) }
}

async function isLockContention(error: unknown, path: string): Promise<boolean> {
  if (!(error instanceof Error) || !('code' in error)) return false
  if (error.code === 'EEXIST') return true
  if (error.code !== 'EPERM' && error.code !== 'EACCES') return false
  return exists(path)
}

async function readLockRecord(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function readQueueMarker(lock: string): Promise<string | undefined> {
  await assertLockIsNotDirectory(lock)
  try { return await readLockRecord(lock) } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EISDIR') throw new ServerCredentialsLockDirectoryError()
    throw error
  }
}

async function assertLockIsNotDirectory(lock: string): Promise<void> {
  const metadata = await lstat(lock).catch(error => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (metadata?.isDirectory()) throw new ServerCredentialsLockDirectoryError()
}

async function ownerExited(pid: number): Promise<boolean> {
  if (pid < 1 || pid > 2147483647 || pid === process.pid) return false
  try { process.kill(pid, 0); return false } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
}

export async function atomicWritePrivate(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${uuidV7()}.tmp`
  await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try {
    await chmod(temporary, 0o600)
    await replaceFile(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function safeMessage(error: unknown): string { return error instanceof Error ? error.message : 'invalid credential data' }

export async function readPrivateJson(path: string): Promise<unknown | undefined> {
  const file = await openPrivateFile(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file) return undefined
  try {
    if (process.platform !== 'win32' && ((await file.stat()).mode & 0o077) !== 0) {
      throw new ServerCredentialsInvalidError('server credentials permissions must be 0600')
    }
    return JSON.parse(await file.readFile('utf8')) as unknown
  } finally {
    await file.close()
  }
}
