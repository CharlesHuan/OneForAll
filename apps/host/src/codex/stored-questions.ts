import type { CodexAskedQuestions } from '@dsh-remote/protocol'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { askedIn, blockingQuestionsItem, hasPhoto, messageKey, repliesIn, withQuestions } from './asked-questions.js'
import type { HistoryTurn } from './history-reader.js'
import { inputAnswer, inputQuestions } from './interactions.js'
import { array, isRecord, record, string, type JsonRecord } from './virtual-values.js'

const BLOCK = 1024 * 1024
const MAX_LINE_BYTES = 64 * 1024
const TAIL = 4 * BLOCK
const MAX_LOOKBACK = 256 * BLOCK
const HEAD_BYTES = 512
const MAX_FILES = 8
const MAX_TURNS = 64
// Bound the exceptional whole-history read of older clients independently of ordinary timeline pages.
const MAX_PAGE_TURNS = 512
const MAX_ANCHORS = 2048
const WAIT_MS = 800

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const ROLLOUT = new RegExp('^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-(' + UUID + ')(?:_' + UUID + ')?[.]jsonl$', 'i')

// Only native thread paths from an authorized App Server read. Never follow
// a link out of CODEX_HOME or infer a path from a user message.
function sessionPath(home: string, path: unknown, threadId: string): path is string {
  if (typeof path !== 'string' || !isAbsolute(path)) return false
  const parts = relative(home, path).split(sep)
  const folder = parts.slice(0, -1).join('/')
  return /^(?:sessions\/\d{4}\/\d\d\/\d\d|archived_sessions)$/.test(folder)
    && ROLLOUT.exec(parts.at(-1)!)?.[1] === threadId
}

const KIND = /"type"\s*:\s*"(task_started|turn_context|user_message|agent_message|item_completed|function_call|function_call_output)"/u
const TOOL = 'request_user_input'

/** Use a fresh reader for a user-initiated download. Never trust a phone-supplied transcript,
 * a cached message, a tool result, or an unfinished assistant stream as a delivery. */
interface EndedTurns {
  signal: AbortSignal
  visit: (payload: JsonRecord, timestamp: unknown) => void
}

/** How each turn has ended, from the oldest to the latest: `task_complete` has the final reply, `turn_aborted` has none. */
export async function visitEndedTurns(threadId: string, path: unknown, lookup: EndedTurns): Promise<void> {
  if (typeof path !== 'string' || !isAbsolute(path) || ROLLOUT.exec(basename(path))?.[1] !== threadId) return
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  const local = process.platform === 'win32' ? path.replace(/^\\\\\?\\(?=[a-z]:\\)/iu, '') : path
  if (/^[\\/]{2}/u.test(local)) return
  await new ChatFile(home, local, threadId, lookup).read([])
}

/**
 * The questions that CodeX has stored but does not give back: in an older chat it leaves out those that have not
 * stopped it, and in every chat the others. They are read from the file of the chat, to which CodeX only adds lines.
 * They show what was asked and said and cannot be answered: nobody knows whether anybody still waits for it.
 */
export class StoredQuestions {
  private readonly files = new Map<string, ChatFile>()

  /** CodeX says with every chat where it keeps it. */
  locate(threadId: string, path: unknown): void {
    const known = this.files.get(threadId)
    this.files.delete(threadId)
    const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
    // The server can return the real path of a linked CODEX_HOME. Check its directory before any access in readOn.
    if (typeof path !== 'string' || !isAbsolute(path) || ROLLOUT.exec(basename(path))?.[1] !== threadId) return
    this.files.set(threadId, known?.path === path && known.home === home ? known : new ChatFile(home, path, threadId))
    if (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!)
  }

  /** Adds the missing questions to turns that CodeX has just given back. */
  async addTo(threadId: string, turns: HistoryTurn[], onLate?: (pending: Promise<HistoryTurn[]>) => void): Promise<HistoryTurn[]> {
    const file = this.files.get(threadId)
    if (file === undefined || !turns.length) return turns
    const reading = file.read(turns).then(() => this.files.get(threadId) === file ? turns.map(turn => file.restore(turn)) : turns)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = await Promise.race([
      reading.then(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(resolve, WAIT_MS, true) }),
    ])
    clearTimeout(timer)
    if (!late) return reading
    onLate?.(reading)
    return turns
  }
}

class ChatFile {
  private readonly turns = new Map<string, JsonRecord[]>()
  // Retain only ids for older evicted questions. On a page miss prioritise that page during the bounded replay.
  private readonly evicted = new Set<string>()
  private page = new Set<string>()
  /** The calls that have no answer yet, and the turns in which they are. */
  private readonly unanswered = new Map<string, JsonRecord[]>()
  // CodeX appends to the rollout. Never start another scan while one for
  // this thread is in progress, even when a waiting phone disconnected.
  private reading?: Promise<void>
  private scans = 0
  private identity = ''
  private mtime = 0
  private offset = 0
  private indexed = 0
  private skipped = false
  private missingTurn = false
  private readonly covered = new Set<string>()
  private turnId = ''
  private rest: Buffer | undefined = Buffer.alloc(0)

  constructor(readonly home: string, readonly path: string, private readonly threadId: string, private readonly ended?: EndedTurns) {}

  read(turns: HistoryTurn[]): Promise<void> {
    if (this.ended) return this.readOn(turns)
    // An in-flight scan may already have measured the old file. A burst of refreshes
    // can share the next scan, unless an older page needs its own bounded replay.
    const previous = this.reading
    const seen = this.scans
    const read = previous ? previous.then(() => {
      if (seen === this.scans || this.needsEarlier(turns)) return this.readOn(turns)
    }) : this.readOn(turns)
    const done = read.catch(async error => {
      this.startAgain('')
      // Older pages might not be revisited. Retry transient I/O once, with fresh path and identity checks.
      if (['EAGAIN', 'EINTR', 'EBUSY', 'EIO', 'ESTALE', 'ETIMEDOUT', 'EMFILE', 'ENFILE'].includes(error?.code)) {
        await sleep(15)
        await this.readOn(turns).catch(() => this.startAgain(''))
      }
    }).finally(() => {
      if (this.reading === done) this.reading = undefined
    })
    return this.reading = done
  }

  private async readOn(turns: HistoryTurn[]): Promise<void> {
    this.scans++
    const home = await realpath(this.home)
    const base = sessionPath(this.home, this.path, this.threadId) ? this.home : home
    if (!sessionPath(base, this.path, this.threadId)) return this.startAgain('')
    const [target, before] = await Promise.all([realpath(this.path), lstat(this.path)])
    if (!before.isFile() || before.nlink !== 1 || relative(home, target) !== relative(base, this.path)) return this.startAgain('')
    const file = await open(target, 'r')
    try {
      const stat = await file.stat()
      const { size, mtimeMs, ino, dev, birthtimeMs } = stat
      if (!stat.isFile() || stat.nlink !== 1 || ino !== before.ino || dev !== before.dev) return this.startAgain('')
      const identity = [dev, ino, birthtimeMs].join(':')
      if (identity !== this.identity || size < this.offset || size === this.offset && mtimeMs !== this.mtime) this.startAgain(identity)
      // Follow ordinary appends without losing earlier requests or re-reading the same photos after every 4 MiB.
      if (this.indexed && size - this.indexed > MAX_LOOKBACK) this.startAgain(identity)
      this.page = new Set(turns.slice(-MAX_PAGE_TURNS).map(turn => turn.id))
      this.mtime = mtimeMs
      if (!this.indexed) this.indexed = size
      // Keep the beginning as an ordering anchor when one image spans most
      // of a conversation. Ignore the cut line on both sides of the gap.
      const tail = this.ended ? MAX_LOOKBACK : TAIL
      if (!this.offset && size > tail + MAX_LINE_BYTES) {
        await this.forward(file, MAX_LINE_BYTES)
        this.skipped = true
        this.covered.clear()
        this.offset = size - tail - 1
        this.rest = undefined
        this.turnId = ''
      }
      if (this.offset < size) await this.forward(file, size)
      if (this.needsEarlier(turns)) {
        // The page crosses the gap. Replay bounded native records in file order so a call, its output and its turn
        // stay together. Never parse long image lines. Cache this pass even if the file contains no questions.
        this.startAgain(identity)
        this.mtime = mtimeMs
        this.indexed = size
        if (size > MAX_LOOKBACK + MAX_LINE_BYTES) {
          await this.forward(file, MAX_LINE_BYTES)
          this.offset = size - MAX_LOOKBACK - 1
          this.rest = undefined
          this.turnId = ''
        }
        await this.forward(file, size)
      }
    } finally {
      await file.close()
    }
  }

  private async forward(file: FileHandle, end: number): Promise<void> {
    const buffer = Buffer.allocUnsafe(Math.min(BLOCK, end - this.offset))
    while (this.offset < end) {
      this.ended?.signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, Math.min(end - this.offset, buffer.length), this.offset)
      if (!bytesRead) throw new Error('Session changed during read')
      if (!this.offset) {
        let meta = buffer.subarray(0, bytesRead)
        // Instructions in session_meta can exceed the 64 KiB record limit. Still require a complete verified header.
        if (meta.indexOf(10) < 0 && bytesRead < BLOCK) {
          const extended = Buffer.allocUnsafe(BLOCK)
          const read = await file.read(extended, 0, BLOCK, 0)
          meta = extended.subarray(0, read.bytesRead)
        }
        const newline = meta.indexOf(10)
        const header = newline < 0 ? {} : record(parsed(meta.toString('utf8', 0, newline)))
        if (header.type !== 'session_meta' || record(header.payload).id !== this.threadId) throw new Error('Unrelated session')
      }
      this.offset += bytesRead
      this.take(buffer.subarray(0, bytesRead))
    }
  }

  private needsEarlier(turns: HistoryTurn[]): boolean {
    if (turns.slice(-MAX_PAGE_TURNS).some(turn => this.evicted.has(turn.id))) return true
    if (!this.skipped) return false
    if (this.missingTurn) return true
    for (const turn of turns) {
      // An item_completed has a turn ID but does not guarantee we saw the start of this turn.
      if (!this.covered.has(turn.id) && (turn.items.length || !this.turns.has(turn.id))) return true
      for (const item of turn.items) {
        for (const { itemId } of repliesIn(item) ?? []) {
          if (itemId && ![...this.turns.values()].some(rows => rows.some(row => row.id === itemId && askedIn(row)))) return true
        }
      }
    }
    return false
  }

  restore(turn: HistoryTurn): HistoryTurn {
    const items = withQuestions(turn.items, this.turns.get(turn.id) ?? [])
    return items === turn.items ? turn : { ...turn, items: [...items] }
  }

  private startAgain(identity: string): void {
    Object.assign(this, { identity, offset: 0, indexed: 0, mtime: 0, skipped: false, missingTurn: false, turnId: '', rest: Buffer.alloc(0) })
    this.covered.clear()
    this.turns.clear()
    this.evicted.clear()
    this.unanswered.clear()
  }

  private take(chunk: Buffer): void {
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const line = chunk.subarray(start, end)
      if (this.rest) {
        if (this.rest.length + line.length <= MAX_LINE_BYTES) this.takeLine(this.rest.length === 0 ? line : Buffer.concat([this.rest, line]))
        else this.takePhoto(Buffer.concat([this.rest, line], MAX_LINE_BYTES))
      }
      this.rest = Buffer.alloc(0)
      start = end + 1
    }
    const rest = chunk.subarray(start)
    if (!this.rest) return
    if (this.rest.length + rest.length > MAX_LINE_BYTES) {
      this.takePhoto(Buffer.concat([this.rest, rest], MAX_LINE_BYTES))
      this.rest = undefined
    } else this.rest = Buffer.concat([this.rest, rest])
  }

  // An additional photo can arrive after work has begun. Only read the metadata preceding the array,
  // as an ordering anchor. Never parse the image bytes or recover a question from a partial record.
  private takePhoto(prefix: Buffer): void {
    if (this.ended) return
    const kind = KIND.exec(prefix.toString('latin1', 0, HEAD_BYTES))?.[1]
    if (kind !== 'user_message' && kind !== 'item_completed') return
    const head = prefix.toString('utf8')
    const start = head.search(kind === 'user_message' ? /,\s*"images"\s*:\s*\[/u : /,\s*"content"\s*:\s*\[/u)
    if (start < 0) return
    const row = record(parsed(head.slice(0, start) + (kind === 'user_message' ? '}}' : '}}}')))
    const p = record(row.payload)
    if (row.type !== 'event_msg' || p.type !== kind || p.thread_id != null && p.thread_id !== this.threadId) return
    if (kind === 'user_message') this.add(this.said(), { type: 'userMessage', text: p.message, photo: true })
    else if (record(p.item).type === 'UserMessage' && typeof p.turn_id === 'string') {
      this.turnId = p.turn_id
      this.add(this.said(), { type: 'userMessage', id: record(p.item).id, photo: true })
    }
  }

  private takeLine(line: Buffer): void {
    const head = line.toString('latin1', 0, HEAD_BYTES)
    if (this.ended) {
      if (!head.includes('"task_complete"') && !head.includes('"turn_aborted"')) return
      const row = record(parsed(line.toString('utf8')))
      const payload = record(row.payload)
      if (row.type === 'event_msg' && (payload.type === 'task_complete' || payload.type === 'turn_aborted')
        && (payload.thread_id == null || payload.thread_id === this.threadId)) this.ended.visit(payload, row.timestamp)
      return
    }
    const kind = KIND.exec(head)?.[1]
    if (kind === undefined || kind === 'function_call' && !line.includes(TOOL)
      || kind === 'function_call_output' && ![...this.unanswered.keys()].some(id => line.includes(id))) return
    const row = record(parsed(line.toString('utf8')))
    const payload = record(row.payload)
    if (payload.thread_id != null && payload.thread_id !== this.threadId) return
    if (kind === 'turn_context') {
      if (row.type !== kind) return
    } else {
      const response = kind === 'function_call' || kind === 'function_call_output'
      if (row.type !== (response ? 'response_item' : 'event_msg') || payload.type !== kind) return
    }
    if (kind === 'item_completed' && typeof payload.turn_id === 'string') this.turnId = payload.turn_id
    switch (kind) {
      case 'task_started':
      case 'turn_context':
        this.turnId = string(payload.turn_id) ?? this.turnId
        // Compaction writes another turn_context in the middle of the same turn.
        if (kind === 'task_started' && this.skipped && this.turnId) this.covered.add(this.turnId)
        return
      case 'user_message':
      case 'agent_message': return this.add(this.said(), {
        type: kind === 'user_message' ? 'userMessage' : 'agentMessage', text: payload.message, delivery: payload.delivery, questions: payload.questions,
        photo: kind === 'user_message' && (array(payload.images).length > 0 || array(payload.local_images).length > 0),
      })
      case 'item_completed': return this.takeItem(this.said(string(payload.turn_id)), record(payload.item))
      case 'function_call': return this.takeCall(payload)
      case 'function_call_output': return this.takeAnswers(payload)
    }
  }

  /** What was said in a turn. When another one begins, the one before the last is only kept if it has questions. */
  private said(turnId = this.turnId): JsonRecord[] {
    const known = this.turns.get(turnId)
    if (known !== undefined) {
      if (known.length >= MAX_ANCHORS) {
        // Keep the question and its nearest preceding anchor, even if thousands of tool calls follow it.
        const oldest = known.splice(0, MAX_ANCHORS / 2)
        const keep = oldest.filter((item, at) => askedIn(item) || askedIn(oldest[at + 1] ?? known[0]!))
        known.unshift(...keep.slice(-2 * MAX_TURNS))
      }
      return known
    }
    const [id, before] = [...this.turns].at(-2) ?? []
    if (id !== undefined && !before!.some(item => askedIn(item) !== undefined)) this.turns.delete(id)
    if (this.turns.size >= MAX_TURNS) {
      for (const [old, rows] of this.turns) {
        if (this.page.has(old)) continue
        if (rows.some(row => askedIn(row))) this.evicted.add(old)
        this.turns.delete(old)
        break
      }
    }
    const said: JsonRecord[] = []
    this.turns.set(turnId, said)
    return said
  }

  private takeItem(said: JsonRecord[], item: JsonRecord): void {
    if (item.type === 'UserMessage' || item.type === 'AgentMessage') this.add(said, asMessage(item))
    else if (typeof item.id === 'string') said.push({ id: item.id })
  }

  /** Retain only order and identity for ordinary messages. Old and new
   * Codex versions can record the same message twice, with and without id. */
  private add(said: JsonRecord[], item: JsonRecord): void {
    const anchorKey = messageKey(item.text)
    const twin = said.findLast(other => other.type === item.type && (other.id === undefined) !== (item.id === undefined)
      && (other.anchorKey === anchorKey || item.photo && other.photo))
    const asked = askedIn(item) !== undefined
    const entry = asked ? { ...item, anchorKey } : { type: item.type, id: item.id, anchorKey, ...(item.photo ? { photo: true } : {}) }
    if (!twin) said.push(entry)
    else Object.assign(twin, asked ? entry : {}, { id: twin.id ?? item.id, photo: twin.photo || item.photo })
  }

  private takeCall({ name, call_id: id, arguments: input }: JsonRecord): void {
    const questions = name === TOOL ? inputQuestions(record(parsed(input)).questions) : undefined
    if (questions === undefined || typeof id !== 'string' || id === '') return
    if (!this.turnId) { this.missingTurn = true; return }
    if (this.unanswered.size >= MAX_TURNS) this.unanswered.delete(this.unanswered.keys().next().value!)
    this.said().push(blockingQuestionsItem(id, { questions, blocking: true }))
    this.unanswered.set(id, this.said())
  }

  private takeAnswers({ call_id: id, output }: JsonRecord): void {
    const said = typeof id === 'string' ? this.unanswered.get(id) : undefined
    const at = said?.findIndex(item => item.id === id) ?? -1
    if (said === undefined || at < 0) return
    this.unanswered.delete(id as string)
    const { questions } = said[at]!.asked as CodexAskedQuestions
    const { answers: given } = record(parsed(output))
    const answers = questions.flatMap(({ id, secret }) => {
      const words = isRecord(given) ? array(record(given[id]).answers).flatMap(answer => string(answer) ?? []) : []
      return words.length === 0 ? [] : [{ id, ...(secret ? {} : { text: inputAnswer(words) }) }]
    })
    said[at] = blockingQuestionsItem(id as string, { questions, blocking: true, answers })
  }
}

function asMessage({ type, id, content, delivery, questions }: JsonRecord): JsonRecord {
  const text = array(content).flatMap(part => string(record(part).text) ?? []).join('\n')
  return { type: type === 'UserMessage' ? 'userMessage' : 'agentMessage', id, text, delivery, questions,
    photo: type === 'UserMessage' && hasPhoto(content) }
}

function parsed(value: unknown): unknown {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    return undefined
  }
}
