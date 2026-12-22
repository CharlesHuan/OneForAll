import { afterEach, expect, test, vi } from 'vitest'
import { monitorZeroTier, type ZeroTierModule, type ZeroTierSnapshot, type ZeroTierStatus } from '../src/services/zero-tier'

const initial: ZeroTierStatus = { state: 'off', enabled: false, networkId: '', hasPlanet: false, hasMoon: false }
afterEach(() => { vi.useRealTimers() })

function fixture() {
  vi.useFakeTimers()
  const snapshots: ZeroTierSnapshot[] = []
  const native = {
    getStatus: vi.fn(async () => initial),
    setEnabled: vi.fn(async () => initial),
    setNetworkId: vi.fn(async () => initial),
    importRoot: vi.fn(async () => initial),
    removeRoot: vi.fn(async () => initial),
  } satisfies ZeroTierModule
  const monitor = monitorZeroTier(native, snap => snapshots.push(snap))
  monitor.setActive(true)
  return { snapshots, native, monitor }
}

test('an inactive screen and a disabled node never start or poll a node', async () => {
  const {native, monitor} = fixture()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(native.getStatus).toHaveBeenCalledTimes(1)
  monitor.setActive(false)
  expect(await monitor.change(() => native.setEnabled())).toBe(false)
  expect(native.setEnabled).not.toHaveBeenCalled()
})

test('opening the Android picker can pause the app while a single import is pending', async () => {
  const {native, monitor, snapshots} = fixture()
  await vi.advanceTimersByTimeAsync(0)
  let finish!: (state: ZeroTierStatus) => void
  const pending = monitor.change(() => new Promise(resolve => { finish = resolve }))
  monitor.setActive(false)
  monitor.setActive(true)
  expect(await monitor.change(() => native.removeRoot())).toBe(false)
  expect(native.removeRoot).not.toHaveBeenCalled()
  finish({ ...initial, hasMoon: true })
  expect(await pending).toBe(true)
  expect(snapshots.at(-1)).toMatchObject({saving: false, status: {hasMoon: true}})
})

test('failed replacement leaves the previous selection visible and re-reads native state', async () => {
  const {native, monitor, snapshots} = fixture()
  await vi.advanceTimersByTimeAsync(0)
  const current = { ...initial, hasPlanet: true }
  await monitor.change(async () => current)
  native.getStatus.mockResolvedValue(current)
  expect(await monitor.change(async () => { throw new Error('invalid input') })).toBe(false)
  expect(snapshots.at(-1)).toMatchObject({failed: true, status: {hasPlanet: true, hasMoon: false}})
  await vi.advanceTimersByTimeAsync(5000)
  expect(snapshots.at(-1)).toMatchObject({failed: false, status: current})
  expect(native.getStatus).toHaveBeenCalledTimes(2)
})
