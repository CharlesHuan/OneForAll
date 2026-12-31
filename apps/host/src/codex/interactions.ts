import {
  CODEX_TOOL_APPROVAL_METHOD,
  type CodexAskedQuestions,
  type CodexDecision,
  type CodexFileChange,
  type CodexQuestion,
  type CodexQuestionAnswer,
  type CodexRequestedAccess,
} from '@dsh-remote/protocol'
import { z } from 'zod'
import { RpcError } from '../safe-error.js'
import type { CodexFrame } from './timeline-follower.js'
import { array, finiteNumber, isRecord, record, string, type JsonRecord } from './virtual-values.js'

/** What is larger is refused. The user would not see all of it. */
const MAX_REQUEST_CHARS = 64 * 1024
/** One argument of a tool, or the change of one file. A longer one is cut and says so. */
const MAX_TEXT_CHARS = 4_000
/** The changes of all files. Every path is shown. */
const MAX_CHANGES_CHARS = 32 * 1024

/**
 * The time that the terminal of CodeX gives the user if CodeX does not insist on an answer: one minute, and a
 * countdown of another one (codex-rs/tui/src/bottom_pane/request_user_input).
 */
const PATIENCE_MS = 2 * 60_000
/** A timer cannot take any number. */
const MAX_PATIENCE_MS = 24 * 60 * 60_000

/** What the terminal of CodeX sends for an answer in the user's own words. */
const OWN_ANSWER = 'None of the above'
const OWN_WORDS = 'user_note: '

const COMMAND = 'item/commandExecution/requestApproval'
const FILE_CHANGE = 'item/fileChange/requestApproval'

const DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'] as const satisfies readonly CodexDecision[]

const responseSchema = z.object({
  requestHandle: z.string().min(1).max(256),
  threadId: z.string().min(1).max(256).optional(),
  newTurn: z.literal(true).optional(),
  decision: z.enum(DECISIONS).optional(),
  answers: z.array(z.object({
    id: z.string().max(1024),
    selected: z.array(z.string().max(16 * 1024)).max(256),
    custom: z.string().max(MAX_REQUEST_CHARS).optional(),
  }).strict()).max(64).optional(),
}).strict().refine(({ decision, answers }) => (decision === undefined) !== (answers === undefined))

export interface InteractionResponse {
  requestHandle: string
  threadId?: string
  newTurn?: true
  decision?: CodexDecision
  answers?: readonly CodexQuestionAnswer[]
}

export function parseInteractionResponse(input: unknown): InteractionResponse {
  const parsed = responseSchema.safeParse(input)
  if (!parsed.success) throw new RpcError('INVALID_MESSAGE', 'The Codex approval response is invalid.')
  return parsed.data
}

/** The answer does not fit the question. CodeX has not received anything and still waits. */
export const invalidAnswer = (message: string): RpcError => new RpcError('CODEX_INVALID_ANSWER', message)

interface Interactive {
  /** For the list of what waits. */
  summary: string
  /** What CodeX gets for an answer, and what the chat says about it. Fails if the answer does not fit. */
  reply(response: InteractionResponse): { result: unknown; answers?: CodexAskedQuestions['answers'] }
  /** What CodeX gets if nobody can answer. It never allows anything. */
  refusal: unknown
}

export interface Approval extends Interactive {
  kind: 'approval'
  /** The frame for the phone, still without its handle. */
  frame: { method: string; params: JsonRecord }
}

/** CodeX waits for the answers. The chat shows the questions as a message of the turn. */
export interface BlockingQuestions extends Interactive {
  kind: 'questions'
  turnId?: string
  itemId?: string
  asked: CodexAskedQuestions
  /** CodeX does not insist on an answer. Then its client says after this time that there is none. CodeX itself never does. */
  patienceMs?: number
}

/** A request of CodeX to the user. */
export type Interaction = Approval | BlockingQuestions

/**
 * Undefined if it cannot be answered from a phone. CodeX is then refused. A request to change files only names the
 * item in which CodeX has reported the changes before, so these are given here too.
 */
export function readInteraction(method: string, params: unknown, changes?: unknown): Interaction | undefined {
  if (!isRecord(params)) return undefined
  if (method === COMMAND || method === FILE_CHANGE) return plainApproval(method, params, method === FILE_CHANGE ? fileChanges(changes) : [])
  const interaction = method === 'item/permissions/requestApproval' ? permissions(method, params)
    : method === 'item/tool/requestUserInput' ? userInput(params)
    : method === 'mcpServer/elicitation/request' ? elicitation(params)
    : undefined
  return JSON.stringify(interaction)?.length <= MAX_REQUEST_CHARS ? interaction : undefined
}

/**
 * Whether only a phone with the interactions capability may show this. An older one takes every confirmation for one
 * that allows a single command, or it would leave the frame out, and its user would wait for nothing.
 */
export const needsInteractions = ({ method, params }: CodexFrame): boolean => method.endsWith('/requestApproval')
  && (method !== COMMAND && method !== FILE_CHANGE || record(params).requested !== undefined || record(params).grantRoot != null)

function approval(
  { frame: { method, params }, offered, ...rest }: Pick<Approval, 'frame' | 'summary'> & { offered: readonly CodexDecision[] },
  results: Partial<Record<CodexDecision, unknown>> & { decline: unknown },
): Approval {
  return {
    kind: 'approval',
    ...rest,
    frame: { method, params: { ...params, availableDecisions: offered } },
    refusal: results.decline,
    reply: ({ decision }) => {
      if (decision === undefined) throw invalidAnswer('This request is allowed or denied.')
      if (decision === 'decline' || decision === 'cancel') return { result: results[decision] ?? results.decline }
      if (!offered.includes(decision)) throw invalidAnswer('CodeX does not offer this decision.')
      return { result: results[decision] }
    },
  }
}

/**
 * CodeX says which decisions it offers for a command. The phone gets those it can present. The others change the
 * rules of CodeX for good, and that is done on the PC.
 */
function plainApproval(method: string, params: JsonRecord, changes: readonly CodexFileChange[]): Approval {
  const { proposedExecpolicyAmendment: _rule, proposedNetworkPolicyAmendments: _rules, additionalPermissions, availableDecisions, ...shown } = params
  // Allowing the command allows this too.
  const requested = requestedAccess(additionalPermissions)
  return approval({
    frame: { method, params: { ...shown, ...(requested.length === 0 ? {} : { requested }), ...(changes.length === 0 ? {} : { changes }) } },
    offered: DECISIONS.filter(decision => Array.isArray(availableDecisions) ? availableDecisions.includes(decision) : decision !== 'acceptForSession'),
    summary: [params.command, record(params.networkApprovalContext).host, params.reason, params.path].map(value => string(value)?.trim()).find(Boolean)
      ?? (method === FILE_CHANGE ? 'File change approval' : 'Command execution approval'),
  }, Object.fromEntries(DECISIONS.map(decision => [decision, { decision }])) as Record<CodexDecision, unknown>)
}

function fileChanges(value: unknown): CodexFileChange[] {
  let left = MAX_CHANGES_CHARS
  return array(value).flatMap(value => {
    const { path, kind, diff } = record(value)
    if (typeof path !== 'string') return []
    const { type, move_path: movedTo } = record(kind)
    const text = typeof diff === 'string' ? cut(diff, Math.min(left, MAX_TEXT_CHARS)) : ''
    left = Math.max(0, left - text.length)
    return [{
      path,
      ...(type === 'add' || type === 'delete' || type === 'update' ? { kind: type } : {}),
      ...(typeof movedTo === 'string' ? { movedTo } : {}),
      ...(text === '' ? {} : { diff: text }),
    }]
  })
}

const cut = (text: string, length: number): string =>
  text.length <= length ? text : `${text.slice(0, length)}… (+${text.length - length})`

/** Exactly what was asked for is allowed, and only for this turn. */
function permissions(method: string, params: JsonRecord): Approval | undefined {
  const requested = requestedAccess(params.permissions)
  if (requested.length === 0) return undefined
  const { network, fileSystem } = record(params.permissions)
  return approval({
    frame: { method, params: { ...placeOf(params), ...pick(params, 'cwd', 'environmentId', 'reason'), requested } },
    offered: ['accept', 'decline'],
    summary: string(params.reason)?.trim() || 'Permission request',
  }, {
    accept: { permissions: { ...(network == null ? {} : { network }), ...(fileSystem == null ? {} : { fileSystem }) }, scope: 'turn' },
    decline: { permissions: {}, scope: 'turn' },
  })
}

/** Everything that is in it. What is not known here is shown as it is, because the user would allow it too. */
function requestedAccess(value: unknown): CodexRequestedAccess[] {
  if (value == null) return []
  if (!isRecord(value)) return [unknownAccess(value)]
  const { network, fileSystem } = value
  const { enabled } = record(network)
  const { read, write, entries } = record(fileSystem)
  const paths = (access: 'read' | 'write', listed: unknown): CodexRequestedAccess[] =>
    array(listed).map(path => typeof path === 'string' ? { access, path } : unknownAccess({ [access]: path }))
  const access: CodexRequestedAccess[] = [
    ...(enabled === true ? [{ access: 'network' } as const] : []),
    ...paths('read', read), ...paths('write', write), ...array(entries).map(fileAccess),
    ...restOf(value, { network: isRecord(network), fileSystem: isRecord(fileSystem) }),
    ...restOf(record(network), { enabled: typeof enabled === 'boolean' }),
    ...restOf(record(fileSystem), { read: Array.isArray(read), write: Array.isArray(write), entries: Array.isArray(entries), globScanMaxDepth: true }),
  ]
  // CodeX names the same path in the old fields and in the new one.
  return [...new Map(access.map(entry => [JSON.stringify(entry), entry])).values()]
}

const unknownAccess = (value: unknown): CodexRequestedAccess => ({ access: 'other', text: JSON.stringify(value) })

/** What is set in a record and was not understood. */
const restOf = (value: JsonRecord, understood: Record<string, boolean>): CodexRequestedAccess[] =>
  Object.entries(value).flatMap(([name, content]) => content == null || understood[name] ? [] : [unknownAccess({ [name]: content })])

const PLACES = ['root', 'minimal', 'project_roots', 'tmpdir', 'slash_tmp'] as const

function fileAccess(value: unknown): CodexRequestedAccess {
  const { path: target, access } = record(value)
  if (!hasOnly(value, 'path', 'access') || access !== 'read' && access !== 'write' && access !== 'deny') return unknownAccess(value)
  const { type, path, pattern, value: special } = record(target)
  if (type === 'path' && typeof path === 'string') return { access, path }
  if (type === 'glob_pattern' && typeof pattern === 'string') return { access, path: pattern }
  const { kind, subpath } = record(special)
  const place = PLACES.find(name => name === kind)
  if (type !== 'special' || place === undefined || subpath != null && typeof subpath !== 'string') return unknownAccess(value)
  return { access, place, ...(subpath == null ? {} : { path: subpath as string }) }
}

/** The questions of the tool with which CodeX asks the user, undefined if one of them cannot be read. */
export const inputQuestions = (value: unknown): CodexQuestion[] | undefined => known(array(value).map((value): CodexQuestion | undefined => {
  const { id, header, question, isOther, isSecret, options } = record(value)
  if (typeof id !== 'string' || typeof question !== 'string') return undefined
  const choices = array(options).map(option => ({ label: string(record(option).label), description: string(record(option).description) }))
  return {
    id, question,
    ...(typeof header === 'string' && header !== '' ? { header } : {}),
    options: choicesOf(choices),
    ...(isOther === true || choices.length === 0 ? { custom: true } : {}),
    ...(isSecret === true ? { secret: true } : {}),
  }
}))

/** What such an answer says, without what the terminal of CodeX adds to it. */
export const inputAnswer = (answers: readonly string[]): string => answers
  .filter((answer, index) => answer !== OWN_ANSWER || !answers[index + 1]?.startsWith(OWN_WORDS))
  .map(answer => answer.startsWith(OWN_WORDS) ? answer.slice(OWN_WORDS.length) : answer).join('\n')

function userInput(params: JsonRecord): Interaction | undefined {
  const interaction = blockingQuestions(inputQuestions(params.questions), params, {}, { answers: {} }, answers => ({
    answers: Object.fromEntries(answers.map(({ asked, selected, custom }) => [asked.id, {
      answers: [
        ...selected,
        ...(custom === undefined ? [] : [...(selected.length === 0 && asked.options.length > 0 ? [OWN_ANSWER] : []), OWN_WORDS + custom]),
      ],
    }])),
  }))
  return interaction && { ...interaction, patienceMs: patienceFor(params) }
}

/** Earlier versions of CodeX have only said after which time. */
function patienceFor({ isBlocking, autoResolutionMs }: JsonRecord): number | undefined {
  const named = finiteNumber(autoResolutionMs)
  if (typeof isBlocking === 'boolean' ? isBlocking : named === undefined) return undefined
  return Math.min(named !== undefined && named > 0 ? named : PATIENCE_MS, MAX_PATIENCE_MS)
}

/**
 * What a server of tools wants to know. CodeX also asks in this way whether it may run a tool. Everything else that
 * comes with such a request, like a web page to open, cannot be done from the phone.
 */
function elicitation(params: JsonRecord): Interaction | undefined {
  const meta = record(params._meta)
  const isTool = meta.codex_approval_kind === 'mcp_tool_call'
  const server = string(params.serverName)
  const schema = record(params.requestedSchema)
  if (params.mode !== 'form' || server === undefined || !isTool && meta.codex_approval_kind !== undefined || !isRecord(schema.properties)) return undefined
  const message = string(params.message) ?? ''
  const properties = Object.entries(schema.properties)
  const required = array(schema.required)
  const answer = (action: string, content: unknown = null) => ({ action, content, _meta: null })
  if (required.some(name => !properties.some(([id]) => id === name))) return undefined
  if (properties.length === 0) return approval({
    frame: {
      method: CODEX_TOOL_APPROVAL_METHOD,
      params: {
        ...placeOf(params), server, message,
        ...(isTool ? { tool: string(meta.tool_title) ?? string(meta.tool_name) ?? '', arguments: toolArguments(meta) } : {}),
      },
    },
    offered: ['accept', 'decline', 'cancel'],
    summary: message.trim() || server,
  }, { accept: answer('accept'), decline: answer('decline'), cancel: answer('cancel') })
  const fields = properties.map(([id, property]) => formField(id, record(property), required.includes(id)))
  return blockingQuestions(known(fields.map(field => field?.question)), params, { server, message }, answer('decline'), answers =>
    answer('accept', Object.fromEntries(answers.map(({ asked, selected, custom }) => {
      const field = fields.find(entry => entry?.question === asked)!
      return [asked.id, field.value(selected, custom)]
    }))))
}

interface FormField { question: CodexQuestion; value(selected: readonly string[], custom: string | undefined): unknown }

/** One field of a form. The form is refused if a field is not known here. */
function formField(id: string, property: JsonRecord, required: boolean): FormField | undefined {
  const { type, title, description, minimum, maximum, minLength, maxLength, minItems, maxItems } = property
  const label = string(title) ?? id
  const text = string(description) ?? label
  const field = (more: Partial<CodexQuestion>): CodexQuestion => ({
    id, question: text, ...(text === label ? {} : { header: label }), options: [], ...(required ? {} : { optional: true }), ...more,
  })
  if (type === 'boolean') return {
    question: field({ options: [{ label: 'True' }, { label: 'False' }] }),
    value: ([chosen]) => chosen === 'True',
  }
  const items = type === 'array' ? record(property.items) : property
  const named = array(items.oneOf ?? items.anyOf).map(option => ({ value: string(record(option).const), label: string(record(option).title) }))
  const choices = named.length > 0 ? named
    : array(items.enum).map((value, index) => ({ value: string(value), label: string(array(items.enumNames)[index]) ?? string(value) }))
  if (choices.length > 0 && (type === 'string' || type === 'array')) {
    const options = choicesOf(choices)
    // Two choices with one name could not be told apart.
    if (options.length < choices.length) return undefined
    const valueOf = (chosen: string | undefined) => choices.find(choice => choice.label === chosen)?.value
    if (type === 'string') return { question: field({ options }), value: ([chosen]) => valueOf(chosen) }
    return {
      question: field({ options, multiple: true }),
      value: chosen => {
        if (chosen.length < (finiteNumber(minItems) ?? 0) || chosen.length > (finiteNumber(maxItems) ?? Infinity)) throw invalidAnswer(`Another number of choices is needed for "${label}".`)
        return chosen.map(valueOf)
      },
    }
  }
  if (type === 'number' || type === 'integer') return {
    question: field({ custom: true }),
    value: (_selected, custom = '') => {
      const number = custom.trim() === '' ? NaN : Number(custom)
      if (!(type === 'integer' ? Number.isSafeInteger(number) : Number.isFinite(number))
        || number < (finiteNumber(minimum) ?? -Infinity) || number > (finiteNumber(maximum) ?? Infinity)) throw invalidAnswer(`Another number is needed for "${label}".`)
      return number
    },
  }
  if (type === 'string') return {
    question: field({ custom: true }),
    value: (_selected, custom = '') => {
      const length = [...custom].length
      if (length < (finiteNumber(minLength) ?? 0) || length > (finiteNumber(maxLength) ?? Infinity)) throw invalidAnswer(`The answer for "${label}" is too short or too long.`)
      return custom
    },
  }
  return undefined
}

function toolArguments(meta: JsonRecord): Array<{ name: string; value: string }> {
  const listed = array(meta.tool_params_display).map(record)
  const entries = listed.length > 0 ? listed.map(entry => [string(entry.display_name) || string(entry.name) || '', entry.value] as const)
    : Object.entries(record(meta.tool_params))
  return entries.map(([name, value]) => ({ name, value: cut(typeof value === 'string' ? value : JSON.stringify(value) ?? '', MAX_TEXT_CHARS) }))
}

type Answered = { asked: CodexQuestion; selected: readonly string[]; custom: string | undefined }

export const wordsOf = ({ selected, custom }: Answered): string => [...selected, ...(custom === undefined ? [] : [custom])].join('\n')

/** Undefined if there is nothing, or something that could not be read or told apart. */
function known(questions: ReadonlyArray<CodexQuestion | undefined>): CodexQuestion[] | undefined {
  const all = questions.filter(entry => entry !== undefined)
  return all.length === 0 || all.length < questions.length || new Set(all.map(({ id }) => id)).size < all.length ? undefined : all
}

function blockingQuestions(
  questions: readonly CodexQuestion[] | undefined,
  params: JsonRecord,
  from: Pick<CodexAskedQuestions, 'server' | 'message'>,
  refusal: unknown,
  resultOf: (answers: readonly Answered[]) => unknown,
): BlockingQuestions | undefined {
  return questions && {
    kind: 'questions',
    turnId: string(params.turnId),
    itemId: string(params.itemId),
    asked: { questions, blocking: true, ...from },
    summary: questions[0]!.question.trim() || questions[0]!.id,
    refusal,
    reply: ({ decision, answers }) => {
      // The user does not want to answer. Nobody can agree to a question without an answer.
      if (decision === 'accept' || decision === 'acceptForSession') throw invalidAnswer('The questions have not been answered.')
      if (decision !== undefined) return { result: refusal }
      const given = checkedAnswers(questions, answers ?? [])
      return { result: resultOf(given), answers: given.map(entry => ({ id: entry.asked.id, ...(entry.asked.secret ? {} : { text: wordsOf(entry) }) })) }
    },
  }
}

/** Only what was asked can be answered, with what was offered, and nothing is filled in for the user. */
export function checkedAnswers(questions: readonly CodexQuestion[], answers: readonly CodexQuestionAnswer[]): Answered[] {
  const given = new Map(answers.map(answer => [answer.id, answer]))
  if (given.size < answers.length || answers.some(({ id }) => !questions.some(asked => asked.id === id))) throw invalidAnswer('This was not asked.')
  return questions.flatMap((asked): Answered[] => {
    const { selected = [], custom: written } = given.get(asked.id) ?? {}
    const custom = written === undefined || written.trim() === '' ? undefined : written
    if (selected.length === 0 && custom === undefined) {
      if (asked.optional) return []
      throw invalidAnswer(`"${asked.question.slice(0, 200)}" has not been answered.`)
    }
    if (selected.some(label => !asked.options.some(option => option.label === label))
      || new Set(selected).size < selected.length || selected.length > 1 && !asked.multiple
      || custom !== undefined && !asked.custom) throw invalidAnswer(`This answer was not offered for "${asked.question.slice(0, 200)}".`)
    return [{ asked, selected, custom }]
  })
}

export function choicesOf(options: ReadonlyArray<{ label?: string; description?: string }>): Array<{ label: string; description?: string }> {
  const labels = new Set<string>()
  return options.flatMap(({ label, description }) => {
    if (label === undefined || label === '' || labels.has(label)) return []
    labels.add(label)
    return [{ label, ...(description ? { description } : {}) }]
  })
}

const placeOf = (params: JsonRecord): JsonRecord => pick(params, 'threadId', 'turnId', 'itemId')

const pick = (value: JsonRecord, ...names: string[]): JsonRecord =>
  Object.fromEntries(names.flatMap(name => typeof value[name] === 'string' ? [[name, value[name]]] : []))

/** Whether this is a record in which nothing else is set. */
const hasOnly = (value: unknown, ...names: string[]): value is JsonRecord =>
  isRecord(value) && Object.entries(value).every(([name, content]) => names.includes(name) || content == null)
