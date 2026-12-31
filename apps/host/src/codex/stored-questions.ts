import type { CodexAskedQuestions } from '@dsh-remote/protocol'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { askedIn, blockingQuestionsItem, messageKey, repliesIn, withQuestions } from './asked-questions.js'
import type { HistoryTurn } from './history-reader.js'
import { inputAnswer, inputQuestions } from './interactions.js'
import { array, isRecord, record, string, type JsonRecord } from './virtual-values.js'

const BLOCK = 1024 * 1024
const MAX_LINE_BYTES = 64 * 1024
const TAIL = 4 * BLOCK
const MAX_LOOKBACK = 128 * BLOCK
const HEAD_BYTES = 512
const MAX_FILES = 8
const MAX_TURNS = 64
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

/**
 * The questions that CodeX has stored but does not give back: in an older chat it leaves out those that have not
 * stopped it, and in every chat the others. They are read from the file of the chat, to which CodeX only adds lines.
 * They show what was asked and said and cannot be answered: nobody knows whether anybody still waits for it.
 */
export class StoredQuestions {
  /** Called when a chat has questions and nobody has waited until they were read. */
  onLate?: (threadId: string) => void
  private readonly files = new Map<string, ChatFile>()

  /** CodeX says with every chat where it keeps it. */
  locate(threadId: string, path: unknown): void {
    const known = this.files.get(threadId)
    this.files.delete(threadId)
    const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
    if (!sessionPath(home, path, threadId)) return
    this.files.set(threadId, known?.path === path && known.home === home ? known : new ChatFile(home, path, threadId))
    if (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!)
  }

  /** Adds the missing questions to turns that CodeX has just given back. */
  async addTo(threadId: string, turns: HistoryTurn[]): Promise<HistoryTurn[]> {
    const file = this.files.get(threadId)
    if (file === undefined || !turns.length) return turns
    const reading = file.read(turns)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = await Promise.race([
      reading.then(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(resolve, WAIT_MS, true) }),
    ])
    clearTimeout(timer)
    if (late) void reading.then(() => { if (file.hasQuestions && this.files.get(threadId) === file) this.onLate?.(threadId) })
    if (late || this.files.get(threadId) !== file) return turns
    return turns.map(turn => file.restore(turn))
  }
}

class ChatFile {
  private readonly turns = new Map<string, JsonRecord[]>()
  hasQuestions = false
  /** The calls that have no answer yet, and the turns in which they are. */
  private readonly unanswered = new Map<string, JsonRecord[]>()
  // CodeX appends to the rollout. Never start another scan while one for
  // this thread is in progress, even when a waiting phone disconnected.
  private reading?: Promise<void>
  private identity = ''
  private mtime = 0
  private offset = 0
  private indexed = 0
  private earliest = 0
  private turnId = ''
  private rest: Buffer | undefined = Buffer.alloc(0)
  private readonly older = new Map<string, { turnId: string; item: JsonRecord; offset: number; requested: boolean }>()

  constructor(readonly home: string, readonly path: string, private readonly threadId: string) {}

  read(turns: HistoryTurn[]): Promise<void> {
    // Share the forward scan. Concurrent pages with their own answers
    // must also get a lookup, including questions cached by the first read.
    const previous = this.reading
    if (previous && !turns.some(turn => turn.items.some(item => repliesIn(item)))) return previous
    const read = previous ? previous.then(() => this.readOn(turns)) : this.readOn(turns)
    const done = read.catch(() => this.startAgain('')).finally(() => {
      if (this.reading === done) this.reading = undefined
    })
    return this.reading = done
  }

  private async readOn(turns: HistoryTurn[]): Promise<void> {
    const [home, target, before] = await Promise.all([realpath(this.home), realpath(this.path), lstat(this.path)])
    if (!before.isFile() || before.nlink !== 1 || relative(home, target) !== relative(this.home, this.path)) return this.startAgain('')
    const file = await open(target, 'r')
    try {
      const stat = await file.stat()
      const { size, mtimeMs, ino, dev, birthtimeMs } = stat
      if (!stat.isFile() || stat.nlink !== 1 || ino !== before.ino || dev !== before.dev) return this.startAgain('')
      const identity = [dev, ino, birthtimeMs].join(':')
      if (identity !== this.identity || size < this.offset || size === this.offset && mtimeMs !== this.mtime) this.startAgain(identity)
      // Bound retained anchors even if a single turn keeps growing for days.
      if (this.indexed && size - this.indexed > TAIL) this.startAgain(identity)
      this.mtime = mtimeMs
      if (!this.indexed) this.indexed = size
      // Keep the beginning as an ordering anchor when one image spans most
      // of a conversation. Ignore the cut line on both sides of the gap.
      if (size - this.offset > TAIL + MAX_LINE_BYTES) {
        if (!this.offset) await this.forward(file, MAX_LINE_BYTES)
        this.offset = this.earliest = size - TAIL - 1
        this.rest = undefined
        this.turnId = ''
      }
      if (this.offset < size) await this.forward(file, size)
      if (this.earliest > 0 || this.older.size) await this.recoverMissing(file, turns)
    } finally {
      await file.close()
    }
  }

  private async forward(file: FileHandle, end: number): Promise<void> {
    const buffer = Buffer.allocUnsafe(Math.min(BLOCK, end - this.offset))
    while (this.offset < end) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(end - this.offset, buffer.length), this.offset)
      if (!bytesRead) throw new Error('Session changed during read')
      if (!this.offset) {
        const end = buffer.subarray(0, bytesRead).indexOf(10)
        const header = end < 0 ? {} : record(parsed(buffer.toString('utf8', 0, end)))
        if (header.type !== 'session_meta' || record(header.payload).id !== this.threadId) throw new Error('Unrelated session')
      }
      this.offset += bytesRead
      this.take(buffer.subarray(0, bytesRead))
    }
  }

  /** A visible native reply can refer to a question that the App Server
   * omitted. Read backwards only then. Each item_completed is self-contained.
   * Skip image lines without decoding them or caching their surrounding text. */
  private async recoverMissing(file: FileHandle, turns: HistoryTurn[]): Promise<void> {
    const missing = new Set<string>()
    for (const turn of turns) for (const item of turn.items) {
      for (const { itemId } of repliesIn(item) ?? []) if (itemId && /^call_[\w-]{1,240}$/.test(itemId)) missing.add(itemId)
    }
    if (!missing.size) return
    for (const turn of turns) for (const item of turn.items) if (askedIn(item)) missing.delete(String(item.id))
    for (const items of this.turns.values()) for (const item of items) if (askedIn(item)) missing.delete(String(item.id))
    for (const [id, entry] of this.older) if (missing.delete(id)) entry.requested = true
    const floor = Math.max(0, this.offset - MAX_LOOKBACK)
    if (!missing.size || this.earliest <= floor) return
    const buffer = Buffer.allocUnsafe(BLOCK + MAX_LINE_BYTES + 1)
    while (this.earliest > floor && missing.size) {
      const start = Math.max(floor, this.earliest - BLOCK)
      const base = Math.max(0, start - 1)
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, this.offset - base), base)
      const block = buffer.subarray(0, bytesRead)
      if (block.includes('"questions"')) {
        let from = start > 0 ? block.indexOf(10) + 1 : 0
        if (start > 0 && !from) from = block.length
        for (; from < block.length && base + from <= this.earliest;) {
          const end = block.indexOf(10, from)
          if (end < 0) break
          const line = block.subarray(from, end)
          from = end + 1
          if (line.length > MAX_LINE_BYTES || !line.includes('"questions"')) continue
          const row = record(parsed(line.toString('utf8')))
          if (row.type !== 'event_msg') continue
          const event = record(row.payload)
          const message = record(event.item)
          if (event.type !== 'item_completed' || event.thread_id !== this.threadId || typeof event.turn_id !== 'string'
            || message.type !== 'AgentMessage' || message.delivery !== 'async' || typeof message.id !== 'string'
            || !/^call_[\w-]{1,240}$/.test(message.id)) continue
          const item = asMessage(message)
          if (!askedIn(item)) continue
          const requested = missing.delete(message.id)
          if (requested && this.older.size >= MAX_TURNS) {
            const spare = [...this.older].find(([, entry]) => !entry.requested)
            if (spare) this.older.delete(spare[0])
          }
          if (this.older.size < MAX_TURNS) this.older.set(message.id, { turnId: event.turn_id, item, offset: base + end, requested })
          this.hasQuestions = true
        }
      }
      this.earliest = start
    }
  }

  restore(turn: HistoryTurn): HistoryTurn {
    let items = withQuestions(turn.items, this.turns.get(turn.id) ?? [])
    // The answer can start the next turn on another page. Put a missing
    // question in its own turn, never alongside the new turn's reply.
    const older = [...this.older.values()].filter(entry => entry.requested && entry.turnId === turn.id)
    for (const { item } of older.sort((a, b) => a.offset - b.offset)) {
      const index = items.findIndex(other => repliesIn(other)?.some(reply => reply.itemId === item.id))
      items = withQuestions(items, [item], index < 0 ? items.length : index)
    }
    return items === turn.items ? turn : { ...turn, items: [...items] }
  }

  private startAgain(identity: string): void {
    Object.assign(this, { identity, offset: 0, indexed: 0, mtime: 0, earliest: 0, turnId: '', rest: Buffer.alloc(0), hasQuestions: false })
    this.older.clear()
    this.turns.clear()
    this.unanswered.clear()
  }

  private take(chunk: Buffer): void {
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const line = chunk.subarray(start, end)
      if (this.rest && this.rest.length + line.length <= MAX_LINE_BYTES) this.takeLine(this.rest.length === 0 ? line : Buffer.concat([this.rest, line]))
      this.rest = Buffer.alloc(0)
      start = end + 1
    }
    const rest = chunk.subarray(start)
    this.rest = this.rest === undefined || this.rest.length + rest.length > MAX_LINE_BYTES ? undefined : Buffer.concat([this.rest, rest])
  }

  private takeLine(line: Buffer): void {
    const head = line.toString('latin1', 0, HEAD_BYTES)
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
      case 'turn_context': return void (this.turnId = string(payload.turn_id) ?? this.turnId)
      case 'user_message':
      case 'agent_message': return this.add(this.said(), {
        type: kind === 'user_message' ? 'userMessage' : 'agentMessage', text: payload.message, delivery: payload.delivery, questions: payload.questions,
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
      if (known.length >= MAX_ANCHORS) known.splice(0, MAX_ANCHORS / 2)
      return known
    }
    const [id, before] = [...this.turns].at(-2) ?? []
    if (id !== undefined && !before!.some(item => askedIn(item) !== undefined)) this.turns.delete(id)
    if (this.turns.size >= MAX_TURNS) this.turns.delete(this.turns.keys().next().value!)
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
    const twin = said.findLast(other => other.type === item.type && other.anchorKey === anchorKey && (other.id === undefined) !== (item.id === undefined))
    const asked = askedIn(item) !== undefined
    const entry = asked ? { ...item, anchorKey } : { type: item.type, id: item.id, anchorKey }
    if (!twin) said.push(entry)
    else Object.assign(twin, asked ? entry : {}, { id: twin.id ?? item.id })
    this.hasQuestions ||= asked
  }

  private takeCall({ name, call_id: id, arguments: input }: JsonRecord): void {
    const questions = name === TOOL ? inputQuestions(record(parsed(input)).questions) : undefined
    if (!this.turnId || questions === undefined || typeof id !== 'string' || id === '') return
    if (this.unanswered.size >= MAX_TURNS) this.unanswered.delete(this.unanswered.keys().next().value!)
    this.said().push(blockingQuestionsItem(id, { questions, blocking: true }))
    this.unanswered.set(id, this.said())
    this.hasQuestions = true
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
  return { type: type === 'UserMessage' ? 'userMessage' : 'agentMessage', id, text, delivery, questions }
}

function parsed(value: unknown): unknown {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    return undefined
  }
}
