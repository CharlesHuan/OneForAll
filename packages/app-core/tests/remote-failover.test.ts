import { afterEach, describe, expect, it, vi } from 'vitest'
import { withWorkspaceUpload } from '../src/services/workspace-upload-activity'
import { activateRoutes, backupRouteFor, EMPTY_ROUTES, serverRouteFor, type RouteSettings } from '../src/services/server-route'
import { matchesPinnedHost } from '../src/services/backup-session'
import type { AndroidConnectionOptions } from '../src/services/connection'
import { createConnectionActions } from '../src/state/connection-actions'
import type { SessionAccess } from '../src/state/session-runtime'
import { initialData, type AppState } from '../src/state/store-state'
import type { RemoteDevice, RemoteSession } from '../src/types'

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(), refreshBackup: vi.fn(), primary: vi.fn(), primaryDevice: vi.fn(),
}))
vi.mock('../src/services/backup-session', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/backup-session')>(),
  findBackupHost: mocks.lookup,
  authenticateBackup: mocks.refreshBackup,
}))
vi.mock('../src/services/server-session', () => ({ serverSession: { authenticate: mocks.primary } }))
vi.mock('../src/services/browse-memory', () => ({
  browseScope: () => 'test', useBrowseMemory: { getState: () => ({ catalogs: {} }) },
}))
vi.mock('../src/services/storage', () => ({ saveLastConnectedDeviceId: async () => undefined }))
vi.mock('../src/state/session-actions', () => ({}))

const host: RemoteDevice = {
  deviceId: 'test-host', platform: 'linux', name: 'Test Host', role: 'host',
  identityKey: 'pinned-host-key', membershipId: 'test-member', trusted: true, online: true,
}
const selectedSession: RemoteSession = {
  sessionId: 'codex:thread', title: 'Existing thread', backend: 'codex',
  running: false, blank: false, updatedAt: 123,
}
const primary = 'https://primary.example.invalid'
const lan = 'https://192.0.2.10'
const backup = 'https://backup.example.invalid'
const backupSession = { api: { baseUrl: backup }, credentials: { accessToken: 'backup-test' } }

function fixture(changes: Partial<RouteSettings> = {}) {
  const routes = { ...EMPTY_ROUTES, baseUrl: primary, lanUrl: lan, backupUrl: backup, ...changes }
  activateRoutes(routes)
  const resolve = vi.spyOn(serverRouteFor(primary)!, 'resolve').mockResolvedValue(routes.autoSwitch ? lan : primary)
  mocks.lookup.mockResolvedValue(backupSession)
  mocks.refreshBackup.mockResolvedValue(backupSession)
  mocks.primary.mockResolvedValue({ api: { deviceFor: mocks.primaryDevice }, credentials: { accessToken: 'primary-test' } })
  mocks.primaryDevice.mockResolvedValue(host)
  const unavailable = new Set<string>()
  const connect = vi.fn(async (
    origin: string, _identity: unknown, _host: RemoteDevice, _token: string, _frame: unknown, options: AndroidConnectionOptions,
  ) => {
    if (unavailable.has(origin)) {
      options.onClose?.({ retryable: true })
      throw new Error('Test connection lost')
    }
  })
  const openSession = vi.fn(async () => true)
  const sendMessage = vi.fn()
  let state = {
    ...initialData(), routes, config: { baseUrl: primary, account: 'test' },
    identity: { deviceId: 'phone' }, selectedDevice: host, selectedSession, sessions: [selectedSession],
    backupEnrolled: true, openSession, sendMessage,
    connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false } },
  } as unknown as AppState
  const connection = {
    prepareConnection: vi.fn(), close: vi.fn(), connect,
    requireProxy: () => ({ hostDescribe: async () => ({ version: 'test' }) }),
    getNetworkDetails: async () => undefined,
    hasSessionEvents: () => true, hasCodex: () => true,
    hasCursor: () => false, hasPi: () => false, hasAntigravity: () => false, hasOpencode: () => false,
    hasClaude: () => false, hasHermes: () => false, hasKimi: () => false,
    getStats: () => ({ mode: 'Relay', connected: true }),
  }
  const runtime = {
    connection, connectionGeneration: 0, sessionLoadGeneration: 0,
    clearHarnessCatalogSync: vi.fn(), closeActiveCodexStream: vi.fn(), closeActiveCursorStream: vi.fn(),
    offlineOnlySessionIds: new Set(),
  } as unknown as SessionAccess['runtime']
  const get = () => state
  const set: SessionAccess['set'] = update => { state = { ...state, ...typeof update === 'function' ? update(state) : update } }
  set(createConnectionActions({ get, set, runtime }))
  return { get, set, connect, openSession, sendMessage, unavailable, resolve }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  activateRoutes(EMPTY_ROUTES)
})

describe('Remote failover and recovery', () => {
  it('does not turn offline recovery timers into a recurring route poll', async () => {
    const f = fixture({ autoSwitch: false })
    const refreshRouteSubscription = vi.fn()
    const subscription = { publicKey: 'A'.repeat(43), managed: [primary] }
    f.set({ refreshRouteSubscription, routes: { ...f.get().routes, subscription } })
    f.unavailable.add(primary)
    expect(await f.get().reconnect({ automatic: true })).toBe(false)
    expect(await f.get().reconnect({ automatic: true })).toBe(false)
    expect(refreshRouteSubscription).toHaveBeenCalledOnce()
    expect(await f.get().reconnect()).toBe(false)
    expect(refreshRouteSubscription).toHaveBeenCalledTimes(2)
    f.unavailable.clear()
    expect(await f.get().reconnect({ automatic: true })).toBe(true)
    expect(refreshRouteSubscription).toHaveBeenCalledTimes(2)
    f.connect.mock.calls.at(-1)![5].onClose?.({ retryable: true })
    expect(await f.get().reconnect({ automatic: true })).toBe(true)
    expect(refreshRouteSubscription).toHaveBeenCalledTimes(3)
  })

  it('refreshes before selecting a connection path and never tries a retired backup on reconnect', async () => {
    const f = fixture()
    const subscription = { publicKey: 'A'.repeat(43), managed: [primary, backup] }
    f.set({ routes: { ...f.get().routes, subscription } })
    const refreshRouteSubscription = vi.fn(async () => {
      const routes = { ...EMPTY_ROUTES, baseUrl: primary }
      activateRoutes(routes)
      f.set({ routes, backupEnrolled: false, enrolledBackups: [] })
    })
    f.set({ refreshRouteSubscription })
    expect(await f.get().reconnect()).toBe(true)
    expect(refreshRouteSubscription).toHaveBeenCalledOnce()
    expect(f.connect.mock.calls.map(([origin]) => origin)).toEqual([primary])
    expect(mocks.lookup).not.toHaveBeenCalled()
    expect(f.openSession).toHaveBeenCalledOnce()
  })

  it('uses the same account on its LAN alias and switches to separately enrolled backup only after both fail', async () => {
    const f = fixture()
    f.unavailable.add(lan)
    f.unavailable.add(primary)
    expect(await f.get().reconnect()).toBe(true)
    expect(f.connect.mock.calls.map(([origin, , , token]) => [origin, token])).toEqual([
      [lan, 'primary-test'], [primary, 'primary-test'], [backup, 'backup-test'],
    ])
    expect(f.get().remoteRoute).toBe('backup')
    expect(f.get().config?.baseUrl).toBe(primary)
    expect(f.openSession.mock.calls).toEqual([[selectedSession, { fillCompletedTurn: false }]])
    expect(f.sendMessage).not.toHaveBeenCalled()
    const active = f.connect.mock.calls[2]![5]
    expect(await active.refreshAccessToken?.()).toBe('backup-test')
    expect(mocks.refreshBackup).toHaveBeenCalledOnce()
    active.onClose?.({ retryable: true })
    expect(f.get().connection.phase).toBe('offline')
    expect(f.get().remoteRoute).toBeUndefined()
    f.unavailable.delete(primary)
    expect(await f.get().reconnect()).toBe(true)
    expect(f.get().remoteRoute).toBe('primary')
    expect(f.openSession).toHaveBeenCalledTimes(2)
    expect(f.sendMessage).not.toHaveBeenCalled()
  })

  it('does not erase the main login when the backup session is revoked', async () => {
    const f = fixture()
    f.unavailable.add(lan)
    f.unavailable.add(primary)
    const requireReauth = vi.fn()
    f.set({ requireReauth })
    const regular = f.connect.getMockImplementation()!
    f.connect.mockImplementation(async (...args) => {
      if (args[0] === backup) throw Object.assign(new Error('Backup revoked'), { code: 'DEVICE_REVOKED' })
      await regular(...args)
    })
    expect(await f.get().reconnect()).toBe(false)
    expect(f.get().backupEnrolled).toBe(false)
    expect(f.get().config?.account).toBe('test')
    expect(requireReauth).not.toHaveBeenCalled()
  })

  it('never attempts the backup when switching is disabled or enrollment is absent', async () => {
    for (const autoSwitch of [true, false]) {
      const f = fixture({ autoSwitch })
      if (autoSwitch) f.set({ backupEnrolled: false })
      f.unavailable.add(primary)
      f.unavailable.add(lan)
      expect(await f.get().reconnect()).toBe(false)
      expect(f.connect.mock.calls.map(call => call[0])).toEqual(autoSwitch ? [lan, primary] : [primary])
      expect(mocks.lookup).not.toHaveBeenCalled()
      expect(f.openSession).not.toHaveBeenCalled()
      expect(f.get().connection.phase).toBe('offline')
    }
  })

  it('returns to a verified preferred route when idle, without replaying a prompt or disrupting a turn', async () => {
    const f = fixture()
    f.set({
      remoteRoute: 'backup', connection: { phase: 'connected', stats: { mode: 'Relay', connected: true } },
      selectedSession: { ...selectedSession, running: true },
    })
    await f.get().preferPrimary(true)
    expect(mocks.primaryDevice).not.toHaveBeenCalled()
    expect(f.connect).not.toHaveBeenCalled()
    f.set({ selectedSession })
    mocks.primaryDevice.mockResolvedValueOnce({ ...host, identityKey: 'other-key' })
    await f.get().preferPrimary(true)
    expect(f.connect).not.toHaveBeenCalled()
    await f.get().preferPrimary(true)
    expect(f.get().remoteRoute).toBe('lan')
    expect(f.openSession.mock.calls).toEqual([[selectedSession, { fillCompletedTurn: false }]])
    expect(f.sendMessage).not.toHaveBeenCalled()
  })

  it('ignores a delayed backup authorization after disconnect supersedes the generation', async () => {
    const f = fixture()
    f.unavailable.add(lan)
    f.unavailable.add(primary)
    let resolve!: (value: typeof backupSession) => void
    mocks.lookup.mockReturnValueOnce(new Promise(complete => { resolve = complete }))
    const pending = f.get().reconnect()
    await vi.waitFor(() => expect(mocks.lookup).toHaveBeenCalledOnce())
    f.set({ connection: { phase: 'disconnected', stats: { mode: 'Disconnected', connected: false } } })
    // Supersede the pending connection using a new attempt, not a stale completion.
    f.unavailable.clear()
    expect(await f.get().connectDevice(host)).toBe(true)
    resolve(backupSession)
    await expect(pending).resolves.toBe(false)
    expect(f.get().remoteRoute).toBe('lan')
    expect(f.openSession).not.toHaveBeenCalled()
    expect(f.connect.mock.calls.every(call => call[0] !== backup)).toBe(true)
  })

  it('follows custom four-path order and selects only the correct realm credentials', async () => {
    const localBackup = 'https://backup-lan.example.invalid'
    const paths = [
      { url: localBackup, realm: 'other', anchor: false, overlay: false, direct: true },
      { url: lan, realm: 'main', anchor: false, overlay: false, direct: false },
      { url: backup, realm: 'other', anchor: true, overlay: false, direct: false },
      { url: primary, realm: 'main', anchor: true, overlay: true, direct: false },
    ]
    const f = fixture({ paths })
    vi.spyOn(serverRouteFor(primary)!, 'candidates').mockResolvedValue([lan, primary])
    vi.spyOn(backupRouteFor(backup)!, 'candidates').mockResolvedValue([localBackup, backup])
    for (const url of [localBackup, lan, backup]) f.unavailable.add(url)
    expect(await f.get().reconnect()).toBe(true)
    expect(f.connect.mock.calls.map(([url, , , key, , options]) => [url, key, options.forceRelay])).toEqual([
      [localBackup, 'backup-test', false], [lan, 'primary-test', true],
      [backup, 'backup-test', true], [primary, 'primary-test', true],
    ])
    expect(f.get().activeRouteUrl).toBe(primary)
    expect(f.sendMessage).not.toHaveBeenCalled()
    const fixed = fixture({ paths, autoSwitch: false })
    expect(await fixed.get().reconnect()).toBe(true)
    expect(fixed.connect.mock.calls.map(([url]) => url)).toEqual([primary])
  })

  it('skips missing registrations and never changes routes during an upload', async () => {
    const extra = 'https://other.example.invalid'
    const paths = [
      { url: extra, realm: 'independent', anchor: true, overlay: false, direct: false },
      { url: backup, realm: 'backup', anchor: true, overlay: false, direct: false },
      { url: primary, realm: 'main', anchor: true, overlay: true, direct: false },
    ]
    const f = fixture({ paths, lanUrl: '', backupUrl: extra })
    f.set({ enrolledBackups: [backup] })
    expect(await f.get().reconnect()).toBe(true)
    expect(f.connect.mock.calls.map(([url]) => url)).toEqual([backup])
    expect(mocks.lookup.mock.calls[0]?.[3]).toBe(backup)
    f.set({ activeRouteUrl: primary })
    await withWorkspaceUpload(async () => f.get().preferPrimary(true))
    expect(mocks.lookup).toHaveBeenCalledTimes(1)
  })

  it('rejects untrusted, renamed identities and non-Host backup peers', () => {
    const descriptor = { ...host, role: 'host' as const }
    expect(matchesPinnedHost(host, descriptor)).toBe(true)
    expect(matchesPinnedHost({ ...host, trusted: false }, descriptor)).toBe(false)
    expect(matchesPinnedHost(host, { ...descriptor, deviceId: 'other-host' })).toBe(false)
    expect(matchesPinnedHost(host, { ...descriptor, identityKey: 'other-key' })).toBe(false)
    expect(matchesPinnedHost(host, { ...descriptor, role: 'client' })).toBe(false)
  })
})
