import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { SerialSend } from '@dsh-remote/webrtc'
import { z } from 'zod'
import { writePrivateFile } from './private-file.js'
import { RpcError } from './safe-error.js'
import { readPrivateJson } from './server-credentials.js'

const requestId = z.string().regex(/^[a-zA-Z0-9_-]{10,96}$/)
const query = z.object({ requestId }).strict()
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const maxEntries = 4096
const ledger = z.array(z.object({
  key: hash, content: hash, time: z.number().int().positive(),
  state: z.enum(['sending', 'accepted', 'unknown']),
}).strict()).max(maxEntries)
type RecordEntry = z.infer<typeof ledger>[number]
type Invoke = (envelope: unknown) => Promise<unknown>

// Persist admission before invoking an agent. Only salted fingerprints and
// delivery states survive restart. No prompts, replies or credentials on disk.
export class PromptReceipts {
  private readonly entries = new Map<string, RecordEntry>()
  private readonly path: string
  private loading?: Promise<void>
  private readonly writes = new SerialSend()

  constructor(directory: string) { this.path = join(directory, 'prompt-receipts.json') }

  private async restore() {
    for (const row of ledger.parse((await readPrivateJson(this.path)) ?? [])) {
      if (row.state === 'sending') row.state = 'unknown'
      this.entries.set(row.key, row)
    }
  }

  private save() {
    // Reuse DSH's bounded FIFO. No serialized bytes wait in the queue: take a
    // fresh snapshot only when the preceding atomic replacement has finished.
    return this.writes.run(0, () => writePrivateFile(this.path, JSON.stringify([...this.entries.values()])))
  }

  forPeer(peer: string) {
    return {
      status: async (params: unknown) => {
        const { requestId } = query.parse(params)
        await (this.loading ??= this.restore())
        return { state: this.entries.get(digest([peer, requestId]))?.state ?? 'unknown' }
      },
      invoke: async (backend: 'codex' | 'acp', input: unknown, invoke: Invoke): Promise<unknown> => {
        const envelope = input as {method?: string; params?: Record<string, unknown>} | null
        if (!envelope?.params || envelope.params.clientPromptId === undefined) return invoke(input)
        const { clientPromptId, ...params } = envelope.params
        const id = requestId.parse(clientPromptId)
        const method = envelope.method
        if (backend === 'codex' ? method !== 'turn/start' && method !== 'turn/steer' : method !== 'session/prompt') {
          throw new RpcError('INVALID_MESSAGE', 'Prompt IDs are only valid on prompt operations.')
        }
        await (this.loading ??= this.restore())
        const key = digest([peer, id])
        // The client-generated ID is included in the content fingerprint but
        // never persisted directly.
        const content = digest([peer, backend, id, method, params])
        const previous = this.entries.get(key)
        if (previous) {
          if (previous.content !== content || previous.state !== 'accepted') {
            throw new RpcError('REQUEST_CONFLICT', 'Check the original prompt before continuing.')
          }
          return { accepted: true, duplicate: true }
        }
        if (this.entries.size >= maxEntries) {
          const oldest = [...this.entries.values()].find(entry => entry.state !== 'sending')
          if (!oldest) throw new RpcError('RATE_LIMITED', 'Too many pending prompts.')
          this.entries.delete(oldest.key)
        }
        const entry: RecordEntry = { key, content, state: 'sending', time: Date.now() }
        this.entries.set(key, entry)
        try {
          await this.save()
          const result = await invoke({ ...envelope, params })
          entry.state = 'accepted'
          return result
        } catch (error) {
          entry.state = 'unknown'
          throw error
        } finally {
          // A failed final write leaves a durable "sending" entry. Restore
          // treats it as unknown and never retries the command.
          await this.save().catch(() => undefined)
        }
      },
    }
  }
}

export type PeerPromptReceipts = ReturnType<PromptReceipts['forPeer']>
