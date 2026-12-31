import type { StatLookupOutcome } from '../../services/file-stat-cache'
import { fileKey, isCertainFile, isDocumentFile, type ReferencedFile } from '../../ui/local-files'

const MAX_CARDS = 6
/** How many files of one reply are looked up before anybody asks: its cards, and names that may become cards. */
const MAX_LOOKUPS = 12

/**
 * Finished documents of a message become cards that save on a tap; everything else goes to the quiet list below them, of which
 * the first `listed` are on show. `wanted` are the files whose state matters now, the cards first.
 */
export function chooseFileCards(files: readonly ReferencedFile[], states: Readonly<Record<string, StatLookupOutcome>>, connected: boolean, listed = 0) {
  const documents = files.filter(file => isDocumentFile(file.path))
  // Online a mere name needs a real file behind it. Offline nobody can tell, so all are shown.
  const certain = (file: ReferencedFile) => !connected || isCertainFile(file)
  const looked = new Set<ReferencedFile>()
  const cards = new Set<ReferencedFile>()
  const seen = new Set<string>()
  // Links and full paths are cards at once. Mere names get what they leave.
  for (const file of [...documents.filter(certain), ...documents.filter(file => !certain(file))]) {
    if (seen.size === MAX_CARDS || looked.size === MAX_LOOKUPS) break
    looked.add(file)
    const state = states[file.path]
    if (state?.status === 'missing' && !certain(file)) continue
    // The computer knows which spellings mean the same file.
    const key = fileKey(state?.status === 'ok' && state.absolutePath !== undefined ? state.absolutePath : file.path)
    if (!seen.has(key) && (certain(file) || state?.status === 'ok')) cards.add(file)
    seen.add(key)
  }
  const paths = (list: Iterable<ReferencedFile>) => [...list].map(file => file.path)
  const rest = paths([...documents.filter(file => !looked.has(file)), ...files.filter(file => !isDocumentFile(file.path))])
  return {
    cards: paths(documents.filter(file => cards.has(file))),
    rest,
    wanted: [...paths(looked), ...rest.slice(0, listed).filter(isDocumentFile)],
  }
}

/** Why a file cannot be fetched; undefined while that is unknown. */
export function fileProblem(outcome: StatLookupOutcome | undefined): 'missing' | 'outside' | undefined {
  if (outcome?.status !== 'missing') return undefined
  if (outcome.reason === 'not-found') return 'missing'
  return ['outside-root', 'protected-path', 'dsh-home'].includes(outcome.reason ?? '') ? 'outside' : undefined
}
