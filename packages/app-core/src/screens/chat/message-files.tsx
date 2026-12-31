import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { strings } from '../../locales/i18n'
import { sessionFileStatCache, type StatLookupOutcome } from '../../services/file-stat-cache'
import { classifyWorkspaceFile } from '../../services/workspace-file-preview'
import { getConnectionGeneration, requireSessionTools, useAppStore } from '../../state/store'
import { PresentedFileCard, PresentedFileGroup } from '../../ui/file-card'
import { isDocumentFile, type ReferencedFile } from '../../ui/local-files'
import { useWorkspaceFilePress, useWorkspaceStatReady } from '../../ui/markdown'
import { View } from '../../ui/pixel'
import { useWorkspaceDownload } from '../workspace-download'
import { chooseFileCards, fileProblem } from './message-file-cards'
import { formatSubmittedFileMeta } from './submitted-files'

/**
 * What the computer says about these paths. Only names and sizes are asked for, in this session and connection;
 * nothing is read before someone taps. Asked again when a turn ends, because it may have written the files.
 */
function useFileStates(sessionId: string, paths: readonly string[], connected: boolean): Record<string, StatLookupOutcome> {
  const running = useAppStore(state => state.selectedSession?.sessionId === sessionId && state.selectedSession.running === true)
  const wasRunning = useRef(running)
  const [states, setStates] = useState<Record<string, StatLookupOutcome>>({})
  useEffect(() => { setStates(current => Object.keys(current).length === 0 ? current : {}) }, [sessionId, connected])
  useEffect(() => {
    const finished = wasRunning.current && !running
    wasRunning.current = running
    if (!connected) return
    let active = true
    const generation = getConnectionGeneration()
    for (const path of paths) {
      const known = sessionFileStatCache.get(generation, sessionId, path)
      void sessionFileStatCache.lookup(generation, sessionId, path,
        (sid, file, signal) => requireSessionTools(sid).statFile(sid, file, signal), finished || known?.status === 'missing')
        .then(outcome => { if (active) setStates(current => ({ ...current, [path]: outcome })) })
    }
    return () => { active = false }
  }, [sessionId, connected, running, paths])
  return states
}

/** Files a message of this chat names: finished documents as cards that save on a tap, everything else in the quiet list. */
export const MessageFiles = memo(function MessageFiles({ sessionId, files }: { sessionId: string; files: readonly ReferencedFile[] }) {
  const online = useAppStore(state => state.connection.phase === 'connected')
  const connected = useWorkspaceStatReady() && online
  const onFilePress = useWorkspaceFilePress()
  const { store } = useWorkspaceDownload()
  const paths = useMemo(() => files.map(file => file.path).filter(isDocumentFile), [files])
  const states = useFileStates(sessionId, paths, connected)
  const { cards, rest } = chooseFileCards(files, states, connected)
  if (cards.length === 0 && rest.length === 0) return null

  return <View>
    {cards.map(path => {
      const state = states[path]
      const problem = fileProblem(state)
      const save = () => { void store.save(path) }
      // Without a preview the file itself is what a tap asks for.
      const kind = classifyWorkspaceFile(path)
      const direct = connected && problem === undefined && (kind === 'unsupported' || (kind === 'office' && !officePreview(sessionId)))
      return <PresentedFileCard key={path}
        file={{ path, description: formatSubmittedFileMeta(path, state?.status === 'ok' ? state.bytes : undefined).fullLabel }}
        note={!connected ? strings.tools.fileOffline : problem === 'missing' ? strings.tools.fileMissing : problem && strings.tools.fileOutsideWorkspace}
        onFilePress={direct ? save : onFilePress}
        onSave={connected && problem === undefined ? save : undefined}
        saving={store.pending(path)} />
    })}
    <PresentedFileGroup files={rest.map(path => ({ path }))} onFilePress={onFilePress} />
  </View>
})

function officePreview(sessionId: string): boolean {
  try { return requireSessionTools(sessionId).officePreview(sessionId) } catch { return false }
}
