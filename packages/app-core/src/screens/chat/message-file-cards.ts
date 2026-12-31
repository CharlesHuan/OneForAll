import type { StatLookupOutcome } from '../../services/file-stat-cache'
import { fileKey, isCertainFile, isDocumentFile, type ReferencedFile } from '../../ui/local-files'

const MAX_CARDS = 6

/** Finished documents of a message become cards that save on a tap; everything else goes to the quiet list below them. */
export function chooseFileCards(files: readonly ReferencedFile[], states: Readonly<Record<string, StatLookupOutcome>>, connected: boolean) {
  const seen = new Set<string>()
  const documents: string[] = []
  const others: string[] = []
  for (const file of files) {
    if (!isDocumentFile(file.path)) { others.push(file.path); continue }
    const state = states[file.path]
    // Online a mere name needs a real file behind it. Offline nobody can tell, so all are shown.
    if (connected && state?.status !== 'ok' && !isCertainFile(file)) continue
    // The computer knows which spellings mean the same file.
    const key = fileKey(state?.status === 'ok' && state.absolutePath !== undefined ? state.absolutePath : file.path)
    if (!seen.has(key)) documents.push(file.path)
    seen.add(key)
  }
  return { cards: documents.slice(0, MAX_CARDS), rest: [...documents.slice(MAX_CARDS), ...others] }
}

/** Why a file cannot be fetched; undefined while that is unknown. */
export function fileProblem(outcome: StatLookupOutcome | undefined): 'missing' | 'outside' | undefined {
  if (outcome?.status !== 'missing') return undefined
  if (outcome.reason === 'not-found') return 'missing'
  return ['outside-root', 'protected-path', 'dsh-home'].includes(outcome.reason ?? '') ? 'outside' : undefined
}
