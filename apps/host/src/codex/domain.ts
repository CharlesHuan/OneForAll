import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { discoverExecutables } from '../acp/executable-discovery.js'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { deriveCodexCwdWorkspaces } from '@dsh-remote/client-core'
import type { CodexAppFrameData, CodexAppStreamClosedData, CodexAskedQuestions, CodexNativeWriterStatus, CodexPermissionPreset, CodexThreadWriterStatus, CodexTimelineCursor } from '@dsh-remote/protocol'
import { CODEX_TIMELINE_METHOD, codexThreadWriterProcessSchema } from '@dsh-remote/protocol'
import {
  clampDetachedApprovalGraceSec,
  DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
  type ResolvedCodexConfig,
} from '../config.js'
import { codexApprovalItemId, type AttentionBackendObserver } from '../attention-tracker.js'
import { DetachedApprovalBudget } from '../detached-approval-budget.js'
import type { PeerConnectionContext } from '../connection-controller.js'
import { inSlices, slices } from '../event-loop.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import {
  projectSessionUpstreamFailure,
  propagateSessionUpstreamFailure,
  readSessionUpstreamFailure,
  redactDiagnosticText,
  sanitizeCodexTurnError,
} from '../session-upstream-failure.js'
import {
  normalizeVirtualHistoryTurnWindow,
  VirtualHistoryResponseTooLargeError,
} from '../virtual-history-pagination.js'
import {
  CODEX_THREAD_UNMATERIALIZED,
  CodexAppServerClient,
  CodexAppServerError,
  type CodexAppServerInbound,
  type CodexAppServerLike,
} from './app-server.js'
import {
  isThreadMutation,
  parseCodexCall,
  threadIdFromParams,
  type AllowedCodexAppMethod,
} from './method-policy.js'
import { earlierPictures, type CodexPicture } from './codex-image-codec.js'
import { fitCodexFrame } from './frame-size.js'
import { groupDesktopThreads, isCodexCatalogThread, normalizeCodexPathForCompare } from './desktop-groups.js'
import { answerMessage, openQuestions, type WaitingQuestions } from './asked-questions.js'
import { CodexHistoryReader, isHistoryReadRecoverable, type HistoryAccess, type HistoryPlace, type HistoryTurn } from './history-reader.js'
import { CONTENT_DETAIL_PREFIX } from './history-preview.js'
import { needsInteractions, parseInteractionResponse, readInteraction, type Interaction, type InteractionResponse } from './interactions.js'
import { CodexPayloadSearch, CodexPayloadStore } from './payload-store.js'
import { CodexPeerBridge, type PublishCodexFrame } from './peer-bridge.js'
import { codexPermissionPresetFromResponse } from './permissions.js'
import { StoredQuestions } from './stored-questions.js'
import { CodexThreadLifecycle } from './thread-lifecycle.js'
import { inspectThreadWriterStatus } from './thread-writer-status.js'
import { CodexTimelines, type CodexTimeline, type TimelineHistory } from './timeline.js'
import type { CodexFrame, CodexTimelineFollower, FollowerOptions } from './timeline-follower.js'
import { timelineRecordSteps } from './timeline-records.js'
import { codexNativeHistorySteps, paginateCodexNativeHistory, type CodexNativeHistory } from './virtual-history.js'

const APPROVAL_TTL_MS = 5 * 60_000
const MAX_THREAD_META_ENTRIES = 256
const MAX_SETTLED_APPROVALS = 256
const MAX_INTERACTIVE_THREADS = 256
const DEFAULT_RESTART_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
/** Fail closed when App Server goes silent mid-turn (e.g. HTTP 503 without turn/completed). */
const DEFAULT_TURN_SILENCE_TIMEOUT_MS = 10 * 60_000
const CODEX_PAGE_LIMIT = 100
const MAX_CODEX_PAGES = 32
const CODEX_DIRECTORY_ENTRY_LIMIT = 500
/** Hosts before the content ids numbered pictures by their position in the chat. */
const EARLIER_ATTACHMENT_ID = /^codex-image:[0-9a-f]{8}:\d+$/u
export const MAX_BUFFERED_CODEX_FRAMES = 200
const MAX_BUFFERED_CODEX_THREADS = 64
const CODEX_FRAME_BUFFER_TTL_MS = 5 * 60_000
const THREAD_METADATA_METHODS: ReadonlySet<string> = new Set([
  'thread/name/updated',
  'thread/settings/updated',
  'thread/status/changed',
  'thread/archived',
  'thread/unarchived',
  'model/rerouted',
])
const BUFFERABLE_CODEX_METHODS: ReadonlySet<string> = new Set([
  ...THREAD_METADATA_METHODS,
  'turn/started',
  'turn/plan/updated',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/plan/delta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/mcpToolCall/progress',
  'item/fileChange/patchUpdated',
])
const TURN_SILENCE_MESSAGE = 'CodeX turn timed out waiting for the App Server. The model provider may be unavailable or rate-limited. Please try again later.'

interface BufferedCodexFrame {
  seq: number
  method: string
  params: unknown
  at: number
}

interface BufferedCodexThread {
  frames: BufferedCodexFrame[]
  truncated: boolean
  truncatedAtSeq: number
}

/** Something CodeX waits for: a confirmation, or the answers to questions. */
interface PendingApproval {
  upstreamId: string | number
  ownerConnectionId: string | null
  threadId: string
  interaction: Interaction
  /** Only for a confirmation. Questions are a part of the timeline. */
  frame?: CodexFrame
  /** Says in the timeline what has become of the questions. */
  settled?: ReturnType<CodexTimeline['showQuestions']>
  /**
   * Then the PC refuses it by itself. Questions only have an end if CodeX does not insist on an answer: the answers
   * allow nothing, and the user may be away for longer.
   */
  expiresAt: number
  detachedExpiresAt?: number
}

/** Replaced as a whole: whoever waits for a delivery or a reply compares it with the owner it started with. */
interface ActiveTurnOwner {
  readonly connectionId: string
  readonly peerDeviceId: string
  readonly turnId?: string
  /** The call that claimed the turn, until the turn is known to run. It stays the same when the phone changes its connection. */
  readonly claim?: symbol
}

interface CodexWorkspaceAuthority {
  projectNames: Map<string, string>
  roots: string[]
}

interface CodexDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

interface CodexDirectoryListing {
  path: string
  home: string
  crumbs: CodexDirectoryEntry[]
  entries: CodexDirectoryEntry[]
  truncated: boolean
}

/** A chat as phones without a timeline page through it. */
interface WholeHistory {
  turns: HistoryTurn[]
  history: CodexNativeHistory
  /** What was buffered before is part of it. */
  watermark: number
}

type AppServerFactory = (binary: string, logger: SafeLogger) => CodexAppServerLike
type ThreadWriterInspector = (threadId: string) => Promise<CodexNativeWriterStatus>

/**
 * Host-side Codex domain. Owns the App Server process, method policy,
 * subscriptions, leases, and approval handles.
 */
export class CodexRemoteDomain {
  private appServer?: CodexAppServerLike
  private unsubscribeInbound?: () => void
  private unsubscribeUnavailable?: () => void
  private readonly peers = new Map<string, CodexPeerBridge>()
  private readonly peerThreads = new Map<string, Set<string>>()
  private readonly threadGoals = new Map<string, { active: boolean }>()
  private readonly threadLifecycle = new CodexThreadLifecycle(
    threadId => this.hasSubscriber(threadId) || this.threadGoals.get(threadId)?.active === true
      || [...this.approvals.values()].some(approval => approval.threadId === threadId),
    threadId => this.callUpstream('thread/unsubscribe', { threadId }),
    threadId => {
      this.threadGoals.delete(threadId)
      this.permissionPresets.delete(threadId)
      for (const threads of this.peerThreads.values()) threads.delete(threadId)
    },
    error => this.logger.warn('Codex thread release could not be confirmed', { code: errorCode(error) }),
  )
  private readonly peerDeviceIds = new Map<string, string>()
  private readonly turnOwners = new Map<string, ActiveTurnOwner>()
  private readonly turnWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly approvals = new Map<string, PendingApproval>()
  /** Approvals settled here whose `serverRequest/resolved` has not arrived yet, by upstream request id. */
  private readonly settledApprovals = new Map<string | number, { handle: string; threadId: string }>()
  /** The answers that were taken. A phone that has lost the confirmation sends its answer once more. */
  private readonly takenAnswers = new Set<string>()
  private readonly sendingAnswers = new Map<string, { answer: string; result: Promise<{ resolved: true }> }>()
  /** Chats whose last phone can show everything that CodeX asks. */
  private readonly interactiveThreads = new Set<string>()
  private readonly permissionPresets = new Map<string, { preset: CodexPermissionPreset; selectedBy?: string }>()
  private readonly recentFrames = new Map<string, BufferedCodexThread>()
  private readonly payloads = new CodexPayloadStore()
  private readonly payloadReads = new Map<string, Promise<unknown>>()
  private readonly historyReads = new Map<string, { upToDate: boolean; result: Promise<WholeHistory> }>()
  private readonly timelines = new CodexTimelines(this.payloads)
  private readonly storedQuestions = new StoredQuestions()
  private readonly threadMeta = new Map<string, { title?: string; cwd?: string }>()
  private readonly detachedApprovalGraceMs: number
  private nextBufferSeq = 1
  private readonly inboundChains = new Map<string, Promise<void>>()
  private readonly pendingRequestThreads = new Map<string | number, { id: string | number; threadId: string }>()
  private approvalExpiryTimer?: ReturnType<typeof setTimeout>
  private restartTimer?: ReturnType<typeof setTimeout>
  private restartAttempt = 0
  private lastOnDemandRecoveryAt = 0
  private available = false
  private closed = false
  /**
   * Workspace authority is intentionally not cached after a request finishes:
   * project roots can change outside this process and must stay fail-closed.
   * Concurrent calls during one catalog/history refresh do share this promise,
   * though, so they do not each page the same project list independently.
   */
  private workspaceAuthorityPromise?: Promise<CodexWorkspaceAuthority>
  /**
   * Authorization checks are intentionally not retained after they settle:
   * workspace roots can change outside this process and every new request must
   * still revalidate them.  Calls that overlap one another may share the same
   * bounded thread/read, though, which avoids duplicate first-open checks when
   * a session history and its first prompt arrive together.
   */
  private readonly knownThreadPromises = new Map<string, Promise<{ thread: Record<string, unknown>; cwd?: string }>>()
  private state: 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable' = 'disabled'
  private unavailableCode?: string
  private lifecycleGeneration = 0
  private reconfigureDepth = 0

  constructor(
    public config: ResolvedCodexConfig,
    private readonly logger: SafeLogger,
    private readonly createAppServer: AppServerFactory = (binary, targetLogger) => new CodexAppServerClient(binary, targetLogger),
    private readonly restartDelaysMs: readonly number[] = DEFAULT_RESTART_DELAYS_MS,
    private readonly turnSilenceTimeoutMs: number = DEFAULT_TURN_SILENCE_TIMEOUT_MS,
    private readonly onDemandCooldownMs = 30_000,
    detachedApprovalGraceSec: number = DEFAULT_DETACHED_APPROVAL_GRACE_SEC,
    private readonly attention?: AttentionBackendObserver,
    private readonly detachedApprovalBudget: DetachedApprovalBudget = new DetachedApprovalBudget(),
    private readonly inspectThreadWriter: ThreadWriterInspector = inspectThreadWriterStatus,
    private readonly allowFullAccess = false,
  ) {
    this.detachedApprovalGraceMs = clampDetachedApprovalGraceSec(detachedApprovalGraceSec) * 1_000
    this.timelines.questions.onChange = asked => this.announceQuestions(asked)
  }

  private startPromise?: Promise<void>

  start(): Promise<void> {
    this.startPromise ??= this.startOnce().finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  tryRecoverOnDemand(): void {
    if (this.closed || !this.config.enabled || this.reconfigureDepth > 0 || this.isAvailable()) return
    if (this.startPromise !== undefined || this.restartTimer !== undefined) return
    if (this.state === 'starting' || this.state === 'restarting') return
    const now = Date.now()
    if (now - this.lastOnDemandRecoveryAt < this.onDemandCooldownMs) return
    this.lastOnDemandRecoveryAt = now
    void this.start().catch(() => undefined)
  }

  private async startOnce(): Promise<void> {
    if (this.closed) throw new RpcError('CODEX_CLOSED', 'The Codex Remote domain is closed.')
    if (!this.config.enabled) return
    const generation = this.lifecycleGeneration
    this.restartAttempt = 0
    try {
      this.state = 'starting'
      await this.launchAppServer(generation)
    } catch (error) {
      if (this.closed || generation !== this.lifecycleGeneration) return
      this.available = false
      this.lastOnDemandRecoveryAt = Date.now()
      this.unavailableCode = errorCode(error)
      await this.disposeAppServer(this.appServer)
      if (this.closed || generation !== this.lifecycleGeneration) return
      this.logger.warn('Codex Remote domain unavailable', { code: this.unavailableCode })
      if (this.config.enabled && isRetryableCodexStartError(error) && this.restartDelaysMs.length > 0) {
        this.scheduleRestart(generation)
      } else {
        this.state = 'unavailable'
      }
    }
  }

  isAvailable(): boolean { return this.available && this.appServer?.isReady() === true }

  activity(): { active_turns: number; pending_approvals: number } {
    return { active_turns: this.threadLifecycle.activeCount(), pending_approvals: this.approvals.size }
  }

  status(): {
    enabled: boolean
    available: boolean
    state: 'disabled' | 'starting' | 'ready' | 'restarting' | 'unavailable'
    restartAttempt: number
    error?: string
  } {
    return {
      enabled: this.config.enabled,
      available: this.isAvailable(),
      state: this.state,
      restartAttempt: this.restartAttempt,
      ...(this.unavailableCode === undefined ? {} : { error: this.unavailableCode }),
    }
  }

  /** The phone never chooses which local transcript proves a download. */
  async resolveThreadRollout(connectionId: string, threadId: string): Promise<string | undefined> {
    if (!this.peers.has(connectionId)) return
    const assertCurrent = this.captureCallScope(connectionId)
    const { thread, cwd } = await this.readKnownThread(threadId)
    if (!cwd || typeof thread.path !== 'string') return
    await this.requireCodexWorkspacePath(cwd)
    assertCurrent()
    return thread.path
  }

  /** Resolve a thread cwd for Host-owned workspace/terminal carriers. */
  async resolveThreadWorkspace(connectionId: string, threadId: string): Promise<string | undefined> {
    if (!this.peers.has(connectionId)) throw new RpcError('CODEX_THREAD_UNAVAILABLE', 'The CodeX thread is not available on this connection.')
    try {
      const assertCurrent = this.captureCallScope(connectionId)
      const known = await this.readKnownThread(threadId)
      const path = known.cwd && await this.requireCodexWorkspacePath(known.cwd)
      assertCurrent()
      return path
    } catch (error) {
      if (error instanceof RpcError && error.code === 'CODEX_THREAD_NOT_ALLOWED') {
        throw new RpcError('CODEX_THREAD_UNAVAILABLE', 'The CodeX thread is not available.')
      }
      throw new RpcError('CODEX_THREAD_UNAVAILABLE', 'The CodeX thread is not available.')
    }
  }

  createPeer(context: PeerConnectionContext, publish: PublishCodexFrame): CodexPeerBridge | undefined {
    const bridge = new CodexPeerBridge(this, context, publish, this.logger)
    this.peers.set(context.connectionId, bridge)
    this.peerDeviceIds.set(context.connectionId, context.peerDeviceId)
    return bridge
  }

  async call(connectionId: string, input: unknown, promptId?: string, beforeMutation?: () => void): Promise<unknown> {
    const envelope = parseCallEnvelope(input)
    const call = parseCodexCall(envelope.method, envelope.params, this.allowFullAccess)
    const assertCurrent = this.captureCallScope(connectionId)
    const diagnosticScope = { authorized: false }
    const threadId = threadIdFromParams(call.params)
    const action = async () => {
      try {
        const result = await this.callInternal(connectionId, call, assertCurrent, diagnosticScope, promptId, beforeMutation)
        assertCurrent()
        return call.method === 'thread/resume' || call.method === 'thread/fork' ? withoutTurns(result) : result
      } catch (error) {
        const mapped = mapAppServerError(error)
        const upstream = this.resolveAuthorizedUpstreamFailure(
          connectionId,
          threadId,
          diagnosticScope.authorized,
          assertCurrent,
          mapped,
        )
        if (upstream !== undefined && mapped instanceof RpcError) {
          throw new RpcError(mapped.code, mapped.message, { upstream }, mapped.retryable)
        }
        throw mapped
      }
    }
    // This inspection must not settle pending thread releases or create a
    // lifecycle lease: checking ownership cannot change the writer being checked.
    return threadId === undefined || call.method === 'dsh/threadWriterStatus'
      ? action()
      : this.threadLifecycle.use(threadId, action)
  }

  private resolveAuthorizedUpstreamFailure(
    connectionId: string,
    threadId: string | undefined,
    authorized: boolean,
    assertCurrent: () => void,
    mapped: Error,
  ): Record<string, unknown> | undefined {
    if (!authorized || !(mapped instanceof RpcError) || mapped.code !== 'CODEX_UPSTREAM_ERROR' || mapped.details !== undefined) {
      return undefined
    }
    try {
      assertCurrent()
    } catch {
      return undefined
    }
    if (threadId !== undefined) {
      const owner = this.turnOwners.get(threadId)
      if (owner !== undefined && owner.connectionId !== connectionId) {
        return undefined
      }
    }
    return readSessionUpstreamFailure(mapped)
  }

  useThread<T>(threadId: string, action: () => Promise<T>): Promise<T> {
    return this.threadLifecycle.use(threadId, action)
  }

  releaseThread(threadId: string): Promise<void> {
    if (!this.isAvailable() || this.closed) return Promise.resolve()
    const tracked = this.threadGoals.has(threadId)
    return this.threadLifecycle.use(threadId, async () => {
      if (tracked && !this.threadGoals.has(threadId)) return
      if (await this.refreshThreadGoal(threadId)) await this.threadLifecycle.release(threadId)
    })
  }

  private async refreshThreadGoal(threadId: string): Promise<boolean> {
    const appServer = this.requireAppServer()
    const previous = this.threadGoals.get(threadId) ?? { active: true }
    this.threadGoals.set(threadId, previous)
    let active = true
    try {
      const result = await this.callUpstream('thread/goal/get', { threadId }, 5_000)
      if (!isRecord(result) || !('goal' in result)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Goal.')
      }
      active = result.goal === null ? false : goalRetainsThread(result.goal, threadId)
    } catch (error) {
      if (errorCode(error) === 'CODEX_GOALS_UNAVAILABLE') active = false
      else this.logger.warn('Codex Goal state could not be confirmed', { code: errorCode(error) })
    }
    if (this.closed || this.appServer !== appServer || !this.isAvailable() || !this.threadGoals.has(threadId)) return false
    if (this.threadGoals.get(threadId) === previous) this.threadGoals.set(threadId, { active })
    return true
  }

  private rememberThread(connectionId: string, threadId: string, releaseDetached = false): void {
    if (!this.peers.has(connectionId)) {
      if (releaseDetached) void this.releaseThread(threadId).catch(() => undefined)
      return
    }
    let threads = this.peerThreads.get(connectionId)
    if (threads === undefined) {
      threads = new Set()
      this.peerThreads.set(connectionId, threads)
    }
    threads.add(threadId)
  }

  private captureCallScope(connectionId: string): () => void {
    const appServer = this.requireAppServer()
    const peer = this.peers.get(connectionId)
    return () => {
      if (this.closed || this.appServer !== appServer || !this.isAvailable()) {
        throw new RpcError('CODEX_UNAVAILABLE', 'The Codex App Server changed while handling the request.')
      }
      if (peer !== undefined && this.peers.get(connectionId) !== peer) {
        throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
      }
    }
  }

  private async callInternal(
    connectionId: string,
    call: ReturnType<typeof parseCodexCall>,
    assertCurrent: () => void,
    diagnosticScope: { authorized: boolean },
    promptId?: string,
    beforeMutation?: () => void,
  ): Promise<unknown> {
    assertCurrent()
    const attached = this.peers.has(connectionId)

    if (call.method === 'account/read') {
      return sanitizeAccount(await this.callUpstream(call.method, call.params))
    }
    if (call.method === 'account/rateLimits/read') {
      return sanitizeAccountRateLimits(await this.callUpstream(call.method, { excludeResetCreditDetails: true }))
    }
    if (call.method === 'project/list') {
      return sanitizeProjectList(await this.callUpstream(call.method, call.params))
    }
    if (call.method === 'project/update' || call.method === 'project/move' || call.method === 'project/delete') {
      const { projectId, beforeProjectId } = call.params
      const authority = await this.readWorkspaceAuthority()
      if (!authority.projectNames.has(String(projectId)) ||
          (typeof beforeProjectId === 'string' && !authority.projectNames.has(beforeProjectId))) {
        throw new RpcError('CODEX_PROJECT_NOT_FOUND', 'The selected Codex project is no longer available.')
      }
      assertCurrent()
      const result = await this.callUpstream(call.method, call.params)
      if (call.method === 'project/update') return sanitizeProjectResponse(result)
      if (!isRecord(result)) throw new RpcError('CODEX_INVALID_RESPONSE', 'Invalid Codex project mutation response.')
      return {}
    }
    if (call.method === 'project/create') {
      const roots = call.params.roots as Array<{ path: string }>
      const path = await this.requireNewCodexProjectPath(roots[0]!.path)
      assertCurrent()
      return sanitizeProjectResponse(await this.callUpstream(call.method, {
        name: call.params.name,
        roots: [{ path }],
        idempotencyKey: call.params.idempotencyKey,
      }))
    }
    if (call.method === 'thread/list') {
      const result = await this.listNativeThreads({ modelProviders: [], ...call.params })
      const authority = await this.readWorkspaceAuthority()
      const page = authorizedThreadPage(result, authority, call.params.archived === true)
      // Legacy app servers have no projects. Let the client keep deriving
      // workspaces from the original allowed roots only, not from sidebar-only rows.
      const rows = authority.projectNames.size > 0 ? page.data
        : page.data.map(thread => isThreadAllowedByWorkspaceAuthority(thread, authority)
          ? thread : { ...thread, projectId: '__eva_unassigned__' })
      const data = await groupDesktopThreads(rows, authority.projectNames)
      assertCurrent()
      return { ...page, data }
    }
    if (call.method === 'thread/start') {
      const cwd = await this.requireCodexWorkspacePath(call.params.cwd as string)
      assertCurrent()
      diagnosticScope.authorized = true
      const permission = codexPermission(call.params, this.allowFullAccess)
      const result = await this.callUpstream(call.method, {
        ...permission.params,
        cwd,
        ...codexThreadPermissionParams(permission.fullAccess),
        serviceName: 'eva_remote_host',
      })
      const createdId = extractThread(result)?.id
      if (typeof createdId === 'string') {
        this.rememberThread(connectionId, createdId, attached)
        this.rememberThreadMeta(createdId, extractThread(result))
      }
      assertCurrent()
      if (extractThread(result)?.id === undefined) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread.')
      }
      this.rememberPermission(extractThread(result)!.id as string, result, permission.fullAccess ? connectionId : undefined)
      return result
    }

    const threadId = threadIdFromParams(call.params)

    if (call.method === 'dsh/sessionHistory') {
      const latestHistory = call.params.beforeSeq === undefined && call.params.throughSeq === undefined
      const { thread } = await this.readKnownThread(threadId!)
      diagnosticScope.authorized = true
      const { turns, history, watermark } = await this.readWholeHistory(connectionId, threadId!, thread)
      assertCurrent()
      if (latestHistory) this.pruneBufferedFramesAgainstHistory(threadId!, { turns }, watermark)
      let page: ReturnType<typeof paginateCodexNativeHistory>
      try {
        page = paginateCodexNativeHistory(
          history,
          {
            beforeSeq: optionalInteger(call.params.beforeSeq),
            throughSeq: optionalInteger(call.params.throughSeq),
            maxMessages: optionalInteger(call.params.maxMessages),
            turnWindow: normalizeVirtualHistoryTurnWindow(call.params.turnWindow),
          },
        )
      } catch (error) {
        if (error instanceof VirtualHistoryResponseTooLargeError) {
          throw new RpcError(
            'RESPONSE_TOO_LARGE',
            error.message,
            { actualBytes: error.actualBytes, maxBytes: error.maxBytes },
            false,
          )
        }
        throw error
      }
      const activeTurnId = typeof page.activeTurnId === 'string'
        ? page.activeTurnId
        : this.turnOwners.get(threadId!)?.turnId
      return {
        ...page,
        ...(activeTurnId === undefined ? {} : { activeTurnId }),
        permissionPreset: this.permissionPresets.get(threadId!)?.preset ?? null,
      }
    }
    if (call.method === 'dsh/directoryList') {
      return this.listCodexDirectory(call.params.path as string)
    }

    const allowedThread = threadId === undefined ? undefined : await this.readKnownThread(threadId)
    assertCurrent()
    if (call.method === 'thread/fork') {
      if (!allowedThread?.cwd) throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The original workspace is not available.')
      await this.requireCodexWorkspacePath(allowedThread.cwd)
      assertCurrent()
    }
    if (call.method === CODEX_TIMELINE_METHOD) {
      diagnosticScope.authorized = true
      const timeline = this.timelines.get(threadId!)
      const history = this.timelineHistory(connectionId, threadId!)
      if (call.params.before !== undefined) return timeline.page(call.params.before as { epoch: string; turnId: string; at: number }, history)
      await timeline.refresh(history)
      return { epoch: timeline.epoch, revision: timeline.revision }
    }
    if (call.method === 'dsh/sessionAttachment' || call.method === 'dsh/historyDetail') {
      diagnosticScope.authorized = true
      const picture = call.method === 'dsh/sessionAttachment'
      const found = await this.readPayload(connectionId, threadId!, (picture ? call.params.attachmentId : call.params.detailId) as string)
      if (found !== undefined) return found
      throw picture ? new RpcError('CODEX_ATTACHMENT_NOT_FOUND', 'The CodeX image is not available in this Session.')
        : new RpcError('HISTORY_DETAIL_EXPIRED', 'Tool details expired. Reopen the conversation and try again.')
    }
    if (call.method === 'dsh/threadWriterStatus') {
      diagnosticScope.authorized = true
      let nativeWriter: CodexNativeWriterStatus
      try {
        nativeWriter = sanitizeNativeWriterStatus(await this.inspectThreadWriter(threadId!))
      } catch {
        nativeWriter = { state: 'unavailable', processes: [] }
      }
      assertCurrent()
      const owner = this.turnOwners.get(threadId!)
      const peerDeviceId = this.peerDeviceIds.get(connectionId) ?? connectionId
      const goal = this.threadGoals.get(threadId!)
      const result: CodexThreadWriterStatus = {
        threadId: threadId!,
        observedAt: Date.now(),
        threadStatus: writerThreadStatus(allowedThread!.thread.status),
        remoteOwner: owner === undefined
          ? 'none'
          : owner.connectionId === connectionId || owner.peerDeviceId === peerDeviceId ? 'this_device' : 'other_device',
        hostPendingApproval: this.hasPendingApprovalForThread(threadId!),
        hostGoal: goal === undefined ? 'unknown' : goal.active ? 'active' : 'inactive',
        nativeWriter,
      }
      return result
    }
    if (threadId !== undefined) {
      diagnosticScope.authorized = true
      this.rememberThread(connectionId, threadId)
      if (allowedThread !== undefined) this.rememberThreadMeta(threadId, allowedThread.thread, allowedThread.cwd)
    }

    if (call.method === 'thread/resume' && call.params.permissionPreset !== undefined) {
      const owner = this.turnOwners.get(threadId!)
      if (owner !== undefined && owner.connectionId !== connectionId) {
        throw new RpcError('CODEX_THREAD_BUSY', 'Another Remote client is writing to this CodeX thread.')
      }
      if (this.hasPendingApprovalForThread(threadId!)) {
        throw new RpcError('CODEX_THREAD_BUSY', 'Resolve pending CodeX approvals before changing permissions.')
      }
      return this.changeThreadPermission(connectionId, threadId!, call.params, allowedThread!, assertCurrent)
    }

    if (call.method === 'thread/read') {
      // assertThreadAllowed already produced a bounded summary, but make the
      // requested read again so includeTurns has its official semantics.
      const watermark = call.params.includeTurns === true ? this.nextBufferSeq : undefined
      const result = await this.callUpstream(call.method, call.params)
      assertCurrent()
      if (watermark !== undefined) {
        const thread = extractThread(result)
        if (thread !== undefined && thread.id === threadId) {
          this.pruneBufferedFramesAgainstHistory(threadId!, thread, watermark)
        }
      }
      // Some versions return every turn even for a metadata read. Strip large
      // images before sanitization and leave full history to explicit reads.
      return sanitizeCodexThreadReadResult(call.params.includeTurns === true ? result : withoutTurns(result))
    }
    if (call.method === 'thread/unsubscribe') {
      const bridge = this.peers.get(connectionId)
      bridge?.removeThreadSubscriptions(threadId!)
      await this.releaseThread(threadId!)
      if (!this.hasSubscriber(threadId!)) this.recentFrames.delete(threadId!)
      return { status: 'unsubscribed' }
    }

    let claim: symbol | undefined
    let previousOwner: ActiveTurnOwner | undefined
    if (isThreadMutation(call.method) && threadId !== undefined) {
      // Reading the authorized thread can yield while a different answer arrives.
      beforeMutation?.()
      if (call.method === 'turn/start' && this.hasPendingApprovalForThread(threadId)) {
        const currentOwner = this.turnOwners.get(threadId)
        const peerDeviceId = this.peerDeviceIds.get(connectionId) ?? connectionId
        if (currentOwner !== undefined && currentOwner.connectionId !== connectionId && currentOwner.peerDeviceId !== peerDeviceId) {
          throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
        }
        throw new RpcError('CODEX_THREAD_BUSY', 'Resolve pending CodeX approvals before starting a new turn.')
      }
      const claimed = this.claimTurn(
        threadId,
        connectionId,
        call.method,
        typeof call.params.turnId === 'string' ? call.params.turnId : undefined,
      )
      claim = claimed.claim
      previousOwner = claimed.previous
      if (call.method === 'turn/interrupt') {
        this.declineApprovalsForThreadSync(threadId, true)
      }
    }
    const finishStart = call.method === 'turn/start' && threadId !== undefined
      ? this.threadLifecycle.starting(threadId)
      : undefined
    try {
      const permission = codexPermission(call.params, this.allowFullAccess)
      // DSH Remote rpc-handlers.ts / sanitizers.ts (6824dfd1, MIT) omit overrides
      // when continuing a thread. Only inherit an explicit choice confirmed on
      // this connection. A desktop setting or a different peer is not a grant.
      const selection = threadId === undefined ? undefined : this.permissionPresets.get(threadId)
      const inherit = this.allowFullAccess && attached && threadId !== undefined
        && call.params.permissionPreset === undefined
        && selection?.selectedBy === connectionId
      const upstreamParams = call.method === 'thread/resume' && allowedThread !== undefined
        ? {
            ...permission.params,
            ...(allowedThread.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
            ...(inherit ? {} : codexThreadPermissionParams(permission.fullAccess)),
            excludeTurns: true,
          }
        : call.method === 'thread/fork' && allowedThread !== undefined
          ? {
              ...permission.params,
              ...(allowedThread.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
              ...codexThreadPermissionParams(permission.fullAccess),
              excludeTurns: true,
            }
        : call.method === 'turn/start'
          ? {
              ...permission.params,
              ...(allowedThread?.cwd === undefined ? {} : { cwd: allowedThread.cwd }),
              ...(inherit ? {} : codexTurnPermissionParams(permission.fullAccess, allowedThread?.cwd)),
            }
          : permission.params
      const prompt = promptId === undefined || threadId === undefined ? undefined
        : this.timelines.expectPrompt(threadId, promptId, call.method === 'turn/start', call.params.input)
      let result: unknown
      try {
        result = await this.callUpstream(call.method, upstreamParams)
        prompt?.accepted(extractTurnId(result))
      } catch (error) {
        // After a timeout the prompt can still arrive.
        if (errorCode(error) !== 'CODEX_REQUEST_TIMEOUT') prompt?.failed()
        assertCurrent()
        // App Server rejects thread/resume when this process already has the
        // thread loaded. Remote callers should be able to resume defensively
        // before every turn, including immediately after thread/start.
        if (call.method === 'thread/resume'
          && allowedThread !== undefined
          && error instanceof RpcError
          && (error.code === 'CODEX_UPSTREAM_ERROR' || error.code === CODEX_THREAD_UNMATERIALIZED)
          && call.params.permissionPreset === undefined) {
          return { thread: allowedThread.thread }
        }
        throw error
      }
      finishStart?.(true)
      // The turn runs, even if this connection has ended in the meantime.
      claim = undefined
      if (call.method === 'thread/fork') {
        const createdId = extractThread(result)?.id
        if (typeof createdId === 'string') this.rememberThread(connectionId, createdId, attached)
      }
      assertCurrent()
      if (call.method === 'thread/resume' || call.method === 'thread/fork' || call.method === 'thread/unarchive') {
        await this.assertResultThreadAllowed(result)
        assertCurrent()
      }
      if (call.method === 'thread/resume' || call.method === 'thread/fork') {
        const resultId = extractThread(result)?.id
        if (typeof resultId === 'string') {
          const stillSelected = inherit && resultId === threadId && this.permissionPresets.get(resultId)?.selectedBy === connectionId
          this.rememberPermission(resultId, result, stillSelected ? connectionId : undefined)
          if (call.params.permissionPreset !== undefined) await this.publishPermission(resultId, result)
        }
      }
      if (call.method === 'turn/start' && threadId !== undefined) {
        this.rememberTurnId(threadId, connectionId, extractTurnId(result))
        this.armTurnWatchdog(threadId)
        this.attention?.onSessionRunning(this.attentionSessionInfo(threadId))
        if (call.params.permissionPreset !== undefined) {
          await this.publishPermission(threadId, codexTurnPermissionParams(permission.fullAccess, allowedThread?.cwd))
        }
      }
      return result
    } catch (error) {
      finishStart?.(errorCode(error) === 'CODEX_REQUEST_TIMEOUT')
      const owner = threadId === undefined ? undefined : this.turnOwners.get(threadId)
      if (claim !== undefined && threadId !== undefined && owner?.claim === claim) {
        if (previousOwner === undefined) {
          this.turnOwners.delete(threadId)
          this.clearTurnWatchdog(threadId)
        } else if (owner.connectionId === connectionId) this.turnOwners.set(threadId, previousOwner)
      }
      throw mapAppServerError(error)
    }
  }

  async respond(connectionId: string, input: unknown): Promise<{ resolved: true }> {
    if (!this.peers.has(connectionId)) {
      throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
    }
    const params = parseInteractionResponse(input)
    const answer = this.answerKey(connectionId, params)
    const asked = this.timelines.waitingQuestions(params.requestHandle)
    // A phone that names the chat can send an answer again. For an older one the request is over.
    // CodeX needs an answer again that was lost with its turn.
    const isMissing = asked !== undefined && openQuestions(asked).some(({ id }) => params.answers?.some(given => given.id === id))
    if (params.threadId !== undefined && !isMissing && this.takenAnswers.has(answer)) return { resolved: true }
    // The user has seen the request in another chat. The phone has mixed something up.
    const isMeant = (request: { threadId: string }) => (params.threadId ?? request.threadId) === request.threadId
    if (asked !== undefined && isMeant(asked)) return this.answerQuestions(connectionId, asked, params, answer)
    const approval = this.approvals.get(params.requestHandle)
    if (approval === undefined || !isMeant(approval)) {
      throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The Codex approval is missing, expired, or belongs to another connection.')
    }
    if (approval.expiresAt <= Date.now()) {
      this.expireApprovalsNow()
      throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The Codex approval is missing, expired, or belongs to another connection.')
    }
    if (approval.ownerConnectionId !== null && approval.ownerConnectionId !== connectionId) {
      // Every phone sees the questions in the chat, but only one of them runs the turn.
      if (approval.frame === undefined) throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
      throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The Codex approval is missing, expired, or belongs to another connection.')
    }
    if (approval.ownerConnectionId === null && this.isTurnOwnedByOtherPeer(connectionId, approval.threadId)) {
      throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
    }
    const appServer = this.requireAppServer()
    // If the answer does not fit, the request still waits for another one.
    const { result, answers } = approval.interaction.reply(params)
    // True single-assignment: synchronously remove BEFORE the first await so
    // concurrent responses or expiry timers can never double-send upstream.
    this.deleteApproval(params.requestHandle, answers)
    this.rememberAnswer(answer)
    this.scheduleApprovalExpiry()
    this.attention?.onInteractionResolved(codexApprovalItemId(params.requestHandle))
    if (approval.ownerConnectionId === null && !this.turnOwners.has(approval.threadId)) {
      this.turnOwners.set(approval.threadId, {
        connectionId,
        peerDeviceId: this.peerDeviceIds.get(connectionId) ?? connectionId,
      })
    }
    if (!this.hasPendingApprovalForThread(approval.threadId) && this.turnOwners.has(approval.threadId)) {
      this.armTurnWatchdog(approval.threadId)
    }
    try {
      await appServer.respond(approval.upstreamId, result)
    } catch (error) {
      this.takenAnswers.delete(answer)
      throw error
    } finally {
      await this.threadLifecycle.retry(approval.threadId)
    }
    return { resolved: true }
  }

  /** Two phones, or one that tries again, can send an answer while the first is still on its way. */
  private answerQuestions(connectionId: string, asked: WaitingQuestions, response: InteractionResponse, answer: string): Promise<{ resolved: true }> {
    const sending = this.sendingAnswers.get(asked.handle)
    if (sending !== undefined) {
      if (sending.answer === answer) return sending.result
      throw new RpcError('CODEX_THREAD_BUSY', 'Another answer to this question is being sent.')
    }
    const { text, answered } = answerMessage(asked, response)
    const send = async (): Promise<{ resolved: true }> => {
      const turnId = await this.sendAnswer(connectionId, asked, text, response)
      this.rememberAnswer(answer)
      this.timelines.questions.accepted(asked, answered, turnId)
      this.timelines.get(asked.threadId).questionsChanged()
      return { resolved: true }
    }
    const result = send().finally(() => this.sendingAnswers.delete(asked.handle))
    this.sendingAnswers.set(asked.handle, { answer, result })
    return result
  }

  /**
   * CodeX takes the answer to a question that has not stopped it like any other message of this phone, with the same
   * checks: in the running turn, or as the beginning of the next one if the user knows that. Returns the turn.
   */
  private async sendAnswer(connectionId: string, { handle, threadId }: WaitingQuestions, text: string, response: InteractionResponse): Promise<string | undefined> {
    const input = [{ type: 'text', text }]
    const checkWaiting = () => {
      const pending = this.timelines.waitingQuestions(handle)
      if (!pending || response.answers?.some(({ id }) => pending.sent.has(id))) {
        throw new RpcError('CODEX_APPROVAL_NOT_FOUND', 'The question is over.')
      }
    }
    const runningTurnId = () => this.timelines.get(threadId).ownTurnId()
    if (response.newTurn) {
      // The user did not ask to steer a turn that somebody else has started in the meantime.
      const checkStart = () => {
        checkWaiting()
        if (runningTurnId() !== undefined || this.turnOwners.has(threadId)) {
          throw new RpcError('CODEX_TURN_BEGAN', 'Another turn has started. Check the question before answering again.')
        }
      }
      checkStart()
      await this.call(connectionId, { method: 'thread/resume', params: { threadId } })
      return extractTurnId(await this.call(connectionId, { method: 'turn/start', params: { threadId, input } }, undefined, checkStart))
    }
    const turnId = runningTurnId()
    if (turnId !== undefined) {
      try {
        await this.call(connectionId, { method: 'turn/steer', params: { threadId, expectedTurnId: turnId, input } }, undefined, checkWaiting)
        return turnId
      } catch (error) {
        // The turn can end while the user answers. After a timeout CodeX may have the answer.
        if (runningTurnId() === turnId || errorCode(error) === 'CODEX_REQUEST_TIMEOUT') throw error
        checkWaiting()
      }
    }
    throw new RpcError('CODEX_TURN_ENDED', 'The turn has ended. The answer was not sent, because it would begin a new one.')
  }

  /** Without the answer itself: it can be a secret. The same answer can be sent again after its turn has ended. */
  private answerKey(connectionId: string, { newTurn: _newTurn, ...response }: InteractionResponse): string {
    return createHash('sha256').update(JSON.stringify([this.peerDeviceIds.get(connectionId) ?? connectionId, response])).digest('base64')
  }

  private rememberAnswer(answer: string): void {
    this.takenAnswers.add(answer)
    if (this.takenAnswers.size > MAX_SETTLED_APPROVALS) this.takenAnswers.delete(this.takenAnswers.values().next().value!)
  }

  private announceQuestions(asked: WaitingQuestions): void {
    const id = codexApprovalItemId(asked.handle)
    if (asked.waits) {
      this.attention?.onInteractionPending({ ...this.attentionSessionInfo(asked.threadId), id, status: 'waiting_question', summary: asked.questions[0]!.question.trim() })
    } else this.attention?.onInteractionResolved(id)
  }

  async detachPeer(connectionId: string): Promise<void> {
    const threadIds = this.peerThreads.get(connectionId) ?? new Set<string>()
    this.peerThreads.delete(connectionId)
    const bridge = this.peers.get(connectionId)
    if (bridge !== undefined) this.peers.delete(connectionId)
    this.peerDeviceIds.delete(connectionId)
    for (const selection of this.permissionPresets.values()) {
      if (selection.selectedBy === connectionId) delete selection.selectedBy
    }
    const released = new Set<string>()
    for (const [threadId, owner] of this.turnOwners) {
      if (owner.connectionId !== connectionId) continue
      this.turnOwners.delete(threadId)
      this.clearTurnWatchdog(threadId)
      released.add(threadId)
    }
    const appServer = this.appServer
    const pending = [...this.approvals.entries()].filter(([, approval]) => approval.ownerConnectionId === connectionId)
    const toDecline: PendingApproval[] = []
    for (const [handle, approval] of pending) {
      if (this.detachedApprovalGraceMs > 0 && this.detachedApprovalBudget.tryAcquire(codexDetachedBudgetKey(handle))) {
        approval.ownerConnectionId = null
        released.add(approval.threadId)
        if (approval.frame === undefined) continue
        const detachedExpiresAt = Date.now() + this.detachedApprovalGraceMs
        approval.detachedExpiresAt = detachedExpiresAt
        approval.expiresAt = detachedExpiresAt
        this.attention?.onInteractionDetached(codexApprovalItemId(handle), detachedExpiresAt)
      } else {
        this.deleteApproval(handle)
        this.attention?.onInteractionResolved(codexApprovalItemId(handle))
        toDecline.push(approval)
      }
    }
    // Nobody else could answer while this connection owned the turn or the approval.
    for (const approval of this.approvals.values()) {
      if (approval.ownerConnectionId === null && released.has(approval.threadId)) void this.publishDetachedApproval(approval)
    }
    this.scheduleApprovalExpiry()
    for (const approval of toDecline) {
      await appServer?.respond(approval.upstreamId, approval.interaction.refusal).catch(() => undefined)
      if (!threadIds.has(approval.threadId)) void this.threadLifecycle.retry(approval.threadId)
    }
    await Promise.allSettled([...threadIds].map(threadId => this.releaseThread(threadId)))
  }

  async reconfigure(config: ResolvedCodexConfig): Promise<void> {
    if (this.closed) throw new RpcError('CODEX_CLOSED', 'The Codex Remote domain is closed.')
    if (JSON.stringify(this.config) === JSON.stringify(config)) return
    this.reconfigureDepth += 1
    try {
      this.config = config
      this.lifecycleGeneration += 1
      this.available = false
      this.state = config.enabled ? 'starting' : 'disabled'
      this.threadLifecycle.reset()
      this.peerThreads.clear()
      this.threadGoals.clear()
      if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
      this.restartTimer = undefined
      await this.disposeAppServer(this.appServer)
      await this.startPromise?.catch(() => undefined)
      if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
      this.restartTimer = undefined
      this.available = false
      await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed')))
      this.clearAllTurnWatchdogs()
      this.turnOwners.clear()
      this.permissionPresets.clear()
      this.recentFrames.clear()
      this.timelines.clear()
      this.payloads.clear()
      this.knownThreadPromises.clear()
      const pendingOnReconfigure = [...this.approvals.values()]
      this.approvals.clear()
      this.detachedApprovalBudget.releasePrefix('codex:')
      if (this.approvalExpiryTimer !== undefined) clearTimeout(this.approvalExpiryTimer)
      this.approvalExpiryTimer = undefined
      this.attention?.onBackendCleared('codex')
      const reconfigureServer = this.appServer
      if (pendingOnReconfigure.length > 0 && reconfigureServer !== undefined) {
        await Promise.allSettled(pendingOnReconfigure.map(approval =>
          reconfigureServer.respond(approval.upstreamId, approval.interaction.refusal)))
      }
      await this.disposeAppServer(this.appServer)
      this.inboundChains.clear()
      this.pendingRequestThreads.clear()
      this.settledApprovals.clear()
      this.lastOnDemandRecoveryAt = 0
      this.restartAttempt = 0
      this.unavailableCode = undefined
      this.state = 'disabled'
      if (this.closed) throw new RpcError('CODEX_CLOSED', 'The Codex Remote domain is closed.')
      await this.start()
    } finally {
      this.reconfigureDepth -= 1
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.lifecycleGeneration += 1
    this.available = false
    this.threadLifecycle.reset()
    this.peerThreads.clear()
    this.threadGoals.clear()
    this.state = this.config.enabled ? 'unavailable' : 'disabled'
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
    this.restartTimer = undefined
    if (this.approvalExpiryTimer !== undefined) clearTimeout(this.approvalExpiryTimer)
    this.approvalExpiryTimer = undefined
    const pendingOnClose = [...this.approvals.values()]
    this.approvals.clear()
    this.detachedApprovalBudget.releasePrefix('codex:')
    this.attention?.onBackendCleared('codex')
    const closingServer = this.appServer
    if (pendingOnClose.length > 0 && closingServer !== undefined) {
      await Promise.allSettled(pendingOnClose.map(approval =>
        closingServer.respond(approval.upstreamId, approval.interaction.refusal)))
    }
    for (const bridge of [...this.peers.values()]) await bridge.closeAll()
    this.peers.clear()
    this.peerDeviceIds.clear()
    this.clearAllTurnWatchdogs()
    this.turnOwners.clear()
    this.permissionPresets.clear()
    this.recentFrames.clear()
    this.timelines.clear()
    this.payloads.clear()
    this.threadMeta.clear()
    this.inboundChains.clear()
    this.pendingRequestThreads.clear()
    this.settledApprovals.clear()
    this.unsubscribeInbound?.()
    this.unsubscribeInbound = undefined
    this.unsubscribeUnavailable?.()
    this.unsubscribeUnavailable = undefined
    await this.appServer?.close()
    this.appServer = undefined
  }

  private async launchAppServer(generation = this.lifecycleGeneration): Promise<void> {
    let lastError: unknown
    for (const binary of codexBinaryCandidates(this.config.binary)) {
      if (this.closed || generation !== this.lifecycleGeneration) return
      try {
        await this.launchAppServerCandidate(binary, generation)
        return
      } catch (error) {
        if (this.closed || generation !== this.lifecycleGeneration) return
        lastError = error
        if (!canTryNextBinary(error)) throw error
      }
    }
    throw lastError ?? new RpcError('CODEX_START_FAILED', 'Codex App Server could not be started.')
  }

  private async launchAppServerCandidate(binary: string, generation: number): Promise<void> {
    if (this.closed || generation !== this.lifecycleGeneration) return
    const appServer = this.createAppServer(binary, this.logger)
    this.appServer = appServer
    this.unsubscribeInbound = appServer.onInbound(message => {
      this.enqueueInbound(appServer, message)
    })
    this.unsubscribeUnavailable = appServer.onUnavailable(code => {
      if (this.available && this.appServer === appServer) {
        void this.handleAppServerUnavailable(appServer, code)
      }
    })
    try {
      await appServer.start()
      if (this.closed || generation !== this.lifecycleGeneration || this.appServer !== appServer) {
        await this.disposeAppServer(appServer)
        await appServer.close().catch(() => undefined)
        return
      }
      const account = await appServer.call('account/read', { refreshToken: false }, 15_000)
      if (!accountCanRun(account)) {
        throw new RpcError('CODEX_AUTH_REQUIRED', 'Codex is not signed in on this Host.')
      }
      if (this.closed || generation !== this.lifecycleGeneration || this.appServer !== appServer) {
        await this.disposeAppServer(appServer)
        await appServer.close().catch(() => undefined)
        return
      }
      this.available = true
      this.state = 'ready'
      this.restartAttempt = 0
      this.unavailableCode = undefined
      this.logger.info('Codex Remote domain ready')
    } catch (error) {
      await this.disposeAppServer(appServer)
      throw error
    }
  }

  private async handleAppServerUnavailable(appServer: CodexAppServerLike, code: string): Promise<void> {
    if (this.closed || this.appServer !== appServer) return
    const generation = this.lifecycleGeneration
    this.available = false
    this.threadLifecycle.reset()
    this.peerThreads.clear()
    this.threadGoals.clear()
    this.state = 'restarting'
    this.unavailableCode = code
    this.clearAllTurnWatchdogs()
    this.turnOwners.clear()
    this.permissionPresets.clear()
    this.recentFrames.clear()
    this.timelines.clear()
    this.approvals.clear()
    this.detachedApprovalBudget.releasePrefix('codex:')
    if (this.approvalExpiryTimer !== undefined) clearTimeout(this.approvalExpiryTimer)
    this.approvalExpiryTimer = undefined
    this.attention?.onBackendCleared('codex')
    await Promise.all([...this.peers.values()].map(peer => peer.failStreams('failed')))
    if (this.closed || generation !== this.lifecycleGeneration) return
    await this.disposeAppServer(appServer)
    if (this.closed || generation !== this.lifecycleGeneration) return
    this.inboundChains.clear()
    this.pendingRequestThreads.clear()
    this.settledApprovals.clear()
    this.scheduleRestart(generation)
  }

  private scheduleRestart(generation = this.lifecycleGeneration): void {
    if (this.closed || this.restartTimer !== undefined || generation !== this.lifecycleGeneration) return
    if (this.restartAttempt >= this.restartDelaysMs.length) {
      this.state = 'unavailable'
      this.logger.warn('Codex App Server restart attempts exhausted', { attempts: this.restartAttempt })
      return
    }
    const delayMs = Math.max(0, this.restartDelaysMs[this.restartAttempt] ?? 0)
    this.restartAttempt += 1
    this.state = 'restarting'
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      void this.restartAfterFailure(generation)
    }, delayMs)
    this.restartTimer.unref?.()
    this.logger.warn('Codex App Server restart scheduled', { attempt: this.restartAttempt, delayMs })
  }

  private async restartAfterFailure(generation: number): Promise<void> {
    if (this.closed || generation !== this.lifecycleGeneration) return
    try {
      await this.launchAppServer(generation)
    } catch (error) {
      if (this.closed || generation !== this.lifecycleGeneration) return
      this.available = false
      this.lastOnDemandRecoveryAt = Date.now()
      this.unavailableCode = errorCode(error)
      this.logger.warn('Codex App Server restart failed', {
        attempt: this.restartAttempt,
        code: this.unavailableCode,
      })
      if (!isRetryableCodexStartError(error)) {
        this.state = 'unavailable'
        return
      }
      this.scheduleRestart(generation)
    }
  }

  private async disposeAppServer(appServer: CodexAppServerLike | undefined): Promise<void> {
    if (appServer === undefined || this.appServer !== appServer) return
    this.unsubscribeInbound?.()
    this.unsubscribeInbound = undefined
    this.unsubscribeUnavailable?.()
    this.unsubscribeUnavailable = undefined
    this.appServer = undefined
    await appServer.close().catch(() => undefined)
  }

  private async handleInbound(message: CodexAppServerInbound, receivedAt = Date.now()): Promise<void> {
    if (!this.available) return
    if (message.kind === 'request') {
      await this.handleServerRequest(message)
      return
    }
    const threadId = extractThreadId(message.params)
    if (threadId !== undefined && (message.method === 'thread/goal/updated' || message.method === 'thread/goal/cleared')) {
      const active = message.method !== 'thread/goal/cleared'
        && (!isRecord(message.params) || goalRetainsThread(message.params.goal, threadId))
      this.threadGoals.set(threadId, { active })
      void this.threadLifecycle.retry(threadId)
    }
    if (message.method === 'thread/name/updated' && threadId !== undefined && isRecord(message.params)) {
      const name = typeof message.params.name === 'string' ? message.params.name : undefined
      if (name !== undefined && name.trim().length > 0) this.rememberThreadMeta(threadId, { name })
    }
    if (message.method === 'thread/settings/updated' && threadId !== undefined) {
      const current = this.permissionPresets.get(threadId)
      this.rememberPermission(threadId, message.params, current?.selectedBy)
    }
    if (message.method === 'thread/closed' && threadId !== undefined) {
      const releasing = this.threadLifecycle.isReleasing(threadId)
      this.permissionPresets.delete(threadId)
      this.turnOwners.delete(threadId)
      this.clearTurnWatchdog(threadId)
      this.declineApprovalsForThreadSync(threadId)
      this.threadLifecycle.closed(threadId)
      this.attention?.onSessionRemoved('codex', `codex:${threadId}`)
      // CodeX closes a chat that nobody looks at. Its questions can still be answered.
      for (const asked of this.timelines.questions.in(threadId)) if (asked.waits) this.announceQuestions(asked)
      if (!releasing) this.recentFrames.delete(threadId)
    }
    const sanitizedParams = sanitizeCodexInboundParams(message.method, message.params)
    if (message.method === 'turn/completed' && threadId !== undefined) {
      this.turnOwners.delete(threadId)
      this.clearTurnWatchdog(threadId)
      this.threadLifecycle.active(threadId, false)
      const turn = isRecord(sanitizedParams) && isRecord(sanitizedParams.turn) ? sanitizedParams.turn : undefined
      const turnStatus = typeof turn?.status === 'string' ? turn.status : undefined
      if (turnStatus === 'interrupted' || turnStatus === 'cancelled') {
        this.attention?.onSessionCancelled('codex', `codex:${threadId}`)
      } else {
        const failed = turnStatus === 'failed'
        const errorMessage = failed && isRecord(turn?.error) && typeof turn.error.message === 'string'
          ? turn.error.message
          : undefined
        this.attention?.onSessionCompleted({
          ...this.attentionSessionInfo(threadId),
          failed,
          ...(errorMessage === undefined ? {} : { summary: errorMessage }),
        })
      }
    }
    if (message.method === 'thread/status/changed' && threadId !== undefined
      && isTerminalThreadStatus(message.params)) {
      // Some App Server failure/interruption paths publish only the terminal
      // Thread status and omit turn/completed. Release the Host-side writer
      // lease as soon as the authoritative status is no longer active, or a
      // later Prompt can be rejected as owned by a dead connection.
      const wasActive = this.turnOwners.has(threadId) || this.threadLifecycle.isActive(threadId)
      this.turnOwners.delete(threadId)
      this.clearTurnWatchdog(threadId)
      this.declineApprovalsForThreadSync(threadId)
      this.threadLifecycle.active(threadId, false)
      if (wasActive) {
        const statusType = isRecord(message.params) && isRecord(message.params.status) && typeof message.params.status.type === 'string'
          ? message.params.status.type
          : undefined
        if (statusType === 'systemError' || statusType === 'failed') {
          this.attention?.onSessionCompleted({ ...this.attentionSessionInfo(threadId), failed: true })
        }
      }
    }
    if (message.method === 'turn/started' && threadId !== undefined) {
      this.threadLifecycle.active(threadId, true)
      const owner = this.turnOwners.get(threadId)
      const turnId = extractTurnId(message.params)
      if (owner !== undefined) {
        this.turnOwners.set(threadId, { ...owner, claim: undefined, ...(turnId === undefined ? {} : { turnId }) })
      }
      this.armTurnWatchdog(threadId)
      this.attention?.onSessionRunning(this.attentionSessionInfo(threadId))
    }
    if (message.method === 'thread/status/changed' && threadId !== undefined
      && isRecord(message.params) && isRecord(message.params.status) && message.params.status.type === 'active') {
      this.threadLifecycle.active(threadId, true)
    }
    if (message.method === 'serverRequest/resolved') {
      const resolved = this.resolveUpstreamApproval(message.params)
      if (resolved.length > 0) {
        for (const entry of resolved) {
          const targetThreadId = threadId ?? entry.threadId
          if (this.turnOwners.has(targetThreadId)) this.armTurnWatchdog(targetThreadId)
          const params = isRecord(message.params)
            ? { ...message.params, threadId: targetThreadId, requestHandle: entry.handle }
            : { threadId: targetThreadId, requestHandle: entry.handle }
          await this.publishToThread(targetThreadId, {
            method: message.method,
            params,
          }, receivedAt)
        }
        return
      }
    }
    if (threadId === undefined) return
    if (this.turnOwners.has(threadId)) this.armTurnWatchdog(threadId)
    // Any other request was never shown. Without a handle the phone would close
    // its newest approval, which still waits.
    if (message.method === 'serverRequest/resolved') return
    await this.publishToThread(threadId, {
      method: message.method,
      params: sanitizedParams,
    }, receivedAt)
  }

  followTimeline(
    connectionId: string,
    threadId: string,
    cursor: CodexTimelineCursor | undefined,
    options: FollowerOptions,
  ): Promise<CodexTimelineFollower> {
    return this.timelines.get(threadId).follow(cursor, this.timelineHistory(connectionId, threadId), options)
  }

  /** Synthesize live pending approvals for a newly attached stream without polluting `recentFrames`. */
  async deliverPendingApprovals(
    connectionId: string,
    streamId: string,
    threadId: string,
  ): Promise<void> {
    const peer = this.peers.get(connectionId)
    if (peer === undefined) return
    const expired = this.expireApprovalsSync()
    if (expired.length > 0) {
      const appServer = this.appServer
      for (const approval of expired) {
        void appServer?.respond(approval.upstreamId, approval.interaction.refusal).catch(() => undefined)
        void this.threadLifecycle.retry(approval.threadId)
      }
    }
    this.interactiveThreads.delete(threadId)
    if (peer.showsInteractions(threadId)) this.interactiveThreads.add(threadId)
    if (this.interactiveThreads.size > MAX_INTERACTIVE_THREADS) this.interactiveThreads.delete(this.interactiveThreads.values().next().value!)
    this.takeOverFromSameDevice(connectionId, threadId)
    const ownedByOtherLivePeer = this.isTurnOwnedByOtherPeer(connectionId, threadId)
    const liveApprovals = [...this.approvals.values()].filter(approval =>
      approval.threadId === threadId
      && (approval.ownerConnectionId === connectionId
        || (approval.ownerConnectionId === null && !ownedByOtherLivePeer)))
    for (const { frame } of liveApprovals) if (frame !== undefined) await peer.publishReplayFrame(streamId, frame)
  }

  /** Show an approval without an owner in the open chats that may answer it; a stream opened later asks for it itself. */
  private async publishDetachedApproval(approval: PendingApproval): Promise<void> {
    const { threadId, frame } = approval
    if (frame === undefined) return
    await Promise.all([...this.peers].map(async ([connectionId, peer]) => {
      if (!peer.hasThreadSubscription(threadId) || this.isTurnOwnedByOtherPeer(connectionId, threadId)) return
      try {
        await peer.publishInbound(threadId, frame)
      } catch (error) {
        this.logger.warn('Codex approval publish failed', { threadId: maskId(threadId), code: errorCode(error) })
      }
    }))
  }

  /** A phone that returns over another relay opens the chat before its old connection has ended. It keeps its turn. */
  private takeOverFromSameDevice(connectionId: string, threadId: string): void {
    const peerDeviceId = this.peerDeviceIds.get(connectionId)
    const owner = this.turnOwners.get(threadId)
    if (owner !== undefined && owner.peerDeviceId === peerDeviceId) this.turnOwners.set(threadId, { ...owner, connectionId })
    for (const approval of this.approvals.values()) {
      if (approval.threadId === threadId && approval.ownerConnectionId !== null
        && this.peerDeviceIds.get(approval.ownerConnectionId) === peerDeviceId) approval.ownerConnectionId = connectionId
    }
  }

  private isTurnOwnedByOtherPeer(connectionId: string, threadId: string): boolean {
    const owner = this.turnOwners.get(threadId)
    return owner !== undefined && owner.connectionId !== connectionId && this.peers.has(owner.connectionId)
  }

  /** Replay buffered real-time frames missed while no stream was subscribed. */
  async replayBufferedFrames(
    connectionId: string,
    streamId: string,
    threadId: string,
  ): Promise<{ count: number; truncated: boolean }> {
    const peer = this.peers.get(connectionId)
    if (peer === undefined) return { count: 0, truncated: false }
    this.pruneFrameBuffer(threadId)
    const buffered = this.recentFrames.get(threadId)
    if (buffered === undefined || buffered.frames.length === 0) return { count: 0, truncated: false }
    this.recentFrames.delete(threadId)
    const truncated = buffered.truncated
    let count = 0
    for (let index = 0; index < buffered.frames.length; index += 1) {
      const frame = buffered.frames[index]!
      try {
        await peer.publishReplayFrame(streamId, { method: frame.method, params: frame.params })
        count += 1
      } catch (error) {
        if (isResponseTooLargeError(error)) {
          this.logger.warn('Skipped oversized buffered Codex frame during replay', {
            threadId: maskId(threadId),
            method: frame.method,
          })
          continue
        }
        this.restoreBufferedFrames(threadId, buffered.frames.slice(index), truncated, buffered.truncatedAtSeq)
        throw error
      }
    }
    if (count > 0 || truncated) {
      this.logger.info('Replaying buffered Codex frames', {
        threadId: maskId(threadId),
        count,
        ...(truncated ? { truncated: true } : {}),
      })
    }
    return { count, truncated }
  }

  rebufferOpeningFrames(
    threadId: string,
    frames: ReadonlyArray<{ method: string; params: unknown }>,
    truncated: boolean,
  ): void {
    if (frames.length === 0 || this.hasSubscriber(threadId)) return
    for (const frame of frames) this.bufferFrame(threadId, frame)
    if (truncated) {
      const entry = this.recentFrames.get(threadId)
      if (entry !== undefined) {
        entry.truncated = true
        entry.truncatedAtSeq = this.nextBufferSeq
      }
    }
  }

  private async publishToThread(
    threadId: string,
    rawFrame: { method: string; params: unknown },
    receivedAt = Date.now(),
  ): Promise<void> {
    const complete = {
      method: rawFrame.method,
      params: sanitizeCodexInboundParams(rawFrame.method, rawFrame.params),
    }
    const frame = fitCodexFrame(complete)
    const subscribers = [...this.peers.values()].filter(peer => peer.hasThreadSubscription(threadId))
    if (subscribers.length === 0) {
      this.bufferFrame(threadId, frame, receivedAt)
      return
    }
    let deliveryFailed = false
    await Promise.all(subscribers.map(async peer => {
      try {
        await peer.publishInbound(threadId, frame)
      } catch (error) {
        if (isResponseTooLargeError(error)) return
        deliveryFailed = true
        this.logger.warn('Codex frame publish failed', {
          threadId: maskId(threadId),
          method: frame.method,
          code: errorCode(error),
        })
      }
    }))
    if (deliveryFailed) this.bufferFrame(threadId, frame, receivedAt)
  }

  private bufferFrame(threadId: string, frame: { method: string; params: unknown }, receivedAt = Date.now()): void {
    if (!BUFFERABLE_CODEX_METHODS.has(frame.method)) return
    this.pruneFrameBuffer(undefined, receivedAt)
    const entry = this.recentFrames.get(threadId) ?? { frames: [], truncated: false, truncatedAtSeq: 0 }
    this.recentFrames.delete(threadId)
    entry.frames.push({ seq: this.nextBufferSeq++, method: frame.method, params: frame.params, at: receivedAt })
    while (entry.frames.length > MAX_BUFFERED_CODEX_FRAMES) {
      entry.frames.shift()
      entry.truncated = true
      entry.truncatedAtSeq = this.nextBufferSeq
    }
    this.recentFrames.set(threadId, entry)
    this.evictExcessBufferedThreads()
  }

  private restoreBufferedFrames(
    threadId: string,
    frames: BufferedCodexFrame[],
    truncated: boolean,
    truncatedAtSeq: number,
  ): void {
    if (frames.length === 0) return
    this.pruneFrameBuffer()
    const existing = this.recentFrames.get(threadId)
    const combined = [...frames, ...(existing?.frames ?? [])]
    let nextTruncated = truncated || existing?.truncated === true
    let nextTruncatedAtSeq = Math.max(truncatedAtSeq, existing?.truncatedAtSeq ?? 0)
    while (combined.length > MAX_BUFFERED_CODEX_FRAMES) {
      combined.shift()
      nextTruncated = true
      nextTruncatedAtSeq = this.nextBufferSeq
    }
    this.recentFrames.delete(threadId)
    this.recentFrames.set(threadId, { frames: combined, truncated: nextTruncated, truncatedAtSeq: nextTruncatedAtSeq })
    this.evictExcessBufferedThreads()
  }

  private pruneFrameBuffer(threadId?: string, now = Date.now()): void {
    const validAfter = now - CODEX_FRAME_BUFFER_TTL_MS
    const pruneEntry = (id: string, entry: BufferedCodexThread): void => {
      const next = entry.frames.filter(frame => frame.at >= validAfter)
      if (next.length === 0) {
        this.recentFrames.delete(id)
        return
      }
      if (next.length < entry.frames.length) {
        entry.truncated = true
        entry.truncatedAtSeq = this.nextBufferSeq
      }
      entry.frames = next
    }
    if (threadId !== undefined) {
      const entry = this.recentFrames.get(threadId)
      if (entry !== undefined) pruneEntry(threadId, entry)
      return
    }
    for (const [id, entry] of this.recentFrames) {
      pruneEntry(id, entry)
    }
  }

  private pruneBufferedFramesAgainstHistory(
    threadId: string,
    thread: Record<string, unknown>,
    watermark: number,
  ): void {
    this.pruneFrameBuffer(threadId)
    const entry = this.recentFrames.get(threadId)
    if (entry === undefined) return
    const turns = Array.isArray(thread.turns) ? thread.turns.filter(isRecord) : []
    if (turns.length === 0) return
    let activeTurn: Record<string, unknown> | undefined
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index]!
      if (turn.status === 'inProgress' || turn.status === 'running') {
        activeTurn = turn
        break
      }
    }
    if (activeTurn === undefined) {
      const next = entry.frames.filter(frame => frame.seq >= watermark)
      if (next.length === 0) this.recentFrames.delete(threadId)
      else {
        entry.frames = next
        if (entry.truncated && entry.truncatedAtSeq < watermark) {
          entry.truncated = false
          entry.truncatedAtSeq = 0
        }
      }
      return
    }
    const activeTurnId = typeof activeTurn.id === 'string' && activeTurn.id.length > 0 ? activeTurn.id : undefined
    const completedTurnIds = new Set<string>()
    const persistedItemIds = new Set<string>()
    for (const turn of turns) {
      if (turn !== activeTurn && typeof turn.id === 'string' && turn.id.length > 0) {
        completedTurnIds.add(turn.id)
      }
      if (Array.isArray(turn.items)) {
        for (const item of turn.items) {
          if (isRecord(item) && typeof item.id === 'string' && item.id.length > 0) {
            persistedItemIds.add(item.id)
          }
        }
      }
    }
    const next = entry.frames.filter(frame => {
      if (frame.seq >= watermark) return true
      if (THREAD_METADATA_METHODS.has(frame.method)) return false
      const frameTurnId = extractFrameTurnId(frame.params)
      if (frameTurnId !== undefined && completedTurnIds.has(frameTurnId)) return false
      if (frame.method === 'turn/started'
        && (activeTurnId === undefined || frameTurnId === undefined || frameTurnId === activeTurnId)) {
        return false
      }
      const frameItemId = extractFrameItemId(frame.params)
      if (frameItemId !== undefined && persistedItemIds.has(frameItemId)) return false
      return true
    })
    if (next.length === 0) this.recentFrames.delete(threadId)
    else entry.frames = next
  }

  private evictExcessBufferedThreads(): void {
    while (this.recentFrames.size > MAX_BUFFERED_CODEX_THREADS) {
      const oldest = this.recentFrames.keys().next().value
      if (oldest === undefined) break
      this.recentFrames.delete(oldest)
    }
  }

  private rememberPermission(threadId: string, value: unknown, selectedBy?: string): void {
    const preset = codexPermissionPresetFromResponse(value)
    if (preset === undefined) this.permissionPresets.delete(threadId)
    else this.permissionPresets.set(threadId, preset === 'danger-full-access' && this.allowFullAccess &&
      selectedBy !== undefined && this.peers.has(selectedBy) ? { preset, selectedBy } : { preset })
  }

  private async changeThreadPermission(
    connectionId: string,
    threadId: string,
    params: Record<string, unknown>,
    allowed: { thread: Record<string, unknown>; cwd?: string },
    assertCurrent: () => void,
  ): Promise<unknown> {
    const assertCanMutate = () => {
      assertCurrent()
      const owner = this.turnOwners.get(threadId)
      if (owner !== undefined && owner.connectionId !== connectionId) {
        throw new RpcError('CODEX_THREAD_BUSY', 'Another Remote client is writing to this CodeX thread.')
      }
    }
    const permission = codexPermission(params, this.allowFullAccess)
    // Stop inheriting the previous choice even if the new request fails.
    this.permissionPresets.delete(threadId)
    const settings: Record<string, unknown> = {
      ...codexTurnPermissionParams(permission.fullAccess, allowed.cwd),
      ...(params.model === undefined ? {} : { model: params.model }),
    }
    let result: unknown
    try {
      // Loaded threads can reject resume or ignore its configuration overrides.
      await this.callUpstream('thread/settings/update', { threadId, ...settings })
      assertCanMutate()
      result = { thread: allowed.thread, ...settings, sandbox: settings.sandboxPolicy }
    } catch {
      assertCanMutate()
      // Follow DSH Remote's changeThreadPermission. An unpersisted draft can
      // reject both operations. Never report an unconfirmed change as applied.
      try {
        result = await this.callUpstream('thread/resume', {
          ...permission.params,
          ...(allowed.cwd === undefined ? {} : { cwd: allowed.cwd }),
          ...codexThreadPermissionParams(permission.fullAccess),
          excludeTurns: true,
        })
      } finally {
        assertCanMutate()
      }
      await this.assertResultThreadAllowed(result)
      assertCanMutate()
      if (codexPermissionPresetFromResponse(result) !== params.permissionPreset) {
        await this.callUpstream('thread/settings/update', { threadId, ...settings })
        assertCanMutate()
        result = { ...(isRecord(result) ? result : {}), ...settings, sandbox: settings.sandboxPolicy }
      }
    }
    await this.publishPermission(threadId, result, permission.fullAccess ? connectionId : undefined)
    return result
  }

  private async publishPermission(threadId: string, value: unknown, selectedBy?: string): Promise<void> {
    if (!this.available) return
    const source = isRecord(value) ? value : {}
    const threadSettings = { approvalPolicy: source.approvalPolicy, sandboxPolicy: source.sandboxPolicy ?? source.sandbox }
    const params = { threadId, threadSettings }
    this.rememberPermission(threadId, params, selectedBy)
    await this.publishToThread(threadId, { method: 'thread/settings/updated', params })
  }

  private async handleServerRequest(message: Extract<CodexAppServerInbound, { kind: 'request' }>): Promise<void> {
    const appServer = this.requireAppServer()
    await this.expireApprovals()
    if (this.appServer !== appServer || !this.isAvailable()) return
    const threadId = extractThreadId(message.params)
    const item = threadId !== undefined && isRecord(message.params) ? this.timelines.runningItem(threadId, message.params.itemId) : undefined
    const interaction = readInteraction(message.method, message.params, item?.changes)
    const owner = threadId === undefined ? undefined : this.turnOwners.get(threadId)
    const peer = owner === undefined ? undefined : this.peers.get(owner.connectionId)
    const hasLiveOwner = threadId !== undefined && owner !== undefined && peer !== undefined && peer.hasThreadSubscription(threadId)
    const showsAll = hasLiveOwner ? peer.showsInteractions(threadId) : threadId !== undefined && this.interactiveThreads.has(threadId)
    if (interaction === undefined || !showsAll && (interaction.kind === 'questions' || needsInteractions(interaction.frame))) {
      await appServer.respondError(message.id, -32601, 'This Remote client does not support the server request.')
      return
    }
    const requestHandle = randomUUID()
    const canWait = hasLiveOwner || threadId !== undefined
      && this.threadLifecycle.isActive(threadId)
      && this.detachedApprovalGraceMs > 0
      && this.detachedApprovalBudget.tryAcquire(codexDetachedBudgetKey(requestHandle))
    const isApproval = interaction.kind === 'approval'
    const endsAt = isApproval || interaction.patienceMs === undefined ? undefined : Date.now() + interaction.patienceMs
    const settled = !canWait || isApproval ? undefined
      : this.timelines.get(threadId!).showQuestions(interaction.turnId, interaction.itemId ?? `questions-${requestHandle}`, interaction.asked,
        { requestHandle, ...(endsAt === undefined ? {} : { endsAt }) })
    if (!canWait || threadId === undefined || !isApproval && settled === undefined) {
      this.detachedApprovalBudget.release(codexDetachedBudgetKey(requestHandle))
      await appServer.respond(message.id, interaction.refusal)
      return
    }
    const detachedExpiresAt = hasLiveOwner || !isApproval ? undefined : Date.now() + this.detachedApprovalGraceMs
    const until = detachedExpiresAt === undefined ? {} : { detachedExpiresAt }
    const frame = isApproval ? { ...interaction.frame, params: { ...interaction.frame.params, requestHandle } } : undefined
    const approval: PendingApproval = {
      upstreamId: message.id,
      ownerConnectionId: hasLiveOwner ? owner.connectionId : null,
      threadId, interaction, frame, settled,
      expiresAt: isApproval ? detachedExpiresAt ?? Date.now() + APPROVAL_TTL_MS : endsAt ?? Infinity,
      ...until,
    }
    this.approvals.set(requestHandle, approval)
    // Pause silence watchdog while approval is pending so failSilentTurn never
    // kills an active approval mid-wait.
    this.clearTurnWatchdog(threadId)
    this.scheduleApprovalExpiry()
    this.attention?.onInteractionPending({
      ...this.attentionSessionInfo(threadId),
      id: codexApprovalItemId(requestHandle),
      status: isApproval ? 'waiting_approval' : 'waiting_question',
      summary: interaction.summary,
      ...until,
    })
    if (!hasLiveOwner) {
      // The turn loses its owner when the phone reconnects or Codex starts the
      // next turn by itself, but the chat can be open: show the approval there.
      await this.publishDetachedApproval(approval)
      return
    }
    if (frame === undefined) return
    try {
      await peer.publishInbound(threadId, frame)
    } catch (error) {
      const current = this.approvals.get(requestHandle)
      if (current !== undefined && current.ownerConnectionId === owner.connectionId) {
        this.deleteApproval(requestHandle)
        this.scheduleApprovalExpiry()
        this.attention?.onInteractionResolved(codexApprovalItemId(requestHandle))
        if (!this.hasPendingApprovalForThread(threadId) && this.turnOwners.has(threadId)) {
          this.armTurnWatchdog(threadId)
        }
        await appServer.respond(message.id, interaction.refusal).catch(() => undefined)
        await this.threadLifecycle.retry(threadId)
      }
      throw error
    }
  }

  private readKnownThread(threadId: string): Promise<{ thread: Record<string, unknown>; cwd?: string }> {
    const pending = this.knownThreadPromises.get(threadId)
    if (pending !== undefined) return pending
    const current = this.readKnownThreadUncached(threadId)
    this.knownThreadPromises.set(threadId, current)
    void current.finally(() => {
      if (this.knownThreadPromises.get(threadId) === current) this.knownThreadPromises.delete(threadId)
    }).catch(() => undefined)
    return current
  }

  private async readKnownThreadUncached(threadId: string): Promise<{ thread: Record<string, unknown>; cwd?: string }> {
    const authority = await this.readWorkspaceAuthority()
    let result: unknown
    try {
      result = await this.callUpstream('thread/read', { threadId, includeTurns: false })
    } catch (error) {
      if (!isHistoryReadRecoverable(error)) throw error
      const listed = await this.findKnownThreadInList(threadId, authority)
      if (listed === undefined) {
        throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'The Codex thread is not available through this Remote Host.')
      }
      return { thread: listed, ...(typeof listed.cwd === 'string' && listed.cwd.length > 0 ? { cwd: listed.cwd } : {}) }
    }
    const thread = extractThread(result)
    if (thread === undefined || thread.id !== threadId || !await this.isKnownThread(thread, authority)) {
      throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'The Codex thread is not available through this Remote Host.')
    }
    return { thread, ...(typeof thread.cwd === 'string' && thread.cwd.length > 0 ? { cwd: thread.cwd } : {}) }
  }

  private historyReader(
    connectionId: string,
    threadId: string,
    take: HistoryAccess['take'],
    enough?: () => boolean,
  ): CodexHistoryReader {
    return new CodexHistoryReader(threadId, {
      call: (method, params, maxBytes) => this.callUpstream(method, params, undefined, maxBytes),
      take,
      enough,
      failed: (stage, error) => {
        const code = errorCode(error)
        const details = { connectionId: maskId(connectionId), stage }
        // Empty history is a normal state for a new Thread; keep this at debug so
        // the reason is still observable without warning noise on every open.
        if (code === CODEX_THREAD_UNMATERIALIZED) this.logger.debug('Codex history projected as empty unmaterialized thread', details)
        else this.logger.warn('Codex history read fallback', { ...details, code })
      },
    })
  }

  /** Reads turns with references in the place of their pictures. A phone reads those one by one. */
  private turnReader(connectionId: string, threadId: string): CodexHistoryReader {
    return this.historyReader(connectionId, threadId, (turnId, items, place) => this.payloads.take(threadId, { turnId, place }, items))
  }

  private timelineHistory(connectionId: string, threadId: string): TimelineHistory {
    const reader = this.turnReader(connectionId, threadId)
    return {
      thread: async () => {
        const { thread } = await this.readKnownThread(threadId)
        this.storedQuestions.locate(threadId, thread.path)
        return thread
      },
      page: async (place?: HistoryPlace) => {
        const page = await reader.page(place)
        let lateQuestions: Promise<typeof page.turns> | undefined
        const turns = await this.storedQuestions.addTo(threadId, page.turns, pending => { lateQuestions = pending })
        return { ...page, turns, lateQuestions }
      },
    }
  }

  /**
   * Phones without a timeline number the whole chat, so it is read as a whole for every page they show. Requests
   * share one reading, unless CodeX has reported something since it began.
   */
  private async readWholeHistory(connectionId: string, threadId: string, thread: Record<string, unknown>): Promise<WholeHistory> {
    for (let reading = this.historyReads.get(threadId); reading !== undefined; reading = this.historyReads.get(threadId)) {
      if (reading.upToDate) return reading.result
      await reading.result.catch(() => undefined)
    }
    const read = async (): Promise<WholeHistory> => {
      const watermark = this.nextBufferSeq
      this.storedQuestions.locate(threadId, thread.path)
      const turns = await this.storedQuestions.addTo(threadId, await this.turnReader(connectionId, threadId).all())
      return { turns, watermark, history: await inSlices(codexNativeHistorySteps({ ...thread, turns }, `codex:${threadId}`)) }
    }
    const result = read().finally(() => this.historyReads.delete(threadId))
    this.historyReads.set(threadId, { upToDate: true, result })
    return result
  }

  /**
   * A picture or a long record by its id: from memory, else from its turn, else from the chat. The caller has
   * checked that the chat may be read. One reading after the other: the next picture was probably read with this one.
   */
  private async readPayload(connectionId: string, threadId: string, id: string): Promise<unknown> {
    for (;;) {
      const kept = this.payloads.find(threadId, id)
      if (kept !== undefined) return kept
      const reading = this.payloadReads.get(threadId)
      if (reading === undefined) break
      await reading.catch(() => undefined)
    }
    const reading = (EARLIER_ATTACHMENT_ID.test(id) ? this.findEarlierPicture(connectionId, threadId, id) : this.findPayload(connectionId, threadId, id))
      .finally(() => this.payloadReads.delete(threadId))
    this.payloadReads.set(threadId, reading)
    return reading
  }

  private async findPayload(connectionId: string, threadId: string, id: string): Promise<unknown> {
    const search = new CodexPayloadSearch(this.payloads, threadId, id)
    const reader = this.historyReader(connectionId, threadId, (turnId, items, place) => search.take({ turnId, place }, items), () => search.done)
    const look = async (turns: readonly HistoryTurn[], place?: HistoryPlace): Promise<unknown> => {
      const work = slices()
      // The id of a long record is known only when the turn has been projected.
      for (const { id: turnId, items } of id.startsWith(CONTENT_DETAIL_PREFIX) ? turns : []) {
        await work(timelineRecordSteps({ id: turnId, turn: {}, items, running: false }, {
          threadId, createdAt: 0, promptIds: [], keep: (...value) => search.keep({ turnId, place }, ...value),
        }))
        if (search.found !== undefined) break
      }
      return search.found
    }
    const source = this.payloads.sourceOf(threadId, id)
    // Older CodeX versions cannot read a single turn, but the page it came with.
    for (const read of source === undefined ? [] : [
      async () => look([await reader.turn(source.turnId, source.place)], source.place),
      async () => source.place && look((await reader.page(source.place)).turns, source.place),
    ]) {
      try {
        if (await read() !== undefined) return search.found
      } catch (error) {
        if (!isHistoryReadRecoverable(error)) throw error
      }
    }
    for (let page = await reader.page(); ; page = await reader.page(page.before)) {
      if (await look(page.turns, page.place) !== undefined || page.before === undefined) return search.found
    }
  }

  /** Hosts before the content ids numbered pictures. Such an id is only good if it means a single one in the whole chat. */
  private async findEarlierPicture(connectionId: string, threadId: string, id: string): Promise<CodexPicture | undefined> {
    const reader = this.historyReader(connectionId, threadId, function* (_turnId, items) { return items })
    const work = slices()
    let found: CodexPicture | undefined
    for (let page = await reader.page(); ; page = await reader.page(page.before)) {
      for (const turn of page.turns) {
        const { entries } = await work(codexNativeHistorySteps({ turns: [turn] }, `codex:${threadId}`))
        for (const picture of earlierPictures(entries, id)) {
          if (found !== undefined && found.contentSha256 !== picture.contentSha256) return undefined
          found = picture
        }
      }
      if (page.before === undefined) return found
    }
  }

  private async assertResultThreadAllowed(result: unknown): Promise<void> {
    const thread = extractThread(result)
    if (thread === undefined || typeof thread.id !== 'string') {
      throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread.')
    }
    if (!await this.isKnownThread(thread, await this.readWorkspaceAuthority())) {
      throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'The Codex thread is not available through this Remote Host.')
    }
  }

  private claimTurn(
    threadId: string,
    connectionId: string,
    method: AllowedCodexAppMethod,
    turnId?: string,
  ): { claim?: symbol; previous?: ActiveTurnOwner } {
    const owner = this.turnOwners.get(threadId)
    const peerDeviceId = this.peerDeviceIds.get(connectionId) ?? connectionId
    const claim = Symbol(method)
    const nextOwner: ActiveTurnOwner = { connectionId, peerDeviceId, claim, ...(turnId === undefined ? {} : { turnId }) }
    if (method === 'turn/interrupt') {
      if (owner === undefined) {
        // A replacement connection may recover an already-running persisted
        // turn. Claim only for this explicit mutation; passive viewers still
        // remain observers and cannot steal a live connection's lease.
        this.turnOwners.set(threadId, nextOwner)
        return { claim }
      }
      if (owner.connectionId !== connectionId && owner.peerDeviceId !== peerDeviceId) {
        throw new RpcError('CODEX_TURN_OWNED', 'Only the connection that started this Codex turn can interrupt it.')
      }
      if (owner.connectionId !== connectionId) {
        this.turnOwners.set(threadId, { ...owner, ...nextOwner })
        return { claim, previous: owner }
      }
      if (turnId !== undefined && owner.turnId === undefined) this.turnOwners.set(threadId, { ...owner, turnId })
      return {}
    }
    if (owner !== undefined && owner.connectionId !== connectionId && owner.peerDeviceId !== peerDeviceId) {
      throw new RpcError('CODEX_TURN_OWNED', 'Another Remote connection owns the active Codex turn.')
    }
    if (owner?.connectionId === connectionId) return {}
    this.turnOwners.set(threadId, owner === undefined ? nextOwner : { ...owner, connectionId, peerDeviceId, claim })
    return { claim, previous: owner }
  }

  private rememberTurnId(threadId: string, connectionId: string, turnId: string | undefined): void {
    if (turnId === undefined) return
    const owner = this.turnOwners.get(threadId)
    if (owner === undefined || owner.connectionId !== connectionId) return
    this.turnOwners.set(threadId, { ...owner, claim: undefined, turnId })
  }

  private hasSubscriber(threadId: string): boolean {
    return [...this.peers.values()].some(peer => peer.hasThreadSubscription(threadId))
  }

  private enqueueInbound(appServer: CodexAppServerLike, message: CodexAppServerInbound): void {
    if (this.closed || this.appServer !== appServer) return
    const receivedAt = Date.now()
    const explicitThreadId = extractThreadId(message.params)
    if (message.kind === 'notification' && explicitThreadId !== undefined && this.available) {
      const reading = this.historyReads.get(explicitThreadId)
      if (reading !== undefined) reading.upToDate = false
      // Not in the queue below: what is read from CodeX afterwards must not be compared with an earlier state.
      try {
        this.timelines.observe(explicitThreadId, { method: message.method, params: sanitizeCodexInboundParams(message.method, message.params) }, receivedAt)
      } catch (error) {
        this.logger.warn('Codex timeline update failed', { code: errorCode(error) })
      }
    }
    const pendingToken = message.kind === 'request' && explicitThreadId !== undefined
      ? { id: message.id, threadId: explicitThreadId }
      : undefined
    if (pendingToken !== undefined) {
      this.pendingRequestThreads.set(pendingToken.id, pendingToken)
    }
    const chainThreadId = explicitThreadId
      ?? (message.kind === 'notification' && message.method === 'serverRequest/resolved'
        ? this.findInboundThreadForResolved(message.params)
        : undefined)
    const key = chainThreadId === undefined ? '__global__' : `thread:${chainThreadId}`
    const prev = this.inboundChains.get(key) ?? Promise.resolve()
    const next = prev.then(async () => {
      try {
        if (this.closed || this.appServer !== appServer) return
        await this.handleInbound(message, receivedAt)
      } catch (error) {
        this.logger.warn('Codex inbound handling failed', { code: errorCode(error) })
      } finally {
        if (pendingToken !== undefined && this.pendingRequestThreads.get(pendingToken.id) === pendingToken) {
          this.pendingRequestThreads.delete(pendingToken.id)
        }
      }
    })
    this.inboundChains.set(key, next)
    void next.finally(() => {
      if (this.inboundChains.get(key) === next) this.inboundChains.delete(key)
    })
  }

  private findInboundThreadForResolved(params: unknown): string | undefined {
    if (!isRecord(params) || (typeof params.requestId !== 'string' && typeof params.requestId !== 'number')) return undefined
    return this.pendingRequestThreads.get(params.requestId)?.threadId
      ?? this.findMatchingApprovals(params)[0]?.threadId
      ?? this.settledApprovals.get(params.requestId)?.threadId
  }

  private findMatchingApprovals(params: unknown): Array<{ handle: string; threadId: string }> {
    if (!isRecord(params) || (typeof params.requestId !== 'string' && typeof params.requestId !== 'number')) return []
    const matches: Array<{ handle: string; threadId: string }> = []
    for (const [handle, approval] of this.approvals) {
      if (approval.upstreamId === params.requestId) {
        matches.push({ handle, threadId: approval.threadId })
      }
    }
    return matches
  }

  private resolveUpstreamApproval(params: unknown): Array<{ handle: string; threadId: string }> {
    if (!isRecord(params) || (typeof params.requestId !== 'string' && typeof params.requestId !== 'number')) return []
    const matches = this.findMatchingApprovals(params)
    for (const match of matches) {
      this.deleteApproval(match.handle)
      this.attention?.onInteractionResolved(codexApprovalItemId(match.handle))
      void this.threadLifecycle.retry(match.threadId)
    }
    if (matches.length > 0) this.scheduleApprovalExpiry()
    const settled = this.settledApprovals.get(params.requestId)
    this.settledApprovals.delete(params.requestId)
    return matches.length > 0 || settled === undefined ? matches : [settled]
  }

  private expireApprovalsSync(): PendingApproval[] {
    const now = Date.now()
    const expired: PendingApproval[] = []
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.expiresAt > now) continue
      // True single-assignment: delete synchronously before any await.
      this.deleteApproval(handle)
      this.attention?.onInteractionResolved(codexApprovalItemId(handle))
      this.publishSettled(handle, approval)
      expired.push(approval)
    }
    // Also if the timer was a little early.
    this.scheduleApprovalExpiry()
    if (expired.length > 0) {
      for (const approval of expired) {
        if (!this.hasPendingApprovalForThread(approval.threadId) && this.turnOwners.has(approval.threadId)) {
          this.armTurnWatchdog(approval.threadId)
        }
      }
    }
    return expired
  }

  private async expireApprovals(): Promise<void> {
    const appServer = this.appServer
    const expired = this.expireApprovalsSync()
    for (const approval of expired) {
      await appServer?.respond(approval.upstreamId, approval.interaction.refusal).catch(() => undefined)
      // Must NOT await retry() here: expireApprovals() runs inside inboundChains,
      // and retry() waits for thread/closed arriving on the same thread chain.
      void this.threadLifecycle.retry(approval.threadId)
    }
  }

  private expireApprovalsNow(): void {
    void this.expireApprovals().catch(error => {
      this.logger.warn('Codex approval expiry failed', { code: errorCode(error) })
    })
  }

  /** Nobody can answer this any more. The phones know that at once, not only when CodeX says so too, and also if it never does. */
  private publishSettled(requestHandle: string, { threadId, frame }: PendingApproval): void {
    // Questions are a part of the timeline.
    if (frame !== undefined) void this.publishToThread(threadId, { method: 'serverRequest/resolved', params: { threadId, requestHandle } })
  }

  /** CodeX takes its questions back when the user stops a turn. An answer to them would be made up. */
  private declineApprovalsForThreadSync(threadId: string, keepsQuestions = false): void {
    const removed: PendingApproval[] = []
    for (const [handle, approval] of [...this.approvals.entries()]) {
      if (approval.threadId !== threadId || keepsQuestions && approval.frame === undefined) continue
      this.deleteApproval(handle)
      this.attention?.onInteractionResolved(codexApprovalItemId(handle))
      this.publishSettled(handle, approval)
      removed.push(approval)
    }
    if (removed.length === 0) return
    this.scheduleApprovalExpiry()
    const appServer = this.appServer
    for (const approval of removed) {
      void appServer?.respond(approval.upstreamId, approval.interaction.refusal).catch(() => undefined)
    }
    void this.threadLifecycle.retry(threadId)
  }

  private deleteApproval(handle: string, answers?: CodexAskedQuestions['answers']): boolean {
    const approval = this.approvals.get(handle)
    if (approval !== undefined) {
      approval.settled?.(answers)
      this.settledApprovals.set(approval.upstreamId, { handle, threadId: approval.threadId })
      while (this.settledApprovals.size > MAX_SETTLED_APPROVALS) {
        const oldest = this.settledApprovals.keys().next().value
        if (oldest === undefined) break
        this.settledApprovals.delete(oldest)
      }
    }
    const removed = this.approvals.delete(handle)
    this.detachedApprovalBudget.release(codexDetachedBudgetKey(handle))
    return removed
  }

  private hasPendingApprovalForThread(threadId: string): boolean {
    for (const approval of this.approvals.values()) {
      if (approval.threadId === threadId) return true
    }
    return false
  }

  private rememberThreadMeta(threadId: string, thread: Record<string, unknown> | undefined, cwd?: string): void {
    const prev = this.threadMeta.get(threadId)
    const rawTitle = typeof thread?.name === 'string' && thread.name.trim().length > 0
      ? thread.name.trim()
      : typeof thread?.preview === 'string' && thread.preview.trim().length > 0
        ? thread.preview.trim()
        : undefined
    const resolvedCwd = cwd ?? (typeof thread?.cwd === 'string' && thread.cwd.length > 0 ? thread.cwd : undefined)
    const next = {
      title: rawTitle ?? prev?.title,
      cwd: resolvedCwd ?? prev?.cwd,
    }
    if (next.title === undefined && next.cwd === undefined) return
    this.threadMeta.delete(threadId)
    this.threadMeta.set(threadId, next)
    while (this.threadMeta.size > MAX_THREAD_META_ENTRIES) {
      const oldest = this.threadMeta.keys().next().value
      if (oldest === undefined) break
      this.threadMeta.delete(oldest)
    }
  }

  private attentionSessionInfo(threadId: string) {
    const meta = this.threadMeta.get(threadId)
    const workspaceLabel = meta?.cwd === undefined ? undefined : (basename(meta.cwd) || meta.cwd)
    return {
      backend: 'codex' as const,
      mode: 'agent' as const,
      sessionId: `codex:${threadId}`,
      ...(meta?.title === undefined ? {} : { sessionTitle: meta.title }),
      ...(meta?.cwd === undefined ? {} : { workspaceId: `codex:cwd:${meta.cwd}` }),
      ...(workspaceLabel === undefined ? {} : { workspaceLabel }),
    }
  }

  private scheduleApprovalExpiry(): void {
    if (this.approvalExpiryTimer !== undefined) clearTimeout(this.approvalExpiryTimer)
    this.approvalExpiryTimer = undefined
    const nextExpiry = Math.min(...[...this.approvals.values()].map(approval => approval.expiresAt))
    if (!Number.isFinite(nextExpiry)) return
    this.approvalExpiryTimer = setTimeout(() => {
      this.approvalExpiryTimer = undefined
      this.expireApprovalsNow()
    }, Math.max(0, nextExpiry - Date.now()))
    this.approvalExpiryTimer.unref?.()
  }

  private armTurnWatchdog(threadId: string): void {
    if (this.closed || this.turnSilenceTimeoutMs <= 0 || !this.turnOwners.has(threadId)) return
    if (this.hasPendingApprovalForThread(threadId)) {
      this.clearTurnWatchdog(threadId)
      return
    }
    this.clearTurnWatchdog(threadId)
    const timer = setTimeout(() => {
      this.turnWatchdogs.delete(threadId)
      void this.failSilentTurn(threadId).catch(error => {
        this.logger.warn('Codex turn silence watchdog failed', { code: errorCode(error) })
      })
    }, this.turnSilenceTimeoutMs)
    timer.unref?.()
    this.turnWatchdogs.set(threadId, timer)
  }

  private clearTurnWatchdog(threadId: string): void {
    const timer = this.turnWatchdogs.get(threadId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.turnWatchdogs.delete(threadId)
  }

  private clearAllTurnWatchdogs(): void {
    for (const timer of this.turnWatchdogs.values()) clearTimeout(timer)
    this.turnWatchdogs.clear()
  }

  /**
   * App Server can drop a turn without `turn/completed` (observed on HTTP 503).
   * Release the writer lease and project a failed turn/end so Remote clients
   * leave the forever-"thinking" state.
   */
  private async failSilentTurn(threadId: string): Promise<void> {
    if (this.hasPendingApprovalForThread(threadId)) return
    const owner = this.turnOwners.get(threadId)
    this.clearTurnWatchdog(threadId)
    if (owner === undefined || this.closed) return
    this.turnOwners.delete(threadId)
    this.threadLifecycle.active(threadId, false)
    this.declineApprovalsForThreadSync(threadId)
    this.attention?.onSessionCompleted({
      ...this.attentionSessionInfo(threadId),
      failed: true,
      summary: TURN_SILENCE_MESSAGE,
    })
    const turn = {
      id: owner.turnId ?? `silence:${threadId}`,
      status: 'failed',
      error: {
        message: TURN_SILENCE_MESSAGE,
        codex_error_info: 'remote_turn_silence',
      },
      items: [],
    }
    this.logger.warn('Codex turn silence watchdog fired', { code: 'remote_turn_silence' })
    const frame = { method: 'turn/completed', params: { threadId, turn } }
    this.timelines.observe(threadId, frame, Date.now())
    await this.publishToThread(threadId, frame)
  }

  private requireAppServer(): CodexAppServerLike {
    if (!this.config.enabled || !this.isAvailable() || this.appServer === undefined) {
      throw new RpcError('CODEX_UNAVAILABLE', 'Codex Remote is disabled or unavailable on this Host.')
    }
    return this.appServer
  }

  private async callUpstream(method: string, params: unknown, timeoutMs?: number, maxBytes?: number): Promise<unknown> {
    const appServer = this.requireAppServer()
    try {
      const result = await appServer.call(method, params, timeoutMs, maxBytes)
      if (this.closed || this.appServer !== appServer || !this.isAvailable()) {
        throw new RpcError('CODEX_UNAVAILABLE', 'The Codex App Server changed while handling the request.')
      }
      return result
    } catch (error) {
      throw mapAppServerError(error)
    }
  }

  private async listNativeThreads(params: Record<string, unknown>) {
    // The rollout scan can stall on long local histories. Use the same indexed
    // list as the desktop, including conversations created with other providers.
    const query = { useStateDbOnly: true, ...params }
    let result: unknown
    try {
      result = await this.callUpstream('thread/list', query)
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== 'CODEX_UPSTREAM_ERROR' || 'useStateDbOnly' in params) throw error
      result = await this.callUpstream('thread/list', params)
    }
    if (!isRecord(result) || !Array.isArray(result.data)) {
      throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread list.')
    }
    return {
      data: result.data.filter(isRecord).filter(isCodexCatalogThread)
        .filter(row => typeof row.archived !== 'boolean' || row.archived === (params.archived === true)),
      nextCursor: typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : null,
      ...(typeof result.backwardsCursor === 'string' && result.backwardsCursor.length > 0
        ? { backwardsCursor: result.backwardsCursor } : {}),
    }
  }

  private async isKnownThread(thread: Record<string, unknown>, authority: CodexWorkspaceAuthority) {
    if (isThreadAllowedByWorkspaceAuthority(thread, authority)) return true
    if (typeof thread.id !== 'string' || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd)) return false
    // A caller-supplied id or a stale desktop assignment alone cannot grant
    // access. Recheck the live, unarchived top-level index for this exact cwd.
    const listed = await this.findKnownThreadInList(thread.id, authority)
    return typeof listed?.cwd === 'string'
      && normalizeCodexPathForCompare(listed.cwd) === normalizeCodexPathForCompare(thread.cwd)
  }

  private readWorkspaceAuthority(): Promise<CodexWorkspaceAuthority> {
    const pending = this.workspaceAuthorityPromise
    if (pending !== undefined) return pending
    const current = this.readWorkspaceAuthorityUncached()
    this.workspaceAuthorityPromise = current
    current.then(
      () => { if (this.workspaceAuthorityPromise === current) this.workspaceAuthorityPromise = undefined },
      () => { if (this.workspaceAuthorityPromise === current) this.workspaceAuthorityPromise = undefined },
    )
    return current
  }

  private async readWorkspaceAuthorityUncached(): Promise<CodexWorkspaceAuthority> {
    const projectNames = new Map<string, string>()
    const roots: string[] = []
    let cursor: string | null | undefined
    try {
      for (let page = 0; page < MAX_CODEX_PAGES; page += 1) {
        const result = sanitizeProjectList(await this.callUpstream('project/list', {
          limit: CODEX_PAGE_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        })) as { data: Array<{ id: string; name: string; roots: Array<{ path: string }> }>; nextCursor?: string | null }
        for (const project of result.data) {
          const projectRoots = project.roots.map(root => root.path).filter(path => isAbsolute(path))
          if (projectRoots.length === 0) continue
          projectNames.set(project.id, project.name.trim())
          roots.push(...projectRoots)
        }
        cursor = typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined
        if (cursor === undefined) break
      }
    } catch (error) {
      if (!isProjectListFallbackError(error)) throw error
    }
    if (roots.length > 0) return { projectNames, roots }

    // When project/list is unavailable, derive write roots from an independent
    // default-provider query, never from a client's filtered sidebar page.
    const threads: Record<string, unknown>[] = []
    cursor = undefined
    for (let page = 0; page < MAX_CODEX_PAGES; page += 1) {
      const result = await this.listNativeThreads({
        limit: CODEX_PAGE_LIMIT,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        archived: false,
        ...(cursor === undefined ? {} : { cursor }),
      })
      threads.push(...result.data)
      cursor = typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined
      if (cursor === undefined) break
    }
    for (const workspace of deriveCodexCwdWorkspaces(threads)) {
      if (isAbsolute(workspace.path)) roots.push(workspace.path)
    }
    return { projectNames, roots }
  }

  private async findKnownThreadInList(
    threadId: string,
    authority: CodexWorkspaceAuthority,
  ): Promise<Record<string, unknown> | undefined> {
    let cursor: string | null | undefined
    for (let page = 0; page < MAX_CODEX_PAGES; page += 1) {
      const result = await this.listNativeThreads({
        modelProviders: [],
        limit: CODEX_PAGE_LIMIT,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        archived: false,
        ...(cursor === undefined ? {} : { cursor }),
      })
      const thread = result.data.find(item => item.id === threadId)
      if (thread !== undefined) {
        return authorizedThreadPage({ data: [thread], nextCursor: null }, authority, false).data[0]
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined
      if (cursor === undefined) break
    }
    return undefined
  }

  private async requireCodexWorkspacePath(path: string): Promise<string> {
    if (!isAbsolute(path)) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    const paths = await this.listCodexWorkspacePaths()
    const lexicalCandidate = resolve(path)
    let candidate: string
    try {
      candidate = await realpath(path)
      if (!(await stat(candidate)).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    for (const root of paths.values()) {
      try {
        if (!containsCodexPath(resolve(root), lexicalCandidate)) continue
        const canonicalRoot = await realpath(root)
        if (containsCodexPath(canonicalRoot, candidate)) return lexicalCandidate
      } catch {
        // A stale project or Thread cwd is not authority for a new Thread.
      }
    }
    throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
  }

  private async requireNewCodexProjectPath(path: string): Promise<string> {
    if (!isAbsolute(path)) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX project directory must be an existing absolute directory.')
    }
    try {
      const canonical = await realpath(resolve(path))
      if (!(await stat(canonical)).isDirectory()) throw new Error('not a directory')
      return canonical
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX project directory must be an existing absolute directory.')
    }
  }

  private async listCodexDirectory(path: string): Promise<CodexDirectoryListing> {
    const target = await this.resolveCodexDirectory(path)
    const rows = await readdir(target.path, { withFileTypes: true }).catch(() => undefined)
    if (rows === undefined) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    const entries: CodexDirectoryEntry[] = []
    for (const row of rows) {
      const child = resolve(target.path, row.name)
      let directory = row.isDirectory()
      if (!directory && row.isSymbolicLink()) {
        directory = await stat(child).then(value => value.isDirectory()).catch(() => false)
      }
      if (!directory) continue
      try {
        const canonicalChild = await realpath(child)
        if (!(await stat(canonicalChild)).isDirectory()) continue
        if (!containsCodexPath(target.canonicalRoot, canonicalChild)) continue
      } catch {
        continue
      }
      entries.push({
        name: row.name,
        path: child,
        hidden: process.platform !== 'win32' && row.name.startsWith('.'),
      })
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }))
    return {
      path: target.path,
      home: target.root,
      crumbs: codexDirectoryCrumbs(target.root, target.path),
      entries: entries.slice(0, CODEX_DIRECTORY_ENTRY_LIMIT),
      truncated: entries.length > CODEX_DIRECTORY_ENTRY_LIMIT,
    }
  }

  private async resolveCodexDirectory(path: string): Promise<{ path: string; root: string; canonicalRoot: string }> {
    if (!isAbsolute(path)) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    const authority = await this.readWorkspaceAuthority()
    const lexicalCandidate = resolve(path)
    let canonicalCandidate: string
    try {
      canonicalCandidate = await realpath(path)
      if (!(await stat(canonicalCandidate)).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    for (const root of authority.roots) {
      try {
        const lexicalRoot = resolve(root)
        if (!containsCodexPath(lexicalRoot, lexicalCandidate)) continue
        const canonicalRoot = await realpath(root)
        if (containsCodexPath(canonicalRoot, canonicalCandidate)) {
          return { path: lexicalCandidate, root: lexicalRoot, canonicalRoot }
        }
      } catch {
        // A stale project or Thread cwd is not authority for directory browsing.
      }
    }
    throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
  }

  private async listCodexWorkspacePaths(): Promise<Map<string, string>> {
    const paths = new Map<string, string>()
    const authority = await this.readWorkspaceAuthority()
    for (const root of authority.roots) paths.set(normalizeCodexPathForCompare(root), root)
    return paths
  }
}

export type CodexDomainFrame = CodexAppFrameData | CodexAppStreamClosedData

/**
 * Prefer Codex bundled with the current ChatGPT desktop app on macOS when the
 * user kept the default command. Explicit binary configuration is never
 * rewritten or supplemented.
 */
export function codexBinaryCandidates(
  configured: string,
  hostPlatform: NodeJS.Platform = process.platform,
  userHome: string = homedir(),
): string[] {
  if (configured !== 'codex') return [configured]

  const bundled = hostPlatform === 'darwin' ? macOSCodexBinaryCandidates(userHome) : []
  const discovered = discoverExecutables('codex', { home: userHome, platform: hostPlatform })
  return [...new Set([...bundled, ...discovered, configured])]
}

function macOSCodexBinaryCandidates(userHome: string): string[] {
  const bundledCandidates = [
    '/Applications/ChatGPT.app',
    join(userHome, 'Applications', 'ChatGPT.app'),
  ].flatMap(chatGptApp => {
    const codexCli = join(chatGptApp, 'Contents', 'Resources', 'codex-cli')
    try {
      const manifest = JSON.parse(readFileSync(join(codexCli, 'codex-package.json'), 'utf8')) as unknown
      if (!isRecord(manifest) || typeof manifest.entrypoint !== 'string' || manifest.entrypoint.length === 0) {
        return []
      }
      const candidate = join(codexCli, manifest.entrypoint)
      if (!existsSync(candidate)) return []
      accessSync(candidate, constants.X_OK)
      return [candidate]
    } catch {
      return []
    }
  })

  return [...new Set([
    ...bundledCandidates,
    '/Applications/ChatGPT.app/Contents/Resources/codex',
    join(userHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex'),
  ])]
}

function parseCallEnvelope(input: unknown): { method: string; params: unknown } {
  if (!isRecord(input) || typeof input.method !== 'string' || !('params' in input)
    || Object.keys(input).some(key => key !== 'method' && key !== 'params')) {
    throw new RpcError('INVALID_MESSAGE', 'The Codex call envelope is invalid.')
  }
  return { method: input.method, params: input.params }
}

function accountCanRun(result: unknown): boolean {
  if (!isRecord(result) || typeof result.requiresOpenaiAuth !== 'boolean') return false
  return result.requiresOpenaiAuth === false || isRecord(result.account)
}

function sanitizeAccount(result: unknown): unknown {
  if (!isRecord(result)) throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned invalid account state.')
  const account = isRecord(result.account) ? result.account : undefined
  return {
    authenticated: account !== undefined || result.requiresOpenaiAuth === false,
    requiresOpenaiAuth: result.requiresOpenaiAuth === true,
    ...(account === undefined ? {} : {
      account: {
        ...(typeof account.type === 'string' ? { type: account.type } : {}),
        ...(typeof account.planType === 'string' ? { planType: account.planType } : {}),
      },
    }),
  }
}

function sanitizeAccountRateLimits(result: unknown): { windows: Array<{ usedPercent: number; windowDurationMins: number; resetsAt?: number }> } {
  if (!isRecord(result) || !isRecord(result.rateLimits)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned invalid rate limits.')
  }
  const { primary, secondary } = result.rateLimits
  return {
    windows: [primary, secondary].flatMap(window => {
      if (!isRecord(window)) return []
      const { usedPercent, windowDurationMins, resetsAt } = window
      if (typeof usedPercent !== 'number' || !Number.isInteger(usedPercent) || usedPercent < 0 || usedPercent > 100
        || typeof windowDurationMins !== 'number' || !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0) return []
      return [{
        usedPercent,
        windowDurationMins,
        ...(typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e12 ? { resetsAt } : {}),
      }]
    }),
  }
}

// Only existing interactive conversations can fall back to the native
// thread index. Never add their cwd to workspace or project authority.
function isInteractiveThread(value: Record<string, unknown>): boolean {
  return (value.source === 'vscode' || value.source === 'cli' || value.source === 'appServer')
    && (value.threadSource == null || value.threadSource === 'user' || value.threadSource === 'agent_created_thread')
    && value.parentThreadId == null && value.ephemeral !== true && value.archived !== true
    && typeof value.cwd === 'string' && isAbsolute(value.cwd)
}

function authorizedThreadPage(
  result: { data: Record<string, unknown>[]; nextCursor: string | null; backwardsCursor?: string },
  authority: CodexWorkspaceAuthority,
  archived: boolean,
) {
  const data = result.data.flatMap(value => {
    if (typeof value.id !== 'string' || !value.id) return []
    if (!isThreadAllowedByWorkspaceAuthority(value, authority) && (archived || !isInteractiveThread(value))) return []
    return [{
      id: value.id,
      ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
      ...(typeof value.projectId === 'string' ? { projectId: value.projectId } : {}),
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.title === 'string' ? { title: value.title } : {}),
      ...(typeof value.preview === 'string' ? { preview: value.preview } : {}),
      ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
      ...(typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
      ...(typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
      archived,
      ...(typeof value.isPinned === 'boolean' ? { isPinned: value.isPinned } : {}),
      ...(isRecord(value.status) ? { status: value.status } : {}),
    }]
  })
  return { ...result, data }
}

function sanitizeProject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return undefined
  const roots = Array.isArray(value.roots)
    ? value.roots.flatMap(root => {
        const path = isRecord(root) && typeof root.path === 'string' && root.path.length > 0 ? root.path : undefined
        return path === undefined || !isAbsolute(path) ? [] : [{ path }]
      })
    : []
  if (roots.length === 0) return undefined
  return {
    id: value.id,
    name: value.name,
    roots,
    ...(typeof value.position === 'number' && Number.isFinite(value.position) ? { position: value.position } : {}),
    ...(typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
  }
}

function sanitizeProjectList(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid project list.')
  }
  const data = result.data.flatMap(value => sanitizeProject(value) ?? [])
  return {
    data,
    ...(typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? { nextCursor: result.nextCursor } : { nextCursor: null }),
  }
}

function sanitizeProjectResponse(result: unknown): unknown {
  const project = isRecord(result) ? sanitizeProject(result.project) : undefined
  if (project === undefined) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid project.')
  }
  return { project }
}

function isThreadAllowedByWorkspaceAuthority(thread: Record<string, unknown>, authority: CodexWorkspaceAuthority): boolean {
  const projectId = typeof thread.projectId === 'string' ? thread.projectId : undefined
  if (projectId !== undefined && authority.projectNames.has(projectId)) return true
  const cwd = typeof thread.cwd === 'string' ? thread.cwd : undefined
  return cwd !== undefined && authority.roots.some(root => containsCodexPath(root, cwd))
}

function containsCodexPath(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeCodexPathForCompare(root)
  const normalizedCandidate = normalizeCodexPathForCompare(candidate)
  return normalizedCandidate === normalizedRoot
    || normalizedCandidate.startsWith(normalizedRoot === '/' ? '/' : normalizedRoot + '/')
}

function codexDirectoryCrumbs(root: string, path: string): CodexDirectoryEntry[] {
  const crumbs: CodexDirectoryEntry[] = [{ name: basename(root) || root, path: root, hidden: false }]
  const remainder = relative(root, path)
  if (remainder === '') return crumbs
  let current = root
  for (const segment of remainder.split(/[\\/]+/u).filter(Boolean)) {
    current = resolve(current, segment)
    crumbs.push({ name: segment, path: current, hidden: false })
  }
  return crumbs
}

function extractThread(result: unknown): Record<string, unknown> | undefined {
  return isRecord(result) && isRecord(result.thread) ? result.thread : undefined
}

/** Keep the empty turns array promised by summary reads, resumes and forks. */
function withoutTurns(result: unknown): unknown {
  const thread = extractThread(result)
  return Array.isArray(thread?.turns) && thread.turns.length > 0
    ? { ...result as Record<string, unknown>, thread: { ...thread, turns: [] } } : result
}

function extractTurnId(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  if (typeof result.turnId === 'string' && result.turnId.length > 0) return result.turnId
  if (isRecord(result.turn) && typeof result.turn.id === 'string' && result.turn.id.length > 0) return result.turn.id
  return undefined
}

function extractThreadId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  if (typeof params.threadId === 'string') return params.threadId
  if (isRecord(params.thread) && typeof params.thread.id === 'string') return params.thread.id
  if (isRecord(params.turn) && typeof params.turn.threadId === 'string') return params.turn.threadId
  return undefined
}

function goalRetainsThread(goal: unknown, threadId: string): boolean {
  if (!isRecord(goal) || goal.threadId !== threadId || typeof goal.status !== 'string') return true
  return !['complete', 'paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status)
}

function isTerminalThreadStatus(params: unknown): boolean {
  if (!isRecord(params) || !isRecord(params.status) || typeof params.status.type !== 'string') return false
  return params.status.type !== 'active'
}

function optionalInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

// Never inherit the policy of a locally created conversation. Each elevated
// request must have both the local opt-in and an explicit client preset.
function codexPermission(params: Record<string, unknown>, allowFullAccess: boolean) {
  const { permissionPreset, ...rest } = params
  return { params: mapCodexImageInputs(rest), fullAccess: allowFullAccess && permissionPreset === 'danger-full-access' }
}

function codexThreadPermissionParams(fullAccess: boolean): Record<string, unknown> {
  if (fullAccess) return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
  return { approvalPolicy: 'on-request', sandbox: 'workspace-write' }
}

function codexTurnPermissionParams(fullAccess: boolean, cwd: string | undefined): Record<string, unknown> {
  if (fullAccess) return { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }
  return {
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: cwd === undefined ? [] : [cwd],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  }
}

function mapCodexImageInputs(params: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(params.input)) return params
  return {
    ...params,
    input: params.input.map(value => {
      if (!isRecord(value) || value.type !== 'image'
        || typeof value.mediaType !== 'string' || typeof value.data !== 'string') return value
      return { type: 'image', url: `data:${value.mediaType};base64,${value.data}` }
    }),
  }
}

function mapAppServerError(error: unknown): Error {
  if (error instanceof RpcError) return error
  if (error instanceof CodexAppServerError) {
    if (error.code === 'CODEX_UPSTREAM_ERROR' && isActiveWriterMessage(error.message)) {
      return new RpcError('CODEX_THREAD_BUSY', 'The selected CodeX thread is already active in another CodeX client.')
    }
    const mapped = new RpcError(error.code, error.message, undefined, error.code === 'CODEX_REQUEST_TIMEOUT')
    if (error.code === 'CODEX_UPSTREAM_ERROR') {
      propagateSessionUpstreamFailure(mapped, error)
    }
    return mapped
  }
  return new RpcError('CODEX_UPSTREAM_ERROR', 'Codex App Server could not complete the request.')
}

function sanitizeCodexThreadReadResult(result: unknown): unknown {
  if (!isRecord(result) || !isRecord(result.thread) || !Array.isArray(result.thread.turns)) {
    return result
  }
  return {
    ...result,
    thread: {
      ...result.thread,
      turns: result.thread.turns.map(rawTurn => sanitizeCodexTurn(rawTurn)),
    },
  }
}

function sanitizeCodexInboundParams(method: string, params: unknown): unknown {
  if (!isRecord(params)) return params
  if (method === 'turn/completed' && isRecord(params.turn)) {
    return {
      ...params,
      turn: sanitizeCodexTurn(params.turn),
    }
  }
  if ((method === 'item/completed' || method === 'item/started') && isRecord(params.item) && params.item.type === 'error') {
    return {
      ...params,
      item: sanitizeCodexErrorItem(params.item),
    }
  }
  return params
}

function sanitizeCodexTurn(rawTurn: unknown): unknown {
  if (!isRecord(rawTurn)) return rawTurn
  const hasError = rawTurn.error !== undefined && rawTurn.error !== null
  const sanitizedError = hasError ? sanitizeCodexTurnError(rawTurn.error) : undefined
  const items = Array.isArray(rawTurn.items)
    ? rawTurn.items.map(item => (isRecord(item) && item.type === 'error' ? sanitizeCodexErrorItem(item) : item))
    : undefined
  if (!hasError && items === undefined) return rawTurn
  return {
    ...rawTurn,
    ...(hasError ? { error: sanitizedError } : {}),
    ...(items !== undefined ? { items } : {}),
  }
}

const CODEX_ERROR_ITEM_EXPLICIT_KEYS = new Set([
  'id',
  'type',
  'status',
  'createdAt',
  'updatedAt',
  'text',
  'message',
  'content',
  'summary',
  'output',
  'aggregatedOutput',
  'error',
])

function sanitizeCodexErrorDisplayText(raw: string): string {
  const safe = redactDiagnosticText(raw)
  return safe.length > 0 ? safe : 'CodeX reported an error.'
}

function sanitizeCodexErrorItem(item: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { type: 'error' }
  if (typeof item.id === 'string') next.id = item.id
  if (typeof item.status === 'string') next.status = item.status
  for (const timeKey of ['createdAt', 'updatedAt'] as const) {
    const value = item[timeKey]
    if (typeof value === 'number' && Number.isFinite(value)) {
      next[timeKey] = value
    } else if (typeof value === 'string') {
      const safeTime = redactDiagnosticText(value)
      if (safeTime.length > 0) next[timeKey] = safeTime
    }
  }
  for (const textKey of ['text', 'message', 'output', 'aggregatedOutput'] as const) {
    const value = item[textKey]
    if (typeof value === 'string') {
      next[textKey] = sanitizeCodexErrorDisplayText(value)
    }
  }
  if (typeof item.content === 'string') {
    next.content = sanitizeCodexErrorDisplayText(item.content)
  } else if (Array.isArray(item.content)) {
    next.content = item.content.flatMap<string | Record<string, unknown>>(part => {
      if (typeof part === 'string') {
        return [sanitizeCodexErrorDisplayText(part)]
      }
      if (!isRecord(part)) return []
      const sanitizedPart: Record<string, unknown> = {}
      if (typeof part.type === 'string') sanitizedPart.type = part.type
      for (const partKey of ['text', 'content', 'message'] as const) {
        if (typeof part[partKey] === 'string') {
          sanitizedPart[partKey] = sanitizeCodexErrorDisplayText(part[partKey])
        }
      }
      return Object.keys(sanitizedPart).length > 0 ? [sanitizedPart] : []
    })
  }
  if (Array.isArray(item.summary)) {
    next.summary = item.summary
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => redactDiagnosticText(entry))
      .filter(entry => entry.length > 0)
  }
  if (item.error !== undefined && item.error !== null) {
    next.error = sanitizeCodexTurnError(item.error)
  }
  const extra: Record<string, unknown> = {}
  let hasExtra = false
  for (const key of Object.keys(item)) {
    if (CODEX_ERROR_ITEM_EXPLICIT_KEYS.has(key)) continue
    Object.defineProperty(extra, key, {
      value: item[key],
      enumerable: true,
      writable: true,
      configurable: true,
    })
    hasExtra = true
  }
  if (hasExtra) {
    const projectedExtra = projectSessionUpstreamFailure(extra)
    if (projectedExtra !== undefined) {
      for (const key of Object.keys(projectedExtra)) {
        if (Object.prototype.hasOwnProperty.call(next, key)) continue
        Object.defineProperty(next, key, {
          value: projectedExtra[key],
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }
  }
  return next
}

function errorCode(error: unknown): string {
  if (error instanceof RpcError || error instanceof CodexAppServerError) return error.code
  return 'CODEX_START_FAILED'
}

function isProjectListFallbackError(error: unknown): boolean {
  return error instanceof RpcError
    && ['METHOD_NOT_ALLOWED', 'METHOD_NOT_FOUND', 'CODEX_UPSTREAM_ERROR'].includes(error.code)
}

function canTryNextBinary(error: unknown): boolean {
  return !(error instanceof RpcError) || !['CODEX_AUTH_REQUIRED', 'CODEX_CLOSED'].includes(error.code)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writerThreadStatus(value: unknown): CodexThreadWriterStatus['threadStatus'] {
  const status = isRecord(value) ? value.type : value
  return status === 'idle' || status === 'active' || status === 'notLoaded' || status === 'systemError'
    ? status
    : 'unknown'
}

function sanitizeNativeWriterStatus(value: unknown): CodexNativeWriterStatus {
  if (!isRecord(value)) return { state: 'unavailable', processes: [] }
  if (value.state === 'not_detected' || value.state === 'unsupported' || value.state === 'unavailable') {
    return { state: value.state, processes: [] }
  }
  if (value.state !== 'detected' || !Array.isArray(value.processes)) {
    return { state: 'unavailable', processes: [] }
  }
  const processes: CodexNativeWriterStatus['processes'] = []
  const seen = new Set<number>()
  for (const process of value.processes.slice(0, 8)) {
    if (!isRecord(process)) continue
    const parsed = codexThreadWriterProcessSchema.safeParse({
      pid: process.pid,
      name: process.name,
      parentName: process.parentName,
      belongsToHost: process.belongsToHost,
    })
    if (!parsed.success || seen.has(parsed.data.pid)) continue
    seen.add(parsed.data.pid)
    processes.push(parsed.data)
  }
  return processes.length === 0 ? { state: 'unavailable', processes: [] } : { state: 'detected', processes }
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function maskId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`
}

function isActiveWriterMessage(message: string): boolean {
  return message.toLowerCase().includes('active writer')
}

function extractFrameTurnId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  if (typeof params.turnId === 'string' && params.turnId.length > 0) return params.turnId
  if (isRecord(params.turn) && typeof params.turn.id === 'string' && params.turn.id.length > 0) return params.turn.id
  return undefined
}

function extractFrameItemId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined
  if (typeof params.itemId === 'string' && params.itemId.length > 0) return params.itemId
  if (isRecord(params.item) && typeof params.item.id === 'string' && params.item.id.length > 0) return params.item.id
  return undefined
}

function isResponseTooLargeError(error: unknown): boolean {
  return isRecord(error) && error.code === 'RESPONSE_TOO_LARGE'
}

function isRetryableCodexStartError(error: unknown): boolean {
  return !['CODEX_BINARY_UNAVAILABLE', 'CODEX_AUTH_REQUIRED', 'CODEX_CLOSED'].includes(errorCode(error))
}

function codexDetachedBudgetKey(handle: string): string {
  return `codex:${handle}`
}
