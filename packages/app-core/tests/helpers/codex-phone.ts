import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { ChatImage, ChatItem, ChatMessage, PromptImage, RemoteDevice, RemoteSession } from '../../src/types'
import { createPc, png, type Pc } from './codex-pc.mjs'

// The phone for tests of both sides together: the whole state of the app and its encrypted files, on the real Host
// of codex-pc.mjs. Only what belongs to the device or to the account is replaced. All data is made up.
const { app } = vi.hoisted(() => ({ app: {
  pc: undefined as unknown as Pc,
  files: new Map<string, string>(),
  keys: new Map<string, string>(),
  native: {} as Record<string, unknown>,
} }))
export { app }

vi.mock('../../src/services/connection', async () => {
  const { connectionTo } = await import('./codex-pc.mjs')
  return { AndroidRemoteConnection: connectionTo(() => app.pc) }
})
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/',
  getInfoAsync: async (path: string) => ({ exists: app.files.has(path) }),
  readAsStringAsync: async (path: string) => app.files.get(path),
  writeAsStringAsync: async (path: string, value: string) => { app.files.set(path, value) },
  deleteAsync: async (path: string) => { app.files.delete(path) },
  moveAsync: async ({ from, to }: { from: string; to: string }) => { app.files.set(to, app.files.get(from)!); app.files.delete(from) },
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => app.keys.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { app.keys.set(key, value) },
}))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (size: number) => globalThis.crypto.getRandomValues(new Uint8Array(size)),
  randomUUID: () => globalThis.crypto.randomUUID(),
}))
vi.mock('expo-haptics', () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: {}, notificationAsync: async () => {}, NotificationFeedbackType: {} }))
vi.mock('react-native', () => ({
  Platform: { OS: 'android', Version: 34 }, NativeModules: app.native, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Alert: {}, Text: 'Text', StyleSheet: { create: <T,>(styles: T) => styles },
}))
vi.mock('../../src/services/foreground-service', () => ({ foregroundService: new Proxy({}, { get: () => async () => undefined }) }))
vi.mock('../../src/services/network-route', () => ({ resolveAutomaticPreferredTransports: async () => ['relay'] }))
vi.mock('../../src/services/login', () => ({}))
vi.mock('../../src/services/server-session', () => ({
  serverSession: { authenticate: async () => ({ api: {}, credentials: { accessToken: 'synthetic' } }), clear: async () => {} },
}))
vi.mock('../../src/services/storage', () => ({
  loadCodexPermissionPresets: async () => ({}), saveCodexPermissionPreset: async () => {},
  saveRecentWorkspaces: async () => {}, saveLastConnectedDeviceId: async () => {},
}))

export const SESSION = 'codex:thread-1'
const PC = { deviceId: 'pc', identityKey: 'pc-key', name: 'PC', online: true, trusted: true } as unknown as RemoteDevice
const CHAT = { sessionId: SESSION, backend: 'codex', nativeId: 'thread-1', title: 'Demo', updatedAt: 1, running: false, blank: false } as RemoteSession

/** Another PC, and an app that has never run. */
export async function setUp(options?: Parameters<typeof createPc>[0]): Promise<void> {
  await app.pc?.stop()
  app.files.clear()
  app.keys.clear()
  app.pc = await createPc(options)
}

export function useTestPc(options?: Parameters<typeof createPc>[0]): void {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await setUp(options)
  })
  afterEach(async () => {
    await app.pc.stop()
    app.pc = undefined as unknown as Pc
    vi.useRealTimers()
  })
}

export type Phone = Awaited<ReturnType<typeof startApp>>

/** The app starts. Nothing is left from before but its files. */
export async function startApp() {
  vi.resetModules()
  const memory = await import('../../src/services/browse-memory')
  await memory.hydrateBrowseMemory()
  const { useAppStore, sessionChatImageLoader } = await import('../../src/state/store')
  useAppStore.setState({
    devices: [PC], selectedDevice: PC, config: { baseUrl: 'https://relay.example.test', account: 'user' },
    identity: { deviceId: 'phone', publicKey: 'public', secretKey: 'secret', name: 'Phone', platform: 'android' },
  } as never)
  const { startBrowseTracking } = await import('../../src/services/browse-tracking')
  startBrowseTracking()
  const phone = {
    get: useAppStore.getState,
    connect: () => useAppStore.getState().connectDevice(PC),
    open: (threadId = CHAT.nativeId!) => useAppStore.getState().openSession({ ...CHAT, sessionId: `codex:${threadId}`, nativeId: threadId }),
    rows: () => useAppStore.getState().messages[SESSION] ?? [],
    /** The rows as a user sees them, from top to bottom. */
    seen: () => phone.rows().map(label),
    row: (words: string) => phone.rows().find(row => row.kind === 'message' && row.text === words) as ChatMessage,
    /** The user opens the chat, after the connection was made if there is none. */
    async show() {
      if (phone.get().connection.phase !== 'connected') await phone.connect()
      expect(phone.get().connection.phase).toBe('connected')
      const opened = phone.open()
      await settle(phone)
      await opened
      expect(phone.get().error).toBeUndefined()
      expect(phone.get().codexReadySessionId).toBe(SESSION)
    },
    async send(prompt: string, pictures: PromptImage[] = []) {
      const sent = phone.get().sendMessage(prompt, pictures)
      await settle(phone)
      return sent
    },
    /** The user scrolls up to the beginning. */
    async showAll() {
      while (phone.get().historyHasMore) {
        const loading = phone.get().loadOlderHistory()
        await settle(phone)
        await loading
      }
    },
    load: (image: ChatImage, signal = new AbortController().signal) => sessionChatImageLoader(CHAT)(image, signal),
    /** The prompts of which this phone does not know yet whether they have arrived, by their numbers. */
    pending: () => memory.useBrowseMemory.getState().entries[memory.browseKey(memory.browseScope(phone.get()), SESSION)]?.pending ?? [],
    /** The process ends at once, and writes nothing any more. */
    kill() { memory.useBrowseMemory.setState({ ready: false }) },
    /** The user leaves the app, which saves what it shows, and starts it again later. */
    async startAgain() {
      await settle(phone)
      await memory.flushBrowseMemory(true)
      phone.kill()
      await app.pc.disconnect()
      return startApp()
    },
  }
  return phone
}

/** Waits until nothing moves any more, on either side. */
export async function settle(phone: Phone): Promise<void> {
  for (let quiet = 0, before = ''; quiet < 3;) {
    await app.pc.codex.settled()
    await vi.advanceTimersByTimeAsync(120)
    const { busyAction, historyLoadingOlder, codexReadySessionId, connection, error } = phone.get()
    const now = JSON.stringify([phone.rows(), busyAction, historyLoadingOlder, codexReadySessionId, connection.phase, error, app.pc.sent.length])
    quiet = now === before ? quiet + 1 : 0
    before = now
  }
}

function label(row: ChatItem): string {
  if (row.kind !== 'message') return `[${row.kind === 'tool' ? row.toolName : row.kind}${row.kind !== 'tool' && row.outcome ? `: ${row.outcome}` : ''}]`
  const pictures = row.images?.length ? ` +${row.images.length}` : ''
  return `${row.text || row.reasoning}${pictures}${row.sendState ? ` (${row.sendState})` : ''}${row.streaming ? ' …' : ''}`
}

export const picked = (bytes: number, fill: number): PromptImage =>
  ({ uri: `file:///picked/${fill}.png`, mediaType: 'image/png', data: png(bytes, fill), bytes, width: 1, height: 1, name: `${fill}.png` })
