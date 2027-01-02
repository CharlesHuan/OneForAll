import { ACP_SESSION_TOOLS_CAPABILITY, CODEX_INTERACTIONS_CAPABILITY, CODEX_THREAD_WRITER_STATUS_CAPABILITY, CODEX_TIMELINE_CAPABILITY, MEMBER_RELAY_UPLOAD_CAPABILITY } from '@dsh-remote/protocol'
import { HostAttentionTracker } from './attention-tracker.js'
import { DetachedApprovalBudget } from './detached-approval-budget.js'
import { LanUploadHost } from './lan-upload.js'
import { WorkspaceGitHost } from './workspace-git.js'
import { WorkspaceUploadHost } from './workspace-upload.js'
import { WorkspaceUploadBudget } from './workspace-upload-budget.js'
import { workspaceUploadRootResolver } from './workspace-upload-authority.js'
import { LoopbackHost } from './loopback-host.js'
import { TerminalPolicy } from './terminal-policy.js'
import { createEvent, type RemoteWorkspaceTypeDescription } from '@dsh-remote/protocol'
import { ConnectionController } from './connection-controller.js'
import type { ResolvedConfig } from './config.js'
import type { IdentityStore } from './identity-store.js'
import type { SafeLogger } from './logging.js'
import { RpcRouter } from './rpc-router.js'
import type { PromptReceipts } from './prompt-receipts.js'
import type { HostServerConnection } from './server-connection.js'
import { acpBackendLabel } from './acp/virtual-catalog.js'
import { CodexRemoteDomain } from './codex/domain.js'
import { AcpRemoteGateway } from './acp/gateway.js'
import { AcpWorkspaceStore } from './acp/workspace-store.js'
import { RpcError } from './safe-error.js'
import { CodexWorkspaceBridge, CodexWorkspaceState, type RemoteTerminalSpawner } from './codex-workspace-bridge.js'
import { HarnessRemoteBridge } from './harness-remote-bridge.js'
import type { ActivityTracker } from './activity-tracker.js'

// Mobile clients use this protocol generation for the workspace/terminal carrier.
// No DSH installation or package version lookup is involved.
export const WORKSPACE_WIRE_VERSION = '0.2.3-alpha.3'

/** One set of processes, workspace state and resource limits for the host. */
export class HostBackends {
  private readonly realms = new Set<HostPluginRuntime>()
  private readonly terminalOwners = new Map<string, string>()
  private readonly uploadBudget = new WorkspaceUploadBudget()
  private readonly detachedApprovalBudget = new DetachedApprovalBudget()
  private readonly attention: HostAttentionTracker
  readonly codex: CodexRemoteDomain
  readonly acp: AcpRemoteGateway
  private readonly codexWorkspaceState = new CodexWorkspaceState(key => TerminalPolicy.releaseOwner(this.terminalOwners, key))
  private closed = false
  private startup?: Promise<void>

  constructor(
    private readonly config: ResolvedConfig,
    private readonly logger: SafeLogger,
    private readonly terminalSpawner: RemoteTerminalSpawner,
    private readonly tracker: ActivityTracker,
    readonly acpWorkspaces: AcpWorkspaceStore,
    private readonly policy?: import('./host-policy.js').HostPolicy,
    private readonly receipts?: PromptReceipts,
  ) {
    const terminalEnabled = () => config.terminal.enabled
    this.attention = new HostAttentionTracker({
      onDigest: digest => {
        for (const realm of this.realms) realm.connection?.publishAttentionDigest(digest)
      },
      logger,
    })
    this.codex = new CodexRemoteDomain(
      config.codex,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      config.detachedApprovalGraceSec,
      this.attention,
      this.detachedApprovalBudget,
      undefined,
      policy?.codex_full_access,
    )
    this.acp = new AcpRemoteGateway(
      config.acp ?? { enabled: false, backends: [] },
      logger,
      undefined,
      undefined,
      terminalEnabled,
      terminalSpawner,
      acpWorkspaces,
      config.detachedApprovalGraceSec,
      this.attention,
      this.detachedApprovalBudget,
      policy?.acp_auto_approve,
    )
  }

  attach(realm: HostPluginRuntime): ConnectionController {
    if (this.closed) throw new Error('Remote backends closed')
    const { config, logger, terminalSpawner, tracker } = this
    const { identities } = realm
    const terminalEnabled = () => config.terminal.enabled
    const connections = new ConnectionController(identities, (context, send) => {
      this.codex.tryRecoverOnDemand()
      // Realm IDs exclude ':'. Keep the original Noise ID for LAN offers.
      // Only a device with the same pinned key may reclaim a writer or terminal
      // across relays, even if two relays report the same device ID.
      const peer = context.serverScope === undefined ? context : {
        ...context,
        connectionId: `${context.serverScope}:${context.connectionId}`,
        peerDeviceId: JSON.stringify([context.peerDeviceId, context.peerIdentityKey ?? context.serverScope]),
      }
      const resolveCodex = (id: string) => this.codex.resolveThreadWorkspace(peer.connectionId, id)
      const resolveRoot = workspaceUploadRootResolver(undefined, () => false, resolveCodex,
        sessionId => this.acp.resolveUploadWorkspace(peer.connectionId, sessionId))
      const workspace = new HarnessRemoteBridge(
        (name, data) => send(createEvent(name, data)),
        new TerminalPolicy(terminalEnabled, peer.peerDeviceId, this.terminalOwners),
        new CodexWorkspaceBridge(resolveCodex, terminalEnabled, this.codexWorkspaceState, terminalSpawner,
          id => this.codex.resolveThreadRollout(peer.connectionId, id)),
      )
      const codex = this.codex.createPeer(
        peer,
        (event, data) => send(createEvent(event, data)),
      )
      const cursor = this.acp.createPeer(
        peer,
        (event, data) => send(createEvent(event, data)),
      )
      // Only the Noise-authenticated device ID and key survive a route switch.
      // Never fall back to the connection, the relay or an unpinned device ID.
      const receipts = context.peerIdentityKey
        ? this.receipts?.forPeer(JSON.stringify([context.peerDeviceId, context.peerIdentityKey])) : undefined
      if (codex) codex.receipts = receipts
      if (cursor) cursor.receipts = receipts
      const workspaceUpload = new WorkspaceUploadHost(resolveRoot, undefined, undefined, Date.now, this.uploadBudget, tracker)
      const workspaceGit = new WorkspaceGitHost(resolveRoot)
      const lanUpload = context.peerIdentityKey && context.transportMode ? new LanUploadHost(workspaceUpload, {
        connectionId: context.connectionId, peerIdentityKey: context.peerIdentityKey,
        identity: () => identities.current(), mode: context.transportMode,
      }) : undefined
      return new RpcRouter(
        undefined, logger, undefined, workspace,
        () => [...this.hostCapabilities(), ...(context.memberRelayUpload?.() ? [MEMBER_RELAY_UPLOAD_CAPABILITY] : [])],
        codex, cursor, new LoopbackHost(() => config.loopback.ports), () => this.hostWorkspaceTypes(),
        workspaceUpload, lanUpload, context.createTransportUpgradeHost?.(send), context.sameLinkIpv6Endpoints,
        workspaceGit, this.attention.createPeerRoute(peer.connectionId,
          event => send(createEvent('attention.follow.event', event))), tracker, receipts,
      )
    }, logger)
    this.realms.add(realm)
    return connections
  }

  start(): Promise<void> {
    if (this.closed) throw new Error('Remote runtime closed')
    return this.startup ??= this.startBackends()
  }

  private async startBackends() {
    this.attention.start()
    void this.acp.start().catch(() => undefined)
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([this.codex.start().catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, 1500) })])
    } finally { clearTimeout(timer) }
  }

  publishDigest() { this.attention.publishCurrentDigestIfActive() }

  activity() {
    const codex = this.codex.activity()
    const acp = this.acp.activity()
    let uploads = this.uploadBudget.count
    let downloads = 0
    for (const { connections } of this.realms) {
      const transfers = connections.transferActivity()
      uploads += transfers.uploads
      downloads += transfers.downloads
    }
    return {
      active_turns: codex.active_turns + acp.active_turns,
      pending_approvals: codex.pending_approvals + acp.pending_approvals,
      active_uploads: uploads,
      active_downloads: downloads,
    }
  }

  async detach(realm: HostPluginRuntime) {
    if (!this.realms.delete(realm) || this.realms.size) return
    this.closed = true
    let failed = false
    try { await this.attention.close() } catch { failed = true }
    const shutdown = await Promise.allSettled([this.codexWorkspaceState.dispose(), this.codex.close(), this.acp.close()])
    if (failed || shutdown.some(result => result.status === 'rejected')) {
      throw new RpcError('HOST_SHUTDOWN_FAILED', 'Some Host resources could not be closed.')
    }
  }

  hostCapabilities(): string[] {
    const capabilities = ['workspace.upload.v1', 'harness.remote.v3', 'harness.remote.transfer.v1', 'ofa.harness.read-only.v1']
    if (this.receipts) capabilities.push('ofa.prompt.receipts.v1')
    if (this.config.terminal.enabled) capabilities.push('harness.terminal.v1')
    if (this.codex.isAvailable()) {
      capabilities.push('ofa.codex.steer.v1', 'ofa.codex.reply-download.v1', CODEX_TIMELINE_CAPABILITY, CODEX_INTERACTIONS_CAPABILITY)
      if (this.policy?.codex_full_access) capabilities.push('ofa.codex.full-access.v1')
      capabilities.push(
        'codex.appserver.v1',
        'codex.appserver.transfer.v1',
        'codex.project.manage.v1',
        'codex.account.rate-limits.v1',
        'codex.service-tier.turn.v1',
        CODEX_THREAD_WRITER_STATUS_CAPABILITY,
      )
    }
    // Protocol support is stable during background warmup; workspaceTypes reports readiness.
    if (this.acp.enabledBackends().length > 0) {
      if (this.policy?.acp_auto_approve) capabilities.push('ofa.acp.auto-approve.v1')
      capabilities.push('agent.acp.v1', 'agent.acp.transfer.v1', 'agent.acp.workspace-files.v1', 'agent.acp.history.page.v1', ACP_SESSION_TOOLS_CAPABILITY)
      if (this.acp.enabledBackends().includes('opencode')) capabilities.push('agent.acp.opencode.archive.v1')
      if (this.config.terminal.enabled) capabilities.push('agent.acp.terminal.v1')
      if (this.acp.enabledBackends().includes('antigravity')) capabilities.push('agent.acp.antigravity.models.v1', 'agent.acp.antigravity.model-load.v1')
      for (const backend of this.acp.enabledBackends()) {
        capabilities.push(`agent.acp.${backend}.v1`)
      }
    }
    return capabilities
  }

  private hostWorkspaceTypes(): RemoteWorkspaceTypeDescription[] {
    const types: RemoteWorkspaceTypeDescription[] = []
    if (this.codex.isAvailable()) {
      types.push({
        id: 'codex',
        name: 'CodeX',
        capability: 'codex.appserver.v1',
        available: true,
      })
    }
    const readyBackends = this.acp.availableBackends()
    for (const backend of this.acp.enabledBackends()) {
      types.push({
        id: backend,
        name: acpBackendLabel(backend),
        capability: `agent.acp.${backend}.v1`,
        available: readyBackends.includes(backend),
      })
    }
    return types
  }

}

/** Per-realm trust and transport. Standalone callers get their own backends. */
export class HostPluginRuntime {
  readonly backends: HostBackends
  readonly identities: IdentityStore
  readonly connections: ConnectionController
  connection?: HostServerConnection
  private closed = false

  constructor(...args:
    | [backends: HostBackends, identities: IdentityStore]
    | [config: ResolvedConfig, identities: IdentityStore, logger: SafeLogger, terminalSpawner: RemoteTerminalSpawner,
       activity: ActivityTracker, acpWorkspaces?: AcpWorkspaceStore]
  ) {
    this.identities = args[1]
    if (args.length === 2) this.backends = args[0]
    else {
      const [config, identities, logger, spawner, activity, workspaces] = args
      this.backends = new HostBackends(config, logger, spawner, activity,
        workspaces ?? AcpWorkspaceStore.inDirectory(identities.directory))
    }
    this.connections = this.backends.attach(this)
  }

  get codex() { return this.backends.codex }
  get acp() { return this.backends.acp }
  get acpWorkspaces() { return this.backends.acpWorkspaces }

  start() {
    if (this.closed) throw new Error('Remote runtime closed')
    return this.backends.start()
  }

  activity() { return this.backends.activity() }
  hostCapabilities() { return this.backends.hostCapabilities() }
  publishDigest() { this.backends.publishDigest() }

  async close() {
    if (this.closed) return
    this.closed = true
    // Stop admission first. A broken socket must not bypass process cleanup.
    let failed = false
    try { await this.connection?.stop() } catch { failed = true }
    this.connection = undefined
    try { await this.connections.close() } catch { failed = true }
    try { await this.backends.detach(this) } catch { failed = true }
    if (failed) throw new RpcError('HOST_SHUTDOWN_FAILED', 'Some Host resources could not be closed.')
  }
}
