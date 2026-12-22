import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { generateKeyPair, identityFingerprint } from '../packages/crypto/dist/index.js'
import { RemoteServerApi } from '../packages/app-core/src/services/api'
import { AndroidRemoteConnection } from '../packages/app-core/src/services/connection'

// Node has no Expo native accelerator or phone keychain. Use the app's JS
// crypto implementation and an empty set of saved compactions.
vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
vi.mock('../packages/app-core/src/services/storage', () => ({ loadCompactionRecords: async () => ({}) }))

// test_remote_e2e.py starts and owns both processes and supplies one-use credentials.
it.skipIf(!process.env.EVA_E2E_PORT)('connects the Android client to the standalone Host via Relay', async () => {
  const port = Number(process.env.EVA_E2E_PORT)
  expect(Number.isInteger(port) && port > 0 && port <= 65535).toBe(true)
  const base = `http://127.0.0.1:${port}`
  const account = process.env.EVA_E2E_ACCOUNT!
  const password = process.env.EVA_E2E_PASSWORD!
  const hostId = process.env.EVA_E2E_HOST!
  const api = new RemoteServerApi(base, undefined, fetch)
  await api.health()
  // Check only status codes so a regression cannot print a returned token.
  const wrongLogin = await api.loginAccount(randomUUID(), password).then(() => 200, e => e.status)
  expect(wrongLogin).toBe(401)
  const login = await api.loginAccount(account, password)
  const identity = { ...generateKeyPair(), deviceId: randomUUID(), name: 'Mobile', platform: 'android' as const }
  const registered = await api.registerDevice(identity, login.token)
  const wrongDevice = await api.refreshToken(hostId, registered.refreshToken).then(() => 200, e => e.status)
  expect(wrongDevice).toBe(401)
  const { accessToken } = await api.refreshToken(identity.deviceId, registered.refreshToken)
  const devices = new RemoteServerApi(base, accessToken, fetch)
  const wrongPeer = await devices.deviceFor(identity.deviceId).then(() => 200, e => e.status)
  expect(wrongPeer).toBe(403)
  const hosts = await devices.listDevices()
  expect(hosts.map(h => [h.deviceId, h.name, h.online])).toEqual([[hostId, 'Test-PC', true]])
  const peer = await devices.deviceFor(hostId)
  expect(peer.deviceId).toBe(hostId)
  expect(peer.role).toBe('host')
  expect(identityFingerprint(peer.identityKey)).toBe(process.env.EVA_E2E_FINGERPRINT)
  const host = { ...hosts[0]!, identityKey: peer.identityKey, trusted: true }
  const gateway = await devices.discoverHostGateway(hostId)
  expect(gateway).toBe(base)

  const connection = new AndroidRemoteConnection()
  const onSecureHandshake = vi.fn()
  try {
    await connection.connect(gateway, identity, host, accessToken, () => {}, {
      forceRelay: true, onSecureHandshake,
    })
    expect(onSecureHandshake).toHaveBeenCalledOnce()
    expect(connection.getStats()).toMatchObject({ connected: true, mode: 'Relay' })
    const description = await connection.rpc<{ capabilities: string[] }>('harness.transport.describe', {})
    expect(description.capabilities).toContain('workspace.upload.v1')
    expect(await connection.checkHealth()).toBe(true)
    expect(connection.getStats()!.bytesSent).toBeGreaterThan(0)
    expect(connection.getStats()!.bytesReceived).toBeGreaterThan(0)
  } finally {
    await connection.close()
  }
  expect(await connection.checkHealth()).toBe(false)
}, 45_000)
