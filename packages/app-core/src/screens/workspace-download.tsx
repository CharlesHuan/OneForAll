import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { Alert as NativeAlert, NativeModules, Platform, StyleSheet, Text } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { File as LocalFile, FileMode, Paths } from 'expo-file-system'
import * as FileSystem from 'expo-file-system/legacy'
import { strings as t } from '../locales/i18n'
import { isRecoverableTransportError } from '../lib/errors'
import { getConnectionGeneration, requireSessionTools, useAppStore } from '../state/store'
import { isReplyDocument } from '../ui/local-files'
import { loadWorkspaceDownload, PREVIEW_CHUNK_BYTES, safeOpenMimeType, sanitizeOpenFileName, type TransferProgress } from '../services/workspace-file-preview'
import { useTheme } from '../ui/theme-context'
import { spacing, type } from '../ui/theme'
import { sessionToolsError } from './session-tools-error'
import { formatSubmittedFileSize } from './chat/submitted-files'
import { ActivityIndicator, Pressable, View } from '../ui/pixel'
import { UNIT } from '../ui/pixel-grid'

const downloads = Platform.OS === 'android' ? NativeModules.DshRemoteDownloads as {
  supported: boolean
  prepare(source: string, name: string): Promise<string>
  finish(uri: string, publish: boolean): Promise<void>
} | undefined : undefined

export async function writeDownloadedTempFile(
  sessionId: string, path: string, prefix: string, name: string, signal: AbortSignal, progress: TransferProgress,
  replyDownload = false,
): Promise<LocalFile> {
  const temporary = new LocalFile(Paths.cache, prefix + randomUUID() + '-' + name)
  temporary.create()
  try {
    const handle = temporary.open(FileMode.WriteOnly)
    let written = 0
    try {
      await loadWorkspaceDownload(requireSessionTools(sessionId), sessionId, path, bytes => {
        handle.writeBytes(bytes)
        written += bytes.byteLength
      }, signal, progress, replyDownload)
    } finally {
      handle.close()
    }
    if (temporary.size !== written) throw new Error('Incomplete local file')
    return temporary
  } catch (error) {
    try { if (temporary.exists) temporary.delete() } catch {}
    throw error
  }
}

type Transfer = {
  path: string
  name: string
  written: number
  total?: number
  phase: 'reading' | 'saving' | 'done' | 'error' | 'cancelled'
  message?: string
  uri?: string
}

export function transferError(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  if (code === 'workspace-preview/too-large') return t.tools.downloadTooLarge
  if (code === 'DOWNLOAD_FAILED' || code === 'ERR_FILESYSTEM') return t.tools.downloadStorageError
  if (isRecoverableTransportError(error) || useAppStore.getState().connection.phase !== 'connected') return t.tools.fileOffline
  if (code === 'CODEX_WORKSPACE_PATH_DENIED') {
    return sessionToolsError({ ...error as object, code: 'WORKSPACE_PATH_DENIED' })
  }
  return sessionToolsError(error)
}

export async function openAndroidFile(uri: string, name: string): Promise<void> {
  if (Platform.OS !== 'android') return
  const IntentLauncher = await import('expo-intent-launcher')
  await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
    data: uri, flags: 1, type: safeOpenMimeType(name),
  })
}

/** The Host still has to prove the exact file was delivered by this chat. */
export function canRequestReplyFile(sessionId: string, path: string, reason: unknown): boolean {
  if (reason !== 'outside-root' || !sessionId.startsWith('codex:') || !isReplyDocument(path)) return false
  try { return requireSessionTools(sessionId).replyDownloads === true } catch { return false }
}

function confirmReplyFile(path: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const finish = (allowed: boolean) => {
      signal.removeEventListener('abort', cancel)
      resolve(allowed)
    }
    const cancel = () => finish(false)
    signal.addEventListener('abort', cancel, { once: true })
    NativeAlert.alert(t.tools.replyFileTitle, t.tools.replyFileConfirm + '\n\n' + path, [
      { text: t.common.cancel, style: 'cancel', onPress: cancel },
      { text: t.tools.download, onPress: () => finish(true) },
    ], { cancelable: true, onDismiss: cancel })
  })
}

// One transfer per chat. The viewer and the chat share this store, so dismissing a
// file sheet cannot tear down the writer. Never carry a transfer across sessions.
export function createDownload(sessionId: string) {
  let snapshot: Transfer | undefined
  let running: AbortController | undefined
  // Files tapped while another one is on its way. They follow it unless it fails or is cancelled.
  let waiting: string[] = []
  const listeners = new Set<() => void>()
  const emit = (next: Transfer | undefined) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  async function save(path: string) {
    if (running) {
      if (!pending(path) && snapshot) {
        waiting.push(path)
        emit({ ...snapshot })
      }
      return
    }
    const controller = new AbortController()
    running = controller
    const { signal } = controller
    const name = sanitizeOpenFileName(path)
    const update = (patch: Partial<Transfer>) => {
      if (running === controller && !signal.aborted && snapshot) emit({ ...snapshot, ...patch })
    }
    emit({ name, path, phase: 'reading', written: 0 })
    let temporary: LocalFile | undefined
    let incomplete: string | undefined
    try {
      const directory = downloads?.supported || Platform.OS !== 'android'
        ? undefined : await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync()
      if (signal.aborted) return
      if (directory && !directory.granted) {
        update({ phase: 'cancelled', message: t.tools.downloadCancelled })
        return
      }
      const generation = getConnectionGeneration()
      const receive = (reply = false) => writeDownloadedTempFile(sessionId, path, 'workspace-download-', name, signal,
        (written, total) => update({ written, total }), reply)
      try {
        temporary = await receive()
      } catch (error) {
        const failure = error as { code?: string; details?: { reason?: string } }
        if (failure?.code !== 'CODEX_WORKSPACE_PATH_DENIED' || !canRequestReplyFile(sessionId, path, failure.details?.reason)) throw error
        const stillHere = () => !signal.aborted && getConnectionGeneration() === generation
          && useAppStore.getState().selectedSession?.sessionId === sessionId
        if (!stillHere() || !await confirmReplyFile(path, signal) || !stillHere()) {
          controller.abort()
          return
        }
        temporary = await receive(true)
      }
      if (signal.aborted) return
      update({ phase: 'saving' })
      if (downloads?.supported) {
        const pending = await downloads.prepare(temporary.uri, name)
        await downloads.finish(pending, !signal.aborted)
        update({ phase: 'done', message: t.tools.savedToDownloads, uri: pending })
        return
      }
      if (Platform.OS !== 'android') {
        await temporary.move(new LocalFile(Paths.document, name), { overwrite: true })
        temporary = undefined
        update({ phase: 'done', message: t.tools.downloaded })
        return
      }
      if (!directory?.granted) throw new Error('Missing destination')
      incomplete = await FileSystem.StorageAccessFramework.createFileAsync(directory.directoryUri, name, safeOpenMimeType(name))
      if (signal.aborted) return
      const source = temporary.open(FileMode.ReadOnly)
      try {
        const destination = new LocalFile(incomplete).open(FileMode.Truncate)
        try {
          let remaining = source.size ?? temporary.size
          while (remaining > 0 && !signal.aborted) {
            const bytes = source.readBytes(Math.min(PREVIEW_CHUNK_BYTES, remaining))
            if (!bytes.byteLength) throw new Error('Incomplete temporary file')
            destination.writeBytes(bytes)
            remaining -= bytes.byteLength
            await new Promise(resolve => setTimeout(resolve, 0))
          }
        } finally { destination.close() }
      } finally { source.close() }
      if (signal.aborted) return
      update({ phase: 'done', message: t.tools.downloaded, uri: incomplete })
      incomplete = undefined
    } catch (error) {
      update({ phase: 'error', message: snapshot?.phase === 'saving' ? t.tools.downloadStorageError : transferError(error) })
    } finally {
      try { if (temporary?.exists) temporary.delete() } catch {}
      if (incomplete) await FileSystem.deleteAsync(incomplete, { idempotent: true }).catch(() => {})
      if (running === controller) {
        running = undefined
        const next = snapshot?.phase === 'done' ? waiting.shift() : undefined
        if (next === undefined) waiting = []
        if (signal.aborted) emit({ name, path, phase: 'cancelled', written: 0, message: t.tools.downloadCancelled })
        else if (next !== undefined) void save(next)
        else if (snapshot) emit({ ...snapshot })
      }
    }
  }
  const pending = (path: string) => (running !== undefined && snapshot?.path === path) || waiting.includes(path)
  return {
    save,
    pending,
    dismiss: () => { if (!running) emit(undefined) },
    cancel: () => { if (snapshot?.phase === 'reading') running?.abort() },
    dispose: () => {
      waiting = []
      running?.abort()
    },
    get: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

const DownloadContext = createContext<ReturnType<typeof createDownload> | undefined>(undefined)

export function WorkspaceDownloadProvider({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const store = useMemo(() => createDownload(sessionId), [sessionId])
  useEffect(() => () => store.dispose(), [store])
  return <DownloadContext.Provider value={store}>{children}</DownloadContext.Provider>
}

export function useWorkspaceDownload() {
  const store = useContext(DownloadContext)
  if (!store) throw new Error('Workspace download context is missing')
  const transfer = useSyncExternalStore(store.subscribe, store.get)
  return { store, transfer, busy: transfer?.phase === 'reading' || transfer?.phase === 'saving' }
}

export function ByteProgress({ written, total }: { written: number; total?: number }) {
  const { colors } = useTheme()
  const percent = total ? Math.min(100, Math.floor(written * 100 / total)) : undefined
  return (
    <View style={styles.progress}>
      <Text style={[styles.bytes, { color: colors.ink }]}>
        {formatSubmittedFileSize(written) ?? '0B'}{total !== undefined ? ' / ' + (formatSubmittedFileSize(total) ?? '0B') : ''}
        {percent !== undefined ? '  ·  ' + percent + '%' : ''}
      </Text>
      {percent !== undefined && <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }}
        style={[styles.track, { backgroundColor: colors.separator }]}>
        <View style={[styles.fill, { width: (percent + '%') as `${number}%`, backgroundColor: colors.brand }]} />
      </View>}
    </View>
  )
}

export function WorkspaceDownloadBar() {
  const { transfer, store, busy } = useWorkspaceDownload()
  const { colors } = useTheme()
  if (!transfer) return null
  const { phase, name, path, uri, message, written, total } = transfer
  const action = (label: string, press: () => void) => (
    <Pressable accessibilityRole="button" hitSlop={4} onPress={press} style={styles.action}>
      <Text style={[type.small, { color: colors.primary }]}>{label}</Text>
    </Pressable>
  )
  return (
    <View style={[styles.bar, { backgroundColor: colors.surface, borderColor: colors.separator }]}>
      <View style={styles.row}>
        {busy && <ActivityIndicator size="small" color={colors.primary} />}
        <View style={styles.copy}>
          <Text style={[type.small, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">{name}</Text>
          <Text accessibilityLiveRegion="polite" style={[type.caption, { color: phase === 'error' ? colors.danger : phase === 'done' ? colors.success : colors.muted }]}>
            {message ?? (phase === 'saving' ? t.tools.downloading : t.tools.receivingFile)}
          </Text>
        </View>
        {phase === 'reading' && action(t.common.cancel, store.cancel)}
        {(phase === 'error' || phase === 'cancelled') && action(t.common.retry, () => void store.save(path))}
        {phase === 'done' && uri && action(t.tools.openSaved, () => void openAndroidFile(uri, name).catch(() => {
          // The file is already public even when the phone has no matching activity.
          NativeAlert.alert(t.tools.openExternal, t.tools.openExternalUnavailable)
        }))}
        {!busy && action(t.common.close, store.dismiss)}
      </View>
      {busy && <ByteProgress written={written} total={total} />}
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { borderTopWidth: UNIT, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  copy: { flex: 1, gap: 2 },
  action: { minHeight: 40, paddingHorizontal: 4, justifyContent: 'center' },
  progress: { gap: spacing.xs, alignSelf: 'stretch', marginTop: spacing.xs },
  track: { height: 5, borderRadius: 1, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 1 },
  bytes: { ...type.caption, fontVariant: ['tabular-nums'] },
})
