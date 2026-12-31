import type { CodexAskedQuestions, CodexDecision, CodexQuestion, CodexQuestionAnswer } from '@dsh-remote/protocol'
import * as Haptics from 'expo-haptics'
import { create } from 'zustand'
import { friendlyError, isApprovalNotFoundError } from '../lib/errors'
import { strings } from '../locales/i18n'
import type { ApprovalActivity, ChatItem } from '../types'
import { supportsCodexInteractions } from './codex-timeline'
import type { SessionAccess } from './session-runtime'
import type { AppState } from './store-state'

const MAX_DRAFTS = 32

export type CodexAnswer = { decision: CodexDecision } | { answers: readonly CodexQuestionAnswer[] }

interface CodexAnswers {
  /**
   * What the user has chosen or written so far. By request, so that nothing gets from one request into another. Only
   * in memory, because it can be a secret.
   */
  drafts: Readonly<Record<string, readonly CodexQuestionAnswer[]>>
  /** The answers that are on their way. */
  sending: Readonly<Record<string, CodexAnswer>>
}

/** The rows of a chat come and go while the user scrolls or opens another chat. This stays. */
export const useCodexAnswers = create<CodexAnswers>()(() => ({ drafts: {}, sending: {} }))

export const draftFor = (draft: readonly CodexQuestionAnswer[] | undefined, id: string): CodexQuestionAnswer =>
  draft?.find(answer => answer.id === id) ?? { id, selected: [] }

function change(requestHandle: string, { id }: CodexQuestion, next: (now: CodexQuestionAnswer) => Omit<CodexQuestionAnswer, 'id'>): void {
  useCodexAnswers.setState(({ drafts }) => {
    const { [requestHandle]: draft = [], ...others } = drafts
    const kept = Object.fromEntries(Object.entries(others).slice(1 - MAX_DRAFTS))
    return { drafts: { ...kept, [requestHandle]: [...draft.filter(answer => answer.id !== id), { ...next(draftFor(draft, id)), id }] } }
  })
}

const sent = (requestHandle: string): void => useCodexAnswers.setState(state => {
  const { [requestHandle]: _answer, ...sending } = state.sending
  return { sending }
})

const forget = (requestHandle: string): void => useCodexAnswers.setState(state => {
  const { [requestHandle]: _draft, ...drafts } = state.drafts
  return { drafts }
})

/** A question with one answer has either a choice or the user's own words. */
export const chooseOption = (requestHandle: string, question: CodexQuestion, label: string): void =>
  change(requestHandle, question, ({ selected, custom }) => {
    if (selected.includes(label)) return { selected: selected.filter(chosen => chosen !== label), custom }
    // In the order in which they were offered.
    return question.multiple
      ? { selected: question.options.flatMap(option => option.label === label || selected.includes(option.label) ? [option.label] : []), custom }
      : { selected: [label] }
  })

export const writeAnswer = (requestHandle: string, question: CodexQuestion, custom: string): void =>
  change(requestHandle, question, ({ selected }) => ({ selected: question.multiple || custom.trim() === '' ? selected : [], custom }))

/** What can be sent now. Undefined as long as CodeX needs more, or there is nothing yet. */
export function answersOf({ questions, blocking, answers: known = [] }: CodexAskedQuestions, draft?: readonly CodexQuestionAnswer[]): CodexQuestionAnswer[] | undefined {
  const open = questions.filter(({ id }) => !known.some(answer => answer.id === id))
  const answers = open.flatMap(({ id }): CodexQuestionAnswer[] => {
    const { selected, custom } = draftFor(draft, id)
    const isWritten = custom !== undefined && custom.trim() !== ''
    return selected.length === 0 && !isWritten ? [] : [{ id, selected, ...(isWritten ? { custom } : {}) }]
  })
  const isEnough = blocking ? open.every(({ id, optional }) => optional || answers.some(answer => answer.id === id)) : answers.length > 0
  return isEnough ? answers : undefined
}

export const isAllowed = (decision: CodexDecision): boolean => decision === 'accept' || decision === 'acceptForSession'

/**
 * Answers the request that the user has seen, whatever chat is open now. The chat it was seen in is sent along, and
 * the PC takes the answer only if the request belongs there. If it could not be sent, the card and the draft stay.
 */
export function createCodexAnswerActions({ get, set, runtime }: SessionAccess): Pick<AppState, 'answerCodex'> {
  return {
    async answerCodex(sessionId, requestHandle, answer) {
      if (useCodexAnswers.getState().sending[requestHandle]) return
      const waiting = () => get().messages[sessionId]?.find(row => openRequest(row) === requestHandle)
      // It may just have been answered on another device.
      runtime.flushPendingCodexFrames()
      const request = waiting()
      if (request === undefined) { set({ error: strings.errors.CODEX_APPROVAL_NOT_FOUND }); return }
      const settle = (result: Pick<ApprovalActivity, 'outcome' | 'decision'>) => set(({ messages }) => {
        const rows = messages[sessionId]
        return rows === undefined ? {} : {
          messages: { ...messages, [sessionId]: rows.map(row => row.kind === 'approval' && row.approvalId === requestHandle ? { ...row, ...result } : row) },
        }
      })
      set({ error: undefined })
      useCodexAnswers.setState(({ sending }) => ({ sending: { ...sending, [requestHandle]: answer } }))
      try {
        await runtime.connection.requireCodex().answer({
          requestHandle, ...answer, ...(supportsCodexInteractions(runtime.connection) ? { threadId: sessionId.slice('codex:'.length) } : {}),
        })
        const isRefused = 'decision' in answer && !isAllowed(answer.decision)
        // The PC may have said before that the request is over, but not who has answered it.
        if ('decision' in answer) settle({ outcome: isRefused ? 'rejected' : 'allowed-once', decision: answer.decision })
        // Nobody needs what is secret any more, or what the user has written before they skipped the question.
        if (isRefused || request.kind === 'question' && request.asked?.questions.some(({ secret }) => secret)) forget(requestHandle)
        await Haptics.notificationAsync(isRefused ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success)
      } catch (error) {
        const isOver = isApprovalNotFoundError(error)
        // The chat already says so.
        if (isOver && waiting() === undefined) return
        if (isOver) settle({ outcome: 'unavailable' })
        set({ error: friendlyError(error) })
      } finally {
        sent(requestHandle)
      }
    },
  }
}

/** The request in a row, if it still takes an answer. */
const openRequest = (row: ChatItem): string | undefined =>
  row.kind === 'approval' && row.outcome === undefined ? row.approvalId : row.kind === 'question' ? row.asked?.requestHandle : undefined
