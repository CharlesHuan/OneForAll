import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { readSnapshotRows } from '../../../sqlite-snapshot.js'
export { selfTestPortableSqlite } from '../../../sqlite-snapshot.js'

const nativeRequire = createRequire(import.meta.url)
const MAX_BYTES = 32 * 1024 * 1024
const MAX_ROWS = 100_101 // ACP max offset + max page + one lookahead
const queries = {
  sessions: 'SELECT conversation_id, title, workspace_uris, step_count, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC',
  workspaces: 'SELECT conversation_id, title, workspace_uris, step_count FROM conversation_summaries ORDER BY step_count DESC',
}

interface SummaryRow {
  conversation_id: string
  title?: string
  workspace_uris?: string
  step_count?: number
  last_modified_time?: string
}

type View = keyof typeof queries
function collect(rows: Iterable<Record<string, unknown>>): SummaryRow[] {
  const summaries: SummaryRow[] = []
  let bytes = 0
  for (const row of rows) {
    if (typeof row.conversation_id !== 'string') continue
    const summary: SummaryRow = { conversation_id: row.conversation_id }
    if (typeof row.title === 'string') summary.title = row.title
    if (typeof row.step_count === 'number') summary.step_count = row.step_count
    if (typeof row.workspace_uris === 'string') summary.workspace_uris = row.workspace_uris
    if (typeof row.last_modified_time === 'string') summary.last_modified_time = row.last_modified_time
    bytes += Buffer.byteLength(JSON.stringify(summary))
    if (bytes > MAX_BYTES) break
    summaries.push(summary)
    if (summaries.length >= MAX_ROWS) break
  }
  return summaries
}

// A workspace listing can request session counts for many projects in parallel.
const pending = new Map<string, Promise<SummaryRow[]>>()
export function readPortableSummaries(path: string, view: View): Promise<SummaryRow[]> {
  const key = view + ':' + path
  const existing = pending.get(key)
  if (existing) return existing
  const task = readSnapshotRows(path, queries[view], collect).finally(() => pending.delete(key))
  pending.set(key, task)
  return task
}

export async function readSummaries(path: string, view: View): Promise<SummaryRow[]> {
  try {
    const { DatabaseSync } = nativeRequire('node:sqlite') as typeof import('node:sqlite')
    if (!(await stat(path)).isFile()) return []
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;')
      return collect(db.prepare(queries[view]).iterate())
    } finally {
      db.close()
    }
  } catch {
    return readPortableSummaries(path, view)
  }
}
