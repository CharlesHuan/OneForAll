import { compactHistory } from '../compact-history.js'
import { previewCall } from './history-preview.js'
import type {
  CodexAppFrameData,
  CodexAppStreamClosedData,
  CodexAppTransferChunkParams,
  CodexAppTransferCommitResult,
  CodexAppTransferOpenParams,
  CodexAppTransferReadParams,
  CodexAppTransferReadResult,
} from '@dsh-remote/protocol'
import {
  CODEX_APP_TRANSFER_CHUNK_BYTES,
  CODEX_TIMELINE_METHOD,
  createEvent,
  encodeMessage,
  MAX_ACTIVE_TRANSFERS_PER_DIRECTION,
  MAX_ALPHA_STREAMS_PER_CONNECTION,
  MAX_CODEX_APP_TRANSFER_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import type { PeerConnectionContext } from '../connection-controller.js'
import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import { MAX_BUFFERED_CODEX_FRAMES, type CodexRemoteDomain } from './domain.js'
import { codexTimelineCursorSchema } from './method-policy.js'
import { createTransferSchemas, PeerTransferStore } from '../virtual-peer-transfer.js'
import { needsInteractions } from './interactions.js'
import { isTimelineCompanion, type CodexFrame, type CodexTimelineFollower } from './timeline-follower.js'

export type PublishCodexFrame = (
  event: 'codex.app.frame' | 'codex.app.stream.closed',
  data: CodexAppFrameData | CodexAppStreamClosedData,
) => Promise<void>

interface OpenStream {
  threadId: string
  /** With a timeline the phone gets ordered updates in place of the turn and item notifications. */
  timeline: boolean
  /** The phone can show everything that CodeX asks. Its questions are part of the timeline. */
  interactions: boolean
  follower?: CodexTimelineFollower
}

interface OpeningStream extends OpenStream {
  queue: CodexFrame[]
  truncated: boolean
}

const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(256),
  timeline: z.union([z.object({}).strict(), codexTimelineCursorSchema]).optional(),
  interactions: z.literal(true).optional(),
}).strict()
const streamCloseSchema = z.object({ streamId: z.string().min(1).max(128) }).strict()
const {
  open: transferOpenSchema,
  chunk: transferChunkSchema,
  id: transferIdSchema,
  read: transferReadSchema,
} = createTransferSchemas(MAX_CODEX_APP_TRANSFER_BYTES, Math.ceil(CODEX_APP_TRANSFER_CHUNK_BYTES / 3) * 4)

const COMPACTED_METHODS = ['dsh/sessionHistory', CODEX_TIMELINE_METHOD]
const MAX_ACTIVE_STREAMS = MAX_ALPHA_STREAMS_PER_CONNECTION
/** So long a phone waits for an answer. Up to 0.6.9-clean.14 it does not close a stream that opens later. */
const PHONE_WAITS_MS = 35_000
const MAX_ACTIVE_TRANSFERS = MAX_ACTIVE_TRANSFERS_PER_DIRECTION

/** Per-authenticated-connection state for the Codex Remote domain. */
export class CodexPeerBridge {
  receipts?: import('../prompt-receipts.js').PeerPromptReceipts
  compactHistoryEnabled = false
  private readonly streams = new Map<string, OpenStream>()
  private readonly openingStreams = new Map<string, OpeningStream>()
  private readonly pendingOpens = new Map<string, { threadId: string; cancelled: boolean }>()
  readonly transfers = new PeerTransferStore({
    label: 'Codex',
    chunkBytes: CODEX_APP_TRANSFER_CHUNK_BYTES,
    maxBytes: MAX_CODEX_APP_TRANSFER_BYTES,
    maxActiveTransfers: MAX_ACTIVE_TRANSFERS,
  })
  /** Transferred requests that Codex is answering. */
  private readonly answering = new Set<string>()
  private closed = false

  constructor(
    private readonly domain: CodexRemoteDomain,
    private readonly context: PeerConnectionContext,
    private readonly publish: PublishCodexFrame,
    private readonly logger?: SafeLogger,
  ) {}

  async call(input: unknown): Promise<unknown> {
    return this.callDomain(input, true)
  }

  private async callDomain(input: unknown, logFailure: boolean): Promise<unknown> {
    this.requireOpen()
    try {
      const { clientPromptId } = isRecord(input) && isRecord(input.params) ? input.params : {}
      const call = (value: unknown) => this.domain.call(this.context.connectionId, value, typeof clientPromptId === 'string' ? clientPromptId : undefined)
      const result = await previewCall(this, input, value => this.receipts ? this.receipts.invoke('codex', value, call) : call(value))
      return this.compactHistoryEnabled && COMPACTED_METHODS.includes(safeMethod(input)) ? compactHistory(result) : result
    } catch (error) {
      if (logFailure) {
        this.logger?.warn('Codex call failed', {
          method: safeMethod(input),
          code: safeErrorCode(error),
        })
      }
      throw error
    }
  }

  respond(input: unknown): Promise<{ resolved: true }> {
    this.requireOpen()
    return this.domain.respond(this.context.connectionId, input)
  }

  async openStream(input: unknown): Promise<{ opened: true; streamId: string; threadId: string; replayTruncated?: true; timeline?: true }> {
    this.requireOpen()
    const params = streamOpenSchema.parse(input)
    if (this.streams.has(params.streamId) || this.openingStreams.has(params.streamId) || this.pendingOpens.has(params.streamId)) {
      throw new RpcError('REQUEST_CONFLICT', 'The Codex stream id is already active.')
    }
    if (this.streams.size + this.openingStreams.size + this.pendingOpens.size >= MAX_ACTIVE_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'Too many Codex streams are active for this connection.', undefined, true)
    }
    const pending = { threadId: params.threadId, cancelled: false }
    this.pendingOpens.set(params.streamId, pending)
    const askedAt = Date.now()
    let replayTruncated = false
    try {
      await this.domain.useThread(params.threadId, async () => {
        await this.domain.call(this.context.connectionId, {
          method: 'thread/read',
          params: { threadId: params.threadId, includeTurns: false },
        })
        this.requireOpen()
        if (pending.cancelled || this.pendingOpens.get(params.streamId) !== pending) {
          throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex stream was closed while opening.')
        }
        this.pendingOpens.delete(params.streamId)
        if (this.streams.has(params.streamId) || this.openingStreams.has(params.streamId)) {
          throw new RpcError('REQUEST_CONFLICT', 'The Codex stream id is already active.')
        }
        if (this.streams.size + this.openingStreams.size + this.pendingOpens.size >= MAX_ACTIVE_STREAMS) {
          throw new RpcError('RATE_LIMITED', 'Too many Codex streams are active for this connection.', undefined, true)
        }
        const opening: OpeningStream = {
          threadId: params.threadId,
          timeline: params.timeline !== undefined,
          interactions: params.interactions === true && params.timeline !== undefined,
          queue: [],
          truncated: false,
        }
        this.openingStreams.set(params.streamId, opening)
        /** Nobody takes what is sent to a stream that was closed meanwhile, or that opens too late. */
        const requireWanted = () => {
          this.requireOpen()
          if (this.openingStreams.get(params.streamId) !== opening || Date.now() - askedAt >= PHONE_WAITS_MS) {
            throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex stream was closed while opening.')
          }
        }
        try {
          if (params.timeline !== undefined) {
            opening.follower = await this.domain.followTimeline(this.context.connectionId, params.threadId,
              codexTimelineCursorSchema.safeParse(params.timeline).data, {
                publish: async frame => {
                  if (!this.streams.has(params.streamId)) requireWanted()
                  await this.publishFrame(params.streamId, frame)
                },
                compact: () => this.compactHistoryEnabled,
              })
          }
          const replay = typeof this.domain.replayBufferedFrames === 'function'
            ? await this.domain.replayBufferedFrames(this.context.connectionId, params.streamId, params.threadId)
            : { replayed: 0, truncated: false }
          replayTruncated = replay.truncated
          let approvalsDelivered = false
          while (!approvalsDelivered || opening.queue.length > 0) {
            requireWanted()
            if (opening.truncated) {
              replayTruncated = true
              opening.truncated = false
            }
            const frame = opening.queue.shift()
            if (frame === undefined) {
              // Approvals that arrive or are settled during the delivery are queued and follow it.
              approvalsDelivered = true
              if (typeof this.domain.deliverPendingApprovals === 'function') {
                await this.domain.deliverPendingApprovals(this.context.connectionId, params.streamId, params.threadId)
              }
              continue
            }
            try {
              await this.publishReplayFrame(params.streamId, frame)
            } catch (error) {
              if (isResponseTooLargeError(error)) {
                this.logger?.warn('Skipped oversized staged Codex frame during stream open', {
                  streamId: params.streamId,
                  method: frame.method,
                })
                continue
              }
              opening.queue.unshift(frame)
              throw error
            }
          }
          requireWanted()
          if (opening.truncated) replayTruncated = true
          this.openingStreams.delete(params.streamId)
          const { queue: _queue, truncated: _truncated, ...stream } = opening
          this.streams.set(params.streamId, stream)
        } catch (error) {
          opening.follower?.close()
          if (this.openingStreams.get(params.streamId) === opening) {
            this.openingStreams.delete(params.streamId)
          }
          if (opening.queue.length > 0 && typeof this.domain.rebufferOpeningFrames === 'function') {
            this.domain.rebufferOpeningFrames(params.threadId, opening.queue, replayTruncated || opening.truncated)
          }
          throw error
        }
      })
    } finally {
      if (this.pendingOpens.get(params.streamId) === pending) {
        this.pendingOpens.delete(params.streamId)
      }
    }
    return {
      opened: true,
      streamId: params.streamId,
      threadId: params.threadId,
      ...(params.timeline !== undefined ? { timeline: true as const } : replayTruncated ? { replayTruncated: true as const } : {}),
    }
  }

  async closeStream(input: unknown): Promise<{ closed: true; streamId: string }> {
    const params = streamCloseSchema.parse(input)
    const pending = this.pendingOpens.get(params.streamId)
    if (pending !== undefined) {
      pending.cancelled = true
      this.pendingOpens.delete(params.streamId)
    }
    const stream = this.streams.get(params.streamId) ?? this.openingStreams.get(params.streamId)
    stream?.follower?.close()
    this.streams.delete(params.streamId)
    this.openingStreams.delete(params.streamId)
    if (stream !== undefined) await this.domain.releaseThread(stream.threadId)
    return { closed: true, streamId: params.streamId }
  }

  openTransfer(input: unknown): { opened: true; transferId: string } {
    this.requireOpen()
    return this.transfers.open(transferOpenSchema.parse(input) as CodexAppTransferOpenParams)
  }

  appendTransfer(input: unknown): { accepted: true; transferId: string; index: number } {
    this.requireOpen()
    return this.transfers.append(transferChunkSchema.parse(input) as CodexAppTransferChunkParams)
  }

  async commitTransfer(input: unknown): Promise<CodexAppTransferCommitResult> {
    this.requireOpen()
    const params = transferIdSchema.parse(input)
    const request = this.transfers.takeIncomingRequest(params.transferId, value => value)
    let response: unknown
    let wanted: boolean
    this.answering.add(params.transferId)
    try {
      response = await this.callDomain(request, false)
    } catch (error) {
      this.logger?.warn('Codex transfer call failed', {
        method: safeMethod(request),
        code: safeErrorCode(error),
      })
      throw error
    } finally {
      wanted = this.answering.delete(params.transferId)
    }
    this.requireOpen()
    // Nobody would fetch the answer to a request that was closed meanwhile, and it would keep one of the few places.
    if (!wanted) throw new RpcError('TRANSFER_NOT_FOUND', 'The Codex transfer was closed.')
    return this.transfers.encodeResponse(params.transferId, response)
  }

  readTransfer(input: unknown): CodexAppTransferReadResult {
    this.requireOpen()
    return this.transfers.read(transferReadSchema.parse(input) as CodexAppTransferReadParams)
  }

  closeTransfer(input: unknown): { closed: boolean; transferId: string } {
    const params = transferIdSchema.parse(input)
    return { closed: this.answering.delete(params.transferId) || this.transfers.close(params.transferId), transferId: params.transferId }
  }

  hasThreadSubscription(threadId: string): boolean {
    return [...this.streams.values(), ...this.openingStreams.values()].some(stream => stream.threadId === threadId)
  }

  showsInteractions(threadId: string): boolean {
    return [...this.streams.values(), ...this.openingStreams.values()].some(stream => stream.threadId === threadId && stream.interactions)
  }

  removeThreadSubscriptions(threadId: string): void {
    for (const streams of [this.streams, this.openingStreams]) {
      for (const [streamId, stream] of streams) {
        if (stream.threadId !== threadId) continue
        stream.follower?.close()
        streams.delete(streamId)
      }
    }
    for (const [streamId, pending] of this.pendingOpens) {
      if (pending.threadId !== threadId) continue
      pending.cancelled = true
      this.pendingOpens.delete(streamId)
    }
  }

  async publishReplayFrame(streamId: string, frame: CodexFrame): Promise<void> {
    const opening = this.openingStreams.get(streamId)
    if (opening?.timeline && !isTimelineCompanion(frame.method) || !opening?.interactions && needsInteractions(frame)) return
    await (opening?.follower?.forward(frame) ?? this.publishFrame(streamId, frame))
  }

  private async publishFrame(streamId: string, frame: CodexFrame): Promise<void> {
    this.requireOpen()
    const data: CodexAppFrameData = { streamId, frame }
    if (encodeMessage(createEvent('codex.app.frame', data)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
      this.logger?.warn('Skipped oversized buffered Codex frame during replay', { streamId, method: frame.method })
      return
    }
    await this.publish('codex.app.frame', data)
  }

  async publishInbound(threadId: string, frame: CodexFrame): Promise<void> {
    if (this.closed) return
    const receives = (stream: OpenStream) => stream.threadId === threadId && (!stream.timeline || isTimelineCompanion(frame.method))
      && (stream.interactions || !needsInteractions(frame))
    for (const [streamId, opening] of this.openingStreams) {
      if (!receives(opening)) continue
      if (encodeMessage(createEvent('codex.app.frame', { streamId, frame })).byteLength > MAX_SECURE_MESSAGE_BYTES) {
        this.logger?.warn('Skipped oversized live Codex frame while stream is opening', { streamId, method: frame.method })
        continue
      }
      opening.queue.push(frame)
      while (opening.queue.length > MAX_BUFFERED_CODEX_FRAMES) {
        opening.queue.shift()
        opening.truncated = true
      }
    }
    for (const [streamId, { follower }] of [...this.streams].filter(([, stream]) => receives(stream))) {
      const data: CodexAppFrameData = { streamId, frame }
      if (encodeMessage(createEvent('codex.app.frame', data)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
        // One notification that cannot be delivered must not end the chat.
        this.logger?.warn('Skipped oversized Codex frame', { streamId, method: frame.method })
        continue
      }
      await (follower?.forward(frame) ?? this.publish('codex.app.frame', data))
    }
  }

  private clearStreamState(): string[] {
    const streamIds = [...new Set([...this.streams.keys(), ...this.openingStreams.keys()])]
    for (const stream of [...this.streams.values(), ...this.openingStreams.values()]) stream.follower?.close()
    for (const pending of this.pendingOpens.values()) pending.cancelled = true
    this.pendingOpens.clear()
    this.streams.clear()
    this.openingStreams.clear()
    this.transfers.clear()
    return streamIds
  }

  async failStreams(reason: CodexAppStreamClosedData['reason'] = 'failed'): Promise<void> {
    if (this.closed) return
    const streamIds = this.clearStreamState()
    await Promise.all(streamIds.map(streamId => this.publish('codex.app.stream.closed', {
      streamId,
      reason,
    }).catch(() => undefined)))
  }

  async closeAll(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const streamIds = this.clearStreamState()
    const detach = this.domain.detachPeer(this.context.connectionId)
    await Promise.all([detach, ...streamIds.map(streamId => this.publish('codex.app.stream.closed', {
      streamId,
      reason: 'peer-disconnected',
    }).catch(() => undefined))])
  }

  private requireOpen(): void {
    if (this.closed) throw new RpcError('CODEX_CONNECTION_CLOSED', 'The Codex connection is closed.')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return 'UNKNOWN'
}

function isResponseTooLargeError(error: unknown): boolean {
  return isRecord(error) && error.code === 'RESPONSE_TOO_LARGE'
}

function safeMethod(input: unknown): string {
  return isRecord(input) && typeof input.method === 'string' ? input.method : 'invalid'
}
