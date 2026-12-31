import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'node:crypto'
import { refreshSubscribedRoutes } from '../src/services/route-subscription'
import { clientDeviceDescriptorSchema } from '@dsh-remote/protocol'
import { strings } from '../src/locales/i18n'
import { RemoteServerApi } from '../src/services/api'
import { LoginFlow } from '../src/services/login/login-flow'
import { pairedUpdate } from '../src/services/native-routes'
import {
  droppedRoutes, encodeRouteFile, exportRouteFile, pairingRoutes, parseRouteFile, pickRouteFile, RouteConflict,
} from '../src/services/route-file'
import {
  activateRoutes, backupUrls, currentBackup, EMPTY_ROUTES, expandsCredentialScope, normalizeRoutes, orderedPaths, serverRouteFor, withPaths,
  ServerRoute, testRemoteUrl, type RoutePath, type RouteSettings,
} from '../src/services/server-route'
import {
  clearLocalData, loadBackupCredentials, loadDeviceCredentials, loadRouteSettings, saveBackupCredentials,
  saveDeviceCredentials, saveRouteSettings, saveServerConfig,
} from '../src/services/storage'
import { createAccountActions } from '../src/state/account-actions'
import { initialData, type AppState, type StoreAccess } from '../src/state/store-state'
import type { DeviceCredentials } from '../src/types'

const native = vi.hoisted(() => ({
  prime: vi.fn(async (_base: string, _token: string) => undefined),
  disk: new Map<string, string>(), request: vi.fn<typeof fetch>(),
  routeTargets: vi.fn(async (..._args: unknown[]) => undefined),
  targets: vi.fn(async (..._args: string[]) => undefined),
}))
const files = vi.hoisted(() => ({
  pick: vi.fn(), info: vi.fn(), read: vi.fn(), remove: vi.fn(),
  folder: vi.fn(), create: vi.fn(), write: vi.fn(),
}))
vi.mock('expo-document-picker', () => ({ getDocumentAsync: files.pick }))
vi.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/', getInfoAsync: files.info, readAsStringAsync: files.read,
  deleteAsync: files.remove, writeAsStringAsync: files.write,
  StorageAccessFramework: { requestDirectoryPermissionsAsync: files.folder, createFileAsync: files.create },
}))
vi.mock('expo/fetch', () => ({ fetch: native.request }))
vi.mock('expo-haptics', () => ({}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'private',
  getItemAsync: async (key: string) => native.disk.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { native.disk.set(key, value) },
  deleteItemAsync: async (key: string) => { native.disk.delete(key) },
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { EvaUpdates: { primeSource: native.prime }, EvaZeroTier: { setTargets: native.targets, setRouteTargets: native.routeTargets } },
}))
vi.mock('expo-device', () => ({ modelName: 'Test handset' }))
vi.mock('expo-application', () => ({ applicationId: 'app.eva.remote.clean' }))
vi.mock('expo-crypto', () => ({ getRandomBytes: () => new Uint8Array(32), randomUUID: () => 'phone' }))
vi.mock('../src/services/browse-memory', () => ({
  clearBrowseMemory: async () => undefined, hostListScope: () => 'test', pruneHiddenOfflineHosts: () => undefined,
}))

const primary = 'https://primary.example.invalid'
const lan = 'https://192.0.2.10'
const backup = 'https://backup.example.invalid'
const routes: RouteSettings = { baseUrl: primary, lanUrl: lan, backupUrl: backup, autoSwitch: true }

function reply(url: string, body: unknown, status = 200, redirected = false) {
  const response = new Response(JSON.stringify(body), { status })
  Object.defineProperties(response, { url: { value: url }, redirected: { value: redirected } })
  return response
}

function store() {
  let state = { ...initialData(), disconnect: vi.fn(async () => undefined) } as unknown as AppState
  const access: StoreAccess = {
    get: () => state,
    set: partial => { state = { ...state, ...typeof partial === 'function' ? partial(state) : partial } },
  }
  access.set(createAccountActions(access))
  return access
}

beforeEach(() => {
  native.disk.clear()
  native.request.mockReset()
  vi.clearAllMocks()
  activateRoutes(EMPTY_ROUTES)
})

afterEach(() => {
  activateRoutes(EMPTY_ROUTES)
  vi.useRealTimers()
})

describe('Hub mobile route subscription', () => {
  const issuer = generateKeyPairSync('ed25519')
  const nodeRealm = 'node-0123456789abcdef'
  const main = { id: 'base', realm_id: 'main', name: 'base', kind: 'zerotier', endpoint: primary, priority: 20, allow_http: false }
  const node = { ...main, id: 'alt', kind: 'relay', realm_id: nodeRealm, endpoint: backup, priority: 1 }
  function profile(rows: typeof main[], nonce = '', key = issuer) {
    const payload = JSON.stringify({ type: 'oneforall.mobile-routes.v1', nonce, routes: rows })
    return { schemaVersion: 3, publicKey: key.publicKey.export({ format: 'jwk' }).x!, payload,
      signature: sign(null, Buffer.from(payload), key.privateKey).toString('base64url') }
  }
  const imported = () => parseRouteFile(JSON.stringify(profile([main])), EMPTY_ROUTES).routes

  it('keeps the primary login even when a new node takes priority, persists and prunes only managed URLs', async () => {
    const manual = { ...EMPTY_ROUTES, baseUrl: primary, backupUrl: 'https://manual.example.invalid', autoSwitch: false }
    const initial = parseRouteFile(JSON.stringify(profile([main])), manual).routes
    await saveRouteSettings(initial)
    const stored = await loadRouteSettings()
    expect(stored).toEqual(initial)
    const changed = await refreshSubscribedRoutes(stored, async nonce => {
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/)
      return profile([main, node], nonce)
    })
    expect(changed.baseUrl).toBe(primary)
    expect(changed.autoSwitch).toBe(false)
    expect(changed.paths?.[0]).toMatchObject({ url: backup, realm: nodeRealm, anchor: true, direct: false })
    expect(backupUrls(changed)).toEqual([backup, manual.backupUrl])
    expect(await refreshSubscribedRoutes(changed, async nonce => profile([node, main], nonce))).toBe(changed)
    expect(await refreshSubscribedRoutes(changed, async nonce => profile([main], nonce))).toEqual(initial)
    const portable = encodeRouteFile(changed)
    expect(portable).not.toContain('publicKey')
    const plain = parseRouteFile(portable, changed).routes
    expect(plain.subscription).toBeUndefined()
    const request = vi.fn()
    expect(await refreshSubscribedRoutes(plain, request)).toBe(plain)
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects replay, signer replacement, tampering, missing primary and unsigned subscription metadata', async () => {
    const current = imported()
    let captured: unknown
    await refreshSubscribedRoutes(current, async nonce => (captured = profile([main], nonce)))
    await expect(refreshSubscribedRoutes(current, async () => captured)).rejects.toThrow()
    await expect(refreshSubscribedRoutes(current, async nonce =>
      profile([main], nonce, generateKeyPairSync('ed25519')))).rejects.toThrow()
    const changed = profile([main])
    changed.payload = changed.payload.replace(primary, backup)
    for (const value of [changed, profile([node]), profile([main, main]), profile([main, { ...node, endpoint: 'http://public.example.invalid' }]),
      profile([{ ...main, endpoint: primary + '/path' }]), captured, { ...current, schemaVersion: 2 }]) {
      expect(() => parseRouteFile(JSON.stringify(value), current)).toThrow('INVALID_ROUTE_FILE')
    }
  })

  it('requires review before changing the primary or sharing a login with another endpoint', async () => {
    const current = imported()
    const alias = { ...node, realm_id: 'main', kind: 'lan' }
    for (const rows of [[main, alias], [{ ...main, endpoint: backup }]]) {
      await expect(refreshSubscribedRoutes(current, async nonce => profile(rows, nonce))).rejects.toThrow('ROUTE_IMPORT_REQUIRED')
    }
    const reviewed = parseRouteFile(JSON.stringify(profile([main, alias])), current).routes
    expect(reviewed.lanUrl).toBe(backup)
    expect(reviewed.baseUrl).toBe(primary)
  })

  const path = (url: string, realm: string, anchor = true) => ({ url, realm, anchor, overlay: false, direct: false })
  const own = 'https://own.example.invalid'

  const following = (paths: RoutePath[], ...managed: string[]) =>
    normalizeRoutes({ ...withPaths(EMPTY_ROUTES, paths), subscription: { ...imported().subscription!, managed } })
  const hubSends = (rows: readonly typeof main[], key = issuer) => native.request.mockImplementation(async (url, init) =>
    reply(String(url), profile([...rows], JSON.parse(String(init?.body)).nonce, key)))

  /** Signed in to the main server and to these further ones. */
  async function phone(saved: RouteSettings, ...servers: string[]) {
    const app = store()
    await app.get().bootstrap()
    const { deviceId } = app.get().identity!
    const grant = (serverUrl: string): DeviceCredentials => ({
      account: 'test', deviceId, authorizationMethod: 'account', serverUrl, accessToken: 'primary-test',
      refreshToken: 'test-renew', accessTokenExpiresAt: Date.now() + 100_000, refreshTokenExpiresAt: Date.now() + 200_000,
    })
    const signIn = async (serverUrl: string) => {
      await saveDeviceCredentials(grant(serverUrl))
      app.set({ config: { baseUrl: serverUrl, account: 'test' }, account: 'test', reauthRequired: false })
    }
    await saveRouteSettings(saved)
    await signIn(saved.baseUrl)
    for (const url of servers) await saveBackupCredentials(grant(url))
    activateRoutes(saved)
    app.set({ routes: saved, enrolledBackups: servers, backupEnrolled: servers.length > 0 })
    /** Every address with a login that is still stored. */
    const logins = async () => {
      const urls = [saved, app.get().routes].flatMap(routes => orderedPaths(routes).map(row => row.url))
      const found = await Promise.all([...new Set(urls)].map(async url =>
        await loadDeviceCredentials(url, deviceId) || await loadBackupCredentials(url, deviceId) ? [url] : []))
      return found.flat()
    }
    return { app, deviceId, signIn, logins }
  }

  it.each([
    ['the Hub has the origin of a server', [path(primary, 'main'), path(backup + '/service', 'r1')], [main, node], [[backup + '/service', backup]]],
    ['the Hub has the origin of its further address', [path(primary, 'main'), path(own, 'r1'), path(backup + '/service', 'r1', false)], [main, node],
      [[backup + '/service', backup]]],
    ['the Hub has the origin of an address of the main server', [path(primary, 'main'), path(lan + '/service', 'main', false)],
      [main, { ...main, id: 'lan', kind: 'lan', endpoint: lan }], [[lan + '/service', lan]]],
    ['there are 17 routes together', [path(primary, 'main'), path(own, 'r1'), path(lan, 'r2')],
      [main, ...Array.from({ length: 14 }, (_, i) => ({
        ...node, id: 'n' + i, realm_id: 'node-' + String(i).padStart(16, '0'), endpoint: `https://n${i}.example.invalid`,
      }))], []],
  ])('names the conflict and changes nothing when %s', async (_, paths, rows, pairs) => {
    const saved = following(paths, primary)
    const { app, logins } = await phone(saved, ...backupUrls(saved))
    const before = await logins()
    hubSends(rows)
    await app.get().refreshRouteSubscription()
    expect(app.get().routeSyncStatus).toBeInstanceOf(RouteConflict)
    expect((app.get().routeSyncStatus as RouteConflict).pairs).toEqual(pairs)
    const file = JSON.stringify(profile(rows))
    expect(() => parseRouteFile(file, saved)).toThrow(new RouteConflict(pairs as [string, string][]))
    expect(app.get()).toMatchObject({ routes: saved, reauthRequired: false, enrolledBackups: backupUrls(saved) })
    expect(await loadRouteSettings()).toEqual(saved)
    expect(await logins()).toEqual(before)
    // The user decides for the route of the Hub. It does not get the login of the address that made way.
    const last = saved.paths!.at(-1)!
    expect(await app.get().saveRoutes(normalizeRoutes({ ...saved, ...withPaths(saved, saved.paths!.slice(0, -1)) }))).toBeDefined()
    await app.get().refreshRouteSubscription()
    if (last.realm === 'main') return expect(app.get().routeSyncStatus).toBe('review')
    expect(app.get().routeSyncStatus).toBe('current')
    expect(orderedPaths(app.get().routes).map(row => row.url)).toEqual(expect.arrayContaining(rows.map(row => row.endpoint)))
    expect(await logins()).toEqual(before.filter(url => url !== last.url))
  })

  it('keeps servers entered on the phone when the Hub changes its main address, but no login', async () => {
    const moved = 'https://moved.example.invalid'
    const near = 'https://near.example.invalid'
    const saved = following([path(backup, nodeRealm), path(primary, 'main'), path(lan, 'main', false), path(own, 'r1'), path(near, 'r1', false)],
      backup, primary)
    const rows = [{ ...main, kind: 'lan', endpoint: moved }, node]
    const { app, logins, signIn } = await phone(saved, backup, own)
    hubSends(rows)
    await app.get().refreshRouteSubscription()
    expect(app.get()).toMatchObject({ routeSyncStatus: 'review', routes: saved, reauthRequired: false })
    expect(await logins()).toEqual([backup, primary, own])
    const { routes: next } = parseRouteFile(JSON.stringify(profile(rows)), saved)
    expect(next.paths).toEqual([path(backup, nodeRealm), path(moved, 'main'), path(own, 'r1'), path(near, 'r1', false)])
    // The review names the address of the old main server. It is not an address of the new one.
    expect(droppedRoutes(saved, next)).toEqual([lan])
    const byHand = normalizeRoutes({ ...saved, subscription: undefined })
    const first = parseRouteFile(JSON.stringify(profile(rows)), byHand).routes
    expect(first).toEqual(next)
    expect(droppedRoutes(byHand, first)).toEqual([primary, lan])
    expect(await app.get().saveRoutes(next, 'file')).toEqual(next)
    expect(app.get()).toMatchObject({ reauthRequired: true, enrolledBackups: [] })
    expect(await logins()).toEqual([])
    await signIn(moved)
    await app.get().refreshRouteSubscription()
    expect(app.get()).toMatchObject({ routeSyncStatus: 'current', routes: next })
  })

  it.each([
    ['moves', [{ ...node, endpoint: 'https://moved.example.invalid' }]],
    ['removes', []],
    ['joins to the main server', [{ ...node, realm_id: 'main', kind: 'lan' }]],
  ])('asks for a review when the Hub %s a node with an address that was entered on the phone', async (_, others) => {
    const byHand = normalizeRoutes(withPaths(EMPTY_ROUTES, [path(primary, 'main'), path(backup, 'r1'), path(lan, 'r1', false)]))
    // The Hub takes the node over. Its address from the phone keeps working with the same login.
    const saved = parseRouteFile(JSON.stringify(profile([main, node])), byHand).routes
    expect(saved.paths).toEqual([path(backup, nodeRealm), { ...path(primary, 'main'), overlay: true }, path(lan, nodeRealm, false)])
    const { app, logins } = await phone(saved, backup)
    const rows = [main, ...others]
    hubSends(rows)
    await app.get().refreshRouteSubscription()
    expect(app.get()).toMatchObject({ routeSyncStatus: 'review', routes: saved, reauthRequired: false, enrolledBackups: [backup] })
    expect(await logins()).toEqual([backup, primary])
    const { routes: next } = parseRouteFile(JSON.stringify(profile(rows)), saved)
    expect(orderedPaths(next).map(row => row.url).sort()).toEqual(rows.map(row => row.endpoint).sort())
    expect(droppedRoutes(saved, next)).toEqual([lan])
    expect(await app.get().saveRoutes(next, 'file')).toEqual(next)
    // Neither the new address nor the main server got the login of the node.
    expect(app.get().enrolledBackups).toEqual([])
    expect(await logins()).toEqual(next.lanUrl ? [] : [primary])
  })

  it('follows the Hub again after nodes were edited on the phone, or moved on the Hub', async () => {
    const other = { ...node, id: 'other', realm_id: 'node-fedcba9876543210', endpoint: 'https://other.example.invalid', priority: 2 }
    const edited = 'https://edited.example.invalid'
    const moved = { ...node, endpoint: 'https://moved.example.invalid' }
    for (const [address, rows] of [[edited, [main, node, other]], [backup, [main, moved, other]]] as const) {
      const stopped = normalizeRoutes(withPaths(EMPTY_ROUTES, [
        path(address, nodeRealm), path(lan, nodeRealm, false), path(primary, 'main'), path(own, 'r1'),
        path('https://other-edited.example.invalid', other.realm_id),
      ]))
      const again = parseRouteFile(JSON.stringify(profile([...rows])), stopped).routes
      expect(again.subscription?.managed).toEqual([rows[1].endpoint, other.endpoint, primary])
      // An edited node keeps its own login and does not get the one of the Hub's node.
      expect(again.paths?.slice(3)).toEqual([path(address, 'r2'), path(lan, 'r2', false), path(own, 'r1'),
        path('https://other-edited.example.invalid', 'r3')])
      expect(await refreshSubscribedRoutes(again, async nonce => profile([...rows], nonce))).toBe(again)
    }
  })

  it('keeps the network, the direct connection and the further addresses that were set on the phone', async () => {
    const zerotier = 'http://10.147.17.5:18090'
    const far = 'http://10.147.17.6:18090'
    const rows = [{ ...main, kind: 'relay', endpoint: zerotier, allow_http: true }, { ...node, endpoint: far, allow_http: true }]
    const before = normalizeRoutes(withPaths(EMPTY_ROUTES, [
      { ...path(zerotier, 'main'), overlay: true }, path(lan, 'r1', false), { ...path(far, 'r1'), overlay: true, direct: true },
    ]))
    const { routes: after } = parseRouteFile(JSON.stringify(profile(rows)), before)
    expect(after.paths).toEqual([
      { ...path(far, nodeRealm), overlay: true, direct: true }, { ...path(zerotier, 'main'), overlay: true }, path(lan, nodeRealm, false),
    ])
    for (const url of [zerotier, far]) expect(expandsCredentialScope(before, after, url)).toBe(false)
    expect(await refreshSubscribedRoutes(after, async nonce => profile(rows, nonce))).toBe(after)
    // A network that the Hub names wins, and a name in place of an address never uses ZeroTier.
    const named = parseRouteFile(JSON.stringify(profile([{ ...rows[0]!, kind: 'lan' }, rows[1]!])), before).routes
    expect(named.paths?.find(row => row.url === zerotier)?.overlay).toBe(false)
    const legacy = { ...EMPTY_ROUTES, baseUrl: primary }
    expect(parseRouteFile(JSON.stringify(profile([{ ...main, kind: 'relay' }])), legacy).routes.paths).toEqual([path(primary, 'main')])
  })

  it.each([
    ['the Hub pairs a node that was entered on the phone', [main, node], backup],
    ['the Hub gets an address that was entered on the phone', [main, { ...main, id: 'lan', kind: 'lan', endpoint: lan }], backup],
    ['the Hub has a new key', [main], backup],
  ] as const)(
    'says that a new file is needed when %s', async (reason, hub, server) => {
      const rows = [...hub]
      const key = reason.includes('key') ? generateKeyPairSync('ed25519') : issuer
      const saved = following([path(primary, 'main'), path(server, 'r1'), path(lan, 'main', false)], primary)
      const { app, deviceId } = await phone(saved, backup)
      hubSends(rows, key)
      await app.get().refreshRouteSubscription()
      expect(app.get().routeSyncStatus).toBe('review')
      expect(app.get().routes).toEqual(saved)
      const file = JSON.stringify(profile(rows, '', key))
      // The file applies, the node keeps its login, and following goes on.
      expect(await app.get().saveRoutes(parseRouteFile(file, saved).routes, 'file')).toBeDefined()
      expect(app.get()).toMatchObject({ reauthRequired: false, enrolledBackups: [backup] })
      expect(await loadBackupCredentials(backup, deviceId)).toBeDefined()
      await app.get().refreshRouteSubscription()
      expect(app.get().routeSyncStatus).toBe('current')
    })
})

describe('Remote endpoint settings', () => {
  it('signs in with a plain account name on a custom relay and keeps the phone registered when removal is account-only', async () => {
    const app = store()
    const baseUrl = primary + '/relay'
    const account = 'desktop-user'
    const host = {
      deviceId: '7db19c12-52a1-41d1-8991-22b8e43d1b62', name: 'PC', role: 'host',
      platform: 'win32', online: true, membershipId: 'account:test',
    }
    await app.get().bootstrap()
    const identity = { ...app.get().identity!, deviceId: 'b8fc7023-3d88-4ade-a282-715da7c32d31' }
    app.set({ identity })
    await app.get().saveRoutes({ ...EMPTY_ROUTES, baseUrl })
    const health = () => reply(baseUrl + '/health', { status: 'ok' })
    const api = baseUrl + '/api/v1'
    native.request.mockResolvedValueOnce(health())
      .mockResolvedValueOnce(reply(api + '/auth/oauth/providers', { items: [] }))
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(reply(api + '/auth/login', { error: { code: 'AUTH_INVALID' } }, 401))
    expect(await app.get().listLoginProviders(baseUrl)).toEqual({ baseUrl, providers: [] })
    expect(await app.get().configureServer(baseUrl, account, 'wrong')).toBe(false)
    expect(app.get().error).toBe(strings.setup.invalidCredentials)
    expect(await loadDeviceCredentials(baseUrl, identity.deviceId)).toBeUndefined()

    expect(native.prime).not.toHaveBeenCalled()
    native.prime.mockRejectedValueOnce(new Error('old Hub'))
    const now = Date.now()
    native.request.mockClear()
    native.request.mockResolvedValueOnce(health())
      .mockResolvedValueOnce(reply(api + '/auth/login', {
        account, isAdmin: false, token: 'test-only-registration', expiresAt: now + 60_000,
      }))
      .mockResolvedValueOnce(reply(api + '/devices/register', {
        accessToken: 'test-only-device-access', accessTokenExpiresAt: now + 60_000,
        refreshToken: 'test-only-device-renew', refreshTokenExpiresAt: now + 120_000,
      }))
      .mockResolvedValueOnce(reply(api + '/devices', { items: [host] }))
      .mockResolvedValueOnce(reply(api + '/devices/' + host.deviceId, { ...host, identityKey: 'E'.repeat(43) }))
      .mockResolvedValueOnce(reply(api + '/devices/' + host.deviceId + '/presence', { deviceId: host.deviceId, online: true }))
    expect(await app.get().configureServer(baseUrl, '  ' + account + '  ', 'sample-only-password')).toBe(true)
    expect(app.get().devices).toMatchObject([{ ...host, trusted: false }])
    await vi.dynamicImportSettled()
    expect(native.prime).toHaveBeenCalledOnce()
    expect(native.prime.mock.calls[0]?.[0]).toBe(baseUrl)
    const calls = native.request.mock.calls
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ email: account, password: 'sample-only-password' })
    expect(calls[2]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer test-only-registration' })
    const registration = JSON.parse(String(calls[2]?.[1]?.body))
    expect(registration.v).toBe(1)
    expect(clientDeviceDescriptorSchema.parse(registration.device)).toMatchObject({
      deviceId: identity.deviceId, identityKey: identity.publicKey, platform: 'android',
    })
    for (const [, request] of calls.slice(3)) {
      expect(request?.headers).toMatchObject({ Authorization: 'Bearer test-only-device-access' })
    }
    expect([...native.disk.values()].join(' ')).not.toMatch(/test-only-registration|sample-only-password/)

    native.request.mockResolvedValueOnce(reply(api + '/account/devices/' + host.deviceId, {
      error: { code: 'ACCOUNT_AUTH_REQUIRED' },
    }, 401))
    expect(await app.get().forgetDevice(host.deviceId)).toBe(false)
    expect(app.get()).toMatchObject({ error: strings.devices.removeOnServer, account, reauthRequired: false })
    expect(app.get().devices).toHaveLength(1)
    expect(await loadDeviceCredentials(baseUrl, identity.deviceId)).toMatchObject({ account })
  })

  it('boots and clears without any default probe, including after an interrupted or corrupt save', async () => {
    await saveServerConfig({ baseUrl: primary, account: 'test' })
    const app = store()
    await app.get().bootstrap()
    expect(app.get()).toMatchObject({ bootPhase: 'ready', routes: EMPTY_ROUTES, reauthRequired: true })
    expect(app.get().config).toBeUndefined()
    expect(native.targets).toHaveBeenCalledWith('', '', '')
    await expect(new RemoteServerApi(primary).health()).rejects.toThrow()
    await expect(new LoginFlow().createContext(primary, app.get().identity!)).rejects.toThrow()
    await saveRouteSettings(routes)
    native.disk.set('evaclean.routes.v1', JSON.stringify({ ...routes, autoSwitch: 'yes' }))
    expect(await loadRouteSettings()).toEqual(EMPTY_ROUTES)
    await app.get().bootstrap()
    expect(native.request).not.toHaveBeenCalled()
  })

  it('persists all three addresses and switch before sign-in, restores natively and clears on demand', async () => {
    const first = store()
    await first.get().bootstrap()
    expect(await first.get().saveRoutes({ ...routes, baseUrl: '  PRIMARY.example.invalid/ ' })).toEqual(routes)
    const restarted = store()
    activateRoutes(EMPTY_ROUTES)
    await restarted.get().bootstrap()
    expect(restarted.get().routes).toEqual(routes)
    expect(restarted.get().config?.baseUrl).toBe(primary)
    expect(currentBackup()).toBe(backup)
    expect(native.targets).toHaveBeenLastCalledWith(primary, lan, backup)
    expect(await restarted.get().saveRoutes({ ...routes, autoSwitch: false })).toMatchObject({ autoSwitch: false })
    expect((await loadRouteSettings()).autoSwitch).toBe(false)
    await expect(serverRouteFor(primary)!.resolve()).resolves.toBe(primary)
    expect(await restarted.get().saveRoutes(EMPTY_ROUTES)).toEqual(EMPTY_ROUTES)
    expect(native.targets).toHaveBeenLastCalledWith('', '', '')
    expect(currentBackup()).toBe('')
    expect(await loadRouteSettings()).toEqual(EMPTY_ROUTES)
    expect(native.request).not.toHaveBeenCalled()
    expect([...native.disk.keys()].every(key => key.startsWith('evaclean.'))).toBe(true)
  })

  it('keeps credentials separate by role, URL and handset, revoking only the changed route', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes(routes)
    const credentials: DeviceCredentials = {
      account: 'test', deviceId: 'phone', authorizationMethod: 'account', serverUrl: primary,
      accessToken: 'primary-test', refreshToken: 'test-renew', accessTokenExpiresAt: Date.now() + 100_000,
      refreshTokenExpiresAt: Date.now() + 200_000,
    }
    await saveDeviceCredentials(credentials)
    await saveBackupCredentials({ ...credentials, serverUrl: backup, accessToken: 'backup-test' })
    expect(await loadBackupCredentials(primary, 'phone')).toBeUndefined()
    expect(await loadBackupCredentials(backup, 'another')).toBeUndefined()
    expect(await loadDeviceCredentials(backup, 'phone')).toBeUndefined()
    expect(await loadBackupCredentials(backup, 'phone')).toMatchObject({ accessToken: 'backup-test' })
    await app.get().saveRoutes({ ...routes, backupUrl: 'https://new.example.invalid' })
    expect(await loadBackupCredentials(backup, 'phone')).toBeUndefined()
    expect(await loadDeviceCredentials(primary, 'phone')).toEqual(credentials)
    await app.get().saveRoutes(EMPTY_ROUTES)
    expect(await loadDeviceCredentials(primary, 'phone')).toBeUndefined()
    expect(native.request).not.toHaveBeenCalled()
  })

  it('drops all registrations and the optional balance settings on sign-out while retaining routes', async () => {
    await saveRouteSettings(routes)
    native.disk.set('evaclean.deepseek-balance-config.v1', '{}')
    native.disk.set('evaclean.backup-credentials.v1', JSON.stringify({ serverUrl: backup, deviceId: 'phone' }))
    expect(await loadBackupCredentials(backup, 'phone')).toBeDefined()
    await clearLocalData(true)
    expect([...native.disk.keys()]).toEqual(['evaclean.routes.v1'])
    await clearLocalData()
    expect(native.disk.size).toBe(0)
  })

  it('rejects credentials from an old primary after that address becomes the backup', async () => {
    activateRoutes(routes)
    const old = new RemoteServerApi(primary, 'test-token')
    activateRoutes({ ...routes, baseUrl: backup, backupUrl: primary })
    await expect(old.listDevices()).rejects.toThrow()
    await expect(new RemoteServerApi(primary, 'stale-token').listDevices()).rejects.toThrow()
    expect(native.request).not.toHaveBeenCalled()
  })

  it('rejects credentials, external HTTP, malformed URLs and conflicting origins before changing targets', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes(routes)
    for (const change of [
      { baseUrl: 'https://user:secret@remote.example.invalid' },
      { baseUrl: 'http://public.example.invalid' },
      { baseUrl: 'https://bad.example.invalid?query' },
      { lanUrl: primary + '/alias' }, { backupUrl: lan },
    ]) {
      expect(() => normalizeRoutes({ ...routes, ...change })).toThrow()
      expect(await app.get().saveRoutes({ ...routes, ...change })).toBeUndefined()
    }
    expect(native.targets).toHaveBeenCalledTimes(2)
    expect(await loadRouteSettings()).toEqual(routes)
  })
})

describe('Portable route settings', () => {
  const main = { id: 'public', name: 'Primary', realm_id: 'main', kind: 'public', endpoint: primary, priority: 5 }
  const alias = { ...main, id: 'local', kind: 'lan', priority: 1, endpoint: lan }
  const fallback = { ...alias, id: 'second', realm_id: 'other', endpoint: backup, priority: 2 }
  const picked = { canceled: false, assets: [{ uri: 'file:///cache/DocumentPicker/picked.json' }] }

  it('round-trips only explicitly saved connection fields and restores them on the next start', async () => {
    const first = store()
    await first.get().bootstrap()
    const input = { ...routes, autoSwitch: false, account: 'example', deviceId: 'ignored' }
    files.folder.mockResolvedValueOnce({ granted: true, directoryUri: 'content://folder' })
    files.create.mockResolvedValueOnce('content://file')
    await expect(exportRouteFile(input)).resolves.toBe(true)
    const exported = files.write.mock.calls[0]![1] as string
    expect(JSON.parse(exported)).toEqual({ schemaVersion: 1, ...routes, autoSwitch: false })
    files.pick.mockResolvedValueOnce(picked)
    files.info.mockResolvedValueOnce({ exists: true, size: exported.length })
    files.read.mockResolvedValueOnce(exported)
    const draft = await pickRouteFile(EMPTY_ROUTES)
    expect(files.remove).toHaveBeenCalledWith(picked.assets[0]!.uri, { idempotent: true })
    expect(draft?.routes).toEqual({ ...routes, autoSwitch: false })
    expect(await loadRouteSettings()).toEqual(EMPTY_ROUTES)
    expect(native.targets).toHaveBeenCalledTimes(1)
    await first.get().saveRoutes(draft!.routes, 'file')
    const next = store()
    await next.get().bootstrap()
    expect(next.get().routes).toEqual(draft?.routes)
    expect(native.targets).toHaveBeenLastCalledWith(primary, lan, backup)
    expect(native.request).not.toHaveBeenCalled()
  })

  it.each(['https://obsolete.example.invalid/manifest', 'file:///tmp/example', '', null])(
    'ignores obsolete update addresses on import and restart, including invalid values', async otaUrl => {
      for (const settings of [routes, withPaths(routes, orderedPaths(routes))]) {
        const next = { ...settings, otaUrl }
        const text = JSON.stringify({ ...next, schemaVersion: settings.paths ? 2 : 1 })
        const restored = parseRouteFile(text, EMPTY_ROUTES).routes
        expect(restored).toEqual(settings)
        expect(encodeRouteFile(next)).not.toContain('otaUrl')
        native.disk.set('evaclean.routes.v1', JSON.stringify(next))
        const app = store()
        await app.get().bootstrap()
        expect(app.get().routes).toEqual(settings)
        expect(native.request).not.toHaveBeenCalled()
        await app.get().saveRoutes(restored, 'file')
        expect(native.disk.get('evaclean.routes.v1')).not.toContain('otaUrl')
      }
    })

  it('binds update checks and confirmed downloads to the paired primary and rechecks device identity', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes(withPaths(routes, orderedPaths(routes)))
    const deviceId = app.get().identity!.deviceId
    const config = { baseUrl: primary, account: 'test' }
    app.set({ config, reauthRequired: false })
    const credentials: DeviceCredentials = {
      account: config.account, deviceId, serverUrl: primary, authorizationMethod: 'account',
      accessToken: 'test', refreshToken: 'test', accessTokenExpiresAt: Date.now() + 90_000, refreshTokenExpiresAt: Date.now() + 180_000,
    }
    await saveBackupCredentials({ ...credentials, serverUrl: backup })
    const session = pairedUpdate(app.get, 'denied')
    const send = vi.fn(async (baseUrl: string, authorization: string) => baseUrl === primary && authorization === credentials.accessToken)
    await expect(session.request(send)).rejects.toThrow('denied')
    expect(send).not.toHaveBeenCalled()
    await saveDeviceCredentials(credentials)
    await expect(session.request(send)).resolves.toBe(true)
    await saveDeviceCredentials({ ...credentials, account: 'another' })
    await expect(session.request(send)).rejects.toThrow('denied')
    credentials.accessToken = 'renewed'
    await saveDeviceCredentials(credentials)
    await expect(session.request(send)).resolves.toBe(true)
    app.set({ identity: { ...app.get().identity!, deviceId: 'replacement' } })
    await expect(session.request(send)).rejects.toThrow('denied')
    expect(send).toHaveBeenCalledTimes(2)
    expect(native.request).not.toHaveBeenCalled()
  })

  it('allows cached anonymous checks only during offline refresh of a valid pairing', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes({ ...EMPTY_ROUTES, baseUrl: primary })
    const config = { baseUrl: primary, account: 'test' }
    app.set({ config, reauthRequired: false })
    const credential: DeviceCredentials = {
      account: config.account, deviceId: app.get().identity!.deviceId, serverUrl: primary, authorizationMethod: 'account',
      accessToken: 'expired', accessTokenExpiresAt: 0, refreshToken: 'fixture', refreshTokenExpiresAt: Date.now() + 90_000,
    }
    await saveDeviceCredentials(credential)
    const session = pairedUpdate(app.get, 'denied')
    const send = vi.fn(async (url: string, value: string) => url === primary && value === '')
    native.request.mockRejectedValueOnce(new TypeError('offline'))
    await expect(session.request(send)).resolves.toBe(true)
    native.request.mockResolvedValueOnce(reply(primary + '/api/v1/auth/refresh', { error: { code: 'AUTH_INVALID' } }, 401))
    await expect(session.request(send)).rejects.toThrow('denied')
    await saveDeviceCredentials({ ...credential, refreshTokenExpiresAt: 0 })
    await expect(session.request(send)).rejects.toThrow('denied')
    expect(send).toHaveBeenCalledOnce()
  })

  it('rejects a pending check or download after a route switch, sign-out or authorization race', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes(routes)
    const config = { baseUrl: primary, account: 'test' }
    app.set({ config, reauthRequired: false })
    await saveDeviceCredentials({
      account: config.account, deviceId: app.get().identity!.deviceId, serverUrl: primary, authorizationMethod: 'account',
      accessToken: 'test', refreshToken: 'test', accessTokenExpiresAt: Date.now() + 90_000, refreshTokenExpiresAt: Date.now() + 180_000,
    })
    const session = pairedUpdate(app.get, 'denied')
    const send = vi.fn(async () => true)
    const pending = session.request(send)
    app.set({ reauthRequired: true })
    await expect(pending).rejects.toThrow('denied')
    app.set({ reauthRequired: false })
    activateRoutes({ ...routes, baseUrl: backup, backupUrl: primary })
    await expect(session.request(send)).rejects.toThrow('denied')
    expect(send).not.toHaveBeenCalled()
    expect(native.request).not.toHaveBeenCalled()
  })

  it('admits a private built-in relay and rejects unclear or policy-bearing QR routes', () => {
    const local = 'http://10.0.0.3:18090'
    const table = [[0, 'relay', local], [1, 'public', backup]]
    expect(pairingRoutes(local, JSON.stringify(table)).baseUrl).toBe(local)
    for (const row of [[1, 'lan', 'https://10.0.0.3:18090'], [1, 'public', 'http://10.0.0.9:18090'],
      [1, 'lan', backup + '/path/..'], [3, 'lan', primary], [1, 'lan', primary, { allow_http: true }],
      [1, 'lan', 'https://backup.example.invalid.'], [1, 'unknown', primary]]) {
      expect(() => pairingRoutes(local, JSON.stringify([...table, row]))).toThrow('INVALID_ROUTE_FILE')
    }
    expect(() => pairingRoutes(local, '{broken')).toThrow('INVALID_ROUTE_FILE')
    const tls = 'https://10.0.0.3'
    expect(() => pairingRoutes(tls, JSON.stringify([
      [0, 'relay', tls], [1, 'lan', 'http://10.0.0.3:443'],
    ]))).toThrow('INVALID_ROUTE_FILE')
  })

  it('imports four ordered QR paths while keeping the primary sign-in and backup separate', () => {
    const otherLan = 'http://10.0.0.18:18090'
    const list = [[1, 'lan', otherLan], [0, 'lan', lan], [1, 'public', backup], [0, 'zerotier', primary]]
    const settings = pairingRoutes(primary, JSON.stringify(list))
    expect(settings).toMatchObject(routes)
    expect(settings.paths?.map(p => [p.url, p.realm, p.anchor, p.overlay])).toEqual([
      [otherLan, 'r0', false, false], [lan, 'main', false, false],
      [backup, 'r0', true, false], [primary, 'main', true, true],
    ])
    expect(backupUrls(settings)).toEqual([backup])
    expect(() => pairingRoutes(backup, JSON.stringify(list))).toThrow()
    expect(() => pairingRoutes(primary, JSON.stringify([...list, list[1]]))).toThrow()
    expect(() => pairingRoutes(primary, JSON.stringify([...list, [1, 'lan', 'http://bad.example.org']]))).toThrow()
    const embeddedUser = new URL(lan)
    embeddedUser.username = 'demo'
    expect(() => pairingRoutes(primary, JSON.stringify([...list, [0, 'lan', embeddedUser.href]]))).toThrow()
  })

  it('keeps Hub route priority and separate registrations without importing a trust anchor', () => {
    const list = [fallback, { ...main, ca_pem: '-----BEGIN CERTIFICATE-----AA==-----END CERTIFICATE-----' },
      { ...fallback, id: 'disabled', enabled: false, priority: 0 }, alias]
    const current = { ...EMPTY_ROUTES, autoSwitch: false }
    const result = parseRouteFile(JSON.stringify(list), current)
    expect(result).toMatchObject({ hub: true, routes: { ...routes, autoSwitch: false } })
    expect(result.routes.paths?.map(row => [row.url, row.realm, row.anchor])).toEqual([
      [lan, 'main', false], [backup, 'r1', true], [primary, 'main', true],
    ])
    expect(encodeRouteFile(result.routes)).not.toContain('CERTIFICATE')
    const differentRealm = parseRouteFile(JSON.stringify([main, { ...fallback, priority: 9 }]), current)
    expect(differentRealm.routes).toMatchObject({ ...routes, lanUrl: '', autoSwitch: false })
    const minimal = [{ id: 'local', name: 'LAN', endpoint: primary }]
    expect(parseRouteFile(JSON.stringify(minimal), current).routes).toMatchObject({ ...current, baseUrl: primary })
  })

  it('round-trips multiple independent registrations in priority order', async () => {
    const extra = 'https://third.example.invalid'
    const local = 'https://198.51.100.70'
    const input = [
      { ...main, kind: 'zerotier', priority: 4 },
      { ...fallback, id: 'independent', kind: 'public', priority: 3 },
      { ...fallback, id: 'near', endpoint: local, priority: 0, force_relay: false },
      { ...alias, priority: 1 },
      { ...main, id: 'extra', realm_id: 'another', endpoint: extra, priority: 5 },
    ]
    const next = parseRouteFile(JSON.stringify(input), routes).routes
    expect(next.baseUrl).toBe(primary)
    expect(next.paths?.map(row => [row.url, row.anchor, row.overlay, row.direct])).toEqual([
      [local, false, false, false], [lan, false, false, false], [backup, true, false, false],
      [primary, true, true, false], [extra, true, false, false],
    ])
    expect(backupUrls(next)).toEqual([backup, extra])
    expect(parseRouteFile(encodeRouteFile(next), EMPTY_ROUTES).routes).toEqual(next)
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes(next, 'file')
    await store().get().bootstrap()
    expect(await loadRouteSettings()).toEqual(next)
    expect(native.routeTargets).toHaveBeenLastCalledWith(primary, next.paths!.map(({ url, overlay }) => ({ url, overlay })))
    expect(native.request).not.toHaveBeenCalled()

    const credentials: DeviceCredentials = {
      serverUrl: backup, account: 'test', deviceId: 'phone', authorizationMethod: 'account',
      accessToken: 'test', refreshToken: 'test', accessTokenExpiresAt: Date.now() + 10_000, refreshTokenExpiresAt: Date.now() + 20_000,
    }
    await saveBackupCredentials(credentials)
    await saveBackupCredentials({ ...credentials, serverUrl: extra })
    expect(await loadBackupCredentials(backup, 'phone')).toEqual(credentials)
    expect((await loadBackupCredentials(extra, 'phone'))?.serverUrl).toBe(extra)
    const altered = withPaths(next, next.paths!.map(row => row.url === local ? { ...row, url: 'https://changed.example.invalid' } : row))
    await app.get().saveRoutes(altered, 'file')
    expect(await loadBackupCredentials(backup, 'phone')).toBeUndefined()
    expect((await loadBackupCredentials(extra, 'phone'))?.serverUrl).toBe(extra)
  })

  it('denies misplaced aliases, duplicate origins and unapproved URL fields before saving', () => {
    const paths = orderedPaths(routes)
    const malformed = [
      [...paths, { ...paths[0]!, url: primary + '/other' }],
      [...paths, { ...paths[0]!, realm: 'unregistered', url: 'https://third.example.invalid' }],
      [...paths, { ...paths[1]!, url: 'https://another.example.invalid' }],
      [...paths, { ...paths[0]!, url: 'https://other.example.invalid', credentials: {} }],
      [{ ...paths[1]!, url: 'http://external.example.invalid' }],
    ]
    for (const rows of malformed) {
      expect(() => normalizeRoutes(withPaths(routes, rows))).toThrow()
    }
  })

  it('restricts independent aliases to their own registration and retires old API instances', async () => {
    const alias = 'https://backup-local.example.invalid'
    const paths = [{ url: alias, realm: 'backup', anchor: false, overlay: false, direct: false }, ...orderedPaths(routes)]
    activateRoutes(withPaths(routes, paths))
    const api = new RemoteServerApi(backup, 'test', undefined, 1_000, undefined, 'backup')
    native.request.mockResolvedValueOnce(reply(alias + '/health', { status: 'ok' }))
      .mockResolvedValueOnce(reply(alias + '/api/v1/turn/credentials?connection_id=example', { iceServers: [] }))
    await api.turnCredentials('example')
    expect(native.request.mock.calls.map(call => call[0])).toEqual([alias + '/health', alias + '/api/v1/turn/credentials?connection_id=example'])
    await expect(api.turnCredentials('example', lan)).rejects.toThrow()
    activateRoutes(routes)
    await expect(api.turnCredentials('example')).rejects.toThrow()
    expect(native.request).toHaveBeenCalledTimes(2)
  })

  it('requires Hub opt-in for private HTTP and never weakens public HTTPS or trusts an imported CA', () => {
    const read = (endpoint: string, extra = {}) =>
      parseRouteFile(JSON.stringify([{ ...main, endpoint, ...extra }]), EMPTY_ROUTES).routes.baseUrl
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(read('http://' + host)).toBe('http://' + host)
    }
    for (const host of ['10.0.0.1', '172.16.0.1', '100.64.0.1', '169.254.0.1', '[fd00::1]', '[fe80::1]']) {
      const endpoint = 'http://' + host
      expect(() => read(endpoint)).toThrow('INVALID_ROUTE_FILE')
      expect(() => read(endpoint, { allow_http: false })).toThrow('INVALID_ROUTE_FILE')
      expect(read(endpoint, { allow_http: true })).toBe(endpoint)
    }
    expect(read(primary, { allow_http: true })).toBe(primary)
    expect(() => read(primary, { allow_http: 'true' })).toThrow('INVALID_ROUTE_FILE')
    expect(() => read('http://public.example.invalid', { allow_http: true })).toThrow('INVALID_ROUTE_FILE')
    expect(() => read('http://localhost', { allow_http: true, ca_pem: '-----BEGIN CERTIFICATE-----AA==-----END CERTIFICATE-----' }))
      .toThrow('INVALID_ROUTE_FILE')
    expect(native.request).not.toHaveBeenCalled()
  })

  it('rejects malformed, unauthorized or conflicting input without reflecting any file content', () => {
    const mobile = JSON.parse(encodeRouteFile(routes))
    for (const data of [
      {}, [], { ...mobile, schemaVersion: 2 }, { ...mobile, deviceId: 'not-allowed' },
      { ...mobile, account: 'untrusted' }, { ...mobile, backupUrl: lan },
      [{ ...main, endpoint: primary + '?auth=hidden' }], [{ ...main, enabled: false }],
      [{ ...main, credentials: {} }], [{ ...main, ca_pem: 'not public' }],
      [main, { ...fallback, endpoint: primary }], [main, { ...alias, id: main.id }],
    ]) expect(() => parseRouteFile(JSON.stringify(data), routes)).toThrow('INVALID_ROUTE_FILE')
    expect(() => parseRouteFile('untrusted data', routes)).toThrow('INVALID_ROUTE_FILE')
    expect(native.targets).not.toHaveBeenCalled()
    expect(native.request).not.toHaveBeenCalled()
  })

  it('cancels without side effects and discards corrupt or oversize cache copies', async () => {
    files.folder.mockResolvedValueOnce({ granted: false })
    expect(await exportRouteFile(routes)).toBe(false)
    expect(files.create).not.toHaveBeenCalled()
    files.pick.mockResolvedValueOnce({ canceled: true })
    expect(await pickRouteFile(routes)).toBeUndefined()
    files.pick.mockResolvedValueOnce(picked).mockResolvedValueOnce(picked)
    files.info.mockResolvedValueOnce({ exists: true, size: 256 * 1024 + 1 }).mockResolvedValueOnce({ exists: true, size: 1 })
    await expect(pickRouteFile(routes)).rejects.toThrow('INVALID_ROUTE_FILE')
    expect(files.read).not.toHaveBeenCalled()
    files.read.mockResolvedValueOnce('{')
    await expect(pickRouteFile(routes)).rejects.toThrow('INVALID_ROUTE_FILE')
    expect(files.remove).toHaveBeenCalledTimes(2)
    expect(native.request).not.toHaveBeenCalled()
  })

  it('never gives an imported LAN alias the previous session even when the primary is unchanged', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes({ ...routes, lanUrl: '' })
    const deviceId = app.get().identity!.deviceId
    await saveServerConfig({ baseUrl: primary, account: 'test' })
    await saveDeviceCredentials({
      account: 'test', deviceId, serverUrl: primary, authorizationMethod: 'account',
      accessToken: 'test', refreshToken: 'test', accessTokenExpiresAt: 0, refreshTokenExpiresAt: 0,
    })
    app.set({ config: { baseUrl: primary, account: 'test' }, account: 'test', reauthRequired: false })
    const imported = parseRouteFile(JSON.stringify([alias, main, fallback]), routes)
    expect(await loadDeviceCredentials(primary, deviceId)).toBeDefined()
    await app.get().saveRoutes(imported.routes, 'file')
    expect(app.get().routes).toEqual(imported.routes)
    expect(app.get().reauthRequired).toBe(true)
    expect(await loadDeviceCredentials(primary, deviceId)).toBeUndefined()
    expect(native.request).not.toHaveBeenCalled()
  })
})

describe('Anonymous probes and transition safety', () => {
  it('requires same-origin success and never attaches credentials to probes', async () => {
    const health = lan + '/health'
    for (const result of [
      reply(health, { status: 'ok' }, 200, true), reply(backup + '/health', { status: 'ok' }),
      reply(health, { status: 'error' }), reply(health, { status: 'ok' }, 503),
    ]) {
      const request = vi.fn<typeof fetch>().mockResolvedValue(result)
      const route = new ServerRoute(routes, request)
      expect(await Promise.all([route.resolve(), route.resolve()])).toEqual([primary, primary])
      expect(request).toHaveBeenCalledOnce()
      expect(request).toHaveBeenCalledWith(health, expect.objectContaining({ redirect: 'error', credentials: 'omit' }))
      expect(request.mock.calls[0]?.[1]).not.toHaveProperty('headers')
    }
    native.request.mockResolvedValueOnce(reply(health, { status: 'ok' }))
    expect(await testRemoteUrl(lan)).toBe(true)
  })

  it('limits explicit backup registration to its own credentials and exact origin', async () => {
    const app = store()
    await app.get().bootstrap()
    await app.get().saveRoutes(routes)
    const config = { baseUrl: primary, account: 'test' }
    const { enrollBackup } = await import('../src/services/backup-session')
    const login = backup + '/api/v1/auth/login'
    const register = backup + '/api/v1/devices/register'
    const now = Date.now()
    native.request.mockResolvedValueOnce(reply(login, {
      account: 'test', token: 'only-for-enrollment', isAdmin: false, expiresAt: now + 60_000,
    })).mockResolvedValueOnce(reply(register, {
      accessToken: 'registered-test-token', accessTokenExpiresAt: now + 60_000,
      refreshToken: 'registered-renew-token', refreshTokenExpiresAt: now + 120_000,
    }))
    await enrollBackup(config, app.get().identity!, 'sample')
    expect(native.request.mock.calls.map(call => call[0])).toEqual([login, register])
    expect(native.request.mock.calls[0]?.[1]?.headers).not.toHaveProperty('Authorization')
    expect(native.request.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer only-for-enrollment' })
    expect(await loadDeviceCredentials(primary, 'phone')).toBeUndefined()
    expect(await loadBackupCredentials(backup, 'phone')).toMatchObject({ accessToken: 'registered-test-token' })
    expect([...native.disk.values()].join(' ')).not.toContain('only-for-enrollment')
    expect([...native.disk.values()].join(' ')).not.toContain('sample')
  })

  it('falls back before login when the first ranked registration URL is offline', async () => {
    const ordered = orderedPaths(routes)
    const settings = withPaths(routes, [ordered[1]!, ordered[0]!, ordered[2]!])
    const seen: string[] = []
    const router = new ServerRoute(settings, async (input, init) => {
      seen.push(String(input))
      expect(init?.credentials).toBe('omit')
      expect(init?.headers).toBeUndefined()
      if (String(input).startsWith(primary)) throw new TypeError('unavailable')
      return reply(String(input), { status: 'ok' })
    })
    await expect(Promise.all([router.resolve(), router.resolve()])).resolves.toEqual([lan, lan])
    expect(seen).toEqual([primary + '/health', lan + '/health'])
  })

  it('bounds a hung alias and discards a successful but stale probe after clearing', async () => {
    vi.useFakeTimers()
    native.request.mockImplementationOnce(() => new Promise<Response>(() => undefined))
    activateRoutes(routes)
    const route = serverRouteFor(primary)!
    const pending = route.resolve()
    await vi.dynamicImportSettled()
    await vi.advanceTimersByTimeAsync(1_200)
    await expect(pending).resolves.toBe(primary)
    expect(native.request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    route.invalidate()
    native.request.mockResolvedValueOnce(reply(lan + '/health', { status: 'ok' }))
    const stale = route.resolve()
    activateRoutes(EMPTY_ROUTES)
    await expect(stale).rejects.toThrow()
  })

  it('does not replay a mutation when a verified alias drops and blocks retired requests', async () => {
    activateRoutes(routes)
    const api = new RemoteServerApi(primary, 'test-bearer')
    const path = '/api/v1/account/devices/device'
    native.request.mockResolvedValueOnce(reply(lan + '/health', { status: 'ok' }))
      .mockRejectedValueOnce(new TypeError('Link dropped after send'))
      .mockResolvedValueOnce(reply(primary + path, { name: 'test' }))
    await expect(api.renameAccountDevice('device', 'test')).rejects.toMatchObject({ code: 'CONNECTION_FAILED' })
    expect(native.request.mock.calls.map(call => call[0])).toEqual([lan + '/health', lan + path])
    expect(await api.renameAccountDevice('device', 'test')).toEqual({ name: 'test' })
    expect(native.request.mock.calls[2]?.[0]).toBe(primary + path)
    activateRoutes(EMPTY_ROUTES)
    await expect(api.listDevices()).rejects.toThrow()
    expect(native.request).toHaveBeenCalledTimes(3)
  })
})
