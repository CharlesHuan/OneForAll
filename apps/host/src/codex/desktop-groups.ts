import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { readSnapshotRows } from '../sqlite-snapshot.js'

type Row = Record<string, unknown>
const selection = `SELECT key, value FROM settings WHERE scope='global' AND key IN (
  'local-projects','thread-project-assignments','projectless-thread-ids',
  'app-server-project-id-by-legacy-project-id-by-host')`

function record(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}

export function normalizeCodexPathForCompare(path: string): string {
  const slashed = path.replace(/\\/gu, '/')
  if (!/^(?:[a-z]:\/|\/\/)/iu.test(slashed)) return posix.normalize(path).replace(/\/+$/u, '') || '/'
  const plain = slashed.replace(/^\/\/\?\/UNC\//iu, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/iu, '')
  return win32.normalize(plain).replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

async function readSettings(home: string): Promise<Row> {
  try {
    return await readSnapshotRows(join(home, '.codex-global-state.sqlite'), selection, rows => {
      const result: Row = {}
      for (const { key, value } of rows) {
        if (typeof key === 'string' && typeof value === 'string') result[key] = JSON.parse(value)
      }
      return result
    })
  } catch (error) {
    // An old JSON export can predate the live database by months. Use it only
    // for desktops that have never migrated, not during a busy checkpoint.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return {}
    const legacy = join(home, '.codex-global-state.json')
    if ((await stat(legacy)).size > 8 * 1024 * 1024) return {}
    return record(JSON.parse((await readFile(legacy, 'utf8')).replace(/^\uFEFF/u, '')))
  }
}

// Older app servers omit source metadata. Such rows must still pass the
// separate workspace check; only explicitly interactive rows can fall back
// to the current user's native index when their project no longer exists.
export function isCodexCatalogThread(row: Row): boolean {
  return typeof row.id === 'string' && row.id.length > 0
    && (row.source == null || row.source === '' || row.source === 'vscode' || row.source === 'cli' || row.source === 'appServer' || row.source === 'app_server')
    && (row.threadSource == null || row.threadSource === '' || row.threadSource === 'user' || row.threadSource === 'agent_created_thread')
    && (row.parentThreadId == null || row.parentThreadId === '')
    && (row.attachedThreadParentId == null || row.attachedThreadParentId === '')
    && row.ephemeral !== true
}

const boilerplate = /^(?:<(?:environment_context|permissions instructions|instructions|app-context|user_instructions|turn_aborted|collaboration_mode|system-reminder|skill)>|<codex_apps|# agents\.md|here is a list of plugins that are available)/iu

function titleLine(value: unknown): string | undefined {
  if (typeof value !== 'string' || boilerplate.test(value.trimStart())) return undefined
  for (const part of value.split(/[\r\n]/u)) {
    const line = part.trim()
    if (!line || (line.startsWith('<') && line.endsWith('>'))) continue
    // Count Unicode code points, including supplementary characters.
    const chars = Array.from(line.slice(0, 202))
    return chars.length > 100 ? chars.slice(0, 100).join('') + '…' : line
  }
  return undefined
}

async function readIndexNames(home: string, threads: Row[]): Promise<Map<string, string>> {
  const wanted = new Set(threads.filter(row => !titleLine(row.name)).map(row => row.id))
  const names = new Map<string, string>()
  if (!wanted.size) return names
  const path = join(home, 'session_index.jsonl')
  try {
    if ((await stat(path)).size > 16 * 1024 * 1024) return names
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      if (!line.trimStart().startsWith('{')) continue
      try {
        const entry = record(JSON.parse(line))
        if (typeof entry.id === 'string' && wanted.has(entry.id) && typeof entry.thread_name === 'string') {
          names.set(entry.id, entry.thread_name)
        }
      } catch { /* Incomplete final line while the desktop app appends an entry. */ }
    }
  } catch { /* Older clients only have the native preview. */ }
  return names
}

function addUnique(index: Map<string, string | null>, key: string, id: string) {
  index.set(key, !index.has(key) || index.get(key) === id ? id : null)
}

// Sidebar assignments are presentation metadata only. Never use desktop roots
// or synthetic ids for project mutations, directory access, or thread/start.
export async function groupDesktopThreads(
  threads: Row[], nativeNames: ReadonlyMap<string, string>, home = process.env.CODEX_HOME || join(homedir(), '.codex'),
): Promise<Row[]> {
  if (!threads.length) return threads
  const [settings, index] = await Promise.all([
    nativeNames.size ? readSettings(home).catch((): Row => ({})) : Promise.resolve<Row>({}),
    readIndexNames(home, threads),
  ])
  const rawProjects = settings['local-projects']
  const projects = record(rawProjects)
  const hasDesktopProjects = rawProjects !== null && typeof rawProjects === 'object' && !Array.isArray(rawProjects)
  const assignments = record(settings['thread-project-assignments'])
  const excluded = settings['projectless-thread-ids']
  const unassigned = new Set(Array.isArray(excluded) ? excluded : [])
  const byHost = record(settings['app-server-project-id-by-legacy-project-id-by-host'])
  const local = record(byHost['local:' + home])
  const groups = new Map<string, Row>()
  const desktopNames = new Set<string>()
  const mapped = new Map<string, string | null>()
  const primary = new Map<string, string | null>()
  const roots = new Map<string, string | null>()
  for (const [id, value] of Object.entries(projects)) {
    const { name, rootPaths } = record(value)
    if (!id || typeof name !== 'string' || !name.trim()) continue
    const label = name.trim()
    desktopNames.add(label)
    const native = local[id]
    if (typeof native === 'string' && nativeNames.has(native)) addUnique(mapped, native, id)
    // Renamed projects may retain a stale native name. Show the desktop name
    // in a display-only group until the native catalog catches up.
    groups.set(id, typeof native === 'string' && nativeNames.get(native) === label
      ? { projectId: native }
      : { projectId: '__eva_desktop__:' + id, desktopProjectName: label.slice(0, 256) })
    if (!Array.isArray(rootPaths)) continue
    rootPaths.forEach((path, index) => {
      if (typeof path !== 'string' || !path.trim()) return
      const key = normalizeCodexPathForCompare(path.trim())
      if (index === 0) addUnique(primary, key, id)
      addUnique(roots, key, id)
    })
  }
  return threads.map(row => {
    const id = String(row.id)
    // A legacy title can contain the entire prompt. Only forward its display line.
    const { title, ...fields } = row
    const name = titleLine(row.name) ?? titleLine(index.get(id)) ?? titleLine(row.preview)
      ?? titleLine(title) ?? 'Codex 对话 · ' + id.slice(0, 8)
    const thread: Row = { ...fields, name }
    // Legacy servers let the mobile app derive workspaces from allowed cwd.
    if (!nativeNames.size) return thread
    if (unassigned.has(id)) return { ...thread, projectId: '__eva_unassigned__' }
    const assignment = record(assignments[id])
    const group = (assignment.projectKind ?? 'local') === 'local' && typeof assignment.projectId === 'string'
      ? groups.get(assignment.projectId) : undefined
    if (group) return { ...thread, ...group }
    if (typeof thread.projectId === 'string') {
      const localId = mapped.get(thread.projectId)
      if (localId) return { ...thread, ...groups.get(localId) }
      const nativeName = nativeNames.get(thread.projectId)
      if (nativeName && (!hasDesktopProjects || desktopNames.has(nativeName))) return thread
    }
    const key = typeof thread.cwd === 'string' && thread.cwd.trim() ? normalizeCodexPathForCompare(thread.cwd.trim()) : ''
    const match = primary.has(key) ? primary.get(key) : roots.get(key)
    return { ...thread, ...(match ? groups.get(match) : { projectId: '__eva_unassigned__' }) }
  })
}
