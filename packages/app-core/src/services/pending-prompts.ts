import { canSubmitPending, maxPendingChars, pendingLimit, type PendingPrompt } from '../lib/pending-prompts'
import { browseKey, flushBrowseMemory, updateBrowseEntry, useBrowseMemory } from './browse-memory'

export function pendingPrompts(scope: string, sessionId: string) {
  return useBrowseMemory.getState().entries[browseKey(scope, sessionId)]?.pending ?? []
}

export function settlePrompt(scope: string, sessionId: string, id: string, state?: 'unknown' | 'saved') {
  const rows = pendingPrompts(scope, sessionId)
  if (!rows.some(row => row.id === id)) return
  const pending = state ? rows.map(row => row.id === id ? { ...row, state } : row) : rows.filter(row => row.id !== id)
  updateBrowseEntry(scope, sessionId, { pending })
}

// Persist a non-replayable marker before dispatch. If persistence fails, a
// background worker must not submit the old queued row.
export async function admitPrompt(scope: string, sessionId: string, id: string, text: string, expected?: PendingPrompt) {
  const rows = pendingPrompts(scope, sessionId)
  const previous = rows.find(row => row.id === id)
  if (previous !== expected || previous && !canSubmitPending(rows, previous, text)
    || !previous && rows.length >= pendingLimit) throw new Error('Cannot admit this prompt.')
  const item: PendingPrompt = { id, text: text.slice(0, maxPendingChars), state: 'sending' }
  const pending = previous ? rows.map(row => row === previous ? item : row) : [...rows, item]
  updateBrowseEntry(scope, sessionId, { pending })
  await flushBrowseMemory(true)
}

export async function queryPrompt(
  rpc: (method: string, params: { requestId: string }) => Promise<unknown>,
  requestId: string,
): Promise<'accepted' | 'sending' | 'unknown'> {
  try {
    const response = await rpc('ofa.prompt.status', { requestId }) as { state?: unknown }
    if (response.state === 'accepted' || response.state === 'sending') return response.state
  } catch { /* A lookup failure never becomes authorization to resubmit. */ }
  return 'unknown'
}
