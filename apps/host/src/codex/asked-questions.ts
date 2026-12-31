import { createHash, randomUUID } from 'node:crypto'
import type { CodexAskedQuestions, CodexQuestion } from '@dsh-remote/protocol'
import { checkedAnswers, choicesOf, invalidAnswer, wordsOf, type InteractionResponse } from './interactions.js'
import { array, integer, record, string, type JsonRecord } from './virtual-values.js'

/** CodeX has no item for questions that stop it, so the chat gets one of this type. */
export const BLOCKING_QUESTIONS = 'userInput'

/**
 * Questions that do not stop CodeX. It shows them as a message and goes on, and the answer is a message of the user
 * in the envelope below. The desktop, the terminal and the ACP adapter of CodeX use the same one
 * (codex-rs/context-fragments/src/answered_question.rs, codex-rs/tui/src/async_question_reply.rs).
 */
const REPLY_START = '<send_user_message_question_reply>'
const REPLY_END = '</send_user_message_question_reply>'
const TOOL = 'request_user_input_async'
/** An editor can put its own remarks before a message. */
const EDITOR_CONTEXT = '# Context from my IDE setup:\n'
const EDITOR_REQUEST = '\n## My request for Codex:\n'
/** CodeX shortens what the model has written, and names no question whose id is longer. */
const MAX_BYTES = 512
const MAX_QUESTIONS_CHARS = 64 * 1024
const MAX_WAITING = 64
const MAX_REMEMBERED = 256
/** The numbers CodeX gives to messages without an id of their own. They change with the chat. */
const NUMBERED = /^item-\d+$/u

export interface QuestionReply {
  /** Which question of which message, if CodeX has given it an id. */
  itemId?: string
  index?: number
  question: string
  answer: string
}

export function blockingQuestionsItem(id: string, asked: CodexAskedQuestions): JsonRecord {
  const text = asked.questions.map(({ id, question, options }) => {
    const answer = asked.answers?.find(given => given.id === id)
    return [question, ...options.map(({ label }) => `- ${label}`), ...(answer === undefined ? [] : [`\n> ${answer.text ?? '•••'}`])].join('\n')
  }).join('\n\n')
  // An older phone shows only the text.
  return { type: BLOCKING_QUESTIONS, id, text, asked }
}

/** The questions in an item, as the phone gets them. */
export function askedIn(item: JsonRecord): CodexAskedQuestions | undefined {
  if (item.type === BLOCKING_QUESTIONS) return item.asked as CodexAskedQuestions
  const questions = questionsIn(item)
  return questions && { questions }
}

/**
 * CodeX does not give all questions back when it reads a turn. Those that are missing are added, each after the last
 * item before it that both have. `said` is what is known of the turn, in its order.
 */
export function withQuestions(items: readonly JsonRecord[], said: readonly JsonRecord[]): readonly JsonRecord[] {
  if (!said.some(item => askedIn(item) !== undefined && !items.some(other => item.id !== undefined && other.id === item.id && askedIn(other)))) return items
  const keys = new Map<JsonRecord, string>()
  let merged = items
  let end = 0
  for (const item of said) {
    const at = merged.findIndex((other, index) => index >= end && isSame(other, item, keys))
    if (at >= 0) {
      end = at + 1
      // Older versions wrote only the text of the message.
      if (questionsIn(item) !== undefined && questionsIn(merged[at]!) === undefined) merged = merged.with(at, { ...merged[at]!, questions: item.questions })
    } else if (askedIn(item) !== undefined) {
      if (!end) {
        // An image can make the opener too large to index. Keep it first, except on a page starting with this reply.
        const first = merged[0]
        const reply = first && repliesIn(first)?.some(part => part.itemId === undefined || part.itemId === item.id)
        end = first?.type === 'userMessage' && !reply ? 1 : 0
      }
      merged = merged.toSpliced(end++, 0, item)
    }
  }
  return merged
}

/** Match ordinary messages across numbering changes without retaining the text in the file cache. */
export function messageKey(text: unknown): string {
  return createHash('sha256').update(typeof text === 'string' ? text.trim() : '').digest('base64url')
}

export const hasPhoto = (content: unknown): boolean => array(content).some(part => {
  const { type } = record(part)
  return type === 'image' || type === 'inputImage' || type === 'input_image' || type === 'Image'
    || type === 'localImage' || type === 'local_image' || type === 'LocalImage'
})

/** CodeX numbers messages again when it reads them. */
function isSame(left: JsonRecord, right: JsonRecord, keys: Map<JsonRecord, string>): boolean {
  if (left.id !== undefined && left.id === right.id) return true
  if (left.type !== right.type) return false
  if (right.photo && left.type === 'userMessage' && hasPhoto(left.content)) return true
  if (typeof left.id === 'string' && typeof right.id === 'string' && !NUMBERED.test(left.id)
    && !NUMBERED.test(right.id) && askedIn(left) && askedIn(right)) return false
  if (typeof right.anchorKey === 'string') {
    let key = keys.get(left)
    if (key === undefined) {
      const text = textOf(left)
      key = text ? messageKey(text) : ''
      keys.set(left, key)
    }
    return key !== '' && key === right.anchorKey
  }
  const text = textOf(left)
  return text !== '' && text === textOf(right)
}

const textOf = ({ text, content }: JsonRecord): string =>
  (string(text) ?? array(content).flatMap(part => string(record(part).text) ?? []).join('\n')).trim()

/** The questions in a message of CodeX. */
function questionsIn(item: JsonRecord): CodexQuestion[] | undefined {
  if (item.type !== 'agentMessage' || !Array.isArray(item.questions) || item.questions.length === 0) return undefined
  const questions = item.questions.map((value, index): CodexQuestion => {
    const { title, options } = record(value)
    return {
      id: String(index),
      question: string(title) ?? '',
      options: choicesOf(array(options).map(label => ({ label: string(label) }))),
      // CodeX takes every answer, also one in the user's own words.
      custom: true,
    }
  })
  return questions.some(({ question }) => question.trim() === '') || JSON.stringify(questions).length > MAX_QUESTIONS_CHARS ? undefined : questions
}

/** The answers in a message of the user that consists of nothing else. */
export function repliesIn(item: JsonRecord): QuestionReply[] | undefined {
  if (item.type !== 'userMessage') return undefined
  const content = array(item.content).map(record).filter(({ type }) => type !== 'skill' && type !== 'mention')
  if (content.length !== 1 || typeof content[0]!.text !== 'string') return undefined
  const message = content[0]!.text.trim()
  const text = message.startsWith(EDITOR_CONTEXT) ? message.split(EDITOR_REQUEST).at(-1)!.trim() : message
  if (!text.startsWith(REPLY_START) || !text.endsWith(REPLY_END)) return undefined
  const body = parsed(text.slice(REPLY_START.length, -REPLY_END.length))
  const replies = (Array.isArray(body) ? body : [body]).map((value): QuestionReply | undefined => {
    const { questionItemId, question, answer } = record(value)
    if (typeof questionItemId !== 'string' || typeof question !== 'string' || typeof answer !== 'string') return undefined
    const [, itemId, index] = array(parsed(questionItemId))
    return { ...(typeof itemId === 'string' && integer(index) !== undefined ? { itemId, index: integer(index) } : {}), question, answer }
  })
  const known = replies.filter(reply => reply !== undefined)
  return known.length > 0 && known.length === replies.length ? known : undefined
}

/** Without the marks for a quotation: a phone takes these for a message that the user has quoted. */
export const readableReplies = (replies: readonly QuestionReply[]): string =>
  replies.map(({ question, answer }) => `${question}\n${answer}`).join('\n\n')

function replyMessage(itemId: string, replies: ReadonlyArray<{ index: number; question: string; answer: string }>): string {
  const entries = replies.map(({ index, question, answer }) => ({
    answer, question: shortened(question), questionItemId: JSON.stringify([TOOL, itemId, index]),
  }))
  if (entries.some(({ questionItemId }) => Buffer.byteLength(questionItemId) > MAX_BYTES)) return readableReplies(entries)
  return `${REPLY_START}\n${JSON.stringify(entries)}\n${REPLY_END}`
}

export function shortened(question: string): string {
  let bytes = 0
  let result = ''
  for (const character of question) {
    bytes += Buffer.byteLength(character)
    if (bytes > MAX_BYTES) break
    result += character
  }
  return result.replace(/[\n\r]/gu, ' ')
}

/** Questions of one message that this PC takes answers for. */
export interface WaitingQuestions {
  readonly handle: string
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
  readonly questions: readonly CodexQuestion[]
  /** What CodeX has accepted, when, and in which turn. CodeX takes it into the chat when it gets to it. */
  readonly sent: Map<string, { answer: string; at: number; turnId?: string }>
  waits: boolean
}

/**
 * The questions CodeX has asked since the PC program runs. Only these can be answered with a card: a question that
 * was read from the history can be from another program or long over. They do not hold up anything, so they wait
 * until they are answered, a turn is stopped or fails, or the user goes on with something else.
 */
export class AskedQuestions {
  /** Called when a message with questions begins to wait for the user, and when it no longer does. */
  onChange?: (questions: WaitingQuestions) => void
  private readonly waiting = new Map<string, WaitingQuestions>()
  /** CodeX can report a message again. */
  private readonly known = new Set<string>()

  ask(threadId: string, turnId: string, itemId: string, questions: readonly CodexQuestion[]): void {
    const key = JSON.stringify([threadId, itemId])
    if (this.known.has(key)) return
    this.known.add(key)
    if (this.known.size > MAX_REMEMBERED) this.known.delete(this.known.values().next().value!)
    const asked: WaitingQuestions = { handle: randomUUID(), threadId, turnId, itemId, questions, sent: new Map(), waits: false }
    this.waiting.set(asked.handle, asked)
    if (this.waiting.size > MAX_WAITING) this.close(this.waiting.values().next().value!)
    this.update(asked)
  }

  get(handle: string): WaitingQuestions | undefined {
    return this.waiting.get(handle)
  }

  in(threadId: string): WaitingQuestions[] {
    return [...this.waiting.values()].filter(asked => asked.threadId === threadId)
  }

  accepted(asked: WaitingQuestions, answers: ReadonlyArray<{ id: string; text: string }>, turnId: string | undefined): void {
    for (const { id, text } of answers) asked.sent.set(id, { answer: text, at: Date.now(), turnId })
    this.update(asked)
  }

  /** The turn has ended before CodeX got to the answer, or was taken back. */
  lost(asked: WaitingQuestions, id: string): void {
    asked.sent.delete(id)
    this.update(asked)
  }

  close(asked: WaitingQuestions): void {
    this.waiting.delete(asked.handle)
    this.update(asked)
  }

  private update(asked: WaitingQuestions): void {
    const waits = this.waiting.has(asked.handle) && openQuestions(asked).length > 0
    if (waits === asked.waits) return
    asked.waits = waits
    this.onChange?.(asked)
  }

  clear(): void {
    this.waiting.clear()
    this.known.clear()
  }
}

export const openQuestions = ({ questions, sent }: WaitingQuestions): CodexQuestion[] => questions.filter(({ id }) => !sent.has(id))

/** What the user has chosen, as the message that CodeX expects. Some of the questions can stay open. */
export function answerMessage(asked: WaitingQuestions, { answers }: InteractionResponse): { text: string; answered: Array<{ id: string; text: string }> } {
  const given = checkedAnswers(openQuestions(asked).map(question => ({ ...question, optional: true })), answers ?? [])
  if (given.length === 0) throw invalidAnswer('The questions have not been answered.')
  const answered = given.map(entry => ({ id: entry.asked.id, question: entry.asked.question, text: wordsOf(entry) }))
  return {
    text: replyMessage(asked.itemId, answered.map(({ id, question, text }) => ({ index: Number(id), question, answer: text }))),
    answered: answered.map(({ id, text }) => ({ id, text })),
  }
}

/** A message with questions in the chat, and the answers that have been found for them. */
export interface QuestionsInChat {
  readonly turnId: string
  readonly itemId: string
  readonly questions: readonly CodexQuestion[]
  readonly answers: Map<string, string>
}

/**
 * Adds an answer to its question. A chat that was read from the disk can name its messages in another way than the
 * program that has answered. Then the latest question with these words counts.
 */
export function addReply(asked: readonly QuestionsInChat[], { itemId, index, question, answer }: QuestionReply): void {
  const words = shortened(question).trim()
  const isMeant = ({ question }: CodexQuestion) => shortened(question).trim() === words
  const named = asked.findLast(entry => entry.itemId === itemId && entry.questions[index ?? -1] !== undefined)
  if (named !== undefined && (isMeant(named.questions[index!]!) || !NUMBERED.test(named.itemId))) {
    named.answers.set(named.questions[index!]!.id, answer)
    return
  }
  const isOpen = ({ answers }: QuestionsInChat) => (entry: CodexQuestion) => isMeant(entry) && !answers.has(entry.id)
  const meant = asked.findLast(entry => entry.questions.some(isOpen(entry)))
  meant?.answers.set(meant.questions.find(isOpen(meant))!.id, answer)
}

export const askedNow = (
  questions: readonly CodexQuestion[], answers: ReadonlyMap<string, string>, open?: Pick<CodexAskedQuestions, 'requestHandle' | 'startsTurn'>,
): CodexAskedQuestions => ({
  questions,
  ...(answers.size === 0 ? {} : { answers: questions.flatMap(({ id }) => answers.has(id) ? [{ id, text: answers.get(id)! }] : []) }),
  ...open,
})

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
