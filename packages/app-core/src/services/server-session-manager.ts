import type { DeviceCredentials, DeviceIdentity } from '../types'
import { AccountRequiredError, RemoteApiError } from '../lib/errors'
import type { RemoteServerApi } from './api'

export { AccountRequiredError } from '../lib/errors'

type TokenPair = Pick<DeviceCredentials, 'accessToken' | 'accessTokenExpiresAt' | 'refreshToken' | 'refreshTokenExpiresAt'>

export interface AuthenticatedServer {
  api: RemoteServerApi
  credentials: DeviceCredentials
}

export interface CredentialPersistence {
  load(serverUrl: string, deviceId: string): Promise<DeviceCredentials | undefined>
  save(credentials: DeviceCredentials): Promise<void>
}

export type ApiFactory = (baseUrl: string, accessToken?: string) => RemoteServerApi

export class ServerSessionManager {
  private readonly inFlight = new Map<string, Promise<AuthenticatedServer>>()
  private epoch = 0
  private writes = Promise.resolve()

  /** Retire outstanding refreshes before deleting or replacing credentials. */
  async invalidate(): Promise<void> {
    ++this.epoch
    this.inFlight.clear()
    await this.writes
  }

  private checkEpoch(epoch: number): void {
    if (epoch !== this.epoch) throw new Error('The server session changed.')
  }

  private async persist(credentials: DeviceCredentials, epoch: number): Promise<void> {
    const pending = this.writes.then(async () => {
      this.checkEpoch(epoch)
      await this.persistence.save(credentials)
    })
    this.writes = pending.catch(() => undefined)
    await pending
    this.checkEpoch(epoch)
  }

  constructor(
    private readonly persistence: CredentialPersistence,
    private readonly apiFactory: ApiFactory,
  ) {}

  /**
   * Log in with the account password and register (or restore) this Android
   * device under the account. The account token is used only for this HTTPS
   * registration and never persisted; the device token pair is stored instead.
   */
  async authenticateWithAccount(
    baseUrl: string,
    identity: DeviceIdentity,
    email: string,
    password: string,
  ): Promise<AuthenticatedServer> {
    const key = `${baseUrl}\0${identity.deviceId}`
    const pending = this.inFlight.get(key)
    if (pending !== undefined) return pending

    const created = this.authenticateWithAccountOnce(baseUrl, identity, email, password).finally(() => {
      if (this.inFlight.get(key) === created) this.inFlight.delete(key)
    })
    this.inFlight.set(key, created)
    return created
  }

  /**
   * Register this phone under a short-lived account token. The account
   * token is used only for HTTPS registration and never persisted.
   */
  async registerWithAccountToken(
    baseUrl: string,
    identity: DeviceIdentity,
    accountToken: string,
    account: string,
    recoverIdentity?: () => Promise<DeviceIdentity>,
  ): Promise<AuthenticatedServer> {
    const epoch = this.epoch
    const publicApi = this.apiFactory(baseUrl)
    let registeredIdentity = identity
    let tokens: TokenPair
    try {
      tokens = await publicApi.registerDevice(identity, accountToken)
    } catch (error) {
      if (recoverIdentity === undefined || !(error instanceof RemoteApiError) || error.retryable
        || (error.code !== 'DEVICE_OWNERSHIP_REQUIRED' && error.code !== 'DEVICE_REVOKED')) throw error
      // A fresh account login can enroll a new device after the Server
      // explicitly rejects the old one. Its registration stays untouched.
      this.checkEpoch(epoch)
      registeredIdentity = await recoverIdentity()
      this.checkEpoch(epoch)
      tokens = await publicApi.registerDevice(registeredIdentity, accountToken)
    }
    const credentials: DeviceCredentials = {
      serverUrl: baseUrl,
      deviceId: registeredIdentity.deviceId,
      authorizationMethod: 'account',
      account,
      ...tokens,
    }
    await this.persist(credentials, epoch)
    return {
      api: this.apiFactory(baseUrl, credentials.accessToken),
      credentials,
    }
  }

  /**
   * Register this Android device under an account web session token delivered
   * by Zhihu OAuth (evaclean://oauth?token=...). The web token is used only
   * for the device registration and never persisted.
   */
  async authenticateWithOAuthToken(
    baseUrl: string,
    identity: DeviceIdentity,
    webToken: string,
  ): Promise<AuthenticatedServer> {
    const publicApi = this.apiFactory(baseUrl)
    const epoch = this.epoch
    const profile = await publicApi.accountMe(webToken)
    this.checkEpoch(epoch)
    return this.registerWithAccountToken(baseUrl, identity, webToken, profile.account)
  }

  authenticate(baseUrl: string, identity: DeviceIdentity): Promise<AuthenticatedServer> {
    const key = `${baseUrl}\0${identity.deviceId}`
    const pending = this.inFlight.get(key)
    if (pending !== undefined) return pending

    const created = this.authenticateOnce(baseUrl, identity).finally(() => {
      if (this.inFlight.get(key) === created) this.inFlight.delete(key)
    })
    this.inFlight.set(key, created)
    return created
  }

  private async authenticateWithAccountOnce(
    baseUrl: string,
    identity: DeviceIdentity,
    email: string,
    password: string,
  ): Promise<AuthenticatedServer> {
    const publicApi = this.apiFactory(baseUrl)
    const epoch = this.epoch
    const login = await publicApi.loginAccount(email, password)
    this.checkEpoch(epoch)
    return this.registerWithAccountToken(baseUrl, identity, login.token, login.account)
  }

  private async authenticateOnce(baseUrl: string, identity: DeviceIdentity): Promise<AuthenticatedServer> {
    const epoch = this.epoch
    const now = Date.now()
    let credentials = await this.persistence.load(baseUrl, identity.deviceId)
    this.checkEpoch(epoch)
    if (credentials === undefined || credentials.accessTokenExpiresAt <= now + 30_000) {
      const publicApi = this.apiFactory(baseUrl)
      let tokens: TokenPair
      if (credentials !== undefined && credentials.refreshTokenExpiresAt > now + 30_000) {
        tokens = await publicApi.refreshToken(identity.deviceId, credentials.refreshToken)
      } else {
        // No valid device credential: the user must log in again.
        throw new AccountRequiredError('The phone must be authorized for this server again.')
      }
      credentials = {
        ...credentials,
        ...tokens,
      }
      await this.persist(credentials, epoch)
    }
    return {
      api: this.apiFactory(baseUrl, credentials.accessToken),
      credentials,
    }
  }
}
