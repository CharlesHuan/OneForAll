import type { CodexTimelineState } from '@dsh-remote/client-core'
import { browseKey, browseScope, capText, legacyCodexNativeId, saveSessionMessagesSnapshot } from '../services/browse-memory'
import { codexThreadId, readCodexHistoryPage } from '../services/codex'
import type { ChatItem, ChatMessage, RemoteSession } from '../types'
import { refreshCodexChat } from './codex-chat-actions'
import { foldHistory, settleTurnItems } from './event-reducer'
import { codexLivePromptTurn, isPendingInteraction, isTerminalLocalMessage, mergeHistoryAndLive, oldestSeq, reuseUnchangedChatItems, reconcileCodexEchoes, positionCodexOpeners } from './message-helpers'
import type { SessionAccess } from './session-runtime'
import { withActiveCodexTurn } from './session-state'

/** Trigger read-only Codex reconciliation after a catalog refresh when a live subscription may have missed turn completion. */
export function reconcileCodexSessionIfNeeded(
  access: SessionAccess,
  selected: RemoteSession,
  previousSelected?: RemoteSession,
): void {
  const { get, runtime } = access
  if (
    runtime.activeCodexStream !== undefined
    && get().codexReadySessionId === selected.sessionId
    && ((previousSelected?.sessionId === selected.sessionId && previousSelected.running)
      || selected.running
      || runtime.activeCodexTimeline?.activeTurnId !== undefined)
  ) {
    void reconcileActiveCodexSession(access, selected, runtime.connectionGeneration)
  }
}

/**
 * The first page after rows that only filled the screen: they were kept on the disk of the phone, or have the numbers of
 * a newer Host. The page replaces them. It lacks only what CodeX has not stored yet, and what was added on this phone.
 */
export function replacePlaceholders(page: ChatItem[], shown: readonly ChatItem[], placeholders: ReadonlySet<string>): ChatItem[] {
  const isPrompt = (item: ChatItem): item is ChatMessage => item.kind === 'message' && item.role === 'user'
  const idOf = (item: ChatItem) => legacyCodexNativeId(item) ?? item.id
  const turnsOf = (item: ChatItem) => [item.turn, item.kind === 'message' ? item.codexTurnId : undefined].filter(turn => turn !== undefined)
  const inTurnOf = (item: ChatItem, turns: readonly string[]) => turnsOf(item).some(turn => turns.includes(turn))
  const isReplaced = (item: ChatItem) => placeholders.has(item.id) && !isPendingInteraction(item)
    && (!item.id.startsWith('local:') || isPrompt(item) && item.sendState === undefined && item.codexTurnId !== undefined)
  // Each prompt of the page accounts for one that was shown. The PC does not send its files, and pictures only by reference.
  const prompts = page.filter(isPrompt)
  const sent = new Map<ChatItem, ChatMessage>()
  const found = new Set<ChatItem>()
  const isEqual = (prompt: ChatMessage, item: ChatMessage) => capText(prompt.text) === capText(item.text) && inTurnOf(item, turnsOf(prompt))
  for (const matches of [
    (prompt: ChatMessage, item: ChatMessage) => prompt.id === idOf(item),
    (prompt: ChatMessage, item: ChatMessage) => isEqual(prompt, item) && canBeSamePictures(prompt, item),
  ]) for (const item of shown) {
    if (!isPrompt(item) || !isReplaced(item) || found.has(item)) continue
    const index = prompts.findIndex(prompt => matches(prompt, item))
    if (index >= 0) { sent.set(prompts.splice(index, 1)[0]!, item); found.add(item) }
  }
  // If one side has more equal prompts of a turn, it is not certain which of them was shown. No files are better than wrong ones.
  const others = [...prompts, ...shown.filter(isPrompt).filter(item => isReplaced(item) && !found.has(item))]
  for (const [prompt, item] of sent) if (prompt.id !== idOf(item) && others.some(other => isEqual(item, other))) sent.delete(prompt)
  const ids = new Set(page.map(({ id }) => id))
  const turns = page.flatMap(turnsOf)
  const end = page.at(-1)
  const last = end !== undefined && shown.some(item => idOf(item) === end.id || inTurnOf(item, turnsOf(end)))
    ? shown.findLastIndex(item => ids.has(idOf(item)) || inTurnOf(item, turns)) : shown.length
  const kept = shown.flatMap((item, index): ChatItem[] => {
    if (!isReplaced(item)) return [item]
    const isNewer = index > last && legacyCodexNativeId(item) === undefined
    if (found.has(item) || !isNewer && !(isPrompt(item) && inTurnOf(item, turns))) return []
    return [{ ...item, nativeSeq: undefined, nativeOrderSeq: undefined, nativeRevisionSeq: undefined }]
  })
  return mergeHistoryAndLive(page.map(item => {
    const { files, images } = sent.get(item) ?? {}
    return !isPrompt(item) || !files && !images ? item
      : { ...item, ...(files && { files: item.files ?? files }), ...(images && { images: item.images ?? images }) }
  }), kept)
}

/** Not every Host says enough about its pictures to compare them. */
const canBeSamePictures = ({ images: left = [] }: ChatMessage, { images: right = [] }: ChatMessage) => left.length === right.length
  && left.every(({ contentSha256 }, index) => (contentSha256 ?? right[index]!.contentSha256) === (right[index]!.contentSha256 ?? contentSha256))

/** Synchronize both activeTurnId and idle status on a Codex timeline. */
export function syncActiveCodexTurn(
  timeline: CodexTimelineState,
  activeTurnId: string | undefined,
): CodexTimelineState {
  if (activeTurnId !== undefined) return withActiveCodexTurn(timeline, activeTurnId)
  const isBusy = timeline.session.status === 'running' || timeline.session.status === 'waiting'
  if (timeline.activeTurnId === undefined && !isBusy) return timeline
  return {
    ...timeline,
    activeTurnId: undefined,
    session: isBusy ? { ...timeline.session, status: 'idle' } : timeline.session,
  }
}

/**
 * Reconcile an open Codex subscription read-only against `dsh/sessionHistory`.
 * When `codex app-server` unloads an idle thread (`targeted_connections=0`),
 * mobile can miss `turn/completed` / `thread/status/changed` while keeping an
 * otherwise healthy encrypted transport and subscription open.
 */
export async function reconcileActiveCodexSession(
  access: SessionAccess,
  target: RemoteSession,
  expectedGeneration: number,
): Promise<void> {
  const { get, set, runtime } = access
  if (target.backend !== 'codex' || !runtime.connection.hasCodex()) return
  if (runtime.activeCodexChat !== undefined) return refreshCodexChat(access, runtime.activeCodexChat, target)
  runtime.flushPendingCodexFrames()
  const stream = runtime.activeCodexStream
  if (stream === undefined) return
  const timelineAtRead = runtime.activeCodexTimeline
  const sessionGeneration = runtime.sessionLoadGeneration
  const messagesAtRead = get().messages[target.sessionId]
  const threadId = codexThreadId(target)
  let history: Awaited<ReturnType<typeof readCodexHistoryPage>>
  try {
    history = await readCodexHistoryPage(runtime.connection.requireCodex(), threadId, undefined, 16)
  } catch {
    return
  }
  runtime.flushPendingCodexFrames()
  if (
    expectedGeneration !== runtime.connectionGeneration
    || sessionGeneration !== runtime.sessionLoadGeneration
    || stream !== runtime.activeCodexStream
    || timelineAtRead !== runtime.activeCodexTimeline
    || get().busyAction?.startsWith('session:')
    || get().busyAction === 'send-message'
    || get().messages[target.sessionId] !== messagesAtRead
    || get().selectedSession?.sessionId !== target.sessionId
    || get().connection.phase !== 'connected'
  ) {
    return
  }
  const activeTurnId = history.activeTurnId !== undefined
    && !runtime.isCodexTurnCompleted(threadId, history.activeTurnId)
    ? history.activeTurnId
    : undefined
  if (activeTurnId !== undefined) {
    if (runtime.activeCodexTimeline?.session.nativeId === threadId
      && runtime.activeCodexTimeline.activeTurnId === undefined) {
      runtime.activeCodexTimeline = syncActiveCodexTurn(runtime.activeCodexTimeline, activeTurnId)
    }
    set(state => {
      const active = state.selectedSession
      if (!active || active.sessionId !== target.sessionId) return {}
      const rowNeedsRunning = state.sessions.some(item => item.sessionId === target.sessionId && !item.running)
      if (active.running && !rowNeedsRunning) return {}
      const updated = { ...active, running: true }
      return {
        selectedSession: updated,
        sessions: state.sessions.map(item => item.sessionId === target.sessionId ? { ...item, running: true } : item),
      }
    })
    return
  }
  if (runtime.activeCodexTimeline?.session.nativeId === threadId) {
    runtime.activeCodexTimeline = syncActiveCodexTurn(runtime.activeCodexTimeline, undefined)
  }
  const snapshot = foldHistory(history.events, target.sessionId, true)
  const oldest = oldestSeq(history.events)
  const canPersistSnapshot = Boolean(get().config?.baseUrl && get().selectedDevice?.identityKey)
  const memoryScope = browseScope(get())
  let applied = false
  let retainedOlderPrefix = false
  set(state => {
    const active = state.selectedSession
    if (!active || active.sessionId !== target.sessionId || state.messages[target.sessionId] !== messagesAtRead) return {}
    applied = true
    const updated: RemoteSession = { ...active, running: false }
    const prevList = state.messages[target.sessionId]
    const { history: folded, live: existing } = reconcileCodexEchoes(snapshot, prevList ?? [])
    let nextCandidate: ChatItem[]
    retainedOlderPrefix = false
    if (folded.length > 0) {
      const foldedIds = new Set(folded.map(item => item.id))
      const firstOverlapIdx = existing.findIndex(item => foldedIds.has(item.id))
      const olderPrefix = firstOverlapIdx > 0
        ? existing.slice(0, firstOverlapIdx).filter(item => !(item.kind === 'message' && item.streaming))
        : []
      retainedOlderPrefix = olderPrefix.length > 0
      const tailExisting = firstOverlapIdx >= 0 ? existing.slice(firstOverlapIdx) : existing
      const preserved = tailExisting.filter(item => isTerminalLocalMessage(item)
        || (foldedIds.has(item.id) && item.kind === 'message' && item.role === 'user'
          && (item.files?.length || item.images?.length)))
      // Reconcile each observed prompt only once. A second text match could
      // consume a separate, identical steer beyond this history page.
      const unmatched = tailExisting.filter(item => codexLivePromptTurn(item) && !foldedIds.has(item.id))
      nextCandidate = settleTurnItems(positionCodexOpeners([...olderPrefix, ...mergeHistoryAndLive(folded, preserved), ...unmatched]))
    } else {
      nextCandidate = settleTurnItems(existing.map(item =>
        item.kind === 'message' && item.streaming ? { ...item, streaming: false }
          : item.kind === 'tool' && item.state === 'running' ? { ...item, state: 'finished' as const }
          : item))
    }
    const nextList = reuseUnchangedChatItems(prevList, nextCandidate)
    if (nextList !== prevList && canPersistSnapshot) {
      saveSessionMessagesSnapshot(memoryScope, target.sessionId, nextList)
    }
    return {
      selectedSession: updated,
      sessions: state.sessions.map(item => item.sessionId === target.sessionId ? { ...item, running: false } : item),
      ...(nextList === prevList ? {} : {
        messages: { ...state.messages, [target.sessionId]: nextList },
      }),
      ...(folded.length > 0 && !retainedOlderPrefix ? {
        historyHasMore: history.hasMore,
        oldestLoadedSeq: oldest,
      } : {}),
    }
  })
  if (applied && snapshot.length > 0 && !retainedOlderPrefix) {
    const pageScope = memoryScope + (get().compactHistory ? ':compact' : ':full')
    runtime.browsePages.set(browseKey(pageScope, target.sessionId), {
      oldestLoadedSeq: oldest,
      historyHasMore: history.hasMore,
    })
    if (runtime.browsePages.size > 32) runtime.browsePages.delete(runtime.browsePages.keys().next().value!)
  }
}
