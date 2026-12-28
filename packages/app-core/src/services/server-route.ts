import { normalizeServerUrl } from '../lib/server-url'
import { strings } from '../locales/i18n'

export const MAX_ROUTES = 16

/** Ordered endpoints. Only entries in the same realm may reuse a registration. */
export interface RoutePath {
  url: string
  realm: string
  anchor: boolean
  overlay: boolean
  direct: boolean
}

export function orderedPaths(settings: RouteSettings): RoutePath[] {
  if (settings.paths) return settings.paths
  const { baseUrl, lanUrl, backupUrl } = settings
  return [
    { url: lanUrl, realm: 'main', anchor: false, overlay: false, direct: false },
    { url: baseUrl, realm: 'main', anchor: true, overlay: true, direct: false },
    { url: backupUrl, realm: 'backup', anchor: true, overlay: true, direct: false },
  ].filter(path => path.url)
}

export function withPaths(settings: RouteSettings, paths: RoutePath[]): RouteSettings {
  const main = paths.find(path => path.realm === 'main' && path.anchor)
  return {
    baseUrl: main?.url ?? '',
    lanUrl: paths.find(path => path.realm === 'main' && !path.anchor)?.url ?? '',
    backupUrl: paths.find(path => path.realm !== 'main' && path.anchor)?.url ?? '',
    paths, autoSwitch: settings.autoSwitch,
  }
}

export function backupUrls(settings: RouteSettings): string[] {
  return orderedPaths(settings).filter(path => path.realm !== 'main' && path.anchor).map(path => path.url)
}

export function realmUrl(settings: RouteSettings, realm: string): string {
  return orderedPaths(settings).find(path => path.realm === realm && path.anchor)?.url ?? ''
}

export function expandsCredentialScope(before: RouteSettings, after: RouteSettings, baseUrl: string): boolean {
  const endpoints = (settings: RouteSettings) => orderedPaths(settings).filter(path =>
    realmUrl(settings, path.realm) === baseUrl)
  const previous = endpoints(before)
  return endpoints(after).some(path => !previous.some(old => old.url === path.url &&
    (old.overlay === path.overlay || !/^\d+\.\d+\.\d+\.\d+$/.test(new URL(path.url).hostname))))
}

export interface RouteSettings {
  paths?: RoutePath[]
  /** Only URLs accepted from the signed Hub profile may be pruned by a refresh. */
  subscription?: { publicKey: string; managed: readonly string[] }
  baseUrl: string
  lanUrl: string
  backupUrl: string
  autoSwitch: boolean
}

export const EMPTY_ROUTES: RouteSettings = Object.freeze({
  baseUrl: '', lanUrl: '', backupUrl: '', autoSwitch: true,
})

function optionalUrl(value: string): string {
  return value.trim() === '' ? '' : normalizeServerUrl(value)
}

export function normalizeRoutes(input: RouteSettings): RouteSettings {
  const baseUrl = optionalUrl(input.baseUrl)
  const lanUrl = optionalUrl(input.lanUrl)
  const backupUrl = optionalUrl(input.backupUrl)
  const remotes = [baseUrl, lanUrl, backupUrl].filter(Boolean)
  // One origin must never be both a shared-credential alias and a separately
  // authenticated backup. Also avoid confusing two paths on the same socket.
  if (new Set(remotes.map(value => new URL(value).origin)).size !== remotes.length) {
    throw new Error(strings.validation.serverInvalid)
  }
  if (typeof input.autoSwitch !== 'boolean') throw new Error(strings.validation.serverInvalid)
  if (input.paths !== undefined) {
    const invalid = (): never => { throw new Error(strings.validation.serverInvalid) }
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > MAX_ROUTES) invalid()
    const anchors = new Set<string>()
    const origins = new Set<string>()
    const paths = input.paths.map(row => {
      if (!row || typeof row.url !== 'string' || typeof row.realm !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(row.realm)
        || typeof row.anchor !== 'boolean' || typeof row.overlay !== 'boolean' || typeof row.direct !== 'boolean'
        || Object.keys(row).some(key => !['url', 'realm', 'anchor', 'overlay', 'direct'].includes(key))) invalid()
      const url = normalizeServerUrl(row.url)
      const origin = new URL(url).origin
      if (origins.has(origin) || (row.anchor && anchors.has(row.realm))) invalid()
      origins.add(origin)
      if (row.anchor) anchors.add(row.realm)
      return Object.freeze({ url, realm: row.realm, anchor: row.anchor, overlay: row.overlay, direct: row.direct })
    })
    if (!anchors.has('main') || paths.some(path => !anchors.has(path.realm))) invalid()
    const projected = withPaths(input, paths)
    if (baseUrl !== projected.baseUrl || lanUrl !== projected.lanUrl || backupUrl !== projected.backupUrl) invalid()
    if (input.subscription !== undefined) {
      const { publicKey, managed } = input.subscription
      if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
          !Array.isArray(managed) || managed.length > paths.length || !managed.includes(baseUrl) ||
          managed.some((url, index) => paths[index]?.url !== url)) invalid()
      projected.subscription = Object.freeze({ publicKey, managed: Object.freeze([...managed]) })
    }
    Object.freeze(paths)
    return Object.freeze(projected)
  }
  return Object.freeze({ baseUrl, lanUrl, backupUrl, autoSwitch: input.autoSwitch })
}

// Expo's Android client can disable redirects before transmitting a second
// request. Checking response.url alone would be too late for login secrets.
export const remoteFetch: typeof fetch = async (...args) => {
  const { fetch: nativeFetch } = await import('expo/fetch')
  return (nativeFetch as typeof fetch)(...args)
}

export async function testRemoteUrl(input: string, request = remoteFetch, timeoutMs = 5_000): Promise<boolean> {
  const url = normalizeServerUrl(input) + '/health'
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(false) }, timeoutMs)
  })
  const check = async () => {
    try {
      const response = await request(url, {
        signal: controller.signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
      })
      if (response.status !== 200 || response.redirected || response.url !== url) return false
      const body: unknown = await response.json()
      return body !== null && typeof body === 'object' && 'status' in body && body.status === 'ok'
    } catch {
      return false
    }
  }
  try {
    return await Promise.race([check(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export class ServerRoute {
  private cached?: { origins: string[]; expiresAt: number }
  private pending?: Promise<string[]>
  private revision = 0
  private retired = false
  private readonly cooldown = new Map<string, number>()
  private readonly paths: RoutePath[]

  constructor(readonly settings: RouteSettings, private readonly request = remoteFetch, realm = 'main') {
    this.paths = orderedPaths(settings).filter(path => path.realm === realm)
  }

  allows(origin: string): boolean {
    return !this.retired && (origin === this.settings.baseUrl ||
      this.settings.autoSwitch && this.paths.some(path => path.url === origin))
  }

  async resolve(): Promise<string> {
    return (await this.candidates())[0] ?? this.settings.baseUrl
  }

  async candidates(): Promise<string[]> {
    const { baseUrl, autoSwitch } = this.settings
    if (this.retired || !baseUrl) throw new Error(strings.validation.serverRequired)
    if (!autoSwitch || this.paths.length < 2) return [baseUrl]
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.origins
    if (this.pending) return this.pending
    const revision = this.revision
    const active = this.paths.filter(path => (this.cooldown.get(path.url) ?? 0) <= Date.now())
    // Probe endpoints together without credentials. If the registration URL
    // is already last, keep it as the fallback without an extra request.
    const pending = Promise.all(active.map(async (path, index) => (path.anchor && index === active.length - 1) ||
      await testRemoteUrl(path.url, this.request, 1_200))).then(success => {
      if (revision !== this.revision) return this.candidates()
      const origins = active.filter((_, index) => success[index]).map(path => path.url)
      if (!origins.length) origins.push(baseUrl)
      this.cached = { origins, expiresAt: Date.now() + 5_000 }
      return origins
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined
    })
    this.pending = pending
    return pending
  }

  invalidate(failedOrigin?: string): void {
    if (failedOrigin && !this.paths.some(path => path.url === failedOrigin)) return
    if (!failedOrigin) this.cooldown.clear()
    else this.cooldown.set(failedOrigin, Date.now() + 30_000)
    this.cached = undefined
    this.pending = undefined
    ++this.revision
  }

  retire(): void {
    this.retired = true
    this.invalidate()
  }
}

let route: ServerRoute | undefined
const backups = new Map<string, ServerRoute>()

/** Activation is synchronous, after SecureStore + native target validation. */
export function activateRoutes(settings: RouteSettings): void {
  const verified = normalizeRoutes(settings)
  route?.retire()
  for (const item of backups.values()) item.retire()
  backups.clear()
  route = verified.baseUrl ? new ServerRoute(verified) : undefined
  if (!route) return
  for (const path of orderedPaths(verified)) {
    if (path.anchor && path.realm !== 'main') {
      backups.set(path.url, new ServerRoute({ ...verified, baseUrl: path.url }, remoteFetch, path.realm))
    }
  }
}

export function serverRouteFor(baseUrl: string | undefined): ServerRoute | undefined {
  return baseUrl && route?.settings.baseUrl === baseUrl ? route : undefined
}

export function backupRouteFor(baseUrl: string): ServerRoute | undefined {
  return backups.get(baseUrl)
}

export function currentBackup(): string {
  return route?.settings.backupUrl ?? ''
}

/** Keep cross-realm priority while probing each approved realm concurrently. */
export async function connectionPaths(primary: ServerRoute, enrolled: readonly string[]): Promise<RoutePath[]> {
  const settings = primary.settings
  const paths = orderedPaths(settings)
  if (!settings.autoSwitch) return paths.filter(path => path.anchor && path.realm === 'main')
  const registered = enrolled.map(url => backups.get(url)).filter(item => item !== undefined)
  const origins = await Promise.all([
    settings.paths ? primary.candidates() : primary.resolve().then(url => [url, settings.baseUrl]),
    ...registered.map(item => item.candidates()),
  ])
  const allowed = new Set(origins.flat())
  if (primary !== route) throw new Error('Remote routes changed.')
  return paths.filter(path => allowed.has(path.url))
}
