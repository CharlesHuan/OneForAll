import type { HostPolicy } from './host-policy.js'
import { ActivityTracker } from './activity-tracker.js'
import { AcpWorkspaceStore } from './acp/workspace-store.js'
import { resolveConfig } from './config.js'
import { SafeLogger } from './logging.js'
import { PromptReceipts } from './prompt-receipts.js'
import { NodeGrantPending, resolveRealmStorage, type RealmStorage } from './realm-storage.js'
import { standaloneTerminalSpawner } from './remote-terminal-provider.js'
import { routeBinding, RouteManager, type RemoteConfig, type Route } from './route-manager.js'
import { routeTransport, probeRoute } from './route-transport.js'
import { HostServerApi } from './server-api.js'
import { HostServerConnection } from './server-connection.js'
import { HostBackends, HostPluginRuntime, WORKSPACE_WIRE_VERSION } from './service.js'
import { loadNodeRtcFactory } from './werift-rtc.js'

interface EngineOptions {
  configPath: string
  dshHome: string
  backends?: boolean
  terminal?: boolean
  policy?: HostPolicy
  intervalMs?: number
  stableMs?: number
}

interface Realm {
  storage: RealmStorage
  runtime: HostPluginRuntime
}

function enabledGroups(config: RemoteConfig) {
  const groups = new Map<string, Route[]>()
  if (config.remote_enabled) for (const route of config.routes) {
    if (!route.enabled) continue
    const group = groups.get(route.realm_id) ?? []
    group.push(route)
    groups.set(route.realm_id, group)
  }
  return groups
}

export class RemoteEngine {
  readonly routes: RouteManager
  readonly activity = new ActivityTracker(() => this.backendActivity())
  private readonly realms = new Map<string, Realm>()
  private backends?: HostBackends
  // Only emit fixed operational messages. Upstream errors can contain peer
  // content, URLs, backend output or registration response data.
  private readonly logger = new SafeLogger({
    stage(line) { console.error(line) },
    debug() {}, info() {}, warn() {}, error() { console.error('EVA Remote transport or backend error') },
  }, 'error')

  constructor(private readonly options: EngineOptions) {
    this.routes = new RouteManager({
      configPath: options.configPath, intervalMs: options.intervalMs, stableMs: options.stableMs,
      probe: probeRoute,
      prepare: config => this.prepare(config),
      retire: config => this.retire(config),
      busy: () => !this.activity.snapshot().can_update,
      authorize: (route, _group, code, signal) => this.authorize(route, code, signal),
      connect: (route, _group, signal) => this.connect(route, signal),
    })
  }

  private createBackends(directory: string) {
    const enabled = this.options.backends !== false
    const hostConfig = resolveConfig({
      terminal: { enabled: enabled && (this.options.terminal === true || this.options.policy?.remote_terminal === true) },
      codex: { enabled },
      acp: { enabled, backends: [
        { id: 'antigravity', command: 'agy', args: ['acp'], enabled },
        ...['pi', 'claude', 'opencode'].map(id => ({ id, enabled: false })),
      ] },
    })
    return new HostBackends(hostConfig, this.logger, standaloneTerminalSpawner(this.activity),
      this.activity, AcpWorkspaceStore.inDirectory(directory), this.options.policy, new PromptReceipts(this.options.dshHome))
  }

  private async prepare(config: RemoteConfig) {
    const prepared = new Map<string, Realm>()
    const renewals = new Map<Realm, RealmStorage>()
    let backends = this.backends
    const groups = enabledGroups(config)
    try {
      // A node may be first by route priority, but its identity owner must be
      // resolved first. parseConfig rejects references to another node.
      const ordered = [...groups].sort(([, a], [, b]) => Number(!!a[0].identity_realm) - Number(!!b[0].identity_realm))
      for (const [id, group] of ordered) {
        const active = this.realms.get(id)
        if (active && routeBinding(group) === active.storage.binding) continue
        const grant = config.provisions.some(p => p.realm_id === id && p.expires_at * 1000 > Date.now())
        if (active && !grant) throw new Error('Relay identity changed')
        const source = group[0].identity_realm
        const owner = source ? (prepared.get(source) ?? this.realms.get(source))?.storage.identities : undefined
        let storage: RealmStorage
        try {
          storage = await resolveRealmStorage(this.options.dshHome, group, undefined, grant, owner)
        } catch (error) {
          if (error instanceof NodeGrantPending && !active) continue
          throw error
        }
        if (active) {
          const previous = active.storage.identities.current()
          if (previous.deviceId !== storage.identities.current().deviceId || previous.publicKey !== storage.identities.current().publicKey) {
            throw new Error('Host identity changed')
          }
          renewals.set(active, { ...storage, identities: active.storage.identities })
          continue
        }
        backends ??= this.createBackends(storage.identities.directory)
        const runtime = new HostPluginRuntime(backends, storage.identities)
        prepared.set(id, { storage, runtime })
      }
    } catch (error) {
      await Promise.allSettled([...prepared.values()].map(r => r.runtime.close()))
      throw error
    }
    this.backends = backends
    for (const [realm, storage] of renewals) realm.storage = storage
    for (const [id, realm] of prepared) this.realms.set(id, realm)
  }

  private async retire(config: RemoteConfig) {
    const groups = enabledGroups(config)
    const closed = await Promise.allSettled([...this.realms].map(async ([id, realm]) => {
      if (groups.has(id)) return
      try { await realm.runtime.close() }
      finally { this.realms.delete(id) }
    }))
    if (!this.realms.size) this.backends = undefined
    if (closed.some(result => result.status === 'rejected')) throw new Error('Remote backend shutdown failed')
  }

  private transport(route: Route) {
    const realm = this.realms.get(route.realm_id)
    if (!realm) throw new NodeGrantPending('Waiting for the paired node grant')
    const { runtime, storage } = realm
    const { fetch, webSocket } = routeTransport(route)
    const api = new HostServerApi(route.endpoint, storage.store, fetch, 'host', [], storage.credentialUrl)
    const identity = storage.identities.current()
    api.bindIdentity(identity)
    api.setHarnessVersion(WORKSPACE_WIRE_VERSION)
    return { api, webSocket, runtime, identity, storage }
  }

  private async authorize(route: Route, code: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const { api, identity } = this.transport(route)
    try {
      // Keep credentials which still work. Otherwise this code is the only way back.
      if (await api.isStoredAuthorizationAccepted()) return
      signal.throwIfAborted()
      // Once submitted, await durable storage even when a reload races the reply.
      await api.authorizeHostWithCode(identity, code)
    } finally { api.close() }
  }

  private async connect(route: Route, signal: AbortSignal) {
    const { api, runtime, webSocket, identity, storage } = this.transport(route)
    const close = () => api.close()
    signal.addEventListener('abort', close, { once: true })
    try {
      signal.throwIfAborted()
      if (!await api.hasUsableStoredAuthorization()) throw new Error('Authorization required')
      await runtime.start()
      signal.throwIfAborted()
      const config = resolveConfig({ serverUrl: route.endpoint, forceRelay: route.force_relay,
        reconnect: { initialDelayMs: 1000, maxDelayMs: 30000, jitter: 0.5 },
      })
      const connection = new HostServerConnection(
        config, identity, storage.identities, api, runtime.connections.forServer(route.realm_id),
        this.logger, webSocket, route.force_relay ? undefined : () => loadNodeRtcFactory({ routeTargets: [route.endpoint] }),
        () => runtime.hostCapabilities(), WORKSPACE_WIRE_VERSION, () => runtime.publishDigest(),
        !!route.identity_realm,
      )
      runtime.connection = connection
      connection.start()
      return {
        online: () => connection.isOnline(),
        failures: () => !connection.isOnline() && !connection.isReconnecting() ? 3 : connection.consecutiveFailures(),
        stop: async () => {
          signal.removeEventListener('abort', close)
          try { await connection.stop() }
          finally {
            api.close()
            if (runtime.connection === connection) runtime.connection = undefined
          }
        },
      }
    } catch (error) {
      signal.removeEventListener('abort', close)
      api.close()
      throw error
    }
  }

  private backendActivity() {
    return this.backends?.activity() ?? {}
  }

  status() {
    const result = this.routes.status()
    const primary = result.routes.find(r => r.id === result.active_route_id)
    const realm = (primary && this.realms.get(primary.realm_id)) ?? this.realms.values().next().value
    const identity = realm?.storage.identities.current()
    const clients = [...this.realms.values()].reduce((count, { runtime }) => count + runtime.connections.connectionCount(), 0)
    return { ...result, host_device_id: identity?.deviceId ?? '', host_fingerprint: identity?.fingerprint ?? '',
      connected_clients: clients }
  }

  async close() {
    await this.activity.drain()
    await this.routes.stop()
  }
}
