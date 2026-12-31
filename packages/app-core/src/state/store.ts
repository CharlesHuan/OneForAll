import { EMPTY_ROUTES } from '../services/server-route'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { browseKey, browseScope } from '../services/browse-memory'
import { chatImageAttachmentReference, createChatImageLoader, hasContentId, invalidImage, type ChatImageLoader } from '../services/chat-image-loader'
import { codexImageReads, SMALL_IMAGE_BYTES } from '../services/chat-image-reads'
import { codexThreadId, loadCodexRateLimits } from '../services/codex'
import { loadAntigravityUsage } from '../services/antigravity-usage'
import { loadCodexWriterStatus } from '../services/codex-writer-status'
import { cursorNativeId, foldAcpHistory, readAcpHistory } from '../services/cursor'
import { loadWorkspacePreview, MAX_PREVIEW_BYTES } from '../services/workspace-file-preview'
import type { ChatImage, RemoteSession } from '../types'
import { create } from 'zustand'
import { getActiveLanguage } from '../locales/i18n'
import { promptFeatures } from '../lib/prompt-features'
import { DEFAULT_CHAT_APPEARANCE } from '../ui/theme'
import { DEFAULT_EVA_THEME } from '../ui/eva-theme'
import { createAccountActions } from './account-actions'
import { reconcileCodexSessionIfNeeded } from './codex-reconcile'
import { createConnectionActions } from './connection-actions'
import { createPreferenceActions } from './preference-actions'
import { createCodexAnswerActions, forgetSecretsInTime } from './codex-answers'
import { createPromptActions } from './prompt-actions'
import { createScheduleActions } from './schedule-actions'
import { ACP_PAGE_SIZE, acpClientForBackend, createSessionActions, hasAcpBackendFor } from './session-actions'
import { createSessionEventActions } from './session-event-actions'
import { SessionRuntime } from './session-runtime'
import type { AppState } from './store-state'
import { disconnected } from './store-state'
import { createWorkspaceActions } from './workspace-actions'

const runtime: SessionRuntime = new SessionRuntime({
  get: (): AppState => useAppStore.getState(),
  set: partial => useAppStore.setState(partial),
})

/** Only exposes the authenticated native carrier of the current connection. */
export const requireProxy = () => runtime.connection.requireProxy()
export const requireSessionTools = (sessionId?: string) => runtime.connection.requireSessionTools(sessionId)
export const requireBotClient = () => runtime.connection.requireBotClient()
export const requireConnectionRpc = () => runtime.connection.createRpcCaller()
export const refreshCodexModels = (sessionId: string) => runtime.refreshCodexModels(sessionId)
export const supportsCodexServiceTier = () => runtime.connection.supportsCodexServiceTier?.() === true
export const readCodexRateLimits = async (signal: AbortSignal) => loadCodexRateLimits(runtime.connection.requireCodex(), signal)
export const readAntigravityUsage = async (signal: AbortSignal, force = false) => loadAntigravityUsage(runtime.connection.requireAntigravity(), signal, force)
export const supportsCodexWriterStatus = () => runtime.connection.supportsCodexWriterStatus?.() === true
export const hostPromptFeatures = (backend?: string) => promptFeatures(runtime.connection, backend)
export const readCodexWriterStatus = async (threadId: string, signal: AbortSignal) => loadCodexWriterStatus(
  runtime.connection.requireCodex(), threadId, signal, supportsCodexWriterStatus(),
)
export const getConnectionGeneration = () => runtime.connectionGeneration
export const supportsPushWake = () => runtime.connection.supportsPushWake?.() === true

export const stopConnectionRecovery = () => runtime.connection.stopRecovery().catch(() => undefined)

export const useAppStore = create<AppState>((set, get) => ({
  ...createConnectionActions({ set, get, runtime }),
  ...createSessionActions({ set, get, runtime }),
  ...createPromptActions({ set, get, runtime }),
  ...createCodexAnswerActions({ set, get, runtime }),
  ...createSessionEventActions({ set, get, runtime }),
  ...createAccountActions({ set, get }),
  ...createPreferenceActions({ set, get, runtime }),
  ...createScheduleActions({
    set,
    get,
    runtime,
    getConnectionGeneration: () => runtime.connectionGeneration,
  }),
  ...createWorkspaceActions({
    set, get, connection: runtime.connection,
    getConnectionGeneration: () => runtime.connectionGeneration,
    closeActiveCursorStream: notifyRemote => runtime.closeActiveCursorStream(notifyRemote),
    reconcileCodexSession: (selected, previousSelected) =>
      reconcileCodexSessionIfNeeded({ get, set, runtime }, selected, previousSelected),
  }),
  bootPhase: 'loading',
  routes: EMPTY_ROUTES,
  devices: [],
  connection: disconnected,
  connectionProbeOrder: [],
  hostSessionEvents: false,
  hostWorkspaceGit: false,
  codexAvailable: false,
  cursorAvailable: false,
  antigravityAvailable: false,
  piAvailable: false,
  opencodeAvailable: false,
  claudeAvailable: false,
  hermesAvailable: false,
  kimiAvailable: false,
  customAcpBackends: [],
  workspaceCatalog: undefined,
  workspaces: [],
  favoriteWorkspaces: [],
  recentWorkspaces: [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  sessions: [],
  currentWorkSessionIds: [],
  messages: {},
  sessionLifecycles: {},
  sessionProjectionSeqs: {},
  feedbackBySession: {},
  modelSelecting: false,
  permissionSelecting: false,
  agentPresetOptions: undefined,
  agentPresetLoading: false,
  agentPresetSelecting: false,
  agentTeamToggling: false,
  historyHasMore: false,
  historyTurnIncomplete: false,
  historyLoadingOlder: false,
  previewImageUri: undefined,
  setPreviewImageUri(uri?: string) {
    set({ previewImageUri: uri })
  },
  scheduleTasks: [],
  scheduleLoading: false,
  scheduleError: undefined,
  transportPreference: 'auto',
  languagePreference: 'system',
  language: getActiveLanguage(),
  compactHistory: false,
  themePreference: 'system',
  evaTheme: DEFAULT_EVA_THEME,
  chatAppearance: { ...DEFAULT_CHAT_APPEARANCE },
  activityDockMode: 'compact',
  quickPromptActionMode: 'fill',
  busySendMode: 'queue',
  memberShortcutScopes: [],
  membershipLinkHiddenUntil: 0,
  statusBarVisible: true,
  defaultPermissionPreset: 'default',
  authPhase: 'idle',
  refreshing: false,
  reauthRequired: false,
  clearError() {
    set({ error: undefined })
  },
}))

forgetSecretsInTime(useAppStore)

export const readToolHistoryDetail = async (params: {threadId: string; detailId: string}, signal: AbortSignal): Promise<unknown> => {
  return runtime.connection.requireCodex().request('dsh/historyDetail', params, signal)
}

export const chatImageConnectionGeneration = () => runtime.connectionGeneration

/** A renderer cannot carry a Host/session image request across navigation or reconnection. */
export function sessionChatImageLoader(session: RemoteSession): ChatImageLoader {
  const generation = runtime.connectionGeneration
  const proxy = runtime.connection.requireProxy()
  const acpAttachments = new Map<string, ChatImage>()
  let acpHistoryExhausted = false
  let acpNextBeforeSeq: number | undefined
  let acpPageFlight: Promise<void> | undefined
  const fetchNextAcpAttachmentPage = (backend: string): Promise<void> => {
    if (acpPageFlight !== undefined) return acpPageFlight
    const acpClient = acpClientForBackend(runtime.connection, backend)
    const nativeId = cursorNativeId(session)
    const cursorBefore = acpNextBeforeSeq
    const pending = (async () => {
      let events: unknown[] = []
      if (typeof acpClient.loadSessionDetails === 'function') {
        const paginated = acpClient.supportsHistoryPagination?.() === true
        const details = paginated
          ? await readAcpHistory(acpClient, nativeId, backend, undefined, {
            maxMessages: ACP_PAGE_SIZE,
            ...(cursorBefore === undefined ? {} : { beforeSeq: cursorBefore }),
          })
          : await readAcpHistory(acpClient, nativeId, backend)
        events = details.events
        if (paginated && details.hasMore === true && typeof details.oldestSeq === 'number'
          && (cursorBefore === undefined || details.oldestSeq < cursorBefore)) {
          acpNextBeforeSeq = details.oldestSeq
        } else {
          acpHistoryExhausted = true
        }
      } else {
        const result = await acpClient.transferCall('dsh/sessionHistory', { sessionId: nativeId, backend })
        if (typeof result === 'object' && result !== null && Array.isArray((result as { events?: unknown }).events)) {
          events = (result as { events: unknown[] }).events
        }
        acpHistoryExhausted = true
      }
      for (const item of foldAcpHistory(events, session.sessionId)) {
        if (item.kind !== 'message' && item.kind !== 'tool') continue
        for (const candidate of item.images ?? []) {
          if (candidate.attachmentId !== undefined && candidate.uri?.startsWith('data:')) {
            acpAttachments.set(candidate.attachmentId, candidate)
          }
        }
      }
    })().finally(() => {
      if (acpPageFlight === pending) acpPageFlight = undefined
    })
    acpPageFlight = pending
    return pending
  }
  const loadAcpAttachment = async (backend: string, attachmentId: string): Promise<ChatImage | undefined> => {
    const cached = acpAttachments.get(attachmentId)
    if (cached !== undefined) return cached
    for (let page = 0; page < 100 && !acpHistoryExhausted; page += 1) {
      await fetchNextAcpAttachmentPage(backend)
      const hit = acpAttachments.get(attachmentId)
      if (hit !== undefined) return hit
    }
    return acpAttachments.get(attachmentId)
  }
  const assertCurrent = () => {
    const state = useAppStore.getState()
    if (runtime.connectionGeneration !== generation || state.connection.phase !== 'connected'
      || runtime.connection.requireProxy() !== proxy
      || state.selectedSession?.sessionId !== session.sessionId) throw new Error('Image connection expired')
  }
  const largeCodexImage = (image: ChatImage) => image.bytes === undefined || image.bytes > SMALL_IMAGE_BYTES
  const load = createChatImageLoader({
    sessionId: session.sessionId,
    assertCurrent,
    attachment: async (sessionId, image, signal) => {
      if (session.backend === 'codex') {
        if (image.attachmentId === undefined) throw new Error('Image attachment unavailable')
        return runtime.connection.requireCodex().request('dsh/sessionAttachment', {
          threadId: codexThreadId(session), attachmentId: image.attachmentId,
        }, signal, largeCodexImage(image))
      }
      if (isAcpManagedBackend(session.backend)) {
        if (image.attachmentId === undefined || !hasAcpBackendFor(runtime.connection, session.backend)) {
          throw new Error('Image attachment unavailable')
        }
        const candidate = await loadAcpAttachment(session.backend, image.attachmentId)
        if (candidate?.uri === undefined) throw new Error('Image attachment unavailable')
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/u.exec(candidate.uri)
        if (!match) throw new Error('Image attachment unavailable')
        return {
          attachment: {
            attachmentId: image.attachmentId,
            mediaType: candidate.mediaType ?? match[1],
            ...(candidate.bytes !== undefined ? { bytes: candidate.bytes } : {}),
            ...(candidate.width !== undefined ? { width: candidate.width } : {}),
            ...(candidate.height !== undefined ? { height: candidate.height } : {}),
            ...(candidate.name !== undefined ? { name: candidate.name } : {}),
          },
          data: match[2],
        }
      }
      if (session.backend !== undefined && session.backend !== 'harness') throw new Error('Image attachment unavailable')
      return runtime.connection.readSessionImageAttachment(sessionId, chatImageAttachmentReference(image), signal)
    },
    workspace: (path, signal) => {
      if (session.backend === 'codex') throw new Error('Image preview unavailable')
      return loadWorkspacePreview(runtime.connection.requireSessionTools(session.sessionId), session.sessionId, path, 'image', signal)
    },
  })
  if (session.backend !== 'codex') return load
  const scope = browseScope(useAppStore.getState())
  let confirming: Promise<unknown> | undefined
  /** The Host checks its workspaces for every read. A picture kept from an earlier read needs the same answer. */
  const confirm = () => confirming ??= (async () => {
    await runtime.connection.requireCodex().request('thread/read', { threadId: codexThreadId(session), includeTurns: false })
    assertCurrent()
  })().finally(() => { confirming = undefined })
  return async (image, signal) => {
    if (image.attachmentId === undefined || image.uri?.startsWith('data:')) return load(image, signal)
    assertCurrent()
    // A CodeX chat shows its own pictures only, so the read, the key and the access check always mean the same chat.
    if ((image.sessionId ?? session.sessionId) !== session.sessionId) throw invalidImage('invalid')
    if ((image.bytes ?? 0) > MAX_PREVIEW_BYTES) throw invalidImage('bytes-too-large', { maxBytes: MAX_PREVIEW_BYTES })
    return codexImageReads.load({
      key: hasContentId(image) ? browseKey(scope, JSON.stringify([session.sessionId, image.attachmentId])) : undefined,
      connection: generation, large: largeCodexImage(image), signal, confirm,
      read: current => load(image, current),
    })
  }
}
