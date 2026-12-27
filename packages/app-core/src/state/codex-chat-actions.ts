import { CODEX_TIMELINE_METHOD, type CodexTimelinePage, type CodexTimelineRecord } from '@dsh-remote/protocol'
import { strings } from '../locales/i18n'
import { browseScope, saveSessionMessagesSnapshot } from '../services/browse-memory'
import { codexThreadId } from '../services/codex'
import { pendingPrompts, settlePrompt } from '../services/pending-prompts'
import type { ChatItem, ChatMessage, RemoteSession } from '../types'
import type { CodexChat } from './codex-timeline'
import type { SessionAccess } from './session-runtime'
import { record } from './session-state'
import type { AppState } from './store-state'

const RESTART_DELAY_MS = 1_000
const PAGE_ATTEMPTS = 3

/** The part of the store that shows a chat, after the chat or the rows of this phone have changed. */
export function codexChatState(state: AppState, chat: CodexChat, shown: ChatItem[] = state.messages[chat.sessionId] ?? []): Partial<AppState> {
  const rows = chat.rows(shown, pendingPrompts(browseScope(state), chat.sessionId))
  return {
    ...(rows === state.messages[chat.sessionId] ? {} : { messages: { ...state.messages, [chat.sessionId]: rows } }),
    ...(chat.loaded && state.selectedSession?.sessionId === chat.sessionId ? chat.page() : {}),
  }
}

/** Keeps the rows for the next start of the app. There they only fill the screen until the PC has answered. */
export function saveCodexRows({ get }: SessionAccess, sessionId: string): void {
  const state = get()
  if (state.config?.baseUrl && state.selectedDevice?.identityKey) {
    saveSessionMessagesSnapshot(browseScope(state), sessionId, state.messages[sessionId] ?? [])
  }
}

/** A prompt that the PC shows has arrived, whatever became of the answer to it. */
export function settleArrivedPrompts(access: SessionAccess, chat: CodexChat): void {
  const scope = browseScope(access.get())
  const pending = pendingPrompts(scope, chat.sessionId)
  if (pending.length === 0) return
  const arrived = chat.promptIds()
  const settled = pending.filter(({ id }) => arrived.has(id))
  for (const { id } of settled) settlePrompt(scope, chat.sessionId, id)
  if (settled.length > 0) saveCodexRows(access, chat.sessionId)
}

/** The answer to these prompts got lost. The Host remembers which have arrived, even after it has started again. */
export function checkUnansweredPrompts({ get }: SessionAccess, sessionId: string): void {
  for (const { id, state } of pendingPrompts(browseScope(get()), sessionId)) if (state === 'unknown') void get().checkPromptReceipt(id)
}

/** Something is missing. The chat is opened again, unless the PC has sent something that this app cannot read. */
export function restartCodexChat({ get, set, runtime }: SessionAccess, wasLoaded: boolean): void {
  const session = get().selectedSession
  void runtime.closeActiveCodexStream()
  if (!wasLoaded || session === undefined) { set({ error: strings.runtime.codexInvalidResponse }); return }
  const generation = runtime.sessionLoadGeneration
  runtime.scheduleCodexRecovery(RESTART_DELAY_MS, () => {
    if (generation === runtime.sessionLoadGeneration && get().connection.phase === 'connected') {
      void get().openSession(session, { fillCompletedTurn: false })
    }
  })
}

/** Lets the PC look again at what CodeX has stored. What has changed arrives through the stream. */
export async function refreshCodexChat({ get, runtime }: SessionAccess, chat: CodexChat, target: RemoteSession): Promise<void> {
  const stream = runtime.activeCodexStream
  const running = runtime.activeCodexTimeline?.activeTurnId
  let state: Record<string, unknown>
  try {
    state = record(await runtime.connection.requireCodex().request(CODEX_TIMELINE_METHOD, { threadId: codexThreadId(target) }))
  } catch { return }
  if (stream === undefined || stream !== runtime.activeCodexStream) return
  runtime.flushPendingCodexFrames()
  // A turn that has begun since then is not over, and what has not arrived yet decides later.
  if (stream !== runtime.activeCodexStream || !chat.isAt(state) || get().busyAction === 'send-message'
    || runtime.activeCodexTimeline?.activeTurnId !== running) return
  const status = chat.activeTurnId === undefined ? 'idle' : 'active'
  if (status === 'active' && get().selectedSession?.running) return
  get().handleCodexFrames([{ method: 'thread/status/changed', params: { threadId: codexThreadId(target), status: { type: status } } }])
}

/** Loads the page before the loaded part. False if there is none, or if the chat keeps changing there. */
export async function loadOlderCodexPage(
  { get, set, runtime }: SessionAccess, chat: CodexChat, session: RemoteSession, current: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt += 1) {
    const before = chat.before()
    if (before === undefined) return false
    let page: CodexTimelinePage | undefined
    try {
      page = await runtime.connection.requireCodex().request(
        CODEX_TIMELINE_METHOD, { threadId: codexThreadId(session), before }, runtime.sessionReadAbort?.signal,
      ) as CodexTimelinePage
    } catch (error) {
      // The order has changed. The new one arrives through the stream.
      if (record(error).code !== 'REQUEST_CONFLICT') throw error
    }
    if (!current()) return false
    runtime.flushPendingCodexFrames()
    if (runtime.activeCodexChat !== chat || get().busyAction?.startsWith('session:')) return false
    if (page !== undefined && chat.prepend(page)) {
      set(state => codexChatState(state, chat))
      return true
    }
  }
  return false
}

/** Puts the complete text of a shortened message in its place. */
export async function loadWholeCodexMessage({ set, runtime }: SessionAccess, item: ChatMessage, signal: AbortSignal): Promise<void> {
  const chat = runtime.activeCodexChat
  const { remoteDetail } = item
  // Before the chat is open, its rows are only what the phone has kept.
  if (remoteDetail === undefined || chat?.sessionId !== item.sessionId) throw new Error(strings.comfort.toolUnavailable)
  const whole = await runtime.connection.requireCodex().request('dsh/historyDetail', remoteDetail, signal) as CodexTimelineRecord
  if (signal.aborted) return
  if (runtime.activeCodexChat !== chat) throw new Error(strings.comfort.toolUnavailable)
  chat.complete(remoteDetail.detailId, whole)
  set(state => codexChatState(state, chat))
}
