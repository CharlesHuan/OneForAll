import { anySignal } from './abort-signal.js'
import { platform } from 'node:os'
import { fromBase64Url, toBase64Url } from '@dsh-remote/crypto'
import { deviceTokenPairSchema, parseRtcIceServer, type DeviceTokenPair as TokenPair } from '@dsh-remote/protocol'
import type { RtcIceServer } from '@dsh-remote/webrtc'
import type { HostIdentity } from './identity-store.js'
import {
  AuthorizationChangedError, sameCredentialSnapshot, ServerCredentialsBusyError, ServerCredentialsLockDirectoryError,
  ServerCredentialsLockUnsupportedError, type CredentialLookupFailure, type ServerCredentialStore, type ServerCredentials,
} from './server-credentials.js'
import { normalizeServerUrl } from './config.js'
import { PLUGIN_VERSION } from './version.js'

interface ErrorEnvelope {
  error: { code: string; message: string; retryable: boolean }
}

export type FetchImplementation = typeof fetch

export interface ServerHostDevice {
  deviceId: string
  name: string
  platform: string
  membershipId: string
  online?: boolean
  lastSeenAt?: number
  clientVersion?: string
  harnessVersion?: string
}

export interface AuthorizedPeerDevice extends ServerHostDevice {
  role: 'host' | 'client'
  identityKey: string
}

export class HostServerApi {
  readonly baseUrl: string
  private identity?: HostIdentity
  private credentials?: ServerCredentials
  private credentialsPromise?: Promise<ServerCredentials>
  private credentialsEpoch = 0
  private harnessVersion?: string
  private readonly lifetime = new AbortController()

  constructor(
    serverUrl: string,
    private readonly store: ServerCredentialStore,
    private readonly fetchImplementation: FetchImplementation = fetch,
    private readonly role: 'host' | 'client' = 'host',
    httpServerAllowlist: readonly string[] = [],
    private readonly credentialUrl: string = serverUrl,
  ) {
    this.baseUrl = normalizeServerUrl(serverUrl, httpServerAllowlist)
  }

  bindIdentity(identity: HostIdentity): void {
    if (this.identity !== undefined && this.identity.deviceId !== identity.deviceId) {
      this.resetCachedCredentials()
    }
    this.identity = identity
  }

  resetCachedCredentials(): void {
    this.credentialsEpoch += 1
    this.credentials = undefined
    this.credentialsPromise = undefined
  }

  setHarnessVersion(version: string | undefined): void { this.harnessVersion = version }

  /** End this runtime's HTTP requests, including authentication and response bodies. */
  close(): void {
    this.resetCachedCredentials()
    this.lifetime.abort(new ServerApiError('CONNECTION_CLOSED', 'The Server API has been closed.', false))
  }

  async hasUsableStoredAuthorization(): Promise<boolean> {
    const stored = await this.store.load(this.credentialUrl, this.requireIdentity().deviceId)
    return stored !== undefined && stored.refreshTokenExpiresAt > Date.now()
  }

  /**
   * Ask the Server itself. A password change, a revocation or an emptied device
   * list ends an authorization long before the expiry saved next to it.
   */
  async isStoredAuthorizationAccepted(): Promise<boolean> {
    const stored = await this.store.load(this.credentialUrl, this.requireIdentity().deviceId)
    if (stored === undefined || stored.refreshTokenExpiresAt <= Date.now()) return false
    try {
      await this.refreshCredentials(stored.accessToken)
      return true
    } catch (error) {
      // Anything but an explicit protocol answer says nothing about the credentials.
      if (error instanceof ServerApiError && REJECTED_AUTHORIZATION_CODES.has(error.code)
        && error.reason !== 'invalid_error_envelope' && error.reason !== 'invalid_json') return false
      throw error
    }
  }

  async clearAuthorization(): Promise<void>
  async clearAuthorization(revoked: ServerCredentials): Promise<boolean>
  async clearAuthorization(revoked?: ServerCredentials): Promise<boolean | void> {
    if (revoked !== undefined) {
      return this.withRefreshLock(async () => {
        const stored = await this.store.load(this.credentialUrl, revoked.deviceId)
        const current = sameCredentialSnapshot(stored, revoked)
        if (stored !== undefined && !current) {
          if (sameCredentialSnapshot(this.credentials, revoked)) this.credentials = undefined
          return false
        }
        if (current) await this.store.clearWhileLocked()
        if (sameCredentialSnapshot(this.credentials, revoked) || (current && this.credentials === undefined && this.identity?.deviceId === revoked.deviceId)) {
          this.resetCachedCredentials()
        }
        return true
      })
    }
    this.resetCachedCredentials()
    await this.withRefreshLock(async () => {
      await this.store.clearWhileLocked()
      this.resetCachedCredentials()
    })
  }

  async authorizeHostWithCode(identity: HostIdentity, code: string): Promise<void> {
    if (this.role !== 'host') {
      throw new ServerApiError('METHOD_NOT_ALLOWED', 'Host registration codes can only authorize a Host device.', false)
    }
    const registrationCode = code.trim().toUpperCase()
    if (registrationCode.length === 0) {
      throw new ServerApiError('INVALID_MESSAGE', 'A Host registration code is required.', false)
    }
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const tokens = await this.publicRequest<TokenPair>('/api/v1/devices/register-with-code', {
      method: 'POST',
      body: JSON.stringify({ v: 1, code: registrationCode, device: this.deviceDescriptor(identity) }),
    })
    await this.saveTokens(identity, epoch, generation, validateTokens(tokens), 'host_registration_code')
  }

  async enroll(identity: HostIdentity, email: string, password: string): Promise<void> {
    this.bindIdentity(identity)
    const epoch = this.credentialsEpoch
    const generation = await this.store.authorizationGeneration()
    const login = await this.publicRequest<{ token: string }>('/api/v1/auth/login', {
      method: 'POST', body: JSON.stringify({ email, password }),
    })
    if (typeof login?.token !== 'string' || !login.token.trim()) {
      throw new ServerApiError('INVALID_MESSAGE', 'Missing login session.', false)
    }
    try {
      const tokens = await this.publicRequest<TokenPair>('/api/v1/devices/register', {
        method: 'POST', body: JSON.stringify({ v: 1, device: this.deviceDescriptor(identity) }),
      }, login.token)
      await this.saveTokens(identity, epoch, generation, validateTokens(tokens))
    } finally {
      // Never save the account session. A failed logout must not lose a successfully enrolled device.
      await this.publicRequest('/api/v1/auth/logout', { method: 'POST' }, login.token)
        .catch(() => console.error('Could not end the temporary login session. It will expire on the relay.'))
    }
  }

  async authenticate(identity = this.requireIdentity()): Promise<ServerCredentials> {
    this.bindIdentity(identity)
    if (this.credentials !== undefined && this.credentials.accessTokenExpiresAt > Date.now() + 30_000) {
      return this.credentials
    }
    const epoch = this.credentialsEpoch
    const promise = this.credentialsPromise ?? (() => {
      let created!: Promise<ServerCredentials>
      created = this.loadForRefresh(identity, epoch, 'credential_lookup').finally(() => {
        if (this.credentialsPromise === created) this.credentialsPromise = undefined
      })
      this.credentialsPromise = created
      return created
    })()
    const resolved = await promise
    this.assertCredentialsEpoch(epoch)
    return this.credentials ?? resolved
  }

  async refreshCredentials(rejectedAccessToken = this.credentials?.accessToken): Promise<ServerCredentials> {
    const identity = this.requireIdentity()
    const epoch = this.credentialsEpoch
    const refreshed = await this.loadForRefresh(identity, epoch, 'credential_refresh', rejectedAccessToken)
    this.assertCredentialsEpoch(epoch)
    return this.credentials ?? refreshed
  }

  private assertCredentialsEpoch(epoch: number): void {
    if (epoch !== this.credentialsEpoch) {
      throw new ServerApiError('CONNECTION_CLOSED', 'Authorization state changed during authentication.', false)
    }
  }

  private async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await this.store.withRefreshLock(operation)
    } catch (error) {
      if (error instanceof AuthorizationChangedError) throw new ServerApiError(error.code, error.message, false)
      if (error instanceof ServerCredentialsBusyError) {
        throw new ServerApiError(error.code, error.message, true)
      }
      if (error instanceof ServerCredentialsLockUnsupportedError || error instanceof ServerCredentialsLockDirectoryError) {
        throw new ServerApiError(error.code, error.message, false)
      }
      throw error
    }
  }

  private async rotateCredentials(
    identity: HostIdentity,
    stored: ServerCredentials,
    epoch: number,
    allowRecoveredRotation = true,
  ): Promise<ServerCredentials> {
    this.assertCredentialsEpoch(epoch)
    let tokens: TokenPair
    try {
      tokens = await this.publicRequest<TokenPair>('/api/v1/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ deviceId: identity.deviceId, refreshToken: stored.refreshToken }),
      })
    } catch (error) {
      if (error instanceof ServerApiError) {
        // A delayed rejection must not discard credentials another writer saved.
        if (error.code === 'AUTH_INVALID' || error.code === 'TOKEN_EXPIRED') {
          const latest = await this.store.load(this.credentialUrl, identity.deviceId)
          if (latest !== undefined && latest.refreshToken !== stored.refreshToken &&
              latest.refreshTokenExpiresAt > Date.now()) {
            if (latest.accessTokenExpiresAt > Date.now() + 30_000) return latest
            if (allowRecoveredRotation) return this.rotateCredentials(identity, latest, epoch, false)
          }
        }
        throw new ServerApiError(error.code, error.message, error.retryable, error.status, 'credential_refresh', error.reason)
      }
      throw error
    }
    this.assertCredentialsEpoch(epoch)
    const saved = await this.store.save({
      ...stored,
      ...validateTokens(tokens),
    })
    // WHY: Self-hosted refresh response recovery returns the original successor
    // pair, whose accessTokenExpiresAt may already have elapsed while its
    // refreshToken remains valid. Rotate once more before returning so callers
    // never put an already-expired accessToken on the wire.
    if (allowRecoveredRotation && saved.accessTokenExpiresAt <= Date.now() + 30_000
      && saved.refreshToken !== stored.refreshToken && saved.refreshTokenExpiresAt > Date.now()) {
      return this.rotateCredentials(identity, saved, epoch, false)
    }
    if (saved.accessTokenExpiresAt <= Date.now()) {
      throw new ServerApiError(
        'CONNECTION_FAILED',
        'The Server returned an already-expired access token.',
        true,
        200,
        'credential_refresh',
      )
    }
    return saved
  }

  async deviceFor(peerDeviceId: string, signal?: AbortSignal): Promise<AuthorizedPeerDevice> {
    const result = await this.request<unknown>(`/api/v1/devices/${encodeURIComponent(peerDeviceId)}`, { signal })
    return parseAuthorizedPeer(result)
  }

  async discoverHostGateway(identity: HostIdentity): Promise<string | undefined> {
    // EVA selects the endpoint. Never reroute to a server-advertised origin.
    this.bindIdentity(identity)
    return undefined
  }

  async forgetHostGateway(): Promise<void> { /* No gateway cache in EVA. */ }

  async turnCredentials(connectionId: string, gatewayBaseUrl = this.baseUrl): Promise<RtcIceServer[]> {
    const result = await this.request<{ iceServers?: unknown }>(
      `/api/v1/turn/credentials?connection_id=${encodeURIComponent(connectionId)}`, { redirect: 'error' }, gatewayBaseUrl,
    )
    if (!Array.isArray(result.iceServers)) return []
    return result.iceServers.map(parseIceServer)
  }

  private async loadForRefresh(
    identity: HostIdentity,
    epoch: number,
    phase: 'credential_lookup' | 'credential_refresh',
    rejectedAccessToken?: string,
  ): Promise<ServerCredentials> {
    return this.withRefreshLock(async () => {
      let reason: CredentialLookupFailure = 'credentials_missing'
      const stored = await this.store.load(this.credentialUrl, identity.deviceId, value => { reason = value })
      this.assertCredentialsEpoch(epoch)
      if (!stored) throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device authorization is required.', false, undefined, phase, reason)
      const now = Date.now()
      let credentials = stored
      if (stored.accessToken === rejectedAccessToken || stored.accessTokenExpiresAt <= now + 30_000) {
        if (stored.refreshTokenExpiresAt <= now) {
          throw new ServerApiError('ACCOUNT_AUTH_REQUIRED', 'Device refresh token expired. Authorize this device again.', false,
            undefined, phase, 'refresh_token_expired')
        }
        credentials = await this.rotateCredentials(identity, stored, epoch)
      }
      this.assertCredentialsEpoch(epoch)
      this.credentials = credentials
      return credentials
    })
  }

  private deviceDescriptor(identity: HostIdentity): Record<string, unknown> {
    return {
      deviceId: identity.deviceId,
      name: identity.name,
      role: this.role,
      platform: platform(),
      identityKey: identity.publicKey,
      clientVersion: PLUGIN_VERSION,
      ...(this.role === 'host' && this.harnessVersion !== undefined ? { harnessVersion: this.harnessVersion } : {}),
    }
  }

  private async saveTokens(
    identity: HostIdentity,
    epoch: number,
    generation: string | undefined,
    tokens: TokenPair,
    authorizationMethod: ServerCredentials['authorizationMethod'] = 'account',
  ): Promise<void> {
    await this.withRefreshLock(async () => {
      await this.store.requireGeneration(generation)
      await this.store.requireIdentity(identity.deviceId)
      this.assertCredentialsEpoch(epoch)
      await this.saveEnrollmentWhileLocked(epoch, {
        serverUrl: this.credentialUrl,
        deviceId: identity.deviceId,
        authorizationMethod,
        ...tokens,
      })
    })
  }

  private async saveEnrollmentWhileLocked(epoch: number, record: Omit<ServerCredentials, 'schemaVersion'>): Promise<void> {
    const saved = await this.store.save(record)
    if (epoch !== this.credentialsEpoch) {
      await this.store.clearWhileLocked()
      this.assertCredentialsEpoch(epoch)
    }
    this.credentials = saved
  }

  private async request<TResult>(path: string, init: RequestInit = {}, baseUrl = this.baseUrl): Promise<TResult> {
    const credentials = await this.authenticate()
    try {
      return await this.publicRequest<TResult>(path, init, credentials.accessToken, baseUrl)
    } catch (error) {
      // The Server may reject a bearer before its locally cached expiry.
      // Only retry an explicitly rejected, read-only request, once.
      if (this.identity?.deviceId !== credentials.deviceId || (init.method ?? 'GET') !== 'GET'
        || !(error instanceof ServerApiError) || error.status !== 401
        || (error.code !== 'AUTH_INVALID' && error.code !== 'TOKEN_EXPIRED')) throw error
      init.signal?.throwIfAborted()
      const next = await this.refreshCredentials(credentials.accessToken)
      if (next.account !== credentials.account || this.identity?.deviceId !== credentials.deviceId) throw error
      return this.publicRequest<TResult>(path, init, next.accessToken, baseUrl)
    }
  }

  private async publicRequest<TResult>(path: string, init: RequestInit, accessToken?: string, baseUrl = this.baseUrl): Promise<TResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    const signal = anySignal([
      this.lifetime.signal,
      controller.signal,
      ...(init.signal == null ? [] : [init.signal]),
    ])
    try {
      signal.throwIfAborted()
      const response = await this.fetchImplementation(`${baseUrl}${path}`, {
        ...init,
        signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(accessToken === undefined ? {} : { Authorization: `Bearer ${accessToken}` }),
          ...init.headers,
        },
      })
      const body = await parseBody(response)
      signal.throwIfAborted()
      if (!response.ok) {
        const envelope = isErrorEnvelope(body) ? body : undefined
        // A gateway can challenge requests during startup. Only a protocol
        // error envelope establishes that the device credentials were rejected.
        if ((response.status === 401 || response.status === 403) && envelope === undefined) {
          throw new ServerApiError('CONNECTION_FAILED', 'The Server returned an invalid authorization response.',
            true, response.status, undefined, 'invalid_error_envelope')
        }
        throw new ServerApiError(
          responseErrorCode(response.status, envelope?.error.code),
          envelope?.error.message ?? 'The Server rejected the request.',
          envelope?.error.retryable === true || response.status >= 500 || response.status === 429,
          response.status,
          undefined,
          response.status === 404 && !envelope ? 'invalid_error_envelope' : 'http_error',
        )
      }
      return body as TResult
    } catch (error) {
      if (this.lifetime.signal.aborted) throw this.lifetime.signal.reason
      if (error instanceof ServerApiError) throw error
      throw new ServerApiError('CONNECTION_FAILED', 'Server request failed.', true, undefined, undefined, controller.signal.aborted ? 'timeout' : 'network_error')
    } finally {
      clearTimeout(timer)
    }
  }

  private requireIdentity(): HostIdentity {
    if (this.identity === undefined) throw new ServerApiError('IDENTITY_INVALID', 'The device identity is not loaded.', false)
    return this.identity
  }
}

export class ServerApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    readonly phase?: 'credential_lookup' | 'credential_refresh',
    readonly reason?: CredentialLookupFailure | 'refresh_token_expired' | 'http_error' | 'invalid_json' | 'invalid_error_envelope' | 'timeout' | 'network_error',
  ) { super(message) }
}

function validateTokens(value: unknown): TokenPair {
  const parsed = deviceTokenPairSchema.safeParse(value)
  if (!parsed.success) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid device credentials.', false)
  }
  return parsed.data
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const error = (value as Record<string, unknown>).error
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return false
  const fields = error as Record<string, unknown>
  return typeof fields.code === 'string' && fields.code.length > 0
    && typeof fields.message === 'string' && typeof fields.retryable === 'boolean'
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    const unstructuredAuth = response.status === 401 || response.status === 403
    throw new ServerApiError(unstructuredAuth ? 'CONNECTION_FAILED' : response.ok ? 'INVALID_MESSAGE' : responseErrorCode(response.status, undefined),
      'The Server returned invalid JSON.', unstructuredAuth || response.ok || response.status >= 500 || response.status === 429,
      response.status, undefined, 'invalid_json')
  }
}

function responseErrorCode(status: number, serverCode: unknown): string {
  // Only a specific authorization response may change the local login state.
  // A proxy error or an unclassified rejection must preserve stored credentials.
  if (status >= 500) return 'CONNECTION_FAILED'
  if (status === 429) return 'RATE_LIMITED'
  if ((status === 401 || status === 403) && typeof serverCode === 'string') return serverCode
  if (status === 401 || status === 403) return 'REQUEST_REJECTED'
  if (typeof serverCode === 'string' && !AUTHORIZATION_ERROR_CODES.has(serverCode)) return serverCode
  if (status === 404) return 'DEVICE_NOT_FOUND'
  return 'INVALID_MESSAGE'
}

const AUTHORIZATION_ERROR_CODES = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_REQUIRED',
  'TOKEN_EXPIRED',
  'DEVICE_REVOKED',
  'DEVICE_OWNERSHIP_REQUIRED',
])

const REJECTED_AUTHORIZATION_CODES = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'TOKEN_EXPIRED',
  'DEVICE_REVOKED',
  'DEVICE_NOT_FOUND',
])

function parseAuthorizedPeer(value: unknown): AuthorizedPeerDevice {
  const item = requireRecord(value, 'authorized peer')
  if ((item.role !== 'host' && item.role !== 'client')
    || typeof item.deviceId !== 'string' || item.deviceId.length === 0
    || typeof item.name !== 'string' || item.name.length === 0
    || typeof item.platform !== 'string' || item.platform.length === 0
    || typeof item.identityKey !== 'string' || !isIdentityKey(item.identityKey)
    || typeof item.membershipId !== 'string' || item.membershipId.length === 0) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned invalid authorized peer data.', false)
  }
  return {
    deviceId: item.deviceId,
    name: item.name,
    role: item.role,
    platform: item.platform,
    identityKey: item.identityKey,
    membershipId: item.membershipId,
    ...(typeof item.online === 'boolean' ? { online: item.online } : {}),
    ...(typeof item.lastSeenAt === 'number' && Number.isSafeInteger(item.lastSeenAt) ? { lastSeenAt: item.lastSeenAt } : {}),
  }
}

function parseIceServer(value: unknown): RtcIceServer {
  const parsed = parseRtcIceServer(value)
  if (parsed === undefined) {
    throw new ServerApiError('INVALID_MESSAGE', 'The Server returned an invalid ICE server.', false)
  }
  return parsed
}

function isIdentityKey(value: string): boolean {
  try {
    const decoded = fromBase64Url(value)
    return decoded.length === 32 && toBase64Url(decoded) === value
  } catch {
    return false
  }
}

function isAccountRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isAccountRecord(value)) {
    throw new ServerApiError('INVALID_MESSAGE', `The Server returned invalid ${name} data.`, false)
  }
  return value as Record<string, unknown>
}
