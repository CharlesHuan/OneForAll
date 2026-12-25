import {
  attentionTokenSchema,
  compareAttentionItems,
  type AttentionDigest,
  type AttentionItem,
  type AttentionMode,
  type AttentionStatus,
  type LiveActivityTokenRegistrationRequest,
  type PushTargetRegistrationRequest,
} from '@dsh-remote/protocol'
import {
  createPushTargetClient,
  type PushTargetFetch,
  type PushTargetResult,
} from '@dsh-remote/client-core'
import {
  buildAttentionDeepLinkUrl,
  buildConversationDeepLinkUrl,
} from '../lib/attention-deeplink'
import { resolveAttentionBackendIdentity } from '../lib/attention-backend'
import { strings } from '../locales/i18n'
import { deriveAttentionDigest, normalizeAttentionTitle, selectAttentionCounts } from '../state/attention-store'
import { remoteFetch, serverRouteFor } from './server-route'
import { foregroundService } from './foreground-service'
import { supportsClientAttention } from '../lib/product-features'

export interface IosLiveActivityPayload {
  hostId: string
  hostName: string
  attentionToken?: string
  phase?: string
  startedAtMs?: number
  paused?: string
  pendingApprovals: number
  pendingQuestions: number
  runningSessions: number
  completedUnread: number
}

export interface DshRemoteLiveActivityNativeModule {
  update?(payload: IosLiveActivityPayload, alert: string | null): Promise<void> | void
  end?(hostId?: string): Promise<void> | void
  getPushTokens?(hostId: string): Promise<{
    activityPushToken?: string
    pushToStartToken?: string
    activityId?: string
  } | null>
}

export interface LiveSurfaceSnapshot {
  hostId?: string
  hostName?: string
  connected: boolean
  appState: string
  notificationsEnabled: boolean
  activeSessionId?: string
  activeMode?: AttentionMode
  items: readonly AttentionItem[]
  digest: AttentionDigest | null
  /** Changes with every connection, so that even a short interruption is noticed. */
  connection?: number
  /** The inbox of the Host is not available. The items only cover what this phone knows by itself. */
  fallback?: boolean
  /** Optional filter for legacy fallback hosts (e.g. watched-session gating). */
  localRunningItem?: () => AttentionItem | undefined
  taskDetail?: (item: AttentionItem) => { statusText: string; startedAtMs: number; isWaitingInput: boolean } | undefined
  shouldNotifyItem?: (item: AttentionItem) => boolean
}

export interface LiveSurfaceForegroundBridge {
  notifyTask(hostId: string, sessionId: string, title: string, body: string): void
  notifyAttention?(hostId: string, deepLinkUrl: string, tag: string, title: string, body: string): void
  /** Withdraws the alerts of this Host except those with one of the given tags. */
  clearAttentionAlerts?(hostId: string, keepTags: readonly string[]): Promise<void>
  updateLiveTask(
    hostId: string,
    sessionId: string,
    badge: string,
    title: string,
    statusText: string,
    isWaitingInput: boolean,
    updatedAtMs: number,
    summary: string,
  ): Promise<void>
  updateLiveTaskV2?(
    hostId: string,
    deepLinkUrl: string,
    badge: string,
    title: string,
    statusText: string,
    isWaitingInput: boolean,
    updatedAtMs: number,
    summary: string,
    extraCount: number,
    details?: { phase: string; startedAtMs: number; countText: string },
  ): Promise<void>
  clearLiveTask(): Promise<void>
}

export interface LiveSurfaceReactNativeLike {
  Platform?: { OS?: string }
  NativeModules?: Record<string, unknown>
}

export interface LiveSurfaceDependencies {
  foreground?: LiveSurfaceForegroundBridge
  getReactNative?: () => LiveSurfaceReactNativeLike | undefined
}

const ACTIVE_LIVE_STATUSES: ReadonlySet<AttentionStatus> = new Set([
  'waiting_question',
  'waiting_approval',
  'running',
])

const ALERTABLE_STATUSES: ReadonlySet<AttentionStatus> = new Set([
  'waiting_question',
  'waiting_approval',
  'completed_unread',
  'failed_unread',
])

function defaultGetReactNative(): LiveSurfaceReactNativeLike | undefined {
  try {
    const rn = require('react-native') as LiveSurfaceReactNativeLike
    if (rn.Platform?.OS !== 'ios') return rn
    const expo = require('expo') as typeof import('expo')
    return { Platform: rn.Platform, NativeModules: {
      DshRemoteLiveActivity: expo.requireOptionalNativeModule('DshRemoteLiveActivity'),
    } }
  } catch {
    return undefined
  }
}

function getIosLiveActivityModule(
  getReactNative: () => LiveSurfaceReactNativeLike | undefined,
): DshRemoteLiveActivityNativeModule | undefined {
  const rn = getReactNative()
  if (rn?.Platform?.OS !== 'ios') return undefined
  const mod = rn.NativeModules?.DshRemoteLiveActivity
  if (typeof mod !== 'object' || mod === null) return undefined
  return mod as DshRemoteLiveActivityNativeModule
}

/** Compact single-character badge matching Android notification and iOS Live Activity badges. */
export function attentionItemBadge(item: Pick<AttentionItem, 'backend' | 'acpAdapter'>): string {
  return resolveAttentionBackendIdentity(item).shortBadge
}

/**
 * Selects the deep link URL for an attention surface:
 * uses `evaclean://attention?host=...&token=...` when a valid opaque token is present on
 * the digest, falling back to `evaclean://conversation?host=...&session=...&mode=...`.
 */
export function selectAttentionDeepLink(
  hostId: string,
  item: AttentionItem | undefined,
  digest: AttentionDigest | null,
): string {
  if (item !== undefined && !supportsClientAttention(item)) return buildAttentionDeepLinkUrl(hostId)
  const token = digest?.attentionToken
  if (token !== undefined && attentionTokenSchema.safeParse(token).success) {
    return buildAttentionDeepLinkUrl(hostId, token)
  }
  if (item !== undefined) {
    return buildConversationDeepLinkUrl(hostId, item.sessionId, item.mode)
  }
  return buildAttentionDeepLinkUrl(hostId)
}

function statusTextForLiveItem(status: AttentionStatus): string {
  switch (status) {
    case 'waiting_approval':
      return strings.attention.statusApproval
    case 'waiting_question':
      return strings.attention.statusQuestion
    case 'failed_unread':
      return strings.attention.statusFailed
    case 'completed_unread':
      return strings.attention.statusCompleted
    case 'running':
      return strings.comfort.liveTaskRunning
  }
}

function notificationBodyForItem(item: AttentionItem): string {
  const platform = resolveAttentionBackendIdentity(item).label
  let action: string
  switch (item.status) {
    case 'waiting_approval':
      action = strings.attention.notifyApproval
      break
    case 'waiting_question':
      action = strings.attention.notifyQuestion
      break
    case 'failed_unread':
      action = strings.attention.notifyFailed
      break
    case 'completed_unread':
      action = strings.attention.notifyCompleted
      break
    case 'running':
      action = strings.comfort.liveTaskRunning
      break
  }
  const base = `${platform} · ${action}`
  return item.summary ? `${base} · ${item.summary}` : base
}

export interface LiveSurfaceController {
  sync(snapshot: LiveSurfaceSnapshot): Promise<void>
  clear(): Promise<void>
  dispose(): Promise<void>
}

type IosAlert = { text: string; handled: boolean }

/** `urgent`: somebody has to answer. `posted`: false if there was no need or no permission to alert. */
type AndroidAlert = { tag: string; updatedAt: number; urgent: boolean; fallback: boolean; posted: boolean }

/**
 * Single owner of Android Live Task notifications, deduplicated Attention alerts,
 * automatic alert clearing, and optional iOS Live Activity updates.
 */
export function createLiveSurfaceController(
  deps: LiveSurfaceDependencies = {},
): LiveSurfaceController {
  const fgs: LiveSurfaceForegroundBridge = deps.foreground ?? foregroundService
  const getRn = deps.getReactNative ?? defaultGetReactNative

  let disposed = false
  let lastLiveKey: string | undefined
  let lastHostId: string | undefined
  const ios = getIosLiveActivityModule(getRn)
  let iosActivity: { hostId: string; key?: string } | null | undefined
  let iosAlerts = new Map<string, IosAlert>()
  let tail: Promise<void> = Promise.resolve()
  // Android keeps showing the alerts while the connection is gone, so they are kept here as well.
  let shade: { hostId: string; connection?: number; alerts: Map<string, AndroidAlert> } | undefined

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    tail = tail.then(task).catch(() => undefined)
    return tail
  }

  const withdrawAlerts = (hostId: string, remaining: AndroidAlert[]): void => {
    const tags = new Set(remaining.filter(alert => alert.posted).map(alert => alert.tag))
    void fgs.clearAttentionAlerts?.(hostId, [...tags])?.catch(() => undefined)
  }

  const clearSurfaces = (hostId?: string): Promise<void> => {
    if (ios) {
      return enqueue(async () => {
        if (iosActivity === null || ios.end === undefined) return
        // A rejected bridge response may arrive after the activity has ended.
        if (iosActivity !== undefined) iosActivity = { hostId: iosActivity.hostId }
        // A failed Host-switch cleanup can leave the previous Host's activity behind.
        await ios.end(iosActivity?.hostId === hostId ? hostId : undefined)
        iosActivity = null
      })
    }
    if (lastLiveKey === '' || lastLiveKey === undefined) return tail
    lastLiveKey = ''
    return enqueue(async () => {
      await fgs.clearLiveTask()
    })
  }

  return {
    sync(snapshot: LiveSurfaceSnapshot): Promise<void> {
      if (disposed) return Promise.resolve()
      const { hostId, connected, appState, notificationsEnabled, activeSessionId, activeMode } = snapshot
      const items = snapshot.items.filter(supportsClientAttention)
      const digest = items.length !== snapshot.items.length && snapshot.digest !== null
        ? deriveAttentionDigest(items, snapshot.digest.revision, snapshot.digest.updatedAt)
        : snapshot.digest

      if (shade !== undefined && shade.hostId !== hostId) {
        // This phone no longer learns when a request of the former Host is answered.
        const alerts = [...shade.alerts.values()]
        if (alerts.some(alert => alert.urgent)) withdrawAlerts(shade.hostId, alerts.filter(alert => !alert.urgent))
        shade = undefined
      }

      if (!connected || !hostId) {
        iosAlerts.clear()
        lastHostId = undefined
        return clearSurfaces()
      }

      if (lastHostId !== hostId) iosAlerts.clear()
      const previousHost = lastHostId
      lastHostId = hostId

      const sorted = [...items].sort(compareAttentionItems)
      const counts = selectAttentionCounts(sorted)
      const iosSummary = digest ?? { ...counts, completedUnread: counts.completedUnread + counts.failedUnread }
      const shouldUpdateIos = notificationsEnabled && Boolean(
        iosSummary.pendingApprovals || iosSummary.pendingQuestions || iosSummary.runningSessions || iosSummary.completedUnread,
      )

      // 1. Deduplicated alerts for newly arrived waiting/completed/failed items
      const resumed = shade?.connection !== snapshot.connection
      const alerts = new Map<string, AndroidAlert>()
      const announcements: (() => void)[] = []
      const topUrgent = sorted.find(
        item => item.status === 'waiting_question' || item.status === 'waiting_approval',
      )

      const snapshotIosAlerts = new Map<string, IosAlert>()
      for (const item of sorted) {
        if (!ALERTABLE_STATUSES.has(item.status)) continue
        const key = `${hostId}:${item.id}:${item.status}`
        const viewingThisSession = appState === 'active'
          && activeSessionId === item.sessionId
          && (activeMode === undefined || activeMode === item.mode)

        if (ios) {
          const alert = iosAlerts.get(key) ?? { text: statusTextForLiveItem(item.status), handled: false }
          if (!shouldUpdateIos || viewingThisSession || snapshot.shouldNotifyItem?.(item) === false) {
            alert.handled = true
          }
          snapshotIosAlerts.set(key, alert)
          continue
        }

        const tag = `attention:${hostId}:${item.sessionId}`
        const urgent = item.status === 'waiting_question' || item.status === 'waiting_approval'
        const former = shade?.alerts.get(key)
        // A chat reports each finished turn under the same id. One that ended during
        // the interruption differs only in its time.
        const due = former === undefined
          || (resumed && (!former.posted || (!urgent && item.updatedAt > former.updatedAt)))
        const wanted = notificationsEnabled && !viewingThisSession && snapshot.shouldNotifyItem?.(item) !== false
        alerts.set(key, { tag, updatedAt: item.updatedAt, urgent, fallback: snapshot.fallback === true,
          posted: due ? wanted : former!.posted })
        if (!due || !wanted) continue

        const useDigestToken = topUrgent?.id === item.id
          && digest?.attentionToken !== undefined
          && attentionTokenSchema.safeParse(digest.attentionToken).success
        const deepLink = useDigestToken
          ? buildAttentionDeepLinkUrl(hostId, digest!.attentionToken)
          : buildConversationDeepLinkUrl(hostId, item.sessionId, item.mode)
        const title = normalizeAttentionTitle(item)
        const body = notificationBodyForItem(item)

        announcements.push(() => {
          if (typeof fgs.notifyAttention === 'function') {
            fgs.notifyAttention(hostId, deepLink, tag, title, body)
          } else {
            fgs.notifyTask(hostId, item.sessionId, title, body)
          }
        })
      }

      // 2. Withdraw the alerts of requests that are answered, then announce the new ones
      if (!ios) {
        let answered = false
        for (const [key, alert] of shade?.alerts ?? []) {
          if (alerts.has(key)) continue
          // This phone cannot know by itself what the Host still asks.
          if (snapshot.fallback && !alert.fallback) alerts.set(key, alert)
          else if (alert.urgent) answered = true
        }
        shade = { hostId, connection: snapshot.connection, alerts }
        if (answered) withdrawAlerts(hostId, [...alerts.values()])
        for (const announce of announcements) announce()
      }

      const activeItems = sorted.filter(item => ACTIVE_LIVE_STATUSES.has(item.status))
      const localRunningItem = !ios && activeItems.length === 0 ? snapshot.localRunningItem?.() : undefined
      const topActive = activeItems[0] ?? (localRunningItem !== undefined && supportsClientAttention(localRunningItem) ? localRunningItem : undefined)
      const detail = topActive?.status === 'running' ? snapshot.taskDetail?.(topActive) : undefined
      const phase = detail && !detail.isWaitingInput ? detail.statusText
        : topActive ? statusTextForLiveItem(topActive.status) : undefined
      const startedAtMs = detail && !detail.isWaitingInput ? detail.startedAtMs : 0

      if (ios) {
        iosAlerts = snapshotIosAlerts
        if (!shouldUpdateIos) {
          return clearSurfaces(previousHost === hostId ? hostId : undefined)
        }
        const payload: IosLiveActivityPayload = {
          hostId,
          hostName: snapshot.hostName ?? hostId,
          pendingApprovals: Math.min(99, iosSummary.pendingApprovals),
          pendingQuestions: Math.min(99, iosSummary.pendingQuestions),
          runningSessions: Math.min(99, iosSummary.runningSessions),
          completedUnread: Math.min(99, iosSummary.completedUnread),
          attentionToken: digest?.attentionToken,
          ...(phase ? { phase, startedAtMs, paused: strings.comfort.liveTaskPaused } : {}),
        }
        const key = JSON.stringify([payload, appState, Math.floor(Date.now() / 60_000)])
        return enqueue(async () => {
          if (disposed || ios.update === undefined) return
          // Identity changes when an item disappears, even if a later snapshot reuses its ID.
          const alerts = [...snapshotIosAlerts].flatMap(([alertKey, alert]) =>
            iosAlerts.get(alertKey) === alert && !alert.handled ? [alert] : [],
          )
          if (iosActivity?.key === key && alerts.length === 0) return
          try {
            await ios.update(payload, alerts[0]?.text ?? null)
            iosActivity = { hostId, key }
            for (const alert of alerts) alert.handled = true
          } catch {
            iosActivity = undefined
          }
        })
      }

      // Android displays the same attention item selected above.

      if (topActive === undefined) {
        return clearSurfaces(hostId)
      }

      const extraCount = Math.max(0, activeItems.length - 1)
      const isWaitingInput = topActive.status === 'waiting_approval' || topActive.status === 'waiting_question'
      const badge = attentionItemBadge(topActive)
      const title = normalizeAttentionTitle(topActive)
      const statusText = `${resolveAttentionBackendIdentity(topActive).label} · ${phase}`
      const summary = topActive.summary ?? ''
      const updatedAtMs = topActive.updatedAt > 0 ? topActive.updatedAt : 0
      const deepLinkUrl = selectAttentionDeepLink(hostId, topActive, digest)

      const payload = {
        hostId,
        deepLinkUrl,
        badge,
        title,
        statusText,
        isWaitingInput,
        updatedAtMs,
        summary,
        extraCount,
        details: { phase: phase!, startedAtMs, countText: counts.runningSessions > 1 ? strings.comfort.liveTaskCount(counts.runningSessions) : '' },
        pendingApprovals: counts.pendingApprovals,
        pendingQuestions: counts.pendingQuestions,
        runningSessions: counts.runningSessions,
        completedUnread: counts.completedUnread,
      }
      const nextKey = JSON.stringify(payload)
      if (nextKey === lastLiveKey) {
        return tail
      }

      lastLiveKey = nextKey
      return enqueue(async () => {
        if (disposed) return
        try {
          if (typeof fgs.updateLiveTaskV2 === 'function') {
            await fgs.updateLiveTaskV2(
              payload.hostId,
              payload.deepLinkUrl,
              payload.badge,
              payload.title,
              payload.statusText,
              payload.isWaitingInput,
              payload.updatedAtMs,
              payload.summary,
              payload.extraCount,
              payload.details,
            )
          } else {
            await fgs.updateLiveTask(
              payload.hostId,
              topActive.sessionId,
              payload.badge,
              payload.title,
              payload.statusText,
              payload.isWaitingInput,
              payload.updatedAtMs,
              payload.summary,
            )
          }
        } catch {
          if (lastLiveKey === nextKey) lastLiveKey = undefined
        }
      })
    },

    clear(): Promise<void> {
      shade = undefined
      iosAlerts.clear()
      lastHostId = undefined
      return clearSurfaces()
    },

    dispose(): Promise<void> {
      const clearPromise = clearSurfaces(lastHostId)
      disposed = true
      shade = undefined
      iosAlerts.clear()
      lastHostId = undefined
      return clearPromise
    },
  }
}

export interface SyncPushTokensParams {
  baseUrl: string
  accessToken: string
  pushWakeSupported: boolean
  pushTarget?: PushTargetRegistrationRequest
  hostId?: string
  liveActivity?: LiveActivityTokenRegistrationRequest
  fetchImpl?: PushTargetFetch
  signal?: AbortSignal
}

export interface SyncPushTokensResult {
  pushTarget?: PushTargetResult
  liveActivity?: PushTargetResult
  skippedUnsupported: boolean
}

/**
 * Registers device wake push token and/or iOS Live Activity push token with the
 * Hosted Server ONLY when the server negotiated `push.wake.v1` in `hello.ack`.
 */
export async function syncPushTokensIfSupported(
  params: SyncPushTokensParams,
): Promise<SyncPushTokensResult> {
  if (!params.pushWakeSupported || (!params.fetchImpl && !serverRouteFor(params.baseUrl))) {
    return { skippedUnsupported: true }
  }
  const client = createPushTargetClient(
    params.baseUrl,
    params.accessToken,
    params.fetchImpl ?? remoteFetch,
  )
  const result: SyncPushTokensResult = { skippedUnsupported: false }
  if (params.pushTarget !== undefined) {
    result.pushTarget = await client.registerPushTarget(params.pushTarget, { signal: params.signal })
  }
  if (params.hostId !== undefined && params.liveActivity !== undefined) {
    result.liveActivity = await client.registerLiveActivityToken(
      params.hostId,
      params.liveActivity,
      { signal: params.signal },
    )
  }
  return result
}
