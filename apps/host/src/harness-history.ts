import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import * as zlib from 'node:zlib'
import { sessionPattern } from './harness-catalog.js'
import { RpcError } from './safe-error.js'

const MiB = 1024 * 1024
const filenames = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd',
  'session.v4.jsonl', 'session.v3.jsonl', 'session.jsonl']

function unavailable() {
  return new RpcError('HARNESS_UNAVAILABLE', 'Cannot read the Harness history.')
}

async function info(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// The caller authorizes the id against the catalog. No peer-supplied directory,
// filename or workspace path is accepted, including for older Harness profiles.
async function transcript(home: string, sessionId: string) {
  if (!home || !sessionPattern.test(sessionId) || !(await info(home))?.isDirectory()) throw unavailable()
  const root = join(await realpath(home), 'sessions')
  if (!(await info(root))?.isDirectory()) throw unavailable()
  for (const bucket of await readdir(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue
    const folder = join(root, bucket.name, sessionId)
    if (!(await info(folder))?.isDirectory() || await realpath(folder) !== folder) continue
    for (const name of filenames) {
      const path = join(folder, name)
      const before = await info(path)
      if (!before) continue
      if (!before.isFile() || before.nlink !== 1 || before.size > 64 * MiB) throw unavailable()
      const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const after = await fd.stat()
        if (after.ino !== before.ino || after.dev !== before.dev || after.nlink !== 1 ||
            await realpath(path) !== path) throw unavailable()
        // Limit the read to the original snapshot even if Harness is appending.
        const bytes = Buffer.alloc(before.size)
        const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0)
        if (bytesRead !== bytes.length) throw unavailable()
        return { bytes, compressed: name.endsWith('.zstd') }
      } finally { await fd.close() }
    }
  }
  throw new RpcError('SESSION_NOT_FOUND', 'No transcript for this session.')
}

async function* chunks(input: Buffer, compressed: boolean) {
  if (!compressed) {
    yield input
    return
  }
  if (!zlib.zstdDecompressSync) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Harness history requires Zstandard support.')
  // Native DSH appends independent Zstd frames. A single Node decode reads
  // just the first frame (usually only the session header).
  let remaining = 128 * MiB
  for (let n = 0; input.length; n++) {
    if (!remaining || n >= 100_000) throw unavailable()
    if (n % 128 === 127) await setImmediate()
    const { buffer, engine } = zlib.zstdDecompressSync(input, {
      info: true, maxOutputLength: Math.min(16 * MiB, remaining),
      params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 },
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
    if (!(engine.bytesWritten > 0 && engine.bytesWritten <= input.length)) throw unavailable()
    input = input.subarray(engine.bytesWritten)
    remaining -= buffer.length
    yield buffer
  }
}

function visibleEvent(row: Record<string, any>) {
  const { type, seq, time, data } = row
  if (type !== 'user/message' && type !== 'assistant/message') return
  const user = type === 'user/message'
  const source = data?.message ?? data
  if (source?.role !== (user ? 'user' : 'assistant') || source.source?.kind !== (user ? 'user' : 'model')
      || !Array.isArray(source.content) || !Number.isSafeInteger(time)) return
  // Never copy the source/replay state, injected context, tools, attachments,
  // internal reasoning or model stream. The phone renders only text blocks.
  const content: { type: string; text: string }[] = []
  for (const block of source.content) {
    if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) continue
    const text = block.text
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/((?:\b(?:password|passphrase|token|api[_-]?key|secret)|密码|口令|密钥|令牌)["']?\s*[:：=]\s*)\S+/gi, '$1[REDACTED]')
    content.push({ type: 'text', text })
  }
  if (!content.length) return
  const id = typeof source.id === 'string' && /^[\w.-]{1,128}$/.test(source.id) ? source.id : 'dsh-' + seq
  const message = { id, time, role: source.role, content }
  const payload = user ? { ...message, source: { kind: 'user' } } : { time, message }
  return { type: 'event', event: { type, seq, time, data: payload } }
}

export async function readHarnessHistory(
  home: string, sessionId: string, request: { maxMessages?: number; beforeSeq?: number; throughSeq?: number },
): Promise<{ records: unknown[]; cursor: number; hasMore: boolean }> {
  try {
    const { bytes, compressed } = await transcript(home, sessionId)
    const { beforeSeq = Infinity, throughSeq = Infinity } = request
    const limit = Math.min(Math.max(request.maxMessages ?? 60, 1), 100)
    const records: unknown[] = []
    const sizes: number[] = []
    let total = 0, cursor = -1, hasMore = false, header = false
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let pending = ''
    function consume(line: string) {
      if (!line.trim()) return
      const row = JSON.parse(line)
      if (!header) {
        if (row.type !== 'session' || row.id !== sessionId) throw unavailable()
        header = true
        return
      }
      if (row.type === 'session') throw unavailable()
      if (!Number.isSafeInteger(row.seq) || row.seq <= cursor || row.seq > throughSeq) return
      cursor = row.seq
      if (row.seq >= beforeSeq) return
      const record = visibleEvent(row)
      if (!record) return
      const size = Buffer.byteLength(JSON.stringify(record))
      if (size > 3 * MiB) throw unavailable()
      records.push(record)
      sizes.push(size)
      total += size
      while (records.length > limit || total > 3 * MiB) {
        hasMore = true
        total -= sizes.shift()!
        records.shift()
      }
    }
    for await (const chunk of chunks(bytes, compressed)) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
      pending = lines.pop()!
      if (pending.length > 16 * MiB) throw unavailable()
      for (const line of lines) consume(line)
    }
    consume(pending + decoder.decode())
    if (!header) throw unavailable()
    return { records, cursor, hasMore }
  } catch (error) {
    // JSON and filesystem errors can contain private history or full paths.
    if (error instanceof RpcError) throw error
    throw unavailable()
  }
}
