import { cursorNativeId, finalizeAssistantLive, foldAcpHistory, mergeAcpHistoryAndLive, readAcpHistory } from '../services/cursor'
import { browseScope, saveSessionMessagesSnapshot, useBrowseMemory } from '../services/browse-memory'
import { friendlyError, isSessionAuthError, RemoteApiError } from '../lib/errors'
import { automaticPreferredTransports, initialProbeTransports } from '../lib/network-route'
import { invalidateCatalogMetadata, registerAcpBackendId } from '../lib/session-backend'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { strings as zhCN } from '../locales/i18n'
import { connectionFailure, connectionLog } from '../services/connection-log'
import { backupRouteFor, connectionPaths, orderedPaths, realmUrl, serverRouteFor, type RoutePath } from '../services/server-route'
import { hasWorkspaceUpload } from '../services/workspace-upload-activity'
import { authenticateBackup, findBackupHost, matchesPinnedHost } from '../services/backup-session'
import { serverSession } from '../services/server-session'
import type { AuthenticatedServer } from '../services/server-session-manager'
import { sessionFileStatCache } from '../services/file-stat-cache'
import { saveLastConnectedDeviceId } from '../services/storage'
import { useAttentionStore } from './attention-store'
import { reconcileActiveCodexSession } from './codex-reconcile'
import { settleTurnItems } from './event-reducer'
import { isPendingInteraction, isTerminalLocalMessage } from './message-helpers'
import { ACP_PAGE_SIZE, acpClientForBackend, resolveAcpHistoryPage } from './session-actions'
import type { SessionAccess } from './session-runtime'
import type { AppState } from './store-state'
import { disconnected } from './store-state'

/** Connection actions use the store's single connection/session runtime. */
const PREFERRED_RETRY_DELAY_MS = 30_000

function enrolled(state: AppState): string[] {
  if (!state.backupEnrolled || !state.routes.autoSwitch) return []
  return state.enrolledBackups?.length ? state.enrolledBackups : [state.routes.backupUrl].filter(Boolean)
}

export function createConnectionActions({ get, set, runtime }: SessionAccess): Pick<AppState,
  'connectDevice' | 'reconnect' | 'resumeConnection' | 'preferPrimary' | 'refreshConnectionNetworkDetails' | 'disconnect' | 'setOffline'> {
  let nextProbeAt = 0
  let primaryProbe: Promise<void> | undefined
  let checkedDuringOutage = false
  return {
    async connectDevice(device, options = {}) {
      const { config, identity } = get()
      if (config === undefined || identity === undefined) return false
      const generation = ++runtime.connectionGeneration
      ++runtime.sessionLoadGeneration
      runtime.sessionReadAbort?.abort()
      runtime.clearHarnessCatalogSync()
      sessionFileStatCache.clear()
      const memory = useBrowseMemory.getState()
      const scope = browseScope({...get(), selectedDevice: device})
      const cached = device.trusted ? memory.catalogs[scope] : undefined
      // Register cached custom backend prefixes before the first Harness refresh.
      for (const item of [...(cached?.workspaces ?? []), ...(cached?.sessions ?? [])]) {
        if (item.backend !== undefined) registerAcpBackendId(item.backend)
      }
      const previousHost = get().selectedDevice
      const sameHost = previousHost?.deviceId === device.deviceId && previousHost.identityKey === device.identityKey
      if (!sameHost) {
        runtime.codexModelSelections.clear()
        runtime.webRtcFallbackStreak = 0
        runtime.offlineOnlySessionIds.clear()
        runtime.clearCompletedCodexTurns()
        runtime.clearCodexChats()
      }
      // reconnect() marks recovery before delegating here. A direct connect starts
      // a new usage lifecycle even when choosing the same Host again.
      const recovering = sameHost && get().connection.phase === 'reconnecting'
      // In-memory catalogs belong to one Host; keep them only across its reconnect.
      set(state => ({
        ...(!recovering ? { currentWorkSessionIds: [] } : {}),
        ...(!sameHost ? { selectedSession: undefined, messages: {}, feedbackBySession: {}, relayOnlyUntil: undefined } : {}),
        sessionLifecycles: {},
        sessionProjectionSeqs: {},
        permissionSelecting: false,
        modelSelecting: false,
        agentPresetSelecting: false,
        agentPresetLoading: false,
        agentTeamToggling: false,
        busyAction: undefined,
        codexReadySessionId: undefined,
        selectedDevice: device,
        connection: { phase: 'connecting', stats: { mode: 'Disconnected', connected: false } },
        connectionStage: 'authenticating',
        routeAttempts: [],
        remoteRoute: undefined, activeRouteUrl: undefined,
        connectionProbeOrder: [],
        connectionNetworkDetails: undefined,
        hostDescriptor: undefined,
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
        workspaceCatalog: undefined,
        workspaces: sameHost ? state.workspaces : cached?.workspaces ?? [],
        sessions: sameHost ? state.sessions : cached?.sessions ?? [],
        archivedSessionIds: sameHost ? state.archivedSessionIds : cached?.archivedSessionIds ?? [],
        pinnedSessionIds: sameHost ? state.pinnedSessionIds : cached?.pinnedSessionIds ?? [],
        sessionModels: undefined,
        error: undefined,
      }))
      if (!sameHost) void useAttentionStore.getState().detachConnection()
      try {
        await runtime.connection.prepareConnection(recovering)
        if (generation !== runtime.connectionGeneration) return false
        await runtime.closeActiveCodexStream(false)
        await runtime.closeActiveCursorStream(false)
        if (generation !== runtime.connectionGeneration) return false
        // Automatic recovery keeps retrying while offline. One check per outage
        // is enough; a manual retry or a new network can check again right away.
        if (get().routes?.subscription && (!options.automatic || !checkedDuringOutage)) {
          checkedDuringOutage = true
          await get().refreshRouteSubscription()
        }
        if (generation !== runtime.connectionGeneration || get().config !== config || get().identity !== identity) return false
        const route = serverRouteFor(config.baseUrl)
        const attach = async (path: RoutePath, backup?: AuthenticatedServer) => {
          const transportGateway = path.url
          const carrier = backup ? backupRouteFor(backup.api.baseUrl) : route
          const ensureCurrent = () => {
            if (generation !== runtime.connectionGeneration) throw new Error('The connection attempt was superseded.')
          }
          const sameServer = async () => {
            ensureCurrent()
            const authenticated = backup === undefined
              ? await serverSession.authenticate(config.baseUrl, identity)
              : await authenticateBackup(config, identity, backup.api.baseUrl)
            ensureCurrent()
            if (authenticated === undefined) throw new RemoteApiError('AUTH_REQUIRED', 'Backup enrollment is no longer valid.')
            return authenticated
          }
          const { credentials } = backup ?? await sameServer()
          const lane: NonNullable<AppState['remoteRoute']> = backup ? 'backup' : transportGateway === config.baseUrl ? 'primary' : 'lan'
          connectionLog('connect', { phase: 'starting', lane })
          const direct = !options.forceRelay && path.direct && (get().relayOnlyUntil ?? 0) <= Date.now()
          const preferredTransports = direct ? automaticPreferredTransports('unknown') : ['relay'] as const
          ensureCurrent()
          set({ connectionStage: 'transport', connectionProbeOrder: initialProbeTransports(preferredTransports) })
          let ready = false
          let closedBeforeReady = false
          await runtime.connection.connect(
            transportGateway,
            identity,
            device,
            credentials.accessToken,
            frame => runtime.enqueueMuxFrame(generation, frame),
            {
              refreshAccessToken: async () => {
                const session = await sameServer()
                return session.credentials.accessToken
              },
              preferredTransports: [...preferredTransports],
              forceRelay: !direct,
              liveTransportUpgrade: direct,
              fetchIceServers: direct ? async id => (await sameServer()).api.turnCredentials(id, transportGateway) : undefined,
              onOpencodeArchived: nativeId => {
                if (generation !== runtime.connectionGeneration) return
                const sessionId = `opencode:${nativeId}`
                invalidateCatalogMetadata(runtime.connection, 'opencode')
                set(state => ({
                  sessions: state.sessions.filter(item => item.sessionId !== sessionId),
                  workspaces: state.workspaces.map(workspace => ({ ...workspace, sessionIds: workspace.sessionIds.filter(id => id !== sessionId) })),
                  pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => id !== sessionId),
                }))
                if (get().workspaceCatalog?.backend === 'opencode') void get().refreshWorkspaces('opencode')
              },
              onSecureHandshake: () => {
                if (generation !== runtime.connectionGeneration) return
                set(state => ({
                  connectionStage: 'secure', connection: {
                    ...state.connection, stats: runtime.connection.getStats() ?? state.connection.stats,
                  }
                }))
              },
              onClose: closeOptions => {
                if (generation !== runtime.connectionGeneration) return
                if (!ready) {
                  closedBeforeReady = true
                  return
                }
                carrier?.invalidate(transportGateway)
                // Drop local stream handles so reconnect opens a fresh stream.
                void runtime.closeActiveCodexStream(false)
                void runtime.closeActiveCursorStream(false)
                runtime.clearHarnessCatalogSync()
                if (get().connection.phase !== 'disconnected') {
                  ++runtime.connectionGeneration
                  ++runtime.sessionLoadGeneration
                  set({
                    connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: zhCN.runtime.hostClosed,
                      retryable: closeOptions?.retryable !== false || (backup !== undefined && closeOptions?.deviceRevoked === true) },
                    connectionStage: undefined,
                    remoteRoute: undefined, activeRouteUrl: undefined,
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
                    permissionSelecting: false,
                    modelSelecting: false,
                    agentPresetSelecting: false,
                    agentPresetLoading: false,
                    agentTeamToggling: false,
                    busyAction: undefined,
                  })
                }
                void useAttentionStore.getState().detachConnection(generation)
              },
            },
          )
          ensureCurrent()
          set({ connectionStage: 'loading' })
          const proxy = runtime.connection.requireProxy()
          // Catalogs belong to the category the user opens, not connection setup.
          const hostDescriptor = await proxy.hostDescribe()
          const connectionNetworkDetails = await runtime.connection.getNetworkDetails().catch(() => undefined)
          ensureCurrent()
          if (closedBeforeReady) throw new RemoteApiError('CONNECTION_FAILED', 'The link closed during setup.', undefined, true)
          const connectedStats = runtime.connection.getStats() ?? { mode: 'Relay', connected: true }
          ready = true
          return { hostDescriptor, connectionNetworkDetails, connectedStats, lane, transportGateway }
        }

        // Anonymous probes may run concurrently. Authenticated sockets must
        // be opened serially, because a second hello can evict the first.
        const paths = route
          ? await connectionPaths(route, enrolled(get()))
          : [{ url: config.baseUrl, realm: 'main', anchor: true, direct: false, overlay: false }]
        if (generation !== runtime.connectionGeneration) return false
        // Only reorder candidates which passed the existing registration and routing checks.
        const configured = route ? orderedPaths(route.settings) : paths
        const preferred = paths.findIndex(p => p.url === options.preferredUrl)
        if (preferred > 0) paths.unshift(...paths.splice(preferred, 1))
        type Attempt = NonNullable<AppState['routeAttempts']>[number]
        const record = (url: string, started: number, reason?: Attempt['reason']) => {
          const number = configured.findIndex(p => p.url === url) + 1
          const stage = reason ? get().connectionStage ?? 'transport' : 'ready'
          const duration = Math.max(0, Date.now() - started)
          connectionLog('connect', { attempt: number, stage, phase: reason ? 'failed' : 'ready', reason, durationMs: duration })
          set(state => ({ routeAttempts: [...(state.routeAttempts ?? []), { number, stage, duration, reason }] }))
        }
        let connected: Awaited<ReturnType<typeof attach>> | undefined
        let primaryFailure: unknown
        const revoked = new Set<string>()
        for (const path of paths) {
          if (generation !== runtime.connectionGeneration) return false
          const secondary = path.realm !== 'main'
          const server = secondary && route ? realmUrl(route.settings, path.realm) : config.baseUrl
          if (revoked.has(server)) continue
          const started = Date.now()
          set({ connectionStage: 'authenticating' })
          try {
            const backup = secondary ? await findBackupHost(config, identity, device, server) : undefined
            if (generation !== runtime.connectionGeneration) return false
            if (secondary && (!backup || backup.api.baseUrl !== server)) {
              record(path.url, started, 'unverified')
              backupRouteFor(server)?.invalidate(path.url)
              continue
            }
            connected = await attach(path, backup)
            record(path.url, started)
            break
          } catch (error) {
            if (generation !== runtime.connectionGeneration) return false
            record(path.url, started, connectionFailure(error))
            if (!secondary) primaryFailure = error
            if (isSessionAuthError(error)) {
              if (!secondary) throw error
              // An independent registration cannot revoke the main session.
              revoked.add(server)
              const others = enrolled(get()).filter(url => url !== server)
              set({ backupEnrolled: others.length > 0, enrolledBackups: others })
            } else {
              (secondary ? backupRouteFor(server) : route)?.invalidate(path.url)
            }
            await runtime.connection.close({ preserveRecovery: recovering })
            if (generation !== runtime.connectionGeneration) return false
          }
        }
        if (!connected) throw primaryFailure ?? new RemoteApiError('CONNECTION_FAILED', 'Remote unavailable.', undefined, true)
        const { hostDescriptor, connectionNetworkDetails, connectedStats, lane, transportGateway } = connected
        if (generation !== runtime.connectionGeneration) return false
        nextProbeAt = options.preferredUrl === transportGateway ? Infinity : Date.now() + PREFERRED_RETRY_DELAY_MS
        checkedDuringOutage = false
        runtime.webRtcFallbackStreak = 0
        set({
          hostDescriptor,
          hostSessionEvents: runtime.connection.hasSessionEvents(),
          hostWorkspaceGit: runtime.connection.hasWorkspaceGit?.() ?? false,
          codexAvailable: runtime.connection.hasCodex(),
          cursorAvailable: runtime.connection.hasCursor(),
          antigravityAvailable: runtime.connection.hasAntigravity(),
          piAvailable: runtime.connection.hasPi(),
          opencodeAvailable: runtime.connection.hasOpencode(),
          claudeAvailable: runtime.connection.hasClaude(),
          hermesAvailable: runtime.connection.hasHermes(),
          kimiAvailable: runtime.connection.hasKimi(),
          customAcpBackends: runtime.connection.customAcpBackends?.() ?? [],
          connectionStage: 'ready',
          connectionNetworkDetails,
          remoteRoute: lane, activeRouteUrl: transportGateway,
          lastConnectedDeviceId: device.deviceId,
          pendingAutoConnectDeviceId: undefined,
          connection: { phase: 'connected', stats: connectedStats },
          ...(connectedStats.mode !== 'Relay' && connectedStats.mode !== 'Disconnected' ? { relayOnlyUntil: undefined } : {}),
        })
        runtime.connectionStartedAt = Date.now()
        void useAttentionStore.getState().attachConnection({
          hostId: device.deviceId,
          generation,
          advertisedSupported: runtime.connection.hasAttentionInbox?.() === true,
          client: runtime.connection.getAttentionClient?.(),
        })
        await saveLastConnectedDeviceId(device.deviceId)
        if (!recovering && generation === runtime.connectionGeneration && get().connection.phase === 'connected') {
          const selected = get().selectedSession
          if (
            selected !== undefined
            && runtime.offlineOnlySessionIds.has(selected.sessionId)
            && !get().busyAction?.startsWith('session:')
            && get().busyAction !== 'send-message'
          ) {
            void get().openSession(selected)
          }
        }
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) return false
        connectionLog('connect', { phase: 'failed', stage: get().connectionStage })
        const needsReauth = isSessionAuthError(error)
        await runtime.connection.close({ preserveRecovery: recovering && !needsReauth })
        if (needsReauth) {
          await get().requireReauth(friendlyError(error))
          return false
        }
        const message = friendlyError(error)
        const errorCode = error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string'
          ? (error as Error & { code: string }).code
          : undefined
        const retryable = error instanceof Error && typeof (error as Error & { retryable?: unknown }).retryable === 'boolean'
          ? (error as Error & { retryable: boolean }).retryable
          : undefined
        set({
          connection: {
            phase: 'offline',
            stats: { mode: 'Disconnected', connected: false },
            error: message,
            ...(errorCode !== undefined ? { errorCode } : {}),
            ...(retryable !== undefined ? { retryable } : {}),
          },
          connectionStage: get().routeAttempts?.at(-1)?.stage ?? get().connectionStage,
          remoteRoute: undefined, activeRouteUrl: undefined,
          hostWorkspaceGit: false,
          codexAvailable: false,
          cursorAvailable: false,
          antigravityAvailable: false,
          piAvailable: false,
          opencodeAvailable: false,
          claudeAvailable: false,
          hermesAvailable: false,
          kimiAvailable: false,
          error: message,
        })
        return false
      }
    },

    preferPrimary(force) {
      if (primaryProbe) return primaryProbe
      const generation = runtime.connectionGeneration
      const eligible = (state: AppState) => state.routes.autoSwitch
        && !hasWorkspaceUpload() && (state.routes.paths ? !!state.activeRouteUrl :
          state.remoteRoute === 'backup' || (state.remoteRoute === 'primary' && !!state.routes.lanUrl))
        && state.connection.phase === 'connected' && state.selectedDevice?.trusted === true
        && !state.selectedSession?.running && state.busyAction === undefined
        && (state.selectedSession === undefined || !(state.messages[state.selectedSession.sessionId] ?? []).some(isPendingInteraction))
        && !state.permissionSelecting && !state.modelSelecting && !state.agentPresetSelecting
      const state = get()
      const { config, identity, selectedDevice } = state
      if (!eligible(state) || !config || !identity || !selectedDevice || (!force && Date.now() < nextProbeAt)) {
        return Promise.resolve()
      }
      nextProbeAt = Date.now() + PREFERRED_RETRY_DELAY_MS
      const task = (async () => {
        const route = serverRouteFor(config.baseUrl)
        if (!route) return
        const preferred = (await connectionPaths(route, enrolled(state)))[0]
        if (!preferred || preferred.url === (state.activeRouteUrl ?? (state.remoteRoute === 'primary' ? config.baseUrl : undefined))
          || generation !== runtime.connectionGeneration) return
        if (preferred.realm !== 'main') {
          const backup = await findBackupHost(config, identity, selectedDevice, realmUrl(route.settings, preferred.realm))
          if (!backup) return
        } else {
          const primary = await serverSession.authenticate(config.baseUrl, identity)
          const descriptor = await primary.api.deviceFor(selectedDevice.deviceId)
          if (!descriptor.online || !matchesPinnedHost(selectedDevice, descriptor)) return
        }
        const current = get()
        if (generation !== runtime.connectionGeneration || current.config !== config || current.identity !== identity
          || serverRouteFor(config.baseUrl) !== route || current.selectedDevice?.deviceId !== selectedDevice.deviceId
          || current.selectedDevice.identityKey !== selectedDevice.identityKey || !eligible(current)) return
        await get().reconnect()
      })().catch(() => undefined)
      primaryProbe = task
      void task.finally(() => { if (primaryProbe === task) primaryProbe = undefined })
      return task
    },

    reconnect(options = {}) {
      if (runtime.reconnectFlight !== undefined) return runtime.reconnectFlight
      if (options.preferredUrl && (hasWorkspaceUpload() || get().busyAction || get().selectedSession?.running ||
          !get().routes.autoSwitch || !orderedPaths(get().routes).some(p => p.url === options.preferredUrl))) {
        return Promise.resolve(false)
      }
      const device = get().selectedDevice
      const phase = get().connection.phase
      if (device === undefined || phase === 'connecting' || phase === 'reconnecting') return Promise.resolve(false)
      set(state => ({ connection: { ...state.connection, phase: 'reconnecting', error: undefined } }))
      const choice = runtime.sessionReadAbort
      const task = (async () => {
        if (!await get().connectDevice(device, options)) return false
        const session = get().selectedSession
        if (session === undefined) return true
        // With `restoreSession: false` the caller opens its own chat again, unless another one was chosen
        // meanwhile. Of that one the phone only shows what it has kept, until it is read here.
        const isChosen = runtime.sessionReadAbort !== choice && runtime.offlineOnlySessionIds.has(session.sessionId)
        if (options.restoreSession === false && !isChosen) return true
        return get().openSession(session, { fillCompletedTurn: false })
      })()
      runtime.reconnectFlight = task
      void task.finally(() => { if (runtime.reconnectFlight === task) runtime.reconnectFlight = undefined })
      return task
    },

    async resumeConnection() {
      const { selectedDevice, connection } = get()
      if (selectedDevice === undefined) return
      if (connection.phase === 'offline') {
        if (connection.retryable === false) return
        await get().reconnect()
        return
      }
      if (connection.phase !== 'connected') return
      const generation = runtime.connectionGeneration
      // Both probes may race onClose, explicit disconnect or Host replacement.
      const canContinueAfterProbe = async () => {
        const current = get()
        if (current.selectedDevice?.deviceId !== selectedDevice.deviceId) return false
        // onClose can invalidate the generation while confirming a retryable
        // offline carrier. Recover it before rejecting stale probe results.
        if (current.connection.phase === 'offline') {
          if (current.connection.retryable !== false) await get().reconnect()
          return false
        }
        return generation === runtime.connectionGeneration && current.connection.phase === 'connected'
      }
      const restoreHealthySessionState = async () => {
        await get().refreshConnectionNetworkDetails()
        if (generation !== runtime.connectionGeneration || get().connection.phase !== 'connected') return
        const selected = get().selectedSession
        if (
          selected !== undefined
          && runtime.offlineOnlySessionIds.has(selected.sessionId)
          && !get().busyAction?.startsWith('session:')
          && get().busyAction !== 'send-message'
        ) {
          void get().openSession(selected)
        } else if (
          selected?.backend === 'codex'
          && !get().busyAction?.startsWith('session:')
          && (runtime.activeCodexStream === undefined || get().codexReadySessionId !== selected.sessionId)
        ) {
          void get().openSession(selected, { fillCompletedTurn: false })
        } else if (
          selected?.backend === 'codex'
          && runtime.activeCodexStream !== undefined
          && (selected.running || runtime.activeCodexTimeline?.activeTurnId !== undefined)
          && !get().busyAction?.startsWith('session:')
          && get().busyAction !== 'send-message'
        ) {
          void reconcileActiveCodexSession({ get, set, runtime }, selected, generation)
        } else if (
          isAcpManagedBackend(selected?.backend)
          && !get().busyAction?.startsWith('session:')
          && runtime.activeCursorStream === undefined
        ) {
          void get().openSession(selected, { fillCompletedTurn: false })
        } else if (selected && isAcpManagedBackend(selected.backend) && selected.running && runtime.activeCursorStream !== undefined
          && !get().busyAction?.startsWith('session:') && get().busyAction !== 'send-message') {
          // The live subscription is still open. Closing it via openSession drops
          // in-flight deltas, approvals and prompt_completed, and the reopen would
          // discard the already streamed reply. Reconcile read-only with Host truth.
          const stream = runtime.activeCursorStream
          const frameRevision = runtime.acpFrameRevision
          const sessionGeneration = runtime.sessionLoadGeneration
          const messagesAtRead = get().messages[selected.sessionId]
          const acpClient = acpClientForBackend(runtime.connection, selected.backend)
          const readOptions = acpClient.supportsHistoryPagination?.() ? { maxMessages: ACP_PAGE_SIZE } : undefined
          void readAcpHistory(acpClient, cursorNativeId(selected), selected.backend, undefined, readOptions).then(details => {
            // Settle only if Host explicitly ended the turn, nothing streamed or mutated
            // messages while reading, and the stream/connection/session generation is unchanged.
            if (details.running !== false || generation !== runtime.connectionGeneration || sessionGeneration !== runtime.sessionLoadGeneration
              || stream !== runtime.activeCursorStream || frameRevision !== runtime.acpFrameRevision
              || get().busyAction?.startsWith('session:') || get().busyAction === 'send-message'
              || get().messages[selected.sessionId] !== messagesAtRead
              || get().selectedSession?.sessionId !== selected.sessionId || get().connection.phase !== 'connected') return
            const folded = foldAcpHistory(details.events, selected.sessionId)
            const canPersistSnapshot = Boolean(get().config?.baseUrl && get().selectedDevice?.identityKey)
            const memoryScope = browseScope(get())
            set(state => {
              const active = state.selectedSession
              if (!active || active.sessionId !== selected.sessionId || state.messages[selected.sessionId] !== messagesAtRead) return {}
              const updated = { ...active, running: false }
              const existing = state.messages[selected.sessionId] ?? []
              if (folded.length > 0) {
                // Host confirmed the turn ended and no live frames arrived while reading,
                // so the persisted transcript supersedes stale partial live/optimistic rows;
                // retain only terminal local rows and approval/question cards absent from history.
                const preserved = existing.filter(item =>
                  isTerminalLocalMessage(item) || isPendingInteraction(item))
                const merged = settleTurnItems(mergeAcpHistoryAndLive(folded, preserved))
                const paged = resolveAcpHistoryPage(selected.sessionId, merged, details)
                if (canPersistSnapshot) saveSessionMessagesSnapshot(memoryScope, selected.sessionId, paged.tail)
                return {
                  selectedSession: updated,
                  sessions: state.sessions.map(item => item.sessionId === selected.sessionId ? updated : item),
                  messages: { ...state.messages, [selected.sessionId]: paged.tail },
                  historyTurnIncomplete: false,
                  historyHasMore: paged.historyHasMore,
                  oldestLoadedSeq: paged.oldestLoadedSeq,
                }
              }
              // Backends without history replay (e.g. legacy Cursor) return empty events:
              // settle the active live rows in place instead of dropping earlier messages.
              const settled = settleTurnItems(finalizeAssistantLive(existing).map(item =>
                item.kind === 'tool' && item.state === 'running' ? { ...item, state: 'finished' as const } : item))
              if (canPersistSnapshot) saveSessionMessagesSnapshot(memoryScope, selected.sessionId, settled)
              return {
                selectedSession: updated,
                sessions: state.sessions.map(item => item.sessionId === selected.sessionId ? updated : item),
                messages: { ...state.messages, [selected.sessionId]: settled },
              }
            })
          }).catch(() => undefined)
        }
      }
      const healthy = await runtime.connection.checkHealth().catch(() => false)
      if (!await canContinueAfterProbe()) return
      if (!healthy) {
        const retryHealthy = await runtime.connection.checkHealth().catch(() => false)
        if (!await canContinueAfterProbe()) return
        if (!retryHealthy) {
          console.info('[dsh-remote] Resume health check failed; reconnecting')
          await get().reconnect()
        } else {
          console.info('[dsh-remote] Resume health restored after retry')
          await restoreHealthySessionState()
        }
      }
      else {
        await restoreHealthySessionState()
      }
    },

    async refreshConnectionNetworkDetails() {
      if (get().connection.phase !== 'connected') return
      const details = await runtime.connection.getNetworkDetails().catch(() => undefined)
      if (details !== undefined && get().connection.phase === 'connected') {
        set(state => ({
          connectionNetworkDetails: details,
          connection: { ...state.connection, stats: runtime.connection.getStats() ?? state.connection.stats },
        }))
      }
    },

    async disconnect() {
      runtime.flushPendingMuxFrames()
      ++runtime.connectionGeneration
      ++runtime.sessionLoadGeneration
      runtime.reconnectFlight = undefined
      runtime.clearPendingMuxFrames()
      runtime.clearHarnessCatalogSync()
      sessionFileStatCache.clear()
      await runtime.closeActiveCodexStream(false)
      await runtime.closeActiveCursorStream(false)
      await runtime.connection.close()
      runtime.codexModelSelections.clear()
      runtime.offlineOnlySessionIds.clear()
      runtime.clearCompletedCodexTurns()
      runtime.clearCodexChats()
      set({
        connection: disconnected,
        connectionStage: undefined,
        routeAttempts: [],
        remoteRoute: undefined, activeRouteUrl: undefined,
        connectionProbeOrder: [],
        connectionNetworkDetails: undefined,
        selectedDevice: undefined,
        hostDescriptor: undefined,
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
        workspaceCatalog: undefined,
        workspaces: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        sessions: [],
        selectedSession: undefined,
        scheduleTasks: [],
        scheduleLoading: false,
        scheduleError: undefined,
        currentWorkSessionIds: [],
        sessionLifecycles: {},
        sessionProjectionSeqs: {},
        sessionModels: undefined,
        permissionSelecting: false,
        modelSelecting: false,
        agentPresetOptions: undefined,
        agentPresetLoading: false,
        agentPresetSelecting: false,
        agentTeamToggling: false,
        historyHasMore: false,
        historyTurnIncomplete: false,
        historyLoadingOlder: false,
        oldestLoadedSeq: undefined,
      })
      void useAttentionStore.getState().detachConnection()
    },

    setOffline() {
      if (get().connection.phase !== 'disconnected') {
        runtime.flushPendingMuxFrames()
        ++runtime.connectionGeneration
        ++runtime.sessionLoadGeneration
        runtime.clearPendingMuxFrames()
        runtime.clearHarnessCatalogSync()
        sessionFileStatCache.clear()
        void runtime.closeActiveCodexStream(false)
        void runtime.closeActiveCursorStream(false)
        set(state => ({
          connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: zhCN.runtime.networkUnavailable,
            ...(state.connection.retryable === false ? { retryable: false } : {}) },
          remoteRoute: undefined, activeRouteUrl: undefined,
          hostSessionEvents: false,
          hostWorkspaceGit: false,
          codexAvailable: false,
          busyAction: undefined,
          permissionSelecting: false,
          modelSelecting: false,
          agentPresetSelecting: false,
          agentPresetLoading: false,
          agentTeamToggling: false,
          cursorAvailable: false,
          antigravityAvailable: false,
          piAvailable: false,
          opencodeAvailable: false,
          claudeAvailable: false,
          hermesAvailable: false,
          kimiAvailable: false,
          sessions: state.sessions.map(item =>
            (isAcpManagedBackend(item.backend) || item.backend === 'codex') && item.running ? { ...item, running: false } : item,
          ),
          selectedSession: state.selectedSession !== undefined
            && (isAcpManagedBackend(state.selectedSession.backend) || state.selectedSession.backend === 'codex')
            && state.selectedSession.running
            ? { ...state.selectedSession, running: false }
            : state.selectedSession,
        }))
        void useAttentionStore.getState().detachConnection()
      }
    },
  }
}
