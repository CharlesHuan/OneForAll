import { activateRoutes, backupUrls, EMPTY_ROUTES, expandsCredentialScope, normalizeRoutes } from '../services/server-route'
import type { RouteSettings } from '../services/server-route'
import * as Haptics from 'expo-haptics'
import { resolveAutoConnectDevice } from '../lib/auto-connect'
import { friendlyError, isSessionAuthError, RemoteApiError } from '../lib/errors'
import { applyLanguagePreference, strings as zhCN } from '../locales/i18n'
import { reconcileTrustedDevices } from '../services/device-directory'
import { AccountTwoFactorRequired, RemoteServerApi } from '../services/api'
import type { LoginOutcome } from '../services/login'
import {
  githubOAuthLoginChannel,
  googleOAuthLoginChannel,
  qqOAuthLoginChannel,
  loginFlow,
  oauthLoginChannel,
  passwordLoginChannel,
  redirectLoginChannelFor,
} from '../services/login'
import { serverSession } from '../services/server-session'
import type { AuthenticatedServer } from '../services/server-session-manager'
import { RouteConflict } from '../services/route-file'
import { refreshSubscribedRoutes } from '../services/route-subscription'
import { authenticateBackup, enrollBackup, backupEnabled, hasBackupEnrollment, matchesPinnedHost, resetBackupSession } from '../services/backup-session'
import { DEFAULT_CHAT_APPEARANCE } from '../ui/theme'
import { DEFAULT_EVA_THEME } from '../ui/eva-theme'
import {
  clearCodexPermissionPresets,
  clearDeviceCredentials,
  clearLastConnectedDeviceId,
  clearLocalData,
  createDeviceIdentity,
  forgetHost,
  loadChatAppearance,
  loadDefaultPermissionPreset,
  loadEvaTheme,
  loadFavoriteWorkspaces,
  loadCompactHistory,
  loadLanguagePreference,
  loadLastConnectedDeviceId,
  loadOrCreateIdentity,
  loadRecentWorkspaces,
  loadRouteSettings,
  loadServerConfig,
  loadThemePreference,
  loadActivityDockMode,
  loadQuickPromptActionMode,
  loadBusySendMode,
  loadMemberShortcutScopes,
  loadMembershipLinkHiddenUntil,
  loadStatusBarVisible,
  loadTransportPreference,
  loadTrustedHosts,
  saveChatAppearance,
  saveDefaultPermissionPreset,
  saveEvaTheme,
  saveFavoriteWorkspaces,
  saveCompactHistory,
  saveLanguagePreference,
  saveRecentWorkspaces,
  saveRouteSettings,
  saveServerConfig,
  saveThemePreference,
  saveActivityDockMode,
  saveQuickPromptActionMode,
  saveBusySendMode,
  saveMemberShortcutScopes,
  saveMembershipLinkHiddenUntil,
  saveStatusBarVisible,
  trustHost,
} from '../services/storage'
import type { RemoteDevice, ServerConfig, WorkspaceShortcut } from '../types'
import type { AppState, QrLoginStart, QrProviderList, StoreAccess } from './store-state'
import { clearBrowseMemory, hostListScope, pruneHiddenOfflineHosts } from '../services/browse-memory'
import { useAttentionStore } from './attention-store'
import { initialData } from './store-state'

async function syncNativeRoutes(routes: RouteSettings) {
  const native = await import('../services/native-routes')
  await native.syncNativeRoutes(routes)
}

function retainedBackups(before: RouteSettings, routes: RouteSettings) {
  if (before.baseUrl !== routes.baseUrl) return []
  const previous = backupUrls(before)
  return backupUrls(routes).filter(url => previous.includes(url) && !expandsCredentialScope(before, routes, url))
}

type AccountActions = Pick<AppState,
  'refreshRouteSubscription' |
  'bootstrap' | 'requireReauth' | 'consumePendingAutoConnect' | 'configureServer' | 'configureBackup' | 'saveRoutes' | 'startOAuth' | 'startGithubOAuth' | 'startGoogleOAuth' | 'startQQOAuth' | 'completeOAuth' | 'listQrProviders' | 'listLoginProviders' | 'startQrLogin' | 'pollQrLogin' | 'completeQrLogin' | 'refreshDevices' | 'trustDevice' | 'renameDevice' | 'forgetDevice' | 'resetLocalData' | 'signOut'>

export function createAccountActions({ set, get }: StoreAccess): AccountActions {
  let accountGeneration = 0
  let refreshGeneration = 0
  let accountChanges = 0
  let lastDirectoryError: string | undefined
  let primedRegistration: string | undefined
  let subscriptionCheck: { generation: number; task: Promise<void>; until: number } | undefined
  let effects: Promise<unknown> = Promise.resolve()

  // Credential refresh and directory cleanup can write SecureStore. Account
  // changes wait for already-started writes before publishing a new account.
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = effects.then(operation)
    effects = next.catch(() => undefined)
    return next
  }

  function captureAccount(): () => boolean {
    const generation = accountGeneration
    const { config, identity } = get()
    return () => generation === accountGeneration && get().config === config && get().identity === identity
  }

  // Share a check between sign-in, directory refresh and a subsequent connect.
  // Never wait for the Hub indefinitely when a backup could already be online.
  async function refreshRouteSubscription(session?: AuthenticatedServer): Promise<void> {
    const { config, identity, routes: before, reauthRequired } = get()
    if (!before.subscription || !config?.account || !identity || reauthRequired || accountChanges ||
        config.baseUrl !== before.baseUrl) return
    if (subscriptionCheck?.generation === accountGeneration && subscriptionCheck.until > Date.now()) {
      return subscriptionCheck.task
    }
    const sameAccount = captureAccount()
    const current = () => sameAccount() && get().routes === before && !get().reauthRequired
    const task = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let expired = false
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('Route check timed out.')) }, 2_000)
      })
      const fetchRoutes = refreshSubscribedRoutes(before, async nonce => {
        const { api, credentials } = session ?? await exclusive(async () => {
          if (expired || !current()) throw new Error('Primary registration changed.')
          return serverSession.authenticate(config.baseUrl, identity)
        })
        if (expired || !current() || !credentials?.accessToken || credentials.account !== config.account ||
            credentials.deviceId !== identity.deviceId || credentials.serverUrl !== config.baseUrl ||
            api.baseUrl !== config.baseUrl) throw new Error('Primary registration changed.')
        return api.mobileRoutes(nonce)
      })
      const next = await Promise.race([fetchRoutes, deadline]).finally(() => clearTimeout(timer))
      if (!current()) return
      if (next === before) return set({ routeSyncStatus: 'current' })
      const routes = normalizeRoutes(next)
      if (routes.baseUrl !== before.baseUrl || routes.subscription?.publicKey !== before.subscription?.publicKey ||
          expandsCredentialScope(before, routes, before.baseUrl)) throw new Error('ROUTE_IMPORT_REQUIRED')
      const retained = retainedBackups(before, routes)
      // saveRoutes is a user transaction and can itself initiate a reconnect.
      // Commit only the verified route change, serialized with edits and sign-out.
      await exclusive(async () => {
        if (!current()) return
        let committed = false
        let persisted = false
        try {
          await syncNativeRoutes(routes)
          if (!current()) return
          await saveRouteSettings(routes)
          persisted = true
          if (!current()) return
          if (retained.length !== backupUrls(before).length) await resetBackupSession(retained)
          if (!current()) return
          const enrolledBackups = get().enrolledBackups?.filter(url => retained.includes(url)) ?? []
          activateRoutes(routes)
          set({ routes, enrolledBackups, backupEnrolled: enrolledBackups.length > 0, routeSyncStatus: 'current' })
          committed = true
        } finally {
          if (!committed) {
            if (persisted) await saveRouteSettings(before).catch(() => undefined)
            await syncNativeRoutes(before).catch(() => undefined)
          }
        }
      })
    })().catch(error => {
      // A failed subscription must not invalidate the login or the last working routes.
      if (current()) set({ routeSyncStatus: error instanceof RouteConflict ? error
        : error instanceof Error && error.message === 'ROUTE_IMPORT_REQUIRED' ? 'review' : 'offline' })
    })
    const check = { generation: accountGeneration, task, until: Infinity }
    subscriptionCheck = check
    await task
    check.until = Date.now() + 5_000
  }

  async function change<T>(operation: () => Promise<T>, refresh = false): Promise<T> {
    const generation = ++accountGeneration
    ++refreshGeneration
    ++accountChanges
    set({ refreshing: false, pendingAutoConnectDeviceId: undefined, routeSyncStatus: undefined })
    let result: T
    try {
      result = await exclusive(operation)
    } finally {
      --accountChanges
    }
    if (refresh && (result === true || result === undefined) && accountChanges === 0 && generation === accountGeneration) {
      await get().refreshDevices()
    }
    return result
  }

  async function login(operation: () => Promise<boolean>): Promise<boolean> {
    const generation = accountGeneration + 1
    const success = await change(operation, true)
    return success && generation === accountGeneration && !get().reauthRequired
  }

  async function redirect(operation: () => Promise<string | undefined>): Promise<string | undefined> {
    const generation = accountGeneration + 1
    const url = await change(operation)
    return generation === accountGeneration ? url : undefined
  }

  async function createSignInContext(baseUrl: string) {
    const { identity } = get()
    if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
    return loginFlow.createContext(baseUrl, identity, async () => {
      // Persist the replacement before sending it so another sign-in can use
      // the same identity even if the registration response is lost.
      const nextIdentity = await createDeviceIdentity()
      set({ identity: nextIdentity })
      return nextIdentity
    })
  }

  const actions: AccountActions = {
    refreshRouteSubscription: () => refreshRouteSubscription(),

    async bootstrap() {
      set({ bootPhase: 'loading', error: undefined, pendingAutoConnectDeviceId: undefined, reauthRequired: false })
      try {
        const [routes, storedConfig, identity, transportPreference, languagePreference, themePreference, evaTheme, chatAppearance, activityDockMode, quickPromptActionMode, busySendMode, memberShortcutScopes, membershipLinkHiddenUntil, statusBarVisible, favoriteWorkspaces, recentWorkspaces, lastConnectedDeviceId, defaultPermissionPreset, compactHistory] = await Promise.all([
          loadRouteSettings(),
          loadServerConfig(),
          loadOrCreateIdentity(),
          loadTransportPreference(),
          loadLanguagePreference(),
          loadThemePreference(),
          typeof loadEvaTheme === 'function' ? loadEvaTheme() : Promise.resolve(DEFAULT_EVA_THEME),
          loadChatAppearance(),
          loadActivityDockMode(),
          loadQuickPromptActionMode(),
          loadBusySendMode(),
          loadMemberShortcutScopes(),
          loadMembershipLinkHiddenUntil(),
          loadStatusBarVisible(),
          loadFavoriteWorkspaces(),
          loadRecentWorkspaces(),
          loadLastConnectedDeviceId(),
          loadDefaultPermissionPreset(),
          loadCompactHistory(),
        ])
        await syncNativeRoutes(routes)
        activateRoutes(routes)
        const config = !routes.baseUrl ? undefined : storedConfig?.baseUrl === routes.baseUrl
          ? storedConfig : { baseUrl: routes.baseUrl }
        const language = applyLanguagePreference(languagePreference)
        const enrolledBackups = (await Promise.all(backupUrls(routes).map(async url =>
          await hasBackupEnrollment(config, identity, url).catch(() => false) ? url : undefined))).filter(url => url !== undefined)
        set({
          routes,
          config,
          identity,
          reauthRequired: !config?.account,
          account: config?.account,
          backupEnrolled: enrolledBackups.length > 0, enrolledBackups,
          transportPreference,
          languagePreference,
          language,
          themePreference,
          evaTheme,
          chatAppearance,
          activityDockMode,
          quickPromptActionMode,
          busySendMode,
          memberShortcutScopes,
          membershipLinkHiddenUntil,
          statusBarVisible,
          compactHistory,
          defaultPermissionPreset,
          favoriteWorkspaces,
          recentWorkspaces,
          lastConnectedDeviceId,
        })
        // The public wrapper refreshes only after the account transaction commits.
        set({ bootPhase: 'ready' })
      } catch (error) {
        set({ bootPhase: 'error', error: friendlyError(error) })
      }
    },

    async requireReauth(message) {
      await get().disconnect()
      useAttentionStore.getState().reset()
      await serverSession.invalidate?.()
      await clearDeviceCredentials()
      if (get().backupEnrolled) await resetBackupSession()
      const config = get().config
      const nextConfig = config === undefined
        ? undefined
        : { baseUrl: config.baseUrl, ...(config.loginMethod === undefined ? {} : { loginMethod: config.loginMethod }) }
      if (nextConfig !== undefined) await saveServerConfig(nextConfig)
      set({
        config: nextConfig,
        account: undefined,
        backupEnrolled: false, enrolledBackups: [],
        devices: [],
        pendingAutoConnectDeviceId: undefined,
        refreshing: false,
        busyAction: undefined,
        reauthRequired: true,
        error: message,
      })
    },

    async saveRoutes(input, source) {
      set({ busyAction: 'server', error: undefined })
      const before = get().routes
      let staged = false
      try {
        const routes = normalizeRoutes(input)
        const primaryChanged = routes.baseUrl !== before.baseUrl
        const pathChanged = JSON.stringify(routes.paths) !== JSON.stringify(before.paths)
        const retained = retainedBackups(before, routes)
        const backupChanged = primaryChanged || retained.length !== backupUrls(before).length ||
          retained.length !== backupUrls(routes).length
        const routeChanged = pathChanged || backupChanged || routes.lanUrl !== before.lanUrl || routes.autoSwitch !== before.autoSwitch

        // Validate all native targets before committing a new route set.
        staged = true
        await syncNativeRoutes(routes)
        if (primaryChanged) {
          await get().disconnect()
          useAttentionStore.getState().reset()
          await serverSession.invalidate?.()
          await clearDeviceCredentials()
          for (const host of await loadTrustedHosts()) {
            await forgetHost(host.deviceId)
            await clearCodexPermissionPresets(host.deviceId)
          }
          await clearLastConnectedDeviceId()
          await saveFavoriteWorkspaces([])
          await saveRecentWorkspaces([])
          await saveServerConfig(routes.baseUrl ? { baseUrl: routes.baseUrl } : undefined)
        } else if ((source === 'file' || routes.paths) && expandsCredentialScope(before, routes, routes.baseUrl)) {
          // An imported alias or a new transport network cannot inherit an existing session.
          // Use the inner action because this transaction already owns the lock.
          await actions.requireReauth()
          set({ pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined })
        }
        if (backupChanged) await resetBackupSession(retained)
        const enrolledBackups = get().enrolledBackups?.filter(url => retained.includes(url)) ?? []
        await saveRouteSettings(routes)
        staged = false
        if (routeChanged) activateRoutes(routes)
        const replacingCarrier = !primaryChanged && !get().reauthRequired && get().selectedDevice && (
          pathChanged || (get().remoteRoute === 'backup' && (backupChanged || !routes.autoSwitch))
          || (get().remoteRoute === 'lan' && (before.lanUrl !== routes.lanUrl || !routes.autoSwitch))
          || (routeChanged && ['connecting', 'reconnecting'].includes(get().connection.phase)))
        set({
          routes, busyAction: undefined,
          ...(backupChanged ? { backupEnrolled: enrolledBackups.length > 0, enrolledBackups } : {}),
          ...(primaryChanged ? {
            config: routes.baseUrl ? { baseUrl: routes.baseUrl } : undefined, account: undefined,
            devices: [], messages: {}, favoriteWorkspaces: [], recentWorkspaces: [], lastConnectedDeviceId: undefined,
            pendingAutoConnectDeviceId: undefined, pendingOAuthBaseUrl: undefined,
            pendingOAuthLoginMethod: undefined, reauthRequired: true, authPhase: 'idle' as const,
          } : {}),
        })
        if (replacingCarrier) {
          get().setOffline()
          void get().reconnect().catch(() => undefined)
        } else if (routeChanged && !primaryChanged && get().connection.phase === 'connected') {
          void get().preferPrimary(true).catch(() => undefined)
        }
        return routes
      } catch (error) {
        if (staged) await syncNativeRoutes(before).catch(() => undefined)
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async configureServer(input, email, password, verification) {
      set({ busyAction: passwordLoginChannel.busyAction, error: undefined })
      try {
        const context = await createSignInContext(input)
        const outcome = await loginFlow.signInWith(passwordLoginChannel, context, verification ?? { email, password })
        return await finalizeLogin(set, context.baseUrl, outcome)
      } catch (error) {
        if (error instanceof AccountTwoFactorRequired) {
          set({ busyAction: undefined })
          return { challenge: error.challenge }
        }
        const invalidLogin = !verification && error instanceof RemoteApiError && error.code === 'AUTH_INVALID'
        set({ busyAction: undefined, error: invalidLogin ? zhCN.setup.invalidCredentials : friendlyError(error) })
        if (error instanceof RemoteApiError && error.code === 'TWO_FACTOR_EXPIRED') return { expired: true }
        return false
      }
    },

    async configureBackup(password, baseUrl = get().routes.backupUrl) {
      const { config, identity } = get()
      if (!backupEnabled(config) || identity === undefined || password === '') return undefined
      try {
        await enrollBackup(config, identity, password, baseUrl)
        if (get().config !== config || get().identity !== identity) return undefined
        set(state => ({ backupEnrolled: true, enrolledBackups: [...new Set([...(state.enrolledBackups ?? []), baseUrl])] }))
        return null
      } catch (error) {
        return friendlyError(error)
      }
    },

    async startOAuth(input) {
      set({ busyAction: oauthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(oauthLoginChannel, context)
        set({ pendingOAuthBaseUrl: context.baseUrl, pendingOAuthLoginMethod: 'oauth', busyAction: undefined })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async startGithubOAuth(input) {
      set({ busyAction: githubOAuthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(githubOAuthLoginChannel, context)
        set({
          pendingOAuthBaseUrl: context.baseUrl,
          pendingOAuthLoginMethod: 'github-oauth',
          busyAction: undefined,
        })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async startGoogleOAuth(input) {
      set({ busyAction: googleOAuthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(googleOAuthLoginChannel, context)
        set({
          pendingOAuthBaseUrl: context.baseUrl,
          pendingOAuthLoginMethod: 'google-oauth',
          busyAction: undefined,
        })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },
    async startQQOAuth(input) {
      set({ busyAction: qqOAuthLoginChannel.prepareBusyAction, error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const url = await loginFlow.prepareRedirect(qqOAuthLoginChannel, context)
        set({
          pendingOAuthBaseUrl: context.baseUrl,
          pendingOAuthLoginMethod: 'qq-oauth',
          busyAction: undefined,
        })
        return url
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async completeOAuth(token) {
      const baseUrl = get().pendingOAuthBaseUrl
      const loginMethod = get().pendingOAuthLoginMethod
      const channel = redirectLoginChannelFor(loginMethod)
      if (baseUrl === undefined || token.length < 16) {
        set({ pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined, busyAction: undefined })
        return false
      }
      set({ busyAction: channel.completeBusyAction, error: undefined })
      try {
        const context = await createSignInContext(baseUrl)
        const outcome = await loginFlow.completeRedirect(channel, context, token)
        return await finalizeLogin(set, context.baseUrl, outcome)
      } catch (error) {
        set({ pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined, busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async listLoginProviders(input) {
      set({ error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const providers = (await context.publicApi.oauthProviders())
        return { baseUrl: context.baseUrl, providers } satisfies QrProviderList
      } catch (error) {
        set({ error: friendlyError(error) })
        return undefined
      }
    },

    async listQrProviders(input) {
      set({ error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const providers = (await context.publicApi.oauthProviders())
          .filter(provider => provider.qrStartUrl !== undefined)
        return { baseUrl: context.baseUrl, providers } satisfies QrProviderList
      } catch (error) {
        set({ error: friendlyError(error) })
        return undefined
      }
    },

    async startQrLogin(input, providerId) {
      set({ busyAction: 'oauth', error: undefined })
      try {
        const identity = get().identity
        if (identity === undefined) throw new Error(zhCN.runtime.identityNotReady)
        const context = await loginFlow.createContext(input, identity)
        const provider = (await context.publicApi.oauthProviders())
          .find(item => item.id === providerId && item.qrStartUrl !== undefined)
        if (provider === undefined) throw new Error(zhCN.setup.qrUnsupported)
        const session = await context.publicApi.startOAuthQrLogin(provider)
        set({ busyAction: undefined })
        return { baseUrl: context.baseUrl, provider, session } satisfies QrLoginStart
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },

    async pollQrLogin(baseUrl, qrId) {
      // Poll failures stay local to the sign-in panel: a transient network
      // error must not replace the whole app error banner while scanning.
      try {
        return await new RemoteServerApi(baseUrl).pollOAuthQrLogin(qrId)
      } catch {
        return undefined
      }
    },

    async completeQrLogin(baseUrl, token, method) {
      set({ busyAction: 'server', error: undefined })
      try {
        if (token.length < 16) throw new Error(zhCN.setup.qrFailed)
        const context = await createSignInContext(baseUrl)
        const outcome = await loginFlow.completeRedirect(redirectLoginChannelFor(method), context, token)
        return await finalizeLogin(set, context.baseUrl, outcome)
      } catch (error) {
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async refreshDevices() {
      const { config, identity } = get()
      if (accountChanges > 0 || !config?.account || identity === undefined) return
      const sameAccount = captureAccount()
      const refresh = ++refreshGeneration
      const current = () => sameAccount() && refresh === refreshGeneration && accountChanges === 0
      set({ refreshing: true })
      let backupHosts: RemoteDevice[] = []
      const refreshPrimary = async () => {
        try {
          const authenticated = await exclusive(async () => {
            if (!current()) return undefined
            const trusted = await loadTrustedHosts()
            if (!current()) return undefined
            const session = await serverSession.authenticate(config.baseUrl, identity)
            return { ...session, trusted }
          })
          if (!current() || authenticated === undefined) return
          const result = await reconcileTrustedDevices(authenticated.api, authenticated.trusted)
          if (!current()) return
          if (get().routes?.subscription && ['disconnected', 'offline'].includes(get().connection.phase)) {
            await refreshRouteSubscription(authenticated)
            if (!current()) return
          }
          const grant = authenticated.credentials
          const registration = JSON.stringify([config.baseUrl, identity.deviceId])
          if (primedRegistration !== registration && grant?.accessToken && !get().reauthRequired
            && grant.deviceId === identity.deviceId && grant.account === config.account
            && config.baseUrl === get().routes.baseUrl && grant.serverUrl === config.baseUrl) {
            void import('../services/native-routes').then(native => {
              if (!sameAccount() || primedRegistration === registration) return
              primedRegistration = registration
              return native.primeUpdateSource(config.baseUrl, grant.accessToken)
            }).catch(() => undefined)
          }
          await exclusive(async () => {
            // Sequential read/modify/write avoids losing removals from the same
            // trusted-host list, and no new account can publish during cleanup.
            for (const deviceId of result.missingTrustedDeviceIds) {
              if (!current()) return
              await forgetHost(deviceId)
              if (!current()) return
              await clearCodexPermissionPresets(deviceId)
            }
          })
          if (!current()) return
          const backupById = new Map(backupHosts.map(host => [host.deviceId, host]))
          const devices = result.devices.map(device => {
            const backup = backupById.get(device.deviceId)
            return backup !== undefined && backup.identityKey === device.identityKey
              ? { ...device, online: true, attentionDigest: device.attentionDigest ?? backup.attentionDigest } : device
          })
          pruneHiddenOfflineHosts(hostListScope(config), new Set(result.devices.map(device => device.deviceId)))
          const failedIds = new Set(result.lookupFailedDeviceIds ?? [])
          const mismatchCount = result.keyMismatchDeviceIds?.length ?? 0
          const allLookupsFailed = failedIds.size > 0 && result.devices.every(device => failedIds.has(device.deviceId))
          const directoryError = mismatchCount > 0
            ? zhCN.devices.identityChangedError
            : allLookupsFailed
              ? friendlyError(result.lookupError ?? new Error(zhCN.devices.loadFailed))
              : undefined
          const previousDirectoryError = lastDirectoryError
          lastDirectoryError = directoryError
          set(state => {
            const refreshedSelected = state.selectedDevice === undefined
              ? undefined
              : devices.find(device => device.deviceId === state.selectedDevice?.deviceId)
            const staleOfflineErrorCleared = directoryError === undefined
              && state.error !== undefined
              && state.error === state.connection.error
              && (state.connection.errorCode === 'HOST_OFFLINE' || state.connection.errorCode === 'DEVICE_OFFLINE')
              && refreshedSelected?.online === true
            return {
              devices,
              selectedDevice: state.selectedDevice === undefined ? undefined : {
                ...state.selectedDevice,
                name: refreshedSelected?.name ?? state.selectedDevice.name,
              },
              refreshing: false,
              ...(directoryError !== undefined
                ? { error: directoryError }
                : state.error !== undefined && (state.error === previousDirectoryError || staleOfflineErrorCleared)
                  ? { error: undefined }
                  : {}),
            }
          })
        } catch (error) {
          if (!current() || backupHosts.length > 0) return
          if (isSessionAuthError(error) && !(get().backupEnrolled && get().routes.autoSwitch)) {
            await get().requireReauth(friendlyError(error))
            return
          }
          const message = friendlyError(error)
          lastDirectoryError = message
          set({ refreshing: false, error: message })
        }
      }
      if (get().routes.autoSwitch && get().backupEnrolled) {
        const trusted = await loadTrustedHosts().catch(() => [])
        const known = new Map(trusted.map(host => [host.deviceId, host]))
        const lists = await Promise.all(backupUrls(get().routes).map(async url => {
          const backup = await exclusive(async () => current()
            ? authenticateBackup(config, identity, url) : undefined).catch(() => undefined)
          if (!backup || !current()) return []
          return backup.api.listDevices().then(async devices => {
            const matched = await Promise.all(devices.filter(device => device.online && known.has(device.deviceId)).map(async device => {
              const local = known.get(device.deviceId)!
              const descriptor = await backup.api.deviceFor(device.deviceId).catch(() => undefined)
              return descriptor !== undefined && matchesPinnedHost(local, descriptor) && descriptor.online === true
                ? { ...local, online: true, attentionDigest: descriptor.attentionDigest } : undefined
            }))
            return matched.filter(host => host !== undefined)
          }).catch(() => [])
        }))
        if (!current()) return
        backupHosts = [...new Map(lists.flat().map(host => [host.deviceId, host])).values()]
        if (backupHosts.length > 0) {
          const confirmed = new Set(backupHosts.map(host => host.deviceId))
          // Backup membership only confirms existing primary pins.
          set(state => ({
            devices: [...backupHosts, ...state.devices.filter(host => !confirmed.has(host.deviceId))],
            refreshing: false,
            ...(state.error !== undefined && state.error === lastDirectoryError ? { error: undefined } : {}),
          }))
          lastDirectoryError = undefined
          void refreshPrimary()
          return
        }
      }
      await refreshPrimary()
    },

    async trustDevice(device) {
      const current = captureAccount()
      if (accountChanges > 0 || device.identityKey.length === 0) return false
      await exclusive(async () => { if (current()) await trustHost(device) })
      if (!current()) return false
      set(state => ({
        devices: state.devices.map(item => item.deviceId === device.deviceId ? { ...item, trusted: true } : item),
      }))
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      return true
    },

    consumePendingAutoConnect() {
      const deviceId = get().pendingAutoConnectDeviceId
      if (deviceId !== undefined) set({ pendingAutoConnectDeviceId: undefined })
      return deviceId
    },

    async renameDevice(deviceId, name) {
      const { config, identity, busyAction } = get()
      const current = captureAccount()
      const trimmed = name.trim()
      if (accountChanges > 0 || config === undefined || identity === undefined || busyAction !== undefined || trimmed.length === 0) return false
      set({ busyAction: `rename-device:${deviceId}`, error: undefined })
      let authenticated
      try {
        authenticated = await exclusive(async () => current()
          ? serverSession.authenticate(config.baseUrl, identity) : undefined)
      } catch (error) {
        if (!current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        if (isSessionAuthError(error) && !(get().backupEnrolled && get().routes.autoSwitch)) await get().requireReauth(friendlyError(error))
        return false
      }
      if (!current() || authenticated === undefined) return false
      try {
        const { api } = authenticated
        const renamed = await api.renameAccountDevice(deviceId, trimmed)
        // Ignore an old account's response after sign-out or server switching.
        if (!current()) return false
        const updateShortcut = (item: WorkspaceShortcut) => item.deviceId === deviceId
          ? { ...item, deviceName: renamed.name }
          : item
        const favoriteWorkspaces = get().favoriteWorkspaces.map(updateShortcut)
        const recentWorkspaces = get().recentWorkspaces.map(updateShortcut)
        set(state => ({
          devices: state.devices.map(device => device.deviceId === deviceId ? { ...device, name: renamed.name } : device),
          selectedDevice: state.selectedDevice?.deviceId === deviceId
            ? { ...state.selectedDevice, name: renamed.name }
            : state.selectedDevice,
          favoriteWorkspaces,
          recentWorkspaces,
        }))
        await exclusive(async () => {
          if (!current()) return
          await saveFavoriteWorkspaces(favoriteWorkspaces)
          if (current()) await saveRecentWorkspaces(recentWorkspaces)
        })
        if (!current()) return false
        set({ busyAction: undefined })
        return true
      } catch (error) {
        if (!current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        // The rejection can describe the target Host, even when this phone is still authorized.
        return false
      }
    },

    async forgetDevice(deviceId) {
      const { config, identity } = get()
      if (config === undefined || identity === undefined) return false
      set({ busyAction: `forget:${deviceId}`, error: undefined })
      try {
        const { api } = await serverSession.authenticate(config.baseUrl, identity)
        await api.removeAccountDevice(deviceId)
        if (get().selectedDevice?.deviceId === deviceId) await get().disconnect()
        await forgetHost(deviceId)
        useAttentionStore.getState().evictHost(deviceId)
        await clearCodexPermissionPresets(deviceId)
        const clearedLast = get().lastConnectedDeviceId === deviceId
        if (clearedLast) await clearLastConnectedDeviceId()
        const favoriteWorkspaces = get().favoriteWorkspaces.filter(item => item.deviceId !== deviceId)
        if (favoriteWorkspaces.length !== get().favoriteWorkspaces.length) {
          await saveFavoriteWorkspaces(favoriteWorkspaces)
        }
        const recentWorkspaces = get().recentWorkspaces.filter(item => item.deviceId !== deviceId)
        if (recentWorkspaces.length !== get().recentWorkspaces.length) {
          await saveRecentWorkspaces(recentWorkspaces)
        }
        set(state => ({
          devices: state.devices.filter(device => device.deviceId !== deviceId),
          favoriteWorkspaces,
          recentWorkspaces,
          lastConnectedDeviceId: clearedLast ? undefined : state.lastConnectedDeviceId,
          pendingAutoConnectDeviceId: state.pendingAutoConnectDeviceId === deviceId
            ? undefined
            : state.pendingAutoConnectDeviceId,
          busyAction: undefined,
        }))
        return true
      } catch (error) {
        // Some relays allow device-token access to the directory but reserve
        // removal for an account session. Keep local pins and credentials.
        const accountOnly = error instanceof RemoteApiError && error.code === 'ACCOUNT_AUTH_REQUIRED'
        set({ busyAction: undefined, error: accountOnly ? zhCN.devices.removeOnServer : friendlyError(error) })
        return false
      }
    },

    async resetLocalData() {
      await get().disconnect()
      useAttentionStore.getState().reset()
      await clearBrowseMemory()
      await serverSession.invalidate?.()
      await resetBackupSession()
      await (await import('../services/native-routes')).resetNativeProfile()
      await syncNativeRoutes(EMPTY_ROUTES)
      activateRoutes(EMPTY_ROUTES)
      await clearLocalData()
      const identity = await loadOrCreateIdentity()
      const language = applyLanguagePreference('system')
      set({
        ...initialData(),
        identity,
        languagePreference: 'system',
        language,
        themePreference: 'system',
        evaTheme: DEFAULT_EVA_THEME,
        chatAppearance: { ...DEFAULT_CHAT_APPEARANCE },
        activityDockMode: 'compact',
        quickPromptActionMode: 'fill',
        busySendMode: 'queue',
        memberShortcutScopes: [],
        membershipLinkHiddenUntil: 0,
        statusBarVisible: true,
        compactHistory: false,
        defaultPermissionPreset: 'default',
        lastConnectedDeviceId: undefined,
        pendingAutoConnectDeviceId: undefined,
        reauthRequired: false,
        bootPhase: 'ready',
      })
    },

    async signOut() {
      const { config, identity, languagePreference, themePreference, evaTheme, chatAppearance, activityDockMode, quickPromptActionMode, busySendMode, memberShortcutScopes, membershipLinkHiddenUntil, statusBarVisible, defaultPermissionPreset, compactHistory } = get()
      await get().disconnect()
      useAttentionStore.getState().reset()
      await clearBrowseMemory()
      if (config?.account && identity !== undefined) {
        // Local sign-out still completes if either independent server is unavailable.
        await Promise.allSettled([
          serverSession.authenticate(config.baseUrl, identity).then(({ api }) => api.removeSelf()),
          ...backupUrls(get().routes).map(url => authenticateBackup(config, identity, url).then(backup => backup?.api.removeSelf())),
        ])
      }
      await serverSession.invalidate?.()
      await resetBackupSession()
      await clearLocalData(true)
      await saveLanguagePreference(languagePreference)
      await saveThemePreference(themePreference)
      if (typeof saveEvaTheme === 'function') await saveEvaTheme(evaTheme)
      await saveChatAppearance(chatAppearance)
      await saveActivityDockMode(activityDockMode)
      await saveQuickPromptActionMode(quickPromptActionMode)
      await saveBusySendMode(busySendMode)
      await saveMemberShortcutScopes(memberShortcutScopes)
      if (membershipLinkHiddenUntil > Date.now()) await saveMembershipLinkHiddenUntil(membershipLinkHiddenUntil)
      await saveStatusBarVisible(statusBarVisible)
      await saveCompactHistory(compactHistory)
      await saveDefaultPermissionPreset(defaultPermissionPreset)
      const nextIdentity = await loadOrCreateIdentity()
      set({
        ...initialData(),
        routes: get().routes,
        identity: nextIdentity,
        lastConnectedDeviceId: undefined,
        pendingAutoConnectDeviceId: undefined,
        reauthRequired: false,
        bootPhase: 'ready',
      })
    },
  }

  return {
    ...actions,
    bootstrap: async () => {
      const generation = accountGeneration + 1
      await change(() => actions.bootstrap(), true)
      if (generation === accountGeneration && get().bootPhase === 'ready' && !get().reauthRequired && accountChanges === 0) {
        set({ pendingAutoConnectDeviceId: resolveAutoConnectDevice(get().devices, get().lastConnectedDeviceId)?.deviceId })
      }
    },
    saveRoutes: (input, source) => change(() => actions.saveRoutes(input, source)),
    configureServer: async (...args) => {
      const generation = accountGeneration + 1
      const result = await change(() => actions.configureServer(...args), true)
      if (generation !== accountGeneration) return false
      return typeof result === 'boolean' ? result && !get().reauthRequired : result
    },
    configureBackup: async (password, baseUrl) => {
      const current = captureAccount()
      const result = await exclusive(() => current() && accountChanges === 0 ? actions.configureBackup(password, baseUrl) : Promise.resolve(undefined))
      if (!current() || result !== null) return current() ? result : undefined
      void get().refreshDevices()
      return result
    },
    completeOAuth: token => login(() => actions.completeOAuth(token)),
    listLoginProviders: input => actions.listLoginProviders(input),
    listQrProviders: async input => {
      const generation = accountGeneration + 1
      const result = await change(() => actions.listQrProviders(input))
      return generation === accountGeneration ? result : undefined
    },
    startQrLogin: async (input, providerId) => {
      const generation = accountGeneration + 1
      const result = await change(() => actions.startQrLogin(input, providerId))
      return generation === accountGeneration ? result : undefined
    },
    pollQrLogin: (baseUrl, qrId) => actions.pollQrLogin(baseUrl, qrId),
    completeQrLogin: (baseUrl, token, method) => login(() => actions.completeQrLogin(baseUrl, token, method)),
    startOAuth: input => redirect(() => actions.startOAuth(input)),
    startGithubOAuth: input => redirect(() => actions.startGithubOAuth(input)),
    startGoogleOAuth: input => redirect(() => actions.startGoogleOAuth(input)),
    startQQOAuth: input => redirect(() => actions.startQQOAuth(input)),
    requireReauth: message => change(() => actions.requireReauth(message)),
    signOut: () => change(() => actions.signOut()),
    resetLocalData: () => change(() => actions.resetLocalData()),
    forgetDevice: deviceId => {
      const current = captureAccount()
      return exclusive(async () => current() && accountChanges === 0 ? actions.forgetDevice(deviceId) : false)
    },
  }
}

async function finalizeLogin(
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void,
  baseUrl: string,
  outcome: LoginOutcome,
): Promise<boolean> {
  const config: ServerConfig = {
    baseUrl,
    account: outcome.account,
    loginMethod: outcome.loginMethod,
  }
  await saveServerConfig(config)
  set(state => ({
    config,
    account: outcome.account,
    backupEnrolled: state.config?.baseUrl === baseUrl && state.config.account === outcome.account
      ? state.backupEnrolled : false,
    enrolledBackups: state.config?.baseUrl === baseUrl && state.config.account === outcome.account
      ? state.enrolledBackups : [],
    busyAction: undefined,
    devices: [],
    authPhase: 'complete',
    reauthRequired: false,
    error: undefined,
  }))
  return true
}
