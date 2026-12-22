import { createHash, X509Certificate } from 'node:crypto'
import { setMaxListeners } from 'node:events'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { writePrivateFile } from './private-file.js'
import { normalizeServerUrl } from './config.js'

const kinds = ['lan', 'zerotier', 'public', 'relay'] as const
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
const endpoint = z.string().max(2048).refine(value => {
  if (/[\s\x00-\x1f\x7f\\?#]/.test(value) || !/^https?:\/\/[^/@]*[^/@:](?:\/|$)/i.test(value)) return false
  try {
    const url = new URL(value)
    return !!url.hostname && !url.username && !url.password && url.port !== '0'
  } catch { return false }
}).transform((value, ctx) => {
  try { return normalizeServerUrl(value) }
  catch { ctx.addIssue({ code: 'custom', message: 'Invalid server URL' }); return z.NEVER }
})
const ca = z.string().max(65536).refine(value => {
  if (value === '') return true
  const blocks = value.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g)
  if (!blocks || blocks.join('').replace(/\s/g, '') !== value.replace(/\s/g, '')) return false
  try { return blocks.every(block => new X509Certificate(block).ca) } catch { return false }
})

const route = z.object({
  id, name: z.string().trim().min(1).refine(value => [...value].length <= 96 && !value.includes('\0')),
  realm_id: id, identity_realm: id.optional(), kind: z.enum(kinds), endpoint,
  priority: z.number().int().min(0).max(10000), force_relay: z.boolean().default(true),
  ca_pem: ca.default(''), enabled: z.boolean().default(true), allow_http: z.boolean().default(false),
}).strict().refine(r => {
  const url = new URL(r.endpoint)
  return url.protocol === 'https:' || (!r.ca_pem && (r.allow_http ||
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
})
const provision = z.object({
  id, realm_id: id, expires_at: z.number().int().nonnegative(),
  register_code: z.string().trim().min(1).max(4096).refine(value => !value.includes('\0')),
}).strict()
const schema = z.object({
  remote_enabled: z.boolean(), selection: z.literal('auto').default('auto'),
  routes: z.array(route).max(64).default([]), provisions: z.array(provision).max(64).default([]),
  revision: z.string().optional(), desired_remote_version: z.string().optional(),
}).strict()

export type Route = z.infer<typeof route>
export type Provision = z.infer<typeof provision>
export type RemoteConfig = z.infer<typeof schema>

// Include every destination allowed to receive the same bearer credential.
// Reordering or renaming a route does not change its trust boundary.
export function routeBinding(routes: Route[]) {
  // Preserve existing bindings for ordinary realms. A managed node's registration
  // is also scoped to its identity owner, independent of display order.
  const targets = routes.map(r => JSON.stringify([r.realm_id, r.endpoint, (r.ca_pem ?? '').replace(/\s/g, ''),
    ...(r.identity_realm ? [r.identity_realm] : [])]))
  return createHash('sha256').update(JSON.stringify([...new Set(targets)].sort())).digest('hex')
}

function validIdentityLinks(routes: Route[]) {
  const owners = new Map<string, string | undefined>()
  for (const r of routes) {
    if (owners.has(r.realm_id) && owners.get(r.realm_id) !== r.identity_realm) return false
    owners.set(r.realm_id, r.identity_realm)
  }
  for (const r of routes) {
    const owner = r.identity_realm
    if (!owner) continue
    // No implicit parent, transitive links, or aliases that mix credentials.
    if (!owners.has(owner) || owners.get(owner) !== undefined ||
        r.enabled && !routes.some(other => other.realm_id === owner && other.enabled) ||
        routes.some(other => other.realm_id !== r.realm_id && other.endpoint === r.endpoint)) return false
  }
  return true
}

export function parseConfig(input: unknown): RemoteConfig {
  const parsed = schema.safeParse(input)
  if (!parsed.success || new Set(parsed.data.routes.map(r => r.id)).size !== parsed.data.routes.length ||
      !validIdentityLinks(parsed.data.routes) ||
      new Set(parsed.data.provisions.map(p => p.id)).size !== parsed.data.provisions.length ||
      new Set(parsed.data.provisions.map(p => p.realm_id)).size !== parsed.data.provisions.length) {
    // Do not forward parser diagnostics: they may include a registration code.
    throw new Error('Invalid EVA Remote configuration')
  }
  return parsed.data
}

function decodeJson(text: string) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch { throw new Error('Invalid EVA Remote JSON') }
}

export async function readConfig(path: string): Promise<RemoteConfig> {
  try { return parseConfig(decodeJson(await readFile(path, 'utf8'))) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return parseConfig({ remote_enabled: false })
    throw error
  }
}

export interface RouteConnection {
  online(): boolean
  failures?(): number
  stop(): Promise<void>
}

export interface RouteManagerOptions {
  configPath: string
  prepare?(config: RemoteConfig): Promise<void>
  retire?(config: RemoteConfig): Promise<void>
  probe(route: Route, signal: AbortSignal): Promise<boolean>
  authorize(route: Route, group: Route[], code: string, signal: AbortSignal): Promise<void>
  connect(route: Route, group: Route[], signal: AbortSignal): Promise<RouteConnection>
  busy?(): boolean
  intervalMs?: number
  stableMs?: number
  now?: () => number
}

const failureLimit = 3
const probeTimeoutMs = 4000

function compare(a: Route, b: Route) {
  return kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.priority - b.priority || a.id.localeCompare(b.id)
}

class Candidate {
  measured = false
  reachable = false
  rtt = 0
  probeFailures = 0
  connectionFailures = 0
  healthySince?: number
  retryAt = 0
  error = ''

  constructor(public route: Route) {}

  canKeep(next: Route) {
    const r = this.route
    return r.id === next.id && r.endpoint === next.endpoint && r.identity_realm === next.identity_realm &&
      r.ca_pem === next.ca_pem && r.force_relay === next.force_relay
  }

  backoff(now: number, error: string) {
    this.error = error
    this.healthySince = undefined
    const ceiling = Math.min(60000, 1000 * 2 ** Math.min(++this.connectionFailures, 6))
    this.retryAt = now + ceiling * (0.5 + Math.random() / 2)
  }
}

interface Realm {
  candidates: Candidate[]
  selected?: Candidate
  connection?: RouteConnection
  lifetime?: AbortController
  round?: AbortController
  running?: Promise<void>
  timer?: NodeJS.Timeout
  error?: string
}

/** Only owns transports. Commands and prompts never enter the reconnect loop. */
export class RouteManager {
  private config = parseConfig({ remote_enabled: false })
  private realms = new Map<string, Realm>()
  private changes = Promise.resolve()
  private readonly now: () => number
  private readonly eraseIds = new Set<string>()
  private eraseFailed = false
  private writes = Promise.resolve()

  constructor(private readonly options: RouteManagerOptions) {
    this.now = options.now ?? Date.now
  }

  reload(config?: RemoteConfig): Promise<void> {
    const next = this.changes.then(() => this.apply(config))
    this.changes = next.catch(() => {})
    return next
  }

  stop() {
    return this.reload(parseConfig({ remote_enabled: false }))
  }

  private async apply(input?: RemoteConfig) {
    // Let in-flight registration finish its durable cleanup before reading a
    // new revision. Established sockets have a separate lifetime from probes.
    for (const realm of this.realms.values()) {
      clearTimeout(realm.timer)
      realm.round?.abort()
      if (!realm.connection) realm.lifetime?.abort()
    }
    await Promise.all([...this.realms.values()].map(realm => realm.running))
    try {
      const config = input ? parseConfig(input) : await readConfig(this.options.configPath)
      const groups = new Map<string, Route[]>()
      for (const r of config.routes) {
        if (!config.remote_enabled || !r.enabled) continue
        const group = groups.get(r.realm_id) ?? []
        group.push(r)
        groups.set(r.realm_id, group)
      }
      // Do not leave an old socket alive if a trust change requires fresh
      // registration. Unchanged realms continue even if preparation fails.
      for (const [id, realm] of this.realms) {
        const group = groups.get(id)
        if (group && routeBinding(group) !== routeBinding(realm.candidates.map(c => c.route))) {
          this.realms.delete(id)
          await this.disconnect(realm)
        }
      }
      await this.options.prepare?.(config)
      const realms = new Map<string, Realm>()
      const restart = new Set<Realm>()
      for (const [id, group] of groups) {
        const realm: Realm = this.realms.get(id) ?? { candidates: [] }
        const pending = config.provisions.find(p => p.realm_id === id)
        const previous = this.config.provisions.find(p => p.realm_id === id)
        const newCode = pending && previous?.id !== pending.id
        const unchanged = group.length === realm.candidates.length &&
          group.every(r => realm.candidates.some(c => c.canKeep(r)))
        if (newCode && realm.connection && (!unchanged || !realm.connection.online())) restart.add(realm)
        // The Hub consumes provisions on delivery. While offline, a later
        // poll can be empty. Keep the pending code in memory only while all
        // previously authorized destinations and their CA settings match.
        if (!pending && previous && unchanged) {
          config.provisions.push(previous)
        }
        realm.candidates = group.sort(compare).map(r => {
          const existing = realm.candidates.find(c => c.canKeep(r))
          if (!existing) return new Candidate(r)
          existing.route = r
          if (newCode) {
            existing.connectionFailures = 0
            existing.retryAt = 0
            existing.error = ''
          }
          return existing
        })
        realms.set(id, realm)
      }
      const stopped = await Promise.allSettled([...this.realms].map(async ([id, realm]) => {
        if (!realms.has(id) || restart.has(realm) || (realm.selected && !realm.candidates.includes(realm.selected))) {
          await this.disconnect(realm)
        }
      }))
      this.realms = realms
      this.config = config
      await this.options.retire?.(config)
      this.expireCodes()
      await this.eraseCodes()
      if (stopped.some(result => result.status === 'rejected')) throw new Error('Remote transport shutdown failed')
    } finally {
      for (const realm of this.realms.values()) this.schedule(realm, 0)
    }
  }

  private schedule(realm: Realm, delay: number) {
    realm.timer = setTimeout(() => void this.run(realm), delay)
    realm.timer.unref()
  }

  /** Coalesce simultaneous checks, but never serialize independent realms. */
  async checkNow() {
    await Promise.all([...this.realms.values()].map(realm => this.run(realm)))
  }

  private run(realm: Realm) {
    if (realm.running) return realm.running
    clearTimeout(realm.timer)
    const round = realm.round = new AbortController()
    realm.running = this.update(realm, round.signal).catch(() => {
      if (!round.signal.aborted) realm.error = 'route_update_failed'
    }).finally(() => {
      realm.running = undefined
      if (!round.signal.aborted) this.schedule(realm, this.options.intervalMs ?? 5000)
    })
    return realm.running
  }

  private async probe(realm: Realm, signal: AbortSignal) {
    const deadline = new AbortController()
    setMaxListeners(2 * realm.candidates.length + 10, deadline.signal)
    const cancel = () => deadline.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const timeout = setTimeout(cancel, probeTimeoutMs)
    const expired = new Promise<boolean>(resolve => {
      deadline.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    try {
      await Promise.all(realm.candidates.map(async c => {
        const start = this.now()
        let ok = false
        try { ok = await Promise.race([this.options.probe(c.route, deadline.signal), expired]) }
        catch { /* Network, protocol and TLS failures all make this route unavailable. */ }
        if (signal.aborted) return
        const now = this.now()
        c.measured = true
        c.reachable = ok
        c.rtt = ok ? Math.max(0, Math.min(3600000, Math.round(now - start))) : 0
        c.probeFailures = ok ? 0 : c.probeFailures + 1
        c.healthySince = ok ? c.healthySince ?? now : undefined
      }))
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
    }
  }

  private async disconnect(realm: Realm) {
    realm.lifetime?.abort()
    const connection = realm.connection
    realm.connection = undefined
    realm.selected = undefined
    realm.lifetime = undefined
    await connection?.stop()
  }

  private async update(realm: Realm, signal: AbortSignal) {
    await this.probe(realm, signal)
    if (signal.aborted) return
    realm.error = ''
    this.expireCodes()
    if (this.eraseIds.size) await this.eraseCodes()
    if (signal.aborted) return
    const now = this.now()
    const ready = (c: Candidate) => c.reachable && c.retryAt <= now
    const best = realm.candidates.find(ready)
    const current = realm.selected
    const online = realm.connection?.online()
    if (current && realm.connection) {
      current.connectionFailures = online ? 0 : realm.connection.failures?.() ?? current.connectionFailures + 1
      current.error = current.connectionFailures ? 'connection_failed' : ''
      if (online) current.retryAt = 0
    }
    let target = current ?? best
    if (current && (current.probeFailures >= failureLimit || current.connectionFailures >= failureLimit)) {
      const backup = realm.candidates.find(c => c !== current && ready(c))
      const broken = realm.connection && !online && current.connectionFailures >= failureLimit
      if (backup || broken) {
        if (broken) current.backoff(now, 'connection_failed')
        target = backup
      }
    } else if (current && best && compare(best.route, current.route) < 0 &&
               now - best.healthySince! >= (this.options.stableMs ?? 15000) && !this.options.busy?.()) {
      target = best
    }
    if (current && current !== target) await this.disconnect(realm)
    while (target && ready(target) && !signal.aborted) {
      realm.selected = target
      await this.open(realm, target, signal)
      if (signal.aborted || realm.connection || target.connectionFailures < failureLimit) return
      // A third synchronous startup failure should switch in this same round.
      // backoff() has already marked the failed candidate unavailable.
      target = realm.candidates.find(ready)
    }
  }

  private async open(realm: Realm, target: Candidate, signal: AbortSignal) {
    const group = realm.candidates.map(c => c.route)
    const pending = this.config.provisions.find(p => p.realm_id === target.route.realm_id && p.expires_at * 1000 > this.now())
    if (pending) {
      try {
        await this.options.authorize(target.route, group, pending.register_code, signal)
        this.forget(pending)
        await this.eraseCodes()
      } catch {
        if (!signal.aborted) target.backoff(this.now(), 'authorization_failed')
        return
      }
      if (signal.aborted || realm.connection?.online()) return
      if (realm.connection) await this.disconnect(realm)
      realm.selected = target
    }
    if (realm.connection || signal.aborted) return
    const lifetime = realm.lifetime = new AbortController()
    try {
      realm.connection = await this.options.connect(target.route, group, lifetime.signal)
      target.error = ''
      if (realm.connection.online()) target.connectionFailures = 0
    } catch {
      lifetime.abort()
      if (!signal.aborted) target.backoff(this.now(), 'connection_failed')
    }
    if (lifetime.signal.aborted && realm.connection) await this.disconnect(realm)
  }

  private forget(p: Provision) {
    this.eraseIds.add(p.id)
    this.config.provisions = this.config.provisions.filter(item => item !== p)
    p.register_code = ''
  }

  private expireCodes() {
    for (const p of this.config.provisions) {
      if (p.expires_at * 1000 <= this.now() || this.eraseIds.has(p.id)) this.forget(p)
    }
  }

  private eraseCodes() {
    if (!this.eraseIds.size) return this.writes
    this.writes = this.writes.then(async () => {
      const ids = new Set(this.eraseIds)
      if (!ids.size) return
      const path = this.options.configPath
      const source = await readFile(path, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return '{}'
      })
      const raw = decodeJson(source)
      if (Array.isArray(raw.provisions)) {
        const keep = raw.provisions.filter((p: Provision) => !ids.has(p.id))
        if (keep.length !== raw.provisions.length) {
          raw.provisions = keep
          await writePrivateFile(path, JSON.stringify(raw) + '\n', async () => {
            // The Hub may have written a newer revision during registration.
            if (await readFile(path, 'utf8') !== source) throw new Error('Configuration changed')
          })
        }
      }
      for (const id of ids) this.eraseIds.delete(id)
      this.eraseFailed = false
    }).catch(() => {
      // Pending writes are normal. Report only failed cleanup and retry next round.
      this.eraseFailed = true
    })
    return this.writes
  }

  status() {
    const routes = this.config.routes.map(({ id, name, kind, realm_id }) => {
      const realm = this.realms.get(realm_id)
      const c = realm?.candidates.find(c => c.route.id === id)
      const active = !!c && realm?.selected === c
      const online = active && !!realm?.connection?.online()
      const reachable = !!c?.reachable
      const state = !c ? 'disabled' : online ? 'online' : !c.measured ? 'connecting' :
        !reachable || c.error ? 'offline' : active ? 'connecting' : 'standby'
      const last_error = c?.measured && !reachable ? 'probe_failed' : c?.error ?? ''
      return { id, name, kind, realm_id, state, rtt_ms: c?.rtt ?? 0, active, online, reachable, last_error }
    })
    const online = routes.filter(r => r.online)
    const onlineRealms = new Set(online.map(r => r.realm_id))
    const active = online[0] ?? routes.find(r => r.active)
    const healthy = online.length === this.realms.size && online.every(r => r.reachable)
    const failure = [...this.realms.values()].find(r => r.error)?.error
    const last_error = this.eraseFailed ? 'provision_cleanup_failed' :
      failure || routes.find(r => r.last_error && r.active)?.last_error ||
      routes.find(r => r.last_error && !onlineRealms.has(r.realm_id))?.last_error || ''
    const state = !this.config.remote_enabled ? 'disabled' : online.length ?
      healthy && !failure && !this.eraseFailed ? 'online' : 'degraded' :
      failure ? 'error' : routes.some(r => r.state === 'connecting') ? 'connecting' : 'offline'
    return { state, routes, active_route_id: active?.id ?? '', active_route_label: active?.name ?? '', last_error }
  }
}
