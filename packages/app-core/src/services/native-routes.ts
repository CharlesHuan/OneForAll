import { NativeModules, Platform } from 'react-native'
import { serverRouteFor, type RouteSettings } from './server-route'
import { serverSession } from './server-session'
import { RemoteApiError } from '../lib/errors'
import { loadDeviceCredentials } from './storage'
import type { AppState } from '../state/store-state'

export async function syncNativeRoutes({ baseUrl, lanUrl, backupUrl, paths }: RouteSettings): Promise<void> {
  if (Platform.OS !== 'android') return
  if (paths) {
    await NativeModules.EvaZeroTier.setRouteTargets(baseUrl, paths.map(({ url, overlay }) => ({ url, overlay })))
  } else {
    await NativeModules.EvaZeroTier.setTargets(baseUrl, lanUrl, backupUrl)
  }
}

export async function resetNativeProfile(): Promise<void> {
  if (Platform.OS === 'android') await NativeModules.EvaZeroTier.resetProfile()
}

// Called once after a successful primary directory load. The native side only
// stores public source metadata and does not contact a release provider here.
export async function primeUpdateSource(baseUrl: string, token: string): Promise<void> {
  if (Platform.OS === 'android') await NativeModules.EvaUpdates?.primeSource?.(baseUrl, token)
}

/** Pin a manual update to the active registration. Reacquire its device
 * credential for the confirmed download without retaining it in the offer. */
export function pairedUpdate(get: () => Pick<AppState, 'config' | 'identity' | 'routes' | 'reauthRequired'>, denied: string) {
  const { config, identity, routes } = get()
  const baseUrl = routes.baseUrl
  const registration = serverRouteFor(baseUrl)
  const verify = () => {
    const current = get()
    if (!registration || registration !== serverRouteFor(baseUrl) || !config?.account || !identity ||
      config.baseUrl !== baseUrl || current.reauthRequired || current.config !== config ||
      current.identity !== identity || current.routes !== routes) throw new Error(denied)
    return baseUrl
  }
  return {
    verify,
    async request<T>(send: (remote: string, token: string) => Promise<T>): Promise<T> {
      verify()
      const session = await serverSession.authenticate(baseUrl, identity!).catch(async error => {
        // An expired access grant may need a refresh while the Hub is offline.
        // Never send a stale credential, and never bypass an HTTP denial.
        if (!(error instanceof RemoteApiError) || error.code !== 'CONNECTION_FAILED' || error.status !== undefined) return
        const local = await loadDeviceCredentials(baseUrl, identity!.deviceId)
        if (!local?.refreshToken || !(local.refreshTokenExpiresAt > Date.now() + 30_000)
          || local.account !== config?.account || local.serverUrl !== baseUrl || local.deviceId !== identity!.deviceId) return
        return 'offline' as const
      })
      verify()
      if (session === 'offline') {
        const result = await send(baseUrl, '')
        verify()
        return result
      }
      const credentials = session?.credentials
      if (!credentials?.accessToken || credentials.serverUrl !== baseUrl || credentials.deviceId !== identity?.deviceId ||
        credentials.account !== config?.account) throw new Error(denied)
      const result = await send(baseUrl, credentials.accessToken)
      verify()
      return result
    },
  }
}
