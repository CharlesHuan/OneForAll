import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import MarkdownIt from 'markdown-it'
import { installLocalFiles, isReplyDocument, localLinkTarget, mentionedFiles, mentionedFilesInCode } from '../../../../packages/app-core/src/ui/local-files.js'
import { RpcError } from '../safe-error.js'
import { visitEndedTurns } from './stored-questions.js'
import { normalizeTime } from './virtual-values.js'

export type RolloutResolver = (threadId: string) => Promise<string | undefined>

const MAX_BYTES = 100 * 1024 * 1024
const IDLE_MS = 120_000
const MAX_TURNS = 4096
const markdown = new MarkdownIt()
installLocalFiles(markdown)

function localDocument(raw: string): string | undefined {
  if (!isReplyDocument(raw) || !isAbsolute(raw)) return
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(raw)) return
  return resolve(raw)
}

/** Only an exact link target or a file the assistant presented by itself, never a substring or a link label. */
function offered(text: string, target: string): boolean {
  for (const block of markdown.parse(text, {})) {
    if (block.type === 'inline' && block.children) {
      if (mentionedFiles(block.children, localLinkTarget).some(file => localDocument(file.path) === target)) return true
    } else if (block.type === 'fence' || block.type === 'code_block') {
      if (mentionedFilesInCode(block.content).some(file => localDocument(file) === target)) return true
    }
  }
  return false
}

type Window = { start: number; end: number }
/** When this chat was at work, and the end of the last turn whose final reply offers the file. */
async function delivery(threadId: string, rollout: string, path: string, signal: AbortSignal) {
  const turns: Window[] = []
  let offeredAt: number | undefined
  await visitEndedTurns(threadId, rollout, { signal, visit(payload, timestamp) {
    const start = normalizeTime(payload.started_at)
    const end = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
    if (!start || !Number.isFinite(end) || start > end || end > Date.now() + 1000 ||
      typeof payload.turn_id !== 'string' || !payload.turn_id) return
    if (turns.push({ start, end }) > MAX_TURNS) turns.shift()
    const text = payload.type === 'task_complete' ? payload.last_agent_message : undefined
    if (typeof text === 'string' && offered(text, path)) offeredAt = end
  } })
  return { turns, offeredAt }
}

const denied = () => new RpcError('CODEX_WORKSPACE_PATH_DENIED', 'This reply file is not available for download.', { reason: 'unverified-output' })
const identity = (s: Stats) => [s.dev, s.ino, s.birthtimeMs, s.ctimeMs, s.mtimeMs, s.size].join(':')

async function regularFile(path: string): Promise<Stats> {
  let ancestor = parse(path).root
  for (const part of path.slice(ancestor.length).split(sep).slice(0, -1)) {
    ancestor = join(ancestor, part)
    const info = await lstat(ancestor)
    if (!info.isDirectory() || info.isSymbolicLink()) throw denied()
  }
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || relative(path, await realpath(path)) !== '') throw denied()
  return info
}

interface Grant {
  threadId: string
  root: string
  path: string
  identity: string
  offset: number
  expires: number
}

/** Per authenticated connection. One sequential download, no directory access, text reads, preview or writes. */
export class ReplyDownloads {
  private readonly grants = new Map<string, Grant>()
  private checking = false
  private closed = false

  constructor(private readonly rollout: RolloutResolver) {}

  close(): void {
    this.closed = true
    this.grants.clear()
  }

  async select(threadId: string, root: string, raw: string, endpoint: string, id: unknown, offset: number, length: number, signal: AbortSignal) {
    const path = localDocument(raw)
    const stat = endpoint === 'workspaceFiles/stat'
    if (this.closed || !path || typeof id !== 'string' || (!stat && endpoint !== 'workspaceFiles/readBytes')) throw denied()
    try {
      if (id === 'begin' && stat) {
        if (this.checking) throw denied()
        this.checking = true
        try {
          const source = await this.rollout(threadId)
          if (!source) throw denied()
          const { turns, offeredAt } = await delivery(threadId, source, path, signal)
          if (offeredAt === undefined) throw denied()
          // Do not even probe the requested file until we have verified a link in a native final reply.
          const info = await regularFile(path)
          // People ask for the link, or for a change, in a later turn. What happened between the turns was not this chat.
          const atWork = (ms: number) => turns.some(t => ms >= t.start && ms <= t.end)
          if (!atWork(info.birthtimeMs) || !atWork(info.mtimeMs) || (info.ctimeMs > offeredAt && !atWork(info.ctimeMs))) throw denied()
          if (info.size > MAX_BYTES) throw new RpcError('CODEX_WORKSPACE_TOO_LARGE', 'The file exceeds the download size limit.')
          signal.throwIfAborted()
          if (this.closed) throw denied()
          const downloadId = randomUUID()
          if (this.grants.size >= 4) this.grants.delete(this.grants.keys().next().value!)
          this.grants.set(downloadId, { threadId, root, path, identity: identity(info), offset: 0, expires: Date.now() + IDLE_MS })
          return { path, info, downloadId }
        } finally { this.checking = false }
      }

      const current = this.grants.get(id)
      if (!current || current.threadId !== threadId || current.root !== root || current.path !== path) throw denied()
      // Consume before awaiting I/O. Concurrent reads cannot replay the same range.
      this.grants.delete(id)
      if (current.expires <= Date.now() || (!stat && offset !== current.offset)) throw denied()
      const info = await regularFile(path)
      signal.throwIfAborted()
      if (this.closed || identity(info) !== current.identity) throw denied()
      if (stat) {
        if (current.offset !== info.size) throw denied()
      } else {
        if (offset && offset >= info.size) throw denied()
        current.offset += Math.min(length, info.size - offset)
        current.expires = Date.now() + IDLE_MS
        this.grants.set(id, current)
      }
      return { path, info }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof RpcError && error.code === 'CODEX_WORKSPACE_TOO_LARGE') throw error
      throw denied()
    }
  }
}
