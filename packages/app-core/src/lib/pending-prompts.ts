export type PendingPrompt = {
  id: string; text: string; state: 'saved' | 'next' | 'sending' | 'unknown'
}
export const pendingLimit = 50
export const maxPendingChars = 32768

/** A crash after the durable admission marker cannot authorize another attempt. */
export function restorePending(value: unknown): PendingPrompt[] {
  const seen = new Set<string>()
  if (!Array.isArray(value)) return []
  const rows: PendingPrompt[] = []
  for (const item of value.slice(0, pendingLimit)) {
    if (!item || typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{10,96}$/.test(item.id)
      || seen.has(item.id) || typeof item.text !== 'string' || item.text.length > maxPendingChars) continue
    seen.add(item.id)
    rows.push({ id: item.id, text: item.text, state: item.state === 'saved' || item.state === 'next' ? item.state : 'unknown' })
  }
  return rows
}

const blocked = (rows: readonly PendingPrompt[]) => rows.some(item => item.state === 'sending' || item.state === 'unknown')

export function nextPrompt(rows: readonly PendingPrompt[]): PendingPrompt | undefined {
  if (blocked(rows)) return
  return rows.find(item => item.state === 'next')
}

export function canSubmitPending(rows: readonly PendingPrompt[], row: PendingPrompt, text: string) {
  if (row.text !== text || !rows.includes(row)) return false
  if (row.state === 'next') return nextPrompt(rows) === row
  return row.state === 'saved' && !blocked(rows)
}

export function changePending(rows: PendingPrompt[], id: string, action: 'remove' | 'up' | 'down' | 'saved' | 'next' | { text: string }) {
  const index = rows.findIndex(item => item.id === id)
  const item = rows[index]
  if (!item || item.state === 'sending') return rows
  if (action === 'remove') return rows.filter(row => row !== item)
  if (item.state === 'unknown') return rows
  const next = rows.slice()
  if (action === 'up' || action === 'down') {
    const target = index + (action === 'up' ? -1 : 1)
    if (!next[target]) return rows
    next[index] = next[target]
    next[target] = item
  } else if (typeof action === 'object') {
    if (!action.text.trim() || action.text.length > maxPendingChars) return rows
    next[index] = { ...item, text: action.text.trim() }
  } else next[index] = { ...item, state: action }
  return next
}
