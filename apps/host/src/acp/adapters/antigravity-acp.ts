import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SafeLogger } from '../../logging.js'
import { record, string } from '../../virtual-harness-core.js'
import { execFileCommand } from '../windows-spawn.js'
import { ClaudeAcpClient } from './claude-process.js'
import {
  CursorAcpError, type CursorAcpInboundHandler, type CursorAcpLike, type CursorAcpOptions,
  type CursorAcpUnavailableHandler, type SpawnCursorAcp,
} from './cursor-process.js'

const NEGATIVE_CACHE_TTL_MS = 30_000
const NATIVE_PROBE_TIMEOUT_MS = 5_000
const nativeAcpSupportCache = new Map<string, { promise: Promise<boolean>; expiresAt?: number }>()

/**
 * Check whether the installed Antigravity CLI supports `agy acp`.
 * Positive results are cached for the process lifetime; negative probes expire
 * after a short TTL so an in-place AGY CLI upgrade is picked up without restart.
 */
export function supportsAntigravityNativeAcp(binary: string = 'agy'): Promise<boolean> {
  const key = binary.trim() || 'agy'
  const cached = nativeAcpSupportCache.get(key)
  if (cached && (cached.expiresAt === undefined || cached.expiresAt > Date.now())) {
    return cached.promise
  }
  const entry: { promise: Promise<boolean>; expiresAt?: number } = {
    promise: execFileCommand(key, ['acp', '--help'], {
      timeout: NATIVE_PROBE_TIMEOUT_MS,
      windowsHide: true,
    }).then(
      () => true,
      () => {
        entry.expiresAt = Date.now() + NEGATIVE_CACHE_TTL_MS
        return false
      },
    ),
  }
  nativeAcpSupportCache.set(key, entry)
  return entry.promise
}

export function isLegacyAntigravityStreamJsonArgs(args: readonly string[] | undefined): boolean {
  if (!args || args.length === 0) return false
  return args.includes('--input-format') || args.includes('stream-json')
}

type Store = 'cli' | 'desktop'
type CatalogPage = { sessions: unknown[]; nextCursor?: string }

interface AntigravityAcpOptions extends Pick<CursorAcpOptions, 'args' | 'cwd'> {
  appDataRoot?: string
  desktopAppDataDir?: string | false
  hasDesktopStore?: () => boolean
}

function appDataDir(args: string[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    const flag = /^--(?:app-data-dir|app_data_dir)(?:=(.*))?$/.exec(arg)
    if (flag) return flag[1] ?? args[index + 1] ?? ''
  }
}

/** Each agy process can only load sessions from its own app data directory. */
export class AntigravityNativeAcpClient implements CursorAcpLike {
  private readonly cli: ClaudeAcpClient
  private desktop?: ClaudeAcpClient
  private readonly createDesktop?: () => ClaudeAcpClient | undefined
  private readonly sessionStores = new Map<string, Store>()
  private readonly loads = new Map<string, Promise<unknown>>()
  private readonly inbound = new Set<CursorAcpInboundHandler>()
  private readonly requestRoutes = new Map<string, { store: Store; upstreamId: string | number }>()
  private nextRequest = 0

  constructor(
    binary = 'agy',
    private readonly logger?: SafeLogger,
    spawnAcp?: SpawnCursorAcp,
    options: AntigravityAcpOptions = {},
  ) {
    const baseArgs = options.args?.length && !isLegacyAntigravityStreamJsonArgs(options.args) ? options.args : ['acp']
    const root = options.appDataRoot ?? join(homedir(), '.gemini')
    const cliDir = appDataDir(baseArgs)
    const create = (store: Store, args: string[], storeDir: string) => {
      const brain = join(root, storeDir, 'brain')
      const client = new ClaudeAcpClient(binary, logger, spawnAcp, {
        args,
        cwd: options.cwd ?? homedir(),
        recycleOnStale: true,
        sessionFingerprint: async sessionId => {
          if (!sessionId || sessionId === '.' || /[\\/]|\.\./.test(sessionId)) return undefined
          try {
            const st = await stat(join(brain, sessionId, '.system_generated', 'logs', 'transcript.jsonl'))
            return `${Math.trunc(st.mtimeMs)}:${st.size}`
          } catch { return undefined }
        },
      }, 'antigravity')
      client.onInbound(message => {
        // The processes may both issue a permission request with the same JSON-RPC id.
        if (message.kind === 'request') {
          const id = `agy-req:${store}:${++this.nextRequest}`
          this.requestRoutes.set(id, { store, upstreamId: message.id })
          message = { ...message, id }
        }
        for (const handler of this.inbound) handler(message)
      })
      client.onUnavailable(() => {
        this.clearRequests(store)
        if (store === 'desktop') this.logger?.warn('Antigravity Desktop ACP became unavailable')
      })
      return client
    }
    this.cli = create('cli', baseArgs, cliDir || 'antigravity-cli')
    const dir = options.desktopAppDataDir ?? 'antigravity'
    if (dir && cliDir === undefined) {
      const exists = options.hasDesktopStore ?? (() => existsSync(join(root, dir)))
      this.createDesktop = () => exists() ? create('desktop', [...baseArgs, '--app-data-dir', dir], dir) : undefined
    }
  }

  async start(): Promise<void> {
    await this.cli.start()
    try {
      // close() may have won the race while the primary was starting.
      if (this.cli.isReady()) {
        this.desktop ??= this.createDesktop?.()
        await this.desktop?.start()
      }
    } catch {
      this.clearRequests('desktop')
      this.logger?.warn('Antigravity Desktop ACP could not start, continuing with CLI sessions')
    }
    if (!this.cli.isReady()) throw new CursorAcpError('ANTIGRAVITY_UNAVAILABLE', 'Antigravity ACP is unavailable.')
  }

  isReady() { return this.cli.isReady() }
  diagnostics() { return this.cli.diagnostics() }
  capabilities() { return this.cli.capabilities() }
  authMethods() { return this.cli.authMethods() }
  onUnavailable(handler: CursorAcpUnavailableHandler) { return this.cli.onUnavailable(handler) }

  onInbound(handler: CursorAcpInboundHandler): () => void {
    this.inbound.add(handler)
    return () => this.inbound.delete(handler)
  }

  private clearRequests(store: Store): void {
    for (const [id, route] of this.requestRoutes) {
      if (route.store === store) this.requestRoutes.delete(id)
    }
  }

  private takeRequest(id: string | number) {
    const route = this.requestRoutes.get(String(id))
    if (!route) throw new CursorAcpError('ACP_CALLBACK_NOT_FOUND', 'The Antigravity callback is unavailable.')
    this.requestRoutes.delete(String(id))
    return route
  }

  async respond(id: string | number, result: unknown): Promise<void> {
    const { store, upstreamId } = this.takeRequest(id)
    await this[store]!.respond(upstreamId, result)
  }

  async respondError(id: string | number, code: number, message: string): Promise<void> {
    const { store, upstreamId } = this.takeRequest(id)
    await this[store]!.respondError(upstreamId, code, message)
  }

  private async page(store: Store, params: unknown, timeoutMs?: number): Promise<CatalogPage> {
    const { cursor, ...query } = record(params)
    const token = string(cursor)?.replace(/^(?:cli|desktop)(?:-all)?:/, '')
    let unfiltered = string(cursor)?.startsWith(`${store}-all:`)
    const read = async (filter: unknown) => record(await this[store]!.call('session/list', filter, timeoutMs))
    let page = await read(token ? { ...(unfiltered ? {} : query), cursor: token } : query)
    // Windows agy can store the drive colon as %3A in just one store. Keep the
    // retry unfiltered across pages, then restore the cwd for the other store.
    if (process.platform === 'win32' && !token && string(query.cwd)
      && Array.isArray(page.sessions) && page.sessions.length === 0 && page.nextCursor == null) {
      page = await read({})
      unfiltered = true
    }
    const { sessions, nextCursor } = page
    if (!Array.isArray(sessions) || (nextCursor != null && (typeof nextCursor !== 'string' || !nextCursor))) {
      throw new CursorAcpError('INVALID_MESSAGE', 'The Antigravity session catalog response is invalid.')
    }
    const seen = new Set<string>()
    const items = sessions.filter(item => {
      const id = string(record(item).sessionId)
      if (!id || seen.has(id)) return false
      // Keep Desktop ownership even between session/close and its suppressed reload.
      if (store === 'cli' && (this.desktop?.isSessionLoaded(id) || this.desktop?.pendingSessionLoad(id))) return false
      if (store === 'desktop' && this.sessionStores.get(id) === 'cli') return false
      seen.add(id)
      this.sessionStores.set(id, store)
      return true
    })
    const prefix = unfiltered ? `${store}-all` : store
    return { sessions: items, ...(nextCursor ? { nextCursor: `${prefix}:${nextCursor}` } : {}) }
  }

  private async desktopPage(params: unknown, timeoutMs?: number): Promise<CatalogPage> {
    if (!this.desktop?.isReady()) return { sessions: [] }
    try {
      return await this.page('desktop', params, timeoutMs)
    } catch {
      this.logger?.warn('Antigravity Desktop session listing failed')
      return { sessions: [] }
    }
  }

  private async list(params: unknown, timeoutMs?: number): Promise<CatalogPage> {
    const { cursor, ...query } = record(params)
    if (typeof cursor === 'string' && /^desktop(?:-all)?:/.test(cursor)) {
      return this.desktopPage(cursor === 'desktop:__start__' ? query : params, timeoutMs)
    }
    const page = await this.page('cli', params, timeoutMs)
    if (page.nextCursor || !this.desktop?.isReady()) return page
    // Consume at most one page per store. After a multi-page CLI catalog, switch
    // stores on the next call so the gateway retains its pagination bound.
    if (cursor) return { ...page, nextCursor: 'desktop:__start__' }
    const desktop = await this.desktopPage(query, timeoutMs)
    return { ...desktop, sessions: [...page.sessions, ...desktop.sessions] }
  }

  private async loadFromStore<T>(sessionId: string, read: (client: ClaudeAcpClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const known = this.sessionStores.get(sessionId)
    if (known) return read(this[known]!)
    try {
      const result = await read(this.cli)
      this.sessionStores.set(sessionId, 'cli')
      return result
    } catch (error) {
      signal?.throwIfAborted()
      if (!this.desktop?.isReady()) throw error
      const result = await read(this.desktop)
      this.sessionStores.set(sessionId, 'desktop')
      return result
    }
  }

  async call(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (method === 'session/list') return this.list(params, timeoutMs)
    const id = string(record(params).sessionId)
    if (method === 'session/load' && id) {
      const pending = this.loads.get(id)
      if (pending) return pending
      const load = this.loadFromStore(id, client => client.call(method, params, timeoutMs))
      this.loads.set(id, load)
      try { return await load } finally { this.loads.delete(id) }
    }
    const store = method === 'session/new' || !id ? 'cli' : this.sessionStores.get(id) ?? 'cli'
    const result = await this[store]!.call(method, params, timeoutMs)
    if (method === 'session/new' || method === 'session/fork') {
      const newId = string(record(result).sessionId)
      if (newId) this.sessionStores.set(newId, store)
    }
    return result
  }

  history(sessionId: string, cwd: string, signal?: AbortSignal): Promise<unknown[]> {
    return this.loadFromStore(sessionId, client => client.history(sessionId, cwd, signal), signal)
  }

  prewarmHistory(): void {
    this.cli.prewarmHistory()
    this.desktop?.prewarmHistory()
  }

  private sessionClient(sessionId: string): ClaudeAcpClient {
    return this[this.sessionStores.get(sessionId) ?? 'cli']!
  }
  isSessionLoaded(sessionId: string) { return this.sessionClient(sessionId).isSessionLoaded(sessionId) }
  pendingSessionLoad(sessionId: string) { return this.loads.get(sessionId) ?? this.sessionClient(sessionId).pendingSessionLoad(sessionId) }
  lastHistoryMetadata(sessionId: string) { return this.sessionClient(sessionId).lastHistoryMetadata(sessionId) }
  invalidateHistoryMetadata(sessionId: string) { this.cli.invalidateHistoryMetadata(sessionId); this.desktop?.invalidateHistoryMetadata(sessionId) }

  async close(): Promise<void> {
    this.requestRoutes.clear()
    this.inbound.clear()
    this.sessionStores.clear()
    this.loads.clear()
    await Promise.allSettled([this.cli.close(), this.desktop?.close()])
  }
}
