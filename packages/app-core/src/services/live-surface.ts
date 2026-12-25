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
  /** What the clock of the Host shows now, at most. It dates the finished turns in its inbox. */
  hostNow?: number
  /** For `fallback`: whether this phone knows that a request from the last inbox is answered. */
  isAnswered?: (item: AttentionItem) => boolean
  /** Optional filter for legacy fallback hosts (e.g. watched-session gating). */
  localRunningItem?: () => AttentionItem | undefined
  taskDetail?: (item: AttentionItem) => { statusText: string; startedAtMs: number; isWaitingInput: boolean } | undefined
  shouldNotifyItem?: (item: AttentionItem) => boolean
}

export interface LiveSurfaceForegroundBridge {
  notifyTask(hostId: string, sessionId: string, title: string, body: string): void
  /** `silent`: only change the text of an alert that is still visible. */
  notifyAttention?(hostId: string, deepLinkUrl: string, tag: string, title: string, body: string, silent?: boolean): void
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

/**
 * `fallback`: the list of this phone names it, not the inbox. `until`: a finished turn with a later date in the
 * inbox is another one. `post` puts the alert into the notification of its chat; it is missing if there was no
 * need or no permission to alert.
 */
type AndroidAlert = {
  item: AttentionItem
  tag: string
  until: number
  fallback: boolean
  post?: (silent: boolean) => void
}

/** Somebody has to answer. */
const isUrgent = ({ status }: AttentionItem): boolean => status === 'waiting_question' || status === 'waiting_approval'

/** The Host may date a turn a moment after this phone has seen its end. */
const TURN_END_MARGIN_MS = 2_000
/** As long as the clock of the Host is not known: it may differ from the one of this phone by this much. */
const CLOCK_TOLERANCE_MS = 60_000

/** Not for a failed turn: the inbox quotes its error, and this phone the last answer. */
const quotesOtherAnswer = (a: AttentionItem, b: AttentionItem): boolean => a.status === 'completed_unread'
  && a.summary !== undefined && b.summary !== undefined && a.summary !== b.summary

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
  // A chat has one notification: `shown` holds the alert that it names, by tag.
  let shade: { hostId: string; connection?: number; alerts: Map<string, AndroidAlert>; shown: Map<string, string> } | undefined

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    tail = tail.then(task).catch(() => undefined)
    return tail
  }

  const withdrawAlerts = (hostId: string, keepTags: Iterable<string>): void => {
    void fgs.clearAttentionAlerts?.(hostId, [...keepTags])?.catch(() => undefined)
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
        const { alerts, shown } = shade
        if ([...alerts.values()].some(({ item }) => isUrgent(item))) {
          withdrawAlerts(shade.hostId, [...alerts].filter(([key, { item, tag }]) => !isUrgent(item) && shown.get(tag) === key)
            .map(([, { tag }]) => tag))
        }
        shade = undefined
      }

      if (!connected || !hostId) {
        // The list of this phone starts anew. A finished turn that it names in the next connection is another one.
        for (const [, alert] of shade?.alerts ?? []) if (!isUrgent(alert.item)) alert.fallback = false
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
      /** By tag. If a chat has several new items, its notification names the most important one. */
      const announcements = new Map<string, string>()
      const topUrgent = sorted.find(isUrgent)

      const snapshotIosAlerts = new Map<string, IosAlert>()
      for (const item of sorted) {
        if (!ALERTABLE_STATUSES.has(item.status)) continue
        // The Host and this phone give a request the same id, but not a finished turn.
        const key = isUrgent(item) ? `${hostId}:${item.id}` : `${hostId}:${item.sessionId}:${item.status}`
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
        const fallback = snapshot.fallback === true
        const former = shade?.alerts.get(key)
        // Without the inbox, this phone leaves out the chats that were never opened here. They leave no trace,
        // because the next inbox may name them.
        if (fallback && !former?.fallback && snapshot.shouldNotifyItem?.(item) === false) continue
        // The inbox keeps one item for all finished turns of a chat and does not name the turn. One that ended
        // during the interruption, after the last alert, has a later date. The phone itself only reports turns
        // whose end it has seen.
        const due = former === undefined || (isUrgent(item) ? resumed && former.post === undefined
          : fallback ? !former.fallback
            : resumed && (item.updatedAt > former.until
              || (snapshot.hostNow === undefined && quotesOtherAnswer(item, former.item))))
        const wanted = notificationsEnabled && !viewingThisSession && snapshot.shouldNotifyItem?.(item) !== false
        const post = (silent: boolean): void => {
          const useDigestToken = topUrgent?.id === item.id
            && digest?.attentionToken !== undefined
            && attentionTokenSchema.safeParse(digest.attentionToken).success
          const deepLink = useDigestToken
            ? buildAttentionDeepLinkUrl(hostId, digest!.attentionToken)
            : buildConversationDeepLinkUrl(hostId, item.sessionId, item.mode)
          const title = normalizeAttentionTitle(item)
          const body = notificationBodyForItem(item)
          if (typeof fgs.notifyAttention !== 'function') {
            if (!silent) fgs.notifyTask(hostId, item.sessionId, title, body)
          } else if (silent) {
            fgs.notifyAttention(hostId, deepLink, tag, title, body, true)
          } else {
            fgs.notifyAttention(hostId, deepLink, tag, title, body)
          }
        }
        alerts.set(key, {
          item,
          tag,
          until: !fallback ? item.updatedAt
            : !due ? former!.until
              : snapshot.hostNow === undefined ? Date.now() + CLOCK_TOLERANCE_MS : snapshot.hostNow + TURN_END_MARGIN_MS,
          fallback,
          ...((due ? wanted : former!.post !== undefined) ? { post } : {}),
        })
        if (due && wanted && !announcements.has(tag)) announcements.set(tag, key)
      }

      // 2. Withdraw the alerts of requests that are answered, then announce the new ones
      if (!ios) {
        let answered = false
        for (const [key, alert] of shade?.alerts ?? []) {
          if (alerts.has(key)) continue
          // Without the inbox, only the chats on this phone can tell what the Host no longer asks, and the next
          // inbox may still name a finished turn that has left the list of this phone.
          if (snapshot.fallback && (!isUrgent(alert.item) || (!alert.fallback && !snapshot.isAnswered?.(alert.item)))) {
            alerts.set(key, { ...alert, fallback: false })
          } else if (isUrgent(alert.item)) answered = true
        }
        const shown = new Map(announcements)
        for (const [tag, key] of shade?.shown ?? []) {
          if (shown.has(tag)) continue
          // If the alert is gone, its notification names a request that was announced before and still waits.
          const next = alerts.has(key) ? key : [...alerts].find(([, alert]) =>
            alert.tag === tag && alert.post !== undefined && isUrgent(alert.item))?.[0]
          if (next !== undefined) shown.set(tag, next)
        }
        if (answered) withdrawAlerts(hostId, shown.keys())
        for (const [tag, key] of shown) {
          const announce = announcements.has(tag)
          if (announce || key !== shade?.shown.get(tag)) alerts.get(key)!.post!(!announce)
        }
        shade = { hostId, connection: snapshot.connection, alerts, shown }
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
