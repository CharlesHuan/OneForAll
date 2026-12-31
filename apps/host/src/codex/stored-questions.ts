import type { CodexAskedQuestions } from '@dsh-remote/protocol'
import { open } from 'node:fs/promises'
import { askedIn, blockingQuestionsItem, withQuestions } from './asked-questions.js'
import type { HistoryTurn } from './history-reader.js'
import { inputAnswer, inputQuestions } from './interactions.js'
import { array, isRecord, record, string, type JsonRecord } from './virtual-values.js'

const MAX_CHUNK_BYTES = 1024 * 1024
const MIN_CHUNK_BYTES = 64 * 1024
/** A longer line has pictures or an output, and is left out. */
const MAX_LINE_BYTES = 4 * 1024 * 1024
/** What a line is about stands at its beginning. */
const HEAD_BYTES = 512
const MAX_FILES = 32
const MAX_TURNS = 512
/** A phone does not wait longer for a very large chat. It gets the rest when it has been read. */
const WAIT_MS = 2_000

const KIND = /"type"\s*:\s*"(task_started|turn_context|user_message|agent_message|item_completed|function_call|function_call_output)"/u
/** Any other item than a message. */
const STEP = /"turn_id"\s*:\s*"([^"\\]+)".*"item"\s*:\s*\{\s*"type"\s*:\s*"(?!UserMessage"|AgentMessage")\w+"\s*,\s*"id"\s*:\s*"([^"\\]+)"/u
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
    if (typeof path !== 'string' || path === '') return
    const known = this.files.get(threadId)
    this.files.delete(threadId)
    this.files.set(threadId, known?.path === path ? known : new ChatFile(path))
    if (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!)
  }

  /** Adds the missing questions to turns that CodeX has just given back. */
  async addTo(threadId: string, turns: HistoryTurn[]): Promise<HistoryTurn[]> {
    const file = this.files.get(threadId)
    if (file === undefined) return turns
    const reading = file.read()
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = await Promise.race([
      reading.then(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(resolve, WAIT_MS, true) }),
    ])
    clearTimeout(timer)
    if (late) void reading.then(() => { if (file.hasQuestions) this.onLate?.(threadId) })
    return turns.map(turn => {
      const items = withQuestions(turn.items, file.turns.get(turn.id) ?? [])
      return items === turn.items ? turn : { ...turn, items: [...items] }
    })
  }
}

class ChatFile {
  /** What was said in the turns with questions and in the last ones, without the pictures. */
  readonly turns = new Map<string, JsonRecord[]>()
  hasQuestions = false
  /** The calls that have no answer yet, and the turns in which they are. */
  private readonly unanswered = new Map<string, JsonRecord[]>()
  private reading: Promise<void> = Promise.resolve()
  private identity = ''
  private offset = 0
  private turnId = ''
  /** The beginning of a line whose end has not been read. Undefined if it is too long already. */
  private rest: Buffer | undefined = Buffer.alloc(0)

  constructor(readonly path: string) {}

  /** Reads on from where the last reading has ended. Without the file the chat is shown as CodeX gives it back. */
  read(): Promise<void> {
    return this.reading = this.reading.then(() => this.readOn()).catch(() => undefined)
  }

  private async readOn(): Promise<void> {
    const file = await open(this.path, 'r')
    try {
      const { size, ino, birthtimeMs } = await file.stat()
      const identity = `${ino}:${birthtimeMs}`
      if (identity !== this.identity || size < this.offset) this.startAgain(identity)
      const chunk = Buffer.allocUnsafe(Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, size - this.offset)))
      for (;;) {
        const { bytesRead } = await file.read(chunk, 0, chunk.length, this.offset)
        if (bytesRead === 0) return
        this.offset += bytesRead
        this.take(chunk.subarray(0, bytesRead))
      }
    } finally {
      await file.close()
    }
  }

  private startAgain(identity: string): void {
    Object.assign(this, { identity, offset: 0, turnId: '', rest: Buffer.alloc(0), hasQuestions: false })
    this.turns.clear()
    this.unanswered.clear()
  }

  private take(chunk: Buffer): void {
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const line = chunk.subarray(start, end)
      if (this.rest !== undefined) this.takeLine(this.rest.length === 0 ? line : Buffer.concat([this.rest, line]))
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
    const step = kind === 'item_completed' ? STEP.exec(head) : null
    if (step !== null) return void this.said(step[1]).push({ id: step[2] })
    const payload = record(record(parsed(line.toString('utf8'))).payload)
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
    if (known !== undefined) return known
    const [id, before] = [...this.turns].at(-2) ?? []
    if (id !== undefined && !before!.some(item => askedIn(item) !== undefined)) this.turns.delete(id)
    if (this.turns.size >= MAX_TURNS) this.turns.delete(this.turns.keys().next().value!)
    const said: JsonRecord[] = []
    this.turns.set(turnId, said)
    return said
  }

  private takeItem(said: JsonRecord[], { type, id, content, delivery, questions }: JsonRecord): void {
    if (type !== 'UserMessage' && type !== 'AgentMessage') return void said.push({ id })
    const text = array(content).flatMap(part => string(record(part).text) ?? []).join('\n')
    this.add(said, { type: type === 'UserMessage' ? 'userMessage' : 'agentMessage', id, text, delivery, questions })
  }

  /** The same message can be stored in the old form and in the new one. Only the new one has an id. */
  private add(said: JsonRecord[], item: JsonRecord): void {
    const twin = said.findLast(other => other.type === item.type && other.text === item.text && (other.id === undefined) !== (item.id === undefined))
    if (twin === undefined) said.push(item)
    else Object.assign(twin, { id: twin.id ?? item.id, questions: twin.questions ?? item.questions })
    this.hasQuestions ||= askedIn(item) !== undefined
  }

  private takeCall({ name, call_id: id, arguments: input }: JsonRecord): void {
    const questions = name === TOOL ? inputQuestions(record(parsed(input)).questions) : undefined
    if (questions === undefined || typeof id !== 'string' || id === '') return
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

function parsed(value: unknown): unknown {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    return undefined
  }
}
