import { memo, useEffect, useRef, useState } from 'react'
import { strings } from '../../locales/i18n'
import { sessionFileStatCache, type StatLookupOutcome } from '../../services/file-stat-cache'
import { classifyWorkspaceFile } from '../../services/workspace-file-preview'
import { getConnectionGeneration, requireSessionTools, useAppStore } from '../../state/store'
import { FileList, PresentedFileCard } from '../../ui/file-card'
import type { ReferencedFile } from '../../ui/local-files'
import { useWorkspaceFilePress, useWorkspaceStatReady } from '../../ui/markdown'
import { View } from '../../ui/pixel'
import { canRequestReplyFile, useWorkspaceDownload } from '../workspace-download'
import { chooseFileCards, fileProblem } from './message-file-cards'
import { formatSubmittedFileMeta } from './submitted-files'

const UNKNOWN: Readonly<Record<string, StatLookupOutcome>> = {}

// What the computer said holds until a turn may have changed the files, or another chat was open meanwhile.
useAppStore.subscribe((state, before) => {
  const chat = state.selectedSession
  const last = before.selectedSession
  if (chat?.sessionId !== last?.sessionId || (last?.running === true && chat?.running !== true)) sessionFileStatCache.forget()
})

/**
 * What a reply shows of its files, and what the computer says about them. Only names and sizes are asked for, a few of them, in this
 * session and connection, and only while the reply is on screen. Nothing is read before someone taps.
 */
function useFileCards(sessionId: string, files: readonly ReferencedFile[], connected: boolean, listed: number) {
  const running = useAppStore(state => state.selectedSession?.sessionId === sessionId && state.selectedSession.running === true)
  const scope = connected ? `${getConnectionGeneration()} ${sessionId}` : ''
  const [known, setKnown] = useState({ scope, states: UNKNOWN })
  const states = known.scope === scope ? known.states : UNKNOWN
  const { cards, rest, wanted } = chooseFileCards(files, states, connected, listed)
  const names = connected ? wanted.join('\n') : ''
  const latest = useRef({ states, cards })
  latest.current = { states, cards }
  // The turn a reply belongs to may write its files after the words. Later turns only matter for a card without its file.
  const turn = useRef({ running, own: running, outdated: new Set<string>() })
  useEffect(() => {
    const { outdated, own } = turn.current
    if (turn.current.running && !running) {
      for (const [path, state] of Object.entries(latest.current.states)) {
        if (own || (state.status === 'missing' && latest.current.cards.includes(path))) outdated.add(path)
      }
      turn.current.own = false
    }
    turn.current.running = running
    const gone = new AbortController()
    for (const path of names === '' ? [] : names.split('\n')) {
      if (latest.current.states[path] !== undefined && !outdated.has(path)) continue
      void sessionFileStatCache.lookup(getConnectionGeneration(), sessionId, path,
        (id, file, signal) => requireSessionTools(id).statFile(id, file, signal), gone.signal)
        .then(state => {
          if (gone.signal.aborted) return
          outdated.delete(path)
          setKnown(current => ({ scope, states: { ...(current.scope === scope ? current.states : UNKNOWN), [path]: state } }))
        })
    }
    return () => gone.abort()
  }, [sessionId, scope, names, running])
  return { states, cards, rest }
}

/** Files a message of this chat names: finished documents as cards that save on a tap, everything else in the quiet list. */
export const MessageFiles = memo(function MessageFiles({ sessionId, files }: { sessionId: string; files: readonly ReferencedFile[] }) {
  const online = useAppStore(state => state.connection.phase === 'connected')
  const connected = useWorkspaceStatReady() && online
  const onFilePress = useWorkspaceFilePress()
  const { store } = useWorkspaceDownload()
  const [listed, setListed] = useState(0)
  const { states, cards, rest } = useFileCards(sessionId, files, connected, listed)
  if (cards.length === 0 && rest.length === 0) return null

  const card = (path: string) => {
    const state = states[path]
    const problem = fileProblem(state)
    const request = connected && state?.status === 'missing' && canRequestReplyFile(sessionId, path, state.reason)
    const save = () => { void store.save(path) }
    // Without a preview the file itself is what a tap asks for.
    const kind = classifyWorkspaceFile(path)
    const direct = connected && problem === undefined && (kind === 'unsupported' || (kind === 'office' && !officePreview(sessionId)))
    return <PresentedFileCard key={path}
      file={{ path, description: formatSubmittedFileMeta(path, state?.status === 'ok' ? state.bytes : undefined).fullLabel }}
      note={!connected ? strings.tools.fileOffline : request ? strings.tools.replyFileHint
        : problem === 'missing' ? strings.tools.fileMissing : problem && strings.tools.fileOutsideWorkspace}
      onFilePress={direct || request ? save : onFilePress}
      onSave={connected && (problem === undefined || request) ? save : undefined}
      saving={store.pending(path)} />
  }
  return <View>
    {cards.map(card)}
    <FileList count={rest.length} shown={listed} onShow={setListed}>{rest.slice(0, listed).map(card)}</FileList>
  </View>
})

function officePreview(sessionId: string): boolean {
  try { return requireSessionTools(sessionId).officePreview(sessionId) } catch { return false }
}
