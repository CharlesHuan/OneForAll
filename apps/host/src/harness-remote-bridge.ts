import { anySignal } from './abort-signal.js'
import { randomUUID } from 'node:crypto'
import type {
  HarnessApiTransferChunkParams,
  HarnessApiTransferCommitResult,
  HarnessApiTransferOpenParams,
  HarnessApiTransferReadParams,
  HarnessApiTransferReadResult,
  HarnessRemoteCallParams,
  HarnessRemoteFrameData,
  HarnessRemoteStreamClosedData,
  HarnessRemoteStreamOpenParams,
} from '@dsh-remote/protocol'
import {
  createEvent,
  encodeMessage,
  HARNESS_API_TRANSFER_CHUNK_BYTES,
  MAX_ACTIVE_TRANSFERS_PER_DIRECTION,
  MAX_ALPHA_STREAMS_PER_CONNECTION,
  MAX_HARNESS_API_TRANSFER_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
  TRANSFER_IDLE_MS,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import { harnessSessionIds, listHarnessSessions, nativeHarnessHome, readHarnessWorkspaces, sessionPattern } from './harness-catalog.js'
import { readHarnessHistory } from './harness-history.js'
import { TerminalPolicy, TERMINAL_CALLS, TERMINAL_STREAMS } from './terminal-policy.js'
import { createHostChildDirectory, listRemoteDirectory, ensureHostWorkspaceDirectory } from './remote-directory-browser.js'
import { RpcError } from './safe-error.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'
import type { CodexWorkspaceBridge } from './codex-workspace-bridge.js'
import { createTransferSchemas, PeerTransferStore } from './virtual-peer-transfer.js'

type PublishRemoteFrame = (
  event: 'harness.remote.frame' | 'harness.remote.stream.closed',
  data: HarnessRemoteFrameData | HarnessRemoteStreamClosedData,
) => Promise<void>

interface ActiveRemoteStream {
  controller: AbortController
}

const endpointSchema = z.string().min(1).max(128).regex(/^(?:\$events(?:\/result)?|[A-Za-z0-9_$.-]+\/[A-Za-z0-9_$.-]+)$/)
const callSchema = z.object({ endpoint: endpointSchema, payload: z.unknown() }).strict()
const emptyArgs = z.object({ args: z.object({}).strict() }).strict()
const listArgs = z.object({ args: z.object({ _request: z.object({}).strict() }).strict() }).strict()
const historyArgs = z.object({ args: z.object({ request: z.object({
  address: z.object({ kind: z.literal('session'), sessionId: z.string().regex(sessionPattern) }).strict(),
  maxMessages: z.number().int().positive().max(1000).optional(),
  assistantStream: z.boolean().optional(),
  beforeSeq: z.number().int().nonnegative().optional(),
  throughSeq: z.number().int().nonnegative().optional(),
}).strict() }).strict() }).strict()
const streamOpenSchema = z.object({
  streamId: z.string().min(1).max(128),
  endpoint: endpointSchema,
  payload: z.unknown(),
  transferFrames: z.boolean().optional(),
}).strict()
const streamCloseSchema = z.object({ streamId: z.string().min(1).max(128) }).strict()
const {
  open: transferOpenSchema,
  chunk: transferChunkSchema,
  id: transferIdSchema,
  read: transferReadSchema,
} = createTransferSchemas(MAX_HARNESS_API_TRANSFER_BYTES)
const directoryListSchema = z.object({
  path: z.string().min(1).max(4096).optional(),
}).strict()

function requestArgs(payload: unknown) {
  const root = z.record(z.string(), z.unknown()).parse(payload)
  const args = z.record(z.string(), z.unknown()).parse(root.args ?? root)
  return z.record(z.string(), z.unknown()).parse(args.request ?? args._request ?? args)
}

/** Compatibility wire methods for mobile workspace tools. No local plugin dispatcher. */
export class HarnessRemoteBridge {
  compactHistoryEnabled = false
  private readonly lifetime = new AbortController()
  private readonly streams = new Map<string, ActiveRemoteStream>()
  readonly transfers = new PeerTransferStore({
    label: 'Harness Remote',
    chunkBytes: HARNESS_API_TRANSFER_CHUNK_BYTES,
    maxBytes: MAX_HARNESS_API_TRANSFER_BYTES,
    maxActiveTransfers: MAX_ACTIVE_TRANSFERS_PER_DIRECTION,
    idleMs: TRANSFER_IDLE_MS,
    deleteOnFinalRead: false,
  })

  constructor(
    private readonly publish: PublishRemoteFrame,
    private readonly terminal: TerminalPolicy,
    private readonly codexWorkspace: CodexWorkspaceBridge,
    private readonly dshHome = nativeHarnessHome(),
  ) {}

  private async history(payload: unknown) {
    const { address, ...request } = historyArgs.parse(payload).args.request
    if (!(await harnessSessionIds(this.dshHome)).has(address.sessionId)) {
      throw new RpcError('WORKSPACE_UNAVAILABLE', 'Unknown Harness session.')
    }
    return readHarnessHistory(this.dshHome, address.sessionId, request)
  }

  async call(input: unknown): Promise<TypertRpcResult> {
    const { endpoint, payload } = callSchema.parse(input) as HarnessRemoteCallParams
    // Native Harness data is read-only. Codex and ACP expose separate catalogs.
    if (endpoint === 'session/list') {
      listArgs.parse(payload)
      return { ok: true, value: { items: await listHarnessSessions(this.dshHome) } }
    }
    if (endpoint === 'session/page') return { ok: true, value: await this.history(payload) }
    if (endpoint === 'session/canOpenWorkspacePath') {
      emptyArgs.parse(payload)
      return { ok: true, value: false }
    }
    const signal = anySignal([this.lifetime.signal, AbortSignal.timeout(60_000)])
    if (endpoint === 'directoryPicker/list') return this.directoryList(payload, signal)
    if (endpoint === 'directoryPicker/createDirectory') {
      const { path, name } = requestArgs(payload)
      return { ok: true, value: await createHostChildDirectory(path, name) }
    }
    if (endpoint === 'workspace/create') {
      const { path } = requestArgs(payload)
      await ensureHostWorkspaceDirectory(typeof path === 'string' ? path : undefined)
      return { ok: true, value: { path } }
    }
    const reservation = TERMINAL_CALLS.has(endpoint) ? this.terminal.check(endpoint, payload) : undefined
    if (!reservation && !/^workspaceFiles\/(list|stat|read|readBytes|readAll|readRelated)$/.test(endpoint)) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'Unsupported workspace method.')
    }
    try {
      const result = await this.codexWorkspace.call(endpoint, payload, signal)
      if (!result) throw new RpcError('WORKSPACE_UNAVAILABLE', 'Unknown workspace.')
      return reservation ? this.terminal.result(endpoint, payload, result, reservation) : result
    } catch (error) {
      if (reservation) this.terminal.result(endpoint, payload, { ok: false, error: { code: 'FAILED', message: '', details: {} } }, reservation)
      throw error
    }
  }

  private async directoryList(payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    const args = requestArgs(payload)
    const params = directoryListSchema.parse(args)
    return { ok: true, value: { ...await listRemoteDirectory(params.path, signal), canCreateDirectory: true } }
  }

  openTransfer(input: unknown): { opened: true; transferId: string } {
    return this.transfers.open(transferOpenSchema.parse(input) as HarnessApiTransferOpenParams)
  }

  appendTransfer(input: unknown): { accepted: true; transferId: string; index: number } {
    return this.transfers.append(transferChunkSchema.parse(input) as HarnessApiTransferChunkParams)
  }

  async commitTransfer(input: unknown): Promise<HarnessApiTransferCommitResult> {
    const params = transferIdSchema.parse(input)
    const request = this.transfers.takeIncomingRequest(params.transferId, raw => callSchema.parse(raw))
    const response = await this.call(request)
    return this.transfers.encodeResponse(params.transferId, response)
  }

  readTransfer(input: unknown): HarnessApiTransferReadResult {
    return this.transfers.read(transferReadSchema.parse(input) as HarnessApiTransferReadParams)
  }

  closeTransfer(input: unknown): { closed: boolean; transferId: string } {
    const params = transferIdSchema.parse(input)
    return { closed: this.transfers.close(params.transferId), transferId: params.transferId }
  }

  async openStream(input: unknown): Promise<{ opened: true; streamId: string }> {
    const params = streamOpenSchema.parse(input) as HarnessRemoteStreamOpenParams
    this.lifetime.signal.throwIfAborted()
    const subscription = params.endpoint === '$events' || params.endpoint === 'session/control'
    if (subscription) emptyArgs.parse(params.payload)
    else if (params.endpoint === 'workspace/follow') emptyArgs.parse(params.payload)
    else if (params.endpoint === 'session/follow') historyArgs.parse(params.payload)
    else if (!TERMINAL_STREAMS.has(params.endpoint) && params.endpoint !== 'workspaceFiles/changes') {
      throw new RpcError('METHOD_NOT_ALLOWED', 'Unsupported workspace stream.')
    }
    if (TERMINAL_STREAMS.has(params.endpoint)) this.terminal.check(params.endpoint, params.payload)
    if (this.streams.has(params.streamId)) throw new RpcError('REQUEST_CONFLICT', 'The Harness Remote stream is already open.')
    if (this.streams.size >= MAX_ALPHA_STREAMS_PER_CONNECTION) {
      throw new RpcError('RATE_LIMITED', 'Too many Harness Remote streams are open.', undefined, true)
    }
    const controller = new AbortController()
    this.streams.set(params.streamId, { controller })
    let source: AsyncIterable<unknown>
    try {
      // Mobile treats EOF on either startup subscription as a lost connection.
      // Track idle subscriptions like other streams until closed by the client or peer.
      if (subscription) return { opened: true, streamId: params.streamId }
      if (params.endpoint === 'workspace/follow' || params.endpoint === 'session/follow') {
        const value = params.endpoint === 'workspace/follow'
          ? { type: 'baseline', value: await readHarnessWorkspaces(this.dshHome) }
          : { type: 'snapshot', ...await this.history(params.payload) }
        controller.signal.throwIfAborted()
        const frame: HarnessRemoteFrameData = { streamId: params.streamId, hasValue: true, value }
        if (encodeMessage(createEvent('harness.remote.frame', frame)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
          if (!params.transferFrames) throw new RpcError('RESPONSE_TOO_LARGE', 'Snapshot exceeds frame size.')
          // The peer can only consume a chunked snapshot after open resolves.
          void this.transferStreamFrame(frame, controller.signal).catch(async () => {
            if (this.streams.get(params.streamId)?.controller !== controller) return
            this.closeStream({ streamId: params.streamId })
            await this.publish('harness.remote.stream.closed', { streamId: params.streamId, reason: 'failed' }).catch(() => {})
          })
        } else await this.publish('harness.remote.frame', frame)
        controller.signal.throwIfAborted()
        return { opened: true, streamId: params.streamId }
      }
      const virtualSource = await this.codexWorkspace.open(params.endpoint, params.payload, controller.signal)
      if (!virtualSource) throw new RpcError('WORKSPACE_UNAVAILABLE', 'Unknown workspace.')
      source = virtualSource
      controller.signal.throwIfAborted()
    } catch (error) {
      if (this.streams.get(params.streamId)?.controller === controller) this.streams.delete(params.streamId)
      controller.abort()
      throw error
    }
    if (params.endpoint === 'terminal/watch') source = this.terminal.watch(params.payload, source)
    void this.pump(params.streamId, source, controller.signal, params.transferFrames)
    return { opened: true, streamId: params.streamId }
  }

  closeStream(input: unknown): { closed: boolean; streamId: string } {
    const params = streamCloseSchema.parse(input)
    const active = this.streams.get(params.streamId)
    if (active !== undefined) {
      this.streams.delete(params.streamId)
      active.controller.abort('client-closed')
    }
    return { closed: active !== undefined, streamId: params.streamId }
  }

  async closeAll(reason: HarnessRemoteStreamClosedData['reason'] = 'peer-disconnected'): Promise<void> {
    if (!this.lifetime.signal.aborted) this.lifetime.abort(reason)
    const streams = [...this.streams.entries()]
    this.streams.clear()
    this.transfers.clear()
    for (const [, stream] of streams) stream.controller.abort(reason)
    await this.codexWorkspace.closeAll()
  }

  private async pump(streamId: string, source: AsyncIterable<unknown>, signal: AbortSignal, transferFrames?: boolean) {
    let reason: HarnessRemoteStreamClosedData['reason'] = 'completed'
    try {
      for await (const value of source) {
        if (signal.aborted) break
        const frame: HarnessRemoteFrameData = { streamId, hasValue: true, value }
        if (encodeMessage(createEvent('harness.remote.frame', frame)).byteLength > MAX_SECURE_MESSAGE_BYTES) {
          if (!transferFrames) throw new Error('Oversized Harness Remote frame')
          await this.transferStreamFrame(frame, signal)
        } else {
          await this.publish('harness.remote.frame', frame)
        }
      }
      if (signal.aborted) reason = 'cancelled'
    } catch (error) {
      reason = signal.aborted ? 'cancelled' : 'failed'
    } finally {
      if (this.streams.get(streamId)?.controller.signal === signal) this.streams.delete(streamId)
      await this.publish('harness.remote.stream.closed', { streamId, reason }).catch(() => undefined)
    }
  }

  /** Keep the source paused until the Client reads and releases this exact item. */
  private async transferStreamFrame(frame: HarnessRemoteFrameData, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.transfers.prune()
    const bytes = new TextEncoder().encode(JSON.stringify(frame))
    if (bytes.byteLength > MAX_HARNESS_API_TRANSFER_BYTES) throw new Error('Harness Remote stream item exceeds the bounded transfer limit')
    if (!this.transfers.hasActiveCapacity()) throw new Error('Too many Harness Remote response transfers are active')
    const transferId = randomUUID()
    const totalChunks = Math.ceil(bytes.byteLength / HARNESS_API_TRANSFER_CHUNK_BYTES)
    let finish!: (error?: Error) => void
    const completed = new Promise<void>((resolve, reject) => { finish = error => error === undefined ? resolve() : reject(error) })
    // Attach a rejection handler before publishing; cancellation may race the write.
    void completed.catch(() => undefined)
    const transfer = this.transfers.registerOutgoing(transferId, bytes, totalChunks, finish)
    const onAbort = () => finish(new Error('Harness Remote stream transfer cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setInterval(() => {
      if (Date.now() - transfer.touchedAt >= TRANSFER_IDLE_MS) finish(new Error('Harness Remote stream transfer timed out'))
    }, 1000)
    timer.unref()
    try {
      await this.publish('harness.remote.frame', {
        streamId: frame.streamId, hasValue: true,
        transfer: { kind: 'chunked', transferId, totalBytes: bytes.byteLength, totalChunks },
      })
      await completed
    } finally {
      clearInterval(timer)
      signal.removeEventListener('abort', onAbort)
      this.transfers.outgoing.delete(transferId)
    }
  }

}
