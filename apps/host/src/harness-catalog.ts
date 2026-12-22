import { lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { RpcError } from './safe-error.js'

// Installed Windows supervisors set DSH_HOME to EVA's private state directory.
// An engine-only OTA must also work under those supervisors.
export function nativeHarnessHome() {
  const user = homedir()
  const configured = process.env.EVA_DSH_HOME?.trim() || process.env.DSH_HOME?.trim()
  const fallback = join(user, '.dsh')
  if (!configured) return fallback
  const path = /^~[\\/]/.test(configured) ? resolve(user, configured.slice(2)) : resolve(configured)
  return relative(join(user, '.eva-hub', 'remote-host'), path) === '' ? fallback : path
}

// The native Harness owns these files. Only project its catalog, never serialize
// a whole storage row (it can include permissions and model state).
export const sessionPattern = /^session-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const maxIndexBytes = 16 * 1024 * 1024

function unavailable() {
  return new RpcError('WORKSPACE_UNAVAILABLE', 'Cannot read the Harness catalog.', undefined, true)
}

async function index(home: string, ...parts: string[]) {
  try {
    let file = home
    for (const part of ['storages', ...parts]) {
      file = join(file, part)
      if ((await lstat(file)).isSymbolicLink()) throw unavailable()
    }
    const handle = await open(file, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > maxIndexBytes) throw unavailable()
      return JSON.parse((await handle.readFile('utf8')).replace(/^\uFEFF/, ''))
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw unavailable()
  }
}

function ids(input: unknown): string[] {
  return Array.isArray(input) ? [...new Set(input.filter((id): id is string =>
    typeof id === 'string' && sessionPattern.test(id)))] : []
}

export async function readHarnessWorkspaces(home: string) {
  const data = home ? await index(home, 'workspace.json') : undefined
  const global = data?.global
  const workspaces = data?.tables?.workspaces
  if (data !== undefined && (!Array.isArray(global?.workspaceIds) || !workspaces)) throw unavailable()
  const order = new Set<string>(global?.workspaceIds ?? [])
  const items = []
  for (const workspaceId of order) {
    if (typeof workspaceId !== 'string' || !Object.hasOwn(workspaces, workspaceId)) continue
    const row = workspaces[workspaceId]
    if (typeof row?.path !== 'string') continue
    items.push({
      workspaceId, path: row.path, sessionIds: ids(row.sessionIds),
      title: typeof row.title === 'string' && row.title ? row.title : basename(row.path),
      createdAt: typeof row.createdAt === 'string' ? row.createdAt : '',
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    })
  }
  return { items, archivedSessionIds: ids(global?.archivedSessionIds), pinnedSessionIds: ids(global?.pinnedSessionIds) }
}

export async function harnessSessionIds(home: string) {
  const { items, archivedSessionIds } = await readHarnessWorkspaces(home)
  return new Set([...items.flatMap(item => item.sessionIds), ...archivedSessionIds])
}

export async function listHarnessSessions(home: string) {
  const sessions = [...await harnessSessionIds(home)]
  let legacy: ReturnType<typeof index> | undefined
  const items = []
  // Limit parallel file handles on large desktop catalogs. Older profiles used
  // one flat projection file, and a workspace can precede its first projection.
  for (let i = 0; i < sessions.length; i += 8) {
    const batch = sessions.slice(i, i + 8)
    const rows = await Promise.all(batch.map(async sessionId => {
      const cache = await index(home, 'session_projcache', 'sessions', sessionId + '.json')
      const record = cache?.record ?? (await (legacy ??= index(home, 'session_projcache.json')))?.tables?.sessions?.[sessionId]
      const identity = record?.identity
      const metadata = record?.rows?.sessionListMetadata?.val
      const title = record?.rows?.title?.val
      const updated = metadata?.lastPromptAt ?? identity?.createdAt
      return {
        sessionId, updatedAt: Number.isFinite(updated) ? updated : 0,
        blank: metadata?.blank === true, running: false,
        ...(typeof title === 'string' && title ? { title } : {}),
        ...(typeof identity?.cwd === 'string' ? { cwd: identity.cwd } : {}),
      }
    }))
    items.push(...rows)
  }
  return items
}
