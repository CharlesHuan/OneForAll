/**
 * What CodeX asks the user. A phone says with `interactions` when it opens a chat that it can show more than the
 * confirmation of commands and file changes. Without such a phone the PC refuses the rest, so that no turn waits
 * for an answer that nobody can give.
 */
export const CODEX_INTERACTIONS_CAPABILITY = 'ofa.codex.interactions.v1'
/** A tool of an MCP server is confirmed like a command. CodeX itself asks for it with a form. */
export const CODEX_TOOL_APPROVAL_METHOD = 'item/mcpToolCall/requestApproval'

/**
 * The first allows what is asked for. The second also allows the same again until the end of the conversation. After
 * the last one CodeX stops its turn. A request says in `availableDecisions` which of them can be chosen.
 */
export type CodexDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'

/** What CodeX may do beyond the workspace if it is confirmed. It has names for some places, and a path can lie within one of them. */
export type CodexRequestedAccess =
  | { access: 'network' }
  | { access: 'read' | 'write' | 'deny'; path: string }
  | { access: 'read' | 'write' | 'deny'; place: 'root' | 'minimal' | 'project_roots' | 'tmpdir' | 'slash_tmp'; path?: string }
  /** Something this version does not know, as CodeX has written it. */
  | { access: 'other'; text: string }

/** One file that CodeX wants to change. A long change is cut, and says so. */
export interface CodexFileChange {
  path: string
  kind?: 'add' | 'delete' | 'update'
  movedTo?: string
  diff?: string
}

export interface CodexQuestion {
  id: string
  header?: string
  question: string
  /** Without options the answer is written. */
  options: ReadonlyArray<{ label: string; description?: string }>
  multiple?: true
  /** The answer can be written, instead of choosing one or in addition to it. */
  custom?: true
  /** What is written is neither shown nor kept. */
  secret?: true
  /** It can be left open. */
  optional?: true
}

export interface CodexQuestionAnswer {
  id: string
  /** The labels of the chosen options. */
  selected: readonly string[]
  custom?: string
}

/** Questions are a message in the chat. This is added to the event of that message. */
export interface CodexAskedQuestions {
  questions: readonly CodexQuestion[]
  /** CodeX does nothing else until it has the answers. Otherwise it goes on, and each question can be answered alone. */
  blocking?: true
  /** Who asks, if it is not CodeX itself, and why. */
  server?: string
  message?: string
  /** Only as long as the PC takes an answer. What was merely read from the history has none. */
  requestHandle?: string
  /** When the PC stops waiting, by its clock, and CodeX goes on without an answer. Only if CodeX does not insist on one. */
  endsAt?: number
  /** Nothing runs any more that could take the answer: it would begin a new turn. The user has to know that before. */
  startsTurn?: true
  /**
   * What has been answered so far, in the words that CodeX has received. Without words it was a secret. Empty if CodeX
   * has gone on without the answers it has waited for.
   */
  answers?: ReadonlyArray<{ id: string; text?: string }>
}
