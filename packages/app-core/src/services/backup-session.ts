import { RemoteApiError } from '../lib/errors'
import type { DeviceIdentity, RemoteDevice, ServerConfig } from '../types'
import { RemoteServerApi, type AuthorizedPeerDevice } from './api'
import { backupRouteFor, currentBackup, serverRouteFor } from './server-route'
import { ServerSessionManager, type AuthenticatedServer } from './server-session-manager'
import { clearBackupCredentials, loadBackupCredentials, loadTrustedHosts, saveBackupCredentials } from './storage'

const BACKUP_REQUEST_TIMEOUT_MS = 1_700
const BACKUP_ENROLLMENT_TIMEOUT_MS = 6_000
let generation = 0
let writes = Promise.resolve()
let enrollment: number | undefined

function enqueueWrite(operation: () => Promise<void>): Promise<void> {
  const pending = writes.then(operation)
  writes = pending.catch(() => undefined)
  return pending
}

function backupApi(baseUrl: string, accessToken?: string, timeout = BACKUP_REQUEST_TIMEOUT_MS): RemoteServerApi {
  return new RemoteServerApi(baseUrl, accessToken, undefined, timeout, undefined, 'backup')
}

function newSession() {
  const current = generation
  return new ServerSessionManager({
    load: (url, deviceId) => loadBackupCredentials(url, deviceId),
    save: credentials => enqueueWrite(async () => {
      if (current === generation) await saveBackupCredentials(credentials)
    }),
  }, (url, token) => {
    if (current !== generation || !url || !backupRouteFor(url)) throw new Error('Invalid backup server origin.')
    return backupApi(url, token)
  })
}

let session = newSession()

export function backupEnabled(config: ServerConfig | undefined): config is ServerConfig & { account: string } {
  return Boolean(config?.account && serverRouteFor(config.baseUrl)?.settings.backupUrl)
}

export async function hasBackupEnrollment(config: ServerConfig | undefined, identity: DeviceIdentity, baseUrl = currentBackup()): Promise<boolean> {
  if (!backupEnabled(config) || !backupRouteFor(baseUrl)) return false
  const credentials = await loadBackupCredentials(baseUrl, identity.deviceId)
  return credentials?.account === config.account && credentials.refreshTokenExpiresAt > Date.now()
}

/** Enroll the same phone key with the independent backup server. Never rotate the primary identity. */
export async function enrollBackup(config: ServerConfig & { account: string }, identity: DeviceIdentity, password: string, baseUrl = currentBackup()): Promise<void> {
  if (!backupEnabled(config) || !backupRouteFor(baseUrl)) throw new Error('The backup server requires a signed-in primary account.')
  const current = ++generation
  session = newSession()
  enrollment = current
  try {
    const api = backupApi(baseUrl, undefined, BACKUP_ENROLLMENT_TIMEOUT_MS)
    const login = await api.loginAccount(config.account, password)
    if (login.account !== config.account || current !== generation) {
      throw new RemoteApiError('ACCOUNT_AUTH_REQUIRED', 'The backup account does not match this primary account.')
    }
    const tokens = await api.registerDevice(identity, login.token)
    await enqueueWrite(async () => {
      if (current !== generation) throw new RemoteApiError('ACCOUNT_AUTH_REQUIRED', 'The primary account changed during enrollment.')
      await saveBackupCredentials({ ...tokens, account: config.account, serverUrl: baseUrl,
        deviceId: identity.deviceId, authorizationMethod: 'account' })
    })
  } finally {
    if (enrollment === current) enrollment = undefined
  }
}

export async function resetBackupSession(retain: readonly string[] = []): Promise<void> {
  ++generation
  enrollment = undefined
  session = newSession()
  await enqueueWrite(() => clearBackupCredentials(retain))
}

export async function authenticateBackup(config: ServerConfig, identity: DeviceIdentity, baseUrl = currentBackup()): Promise<AuthenticatedServer | undefined> {
  const current = generation
  if (enrollment !== undefined || !await hasBackupEnrollment(config, identity, baseUrl)
    || current !== generation || enrollment !== undefined) return undefined
  const authenticated = await session.authenticate(baseUrl, identity)
  return current === generation && authenticated.credentials.account === config.account ? authenticated : undefined
}

/** Backup membership never establishes trust. It must match the existing primary pin. */
export function matchesPinnedHost(host: RemoteDevice, descriptor: AuthorizedPeerDevice): boolean {
  return host.trusted && host.identityKey.length > 0 && descriptor.role === 'host'
    && descriptor.deviceId === host.deviceId && descriptor.identityKey === host.identityKey
}

export async function findBackupHost(config: ServerConfig, identity: DeviceIdentity, host: RemoteDevice, baseUrl = currentBackup()): Promise<AuthenticatedServer | undefined> {
  if (!host.trusted || !host.identityKey) return undefined
  const trusted = await loadTrustedHosts()
  if (!trusted.some(peer => peer.deviceId === host.deviceId && peer.identityKey === host.identityKey)) return undefined
  const backup = await authenticateBackup(config, identity, baseUrl)
  if (backup === undefined) return undefined
  const descriptor = await backup.api.deviceFor(host.deviceId)
  return matchesPinnedHost(host, descriptor) && descriptor.online === true ? backup : undefined
}
