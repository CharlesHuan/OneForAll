import type { ActivityTracker } from './activity-tracker.js'
import type { PeerPromptReceipts } from './prompt-receipts.js'
import type { LanUploadHost } from './lan-upload.js'
import { TRANSPORT_UPGRADE_CAPABILITY, type TransportUpgradeHost } from './transport-upgrade.js'
import {
  ATTENTION_INBOX_CAPABILITY,
  BINARY_UPLOAD_CAPABILITY,
  LAN_UPLOAD_CAPABILITY,
  attentionAckUnreadRequestSchema,
  attentionFollowRequestSchema,
  attentionResolveTokenRequestSchema,
  attentionRpcMethods,
  WORKSPACE_GIT_CAPABILITY,
  WORKSPACE_GIT_METHODS,
  createRpcError,
  createRpcResponse,
  parseRemoteWorkspaceTypes,
  sameLinkIpv6PairSchema,
  type RemoteMessage,
  type RemoteWorkspaceTypeDescription,
  type RpcErrorPayload,
  type RpcRequestPayload,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import type { AttentionPeerRoute } from './attention-tracker.js'
import type { LoopbackHost } from './loopback-host.js'
import type { HarnessRemoteBridge } from './harness-remote-bridge.js'
import type { SafeLogger } from './logging.js'
import type { AuthenticatedPeerChannel } from './types.js'
import type { CodexPeerBridge } from './codex/peer-bridge.js'
import type { AcpPeerBridge } from './acp/peer-bridge.js'
import { RpcError, safeErrorCode, workspaceFileFailureReason } from './safe-error.js'
import type { WorkspaceGitHost } from './workspace-git.js'
import type { WorkspaceUploadHost } from './workspace-upload.js'


export { RpcError } from './safe-error.js'

const wireRequestSchema = z.object({ method: z.string().min(1), params: z.unknown() }).strict()
const emptyParamsSchema = z.object({}).strict()
const historyConfigureSchema = z.object({ compact: z.boolean() }).strict()
const apiMethods = new Set([
  'ofa.prompt.status',
  ...attentionRpcMethods,
  ...WORKSPACE_GIT_METHODS,
  'harness.transport.describe',
  'remote.history.configure',
  'harness.remote.call',
  'harness.remote.transfer.open',
  'harness.remote.transfer.chunk',
  'harness.remote.transfer.commit',
  'harness.remote.transfer.read',
  'harness.remote.transfer.close',
  'harness.remote.stream.open',
  'harness.remote.stream.close',
  'loopback.call',
  'codex.app.call',
  'codex.app.respond',
  'codex.app.stream.open',
  'codex.app.stream.close',
  'codex.app.transfer.open',
  'codex.app.transfer.chunk',
  'codex.app.transfer.commit',
  'codex.app.transfer.read',
  'codex.app.transfer.close',
  'agent.acp.call',
  'agent.acp.respond',
  'agent.acp.stream.open',
  'agent.acp.stream.close',
  'agent.acp.transfer.open',
  'agent.acp.transfer.chunk',
  'agent.acp.transfer.commit',
  'agent.acp.transfer.read',
  'agent.acp.transfer.close',
  'workspace.upload.lan.open',
  'workspace.upload.open',
  'workspace.upload.chunk',
  'workspace.upload.chunk.binary',
  'workspace.upload.commit',
  'workspace.upload.abort',
  'remote.transport.upgrade.offer',
  'remote.transport.upgrade.ice',
  'remote.transport.upgrade.activate',
  'remote.transport.upgrade.drain',
  'remote.transport.upgrade.abort',
])

export const HOST_CAPABILITIES = [
  'harness.remote.v1',
  'harness.remote.transfer.v1',
  'workspace.upload.v1',
  'codex.appserver.v1',
  'codex.appserver.transfer.v1',
  'codex.project.manage.v1',
  'agent.acp.v1',
  'agent.acp.transfer.v1',
] as const

export class RpcRouter {
  private active = 0

  constructor(
    private readonly maxPending = 128,
    private readonly logger?: SafeLogger,
    /** Retain positional constructor compatibility for downstream callers. */
    _reserved?: undefined,
    private readonly harnessRemote?: HarnessRemoteBridge,
    private readonly capabilities: () => readonly string[] | Promise<readonly string[]> = () => HOST_CAPABILITIES,
    private readonly codex?: CodexPeerBridge,
    private readonly acp?: AcpPeerBridge,
    private readonly loopback?: LoopbackHost,
    private readonly workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[],
    private readonly workspaceUpload?: WorkspaceUploadHost,
    private readonly lanUpload?: LanUploadHost,
    private readonly transportUpgrade?: TransportUpgradeHost,
    private readonly sameLinkIpv6Endpoints?: AuthenticatedPeerChannel['sameLinkIpv6Endpoints'],
    private readonly workspaceGit?: WorkspaceGitHost,
    private readonly attention?: AttentionPeerRoute,
    private readonly activity?: ActivityTracker,
    private readonly receipts?: PeerPromptReceipts,
  ) {}

  transferActivity() {
    let uploads = 0
    let downloads = 0
    for (const bridge of [this.harnessRemote, this.codex, this.acp]) {
      if (!bridge) continue
      bridge.transfers.prune()
      uploads += bridge.transfers.incoming.size
      downloads += bridge.transfers.outgoing.size
    }
    return { uploads, downloads }
  }

  async closePeerStreams(): Promise<void> {
    this.attention?.close()
    this.loopback?.closeAll()
    await Promise.all([
      this.harnessRemote?.closeAll(),
      this.codex?.closeAll(),
      this.acp?.closeAll(),
      this.workspaceUpload?.closeAll(),
      this.lanUpload?.closeAll(),
      this.transportUpgrade?.closeAll(),
      this.workspaceGit?.closeAll(),
    ])
  }

  async handle(message: RemoteMessage): Promise<RemoteMessage> {
    if (message.type !== 'rpc.request') {
      return createRpcError(message.id, 'INVALID_MESSAGE', 'Only RPC requests are accepted on the Host business channel.')
    }
    const parsedPayload = wireRequestSchema.safeParse(message.payload)
    if (!parsedPayload.success) return createRpcError(message.id, 'INVALID_MESSAGE', 'The RPC request payload is invalid.')
    if (!apiMethods.has(parsedPayload.data.method)) {
      return createRpcError(message.id, 'METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
    const request = message as RemoteMessage<RpcRequestPayload>
    if (this.active >= this.maxPending) {
      return createRpcError(request.id, 'RATE_LIMITED', 'Too many Host requests are already pending.', undefined, true)
    }
    const { method, params } = request.payload
    const call = params as { endpoint?: string; method?: string; params?: { endpoint?: string } } | undefined
    const operation = call?.endpoint ?? (call?.method === 'dsh/toolCall' ? call.params?.endpoint : call?.method)
    // Allow replies, aborts, closing and completion of admitted transfers while
    // draining. A chunked prompt is admitted at transfer.open, never replayed.
    const finishing = ['turn/interrupt', 'session/cancel', 'terminal/close'].includes(operation ?? '')
    const start = !finishing && (method.endsWith('.call') || method.endsWith('.transfer.open')
      || method.endsWith('.stream.open') || method === 'workspace.upload.open' || method === 'workspace.upload.lan.open')
    if (start && this.activity?.draining) {
      return createRpcError(request.id, 'HOST_BUSY', 'Host is draining for update.')
    }
    const kind = method.startsWith('workspace.upload.') || method.endsWith('.transfer.open') ? 'active_uploads'
      : typeof operation === 'string' && operation.startsWith('workspaceFiles/') || method.endsWith('.transfer.read') ? 'active_downloads'
      : typeof operation === 'string' && operation.startsWith('terminal/') ? 'active_terminals' : 'active_turns'
    const release = (start || method.endsWith('.transfer.commit') || method.endsWith('.transfer.read'))
      ? this.activity?.track(kind) : undefined
    this.active += 1
    const startedAt = performance.now()
    try {
      const result = await this.invoke(request.payload.method, request.payload.params)
      const subMethod = !request.payload.method.startsWith('session.transfer.') && typeof (request.payload.params as Record<string, unknown> | undefined)?.method === 'string'
        ? String((request.payload.params as Record<string, unknown>).method)
        : undefined
      const endpoint = safeLogEndpoint(request.payload.method, request.payload.params)
      this.logger?.info('host rpc ok', {
        method: request.payload.method,
        ...(subMethod ? { subMethod } : {}),
        ...(endpoint ? { endpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      })
      return createRpcResponse(request.id, result)
    } catch (error: unknown) {
      const response = errorResponse(request.id, error)
      const failedEndpoint = safeLogEndpoint(request.payload.method, request.payload.params)
      const reason = workspaceFileFailureReason(error)
      this.logger?.warn('host rpc failed', {
        method: request.payload.method,
        ...(failedEndpoint ? { endpoint: failedEndpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
        code: response.payload.code,
        retryable: response.payload.retryable,
        ...(reason === undefined ? {} : { reason }),
      })
      return response
    } finally {
      release?.()
      this.active -= 1
    }
  }

  private async invoke(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'ofa.prompt.status':
        if (!this.receipts) throw new RpcError('METHOD_NOT_FOUND', 'Prompt status is unavailable.')
        return this.receipts.status(params)
      case 'harness.transport.describe': {
        const { sameLinkIpv6Pair } = z.object({ sameLinkIpv6Pair: sameLinkIpv6PairSchema.optional() }).strict().parse(params)
        const hostCapabilities = (await this.capabilities()).filter(capability => capability !== BINARY_UPLOAD_CAPABILITY && capability !== LAN_UPLOAD_CAPABILITY)
        const remoteAvailable = hostCapabilities.includes('harness.remote.v1') || hostCapabilities.includes('harness.remote.v3')
        const capabilities = [...new Set([...hostCapabilities, 'remote.history.compact.v1',
          ...(this.harnessRemote === undefined || !remoteAvailable ? [] : ['harness.remote.stream.transfer.v1']),
          ...(this.workspaceUpload === undefined || !hostCapabilities.includes('workspace.upload.v1') ? [] : [BINARY_UPLOAD_CAPABILITY, ...(this.lanUpload ? [LAN_UPLOAD_CAPABILITY] : [])]),
          ...(this.workspaceGit === undefined ? [] : [WORKSPACE_GIT_CAPABILITY]),
          ...(this.transportUpgrade === undefined ? [] : [TRANSPORT_UPGRADE_CAPABILITY]),
          ...(this.attention === undefined ? [] : [ATTENTION_INBOX_CAPABILITY]),
        ])]
        let workspaceTypes: RemoteWorkspaceTypeDescription[] | undefined
        if (this.workspaceTypes !== undefined) {
          try {
            workspaceTypes = parseRemoteWorkspaceTypes(this.workspaceTypes())
          } catch {
            workspaceTypes = []
          }
        }
        const sameLinkIpv6Endpoints = await this.sameLinkIpv6Endpoints?.(sameLinkIpv6Pair) ?? []
        if (sameLinkIpv6Endpoints.length > 0) this.logger?.info('nominated IPv6 WebRTC endpoints verified on-link', { mode: 'LAN' })
        return {
          capabilities,
          ...(this.sameLinkIpv6Endpoints ? { sameLinkIpv6PairProbe: true } : {}),
          ...(sameLinkIpv6Endpoints.length > 0 ? { sameLinkIpv6Endpoints } : {}),
          ...(workspaceTypes === undefined ? {} : { workspaceTypes }),
        }
      }
      case 'remote.history.configure': {
        const { compact } = historyConfigureSchema.parse(params)
        for (const bridge of [this.harnessRemote, this.codex, this.acp]) {
          if (bridge !== undefined) bridge.compactHistoryEnabled = compact
        }
        return { compact }
      }
      case 'harness.remote.call': return this.requireRemoteGateway().call(params)
      case 'harness.remote.transfer.open': return this.requireRemoteGateway().openTransfer(params)
      case 'harness.remote.transfer.chunk': return this.requireRemoteGateway().appendTransfer(params)
      case 'harness.remote.transfer.commit': return this.requireRemoteGateway().commitTransfer(params)
      case 'harness.remote.transfer.read': return this.requireRemoteGateway().readTransfer(params)
      case 'harness.remote.transfer.close': return this.requireRemoteGateway().closeTransfer(params)
      case 'harness.remote.stream.open': return this.requireRemoteGateway().openStream(params)
      case 'harness.remote.stream.close': return this.requireRemoteGateway().closeStream(params)
      case 'loopback.call': {
        if (this.loopback === undefined) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Loopback preview is unavailable on this Host.')
        return this.loopback.call(params)
      }
      case 'codex.app.call': return this.requireCodex().call(params)
      case 'codex.app.respond': return this.requireCodex().respond(params)
      case 'codex.app.stream.open': return this.requireCodex().openStream(params)
      case 'codex.app.stream.close': return this.requireCodex().closeStream(params)
      case 'codex.app.transfer.open': return this.requireCodex().openTransfer(params)
      case 'codex.app.transfer.chunk': return this.requireCodex().appendTransfer(params)
      case 'codex.app.transfer.commit': return this.requireCodex().commitTransfer(params)
      case 'codex.app.transfer.read': return this.requireCodex().readTransfer(params)
      case 'codex.app.transfer.close': return this.requireCodex().closeTransfer(params)
      case 'agent.acp.call': return this.requireAcp().call(params)
      case 'agent.acp.respond': return this.requireAcp().respond(params)
      case 'agent.acp.stream.open': return this.requireAcp().openStream(params)
      case 'agent.acp.stream.close': return this.requireAcp().closeStream(params)
      case 'agent.acp.transfer.open': return this.requireAcp().openTransfer(params)
      case 'agent.acp.transfer.chunk': return this.requireAcp().appendTransfer(params)
      case 'agent.acp.transfer.commit': return this.requireAcp().commitTransfer(params)
      case 'agent.acp.transfer.read': return this.requireAcp().readTransfer(params)
      case 'agent.acp.transfer.close': return this.requireAcp().closeTransfer(params)
      case 'workspace.upload.lan.open': {
        if (!this.lanUpload) throw new RpcError('FEATURE_NOT_SUPPORTED', 'LAN upload is unavailable on this Host.')
        return this.lanUpload.open(params)
      }
      case 'workspace.upload.open':
      case 'workspace.upload.chunk':
      case 'workspace.upload.chunk.binary':
      case 'workspace.upload.commit':
      case 'workspace.upload.abort': {
        if (!this.workspaceUpload) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace upload is unavailable on this Host.')
        return this.workspaceUpload.call(method, params)
      }
      case 'workspace.git.status': {
        if (!this.workspaceGit) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace Git is unavailable on this Host.')
        return this.workspaceGit.status(params)
      }
      case 'workspace.git.diff': {
        if (!this.workspaceGit) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace Git is unavailable on this Host.')
        return this.workspaceGit.diff(params)
      }
      case 'remote.transport.upgrade.offer': return this.requireTransportUpgrade().offer(params)
      case 'remote.transport.upgrade.ice': return this.requireTransportUpgrade().addIce(params)
      case 'remote.transport.upgrade.activate': return this.requireTransportUpgrade().activate(params)
      case 'remote.transport.upgrade.drain': return this.requireTransportUpgrade().drain(params)
      case 'remote.transport.upgrade.abort': return this.requireTransportUpgrade().abort(params)
      case 'attention.list':
        emptyParamsSchema.parse(params)
        return this.requireAttention().list()
      case 'attention.follow': {
        const parsed = attentionFollowRequestSchema.parse(params)
        return this.requireAttention().follow(parsed.enabled ?? true)
      }
      case 'attention.unfollow':
        emptyParamsSchema.parse(params)
        return this.requireAttention().unfollow()
      case 'attention.resolveToken': {
        const { token } = attentionResolveTokenRequestSchema.parse(params)
        return this.requireAttention().resolveToken(token)
      }
      case 'attention.ackUnread': {
        const { itemIds } = attentionAckUnreadRequestSchema.parse(params)
        return this.requireAttention().ackUnread(itemIds)
      }
      default:
        throw new RpcError('METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
  }

  private requireRemoteGateway(): HarnessRemoteBridge {
    if (this.harnessRemote === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Harness version does not provide the Remote Gateway transport.')
    }
    return this.harnessRemote
  }

  private requireCodex(): CodexPeerBridge {
    if (this.codex === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Codex Remote is disabled or unavailable on this Host.')
    }
    return this.codex
  }

  private requireAcp(): AcpPeerBridge {
    if (this.acp === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Agent ACP is disabled or unavailable on this Host.')
    }
    return this.acp
  }

  private requireTransportUpgrade(): TransportUpgradeHost {
    if (this.transportUpgrade === undefined) {
      throw new RpcError('CAPABILITY_NOT_SUPPORTED', 'In-band transport upgrade is unavailable on this Host.')
    }
    return this.transportUpgrade
  }

  private requireAttention(): AttentionPeerRoute {
    if (this.attention === undefined) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Attention Inbox is unavailable on this Host.')
    }
    return this.attention
  }
}

const LOGGED_ENDPOINT_METHODS = new Set([
  'harness.remote.call',
  'harness.remote.stream.open',
  'fileviewer.call',
])

function safeLogEndpoint(method: string, params: unknown): string | undefined {
  if (!LOGGED_ENDPOINT_METHODS.has(method)) {
    return undefined
  }
  const endpoint = (params as Record<string, unknown> | undefined)?.endpoint
  return typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : undefined
}

function errorResponse(requestId: string, error: unknown): RemoteMessage<RpcErrorPayload> {
  const code = safeErrorCode(error)
  if (error instanceof RpcError) return createRpcError(requestId, code, error.message, error.details, error.retryable)
  return createRpcError(
    requestId,
    code,
    code === 'INVALID_MESSAGE' ? 'The RPC parameters are invalid.' : 'The Host could not complete the request.',
  )
}
