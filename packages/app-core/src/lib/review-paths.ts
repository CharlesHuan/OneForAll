// Path reconciliation adapted from happier-dev/happier, packages/protocol/src/sessionChanges/reconcileWithScmSnapshot.ts
// Revision aff2074abfd0087ed3a3da953ccee0d265a194fc. Copyright (c) 2026 Happy Coder Contributors.
// MIT, see licenses/Happier.txt. Only path matching is needed for the Host's read-only status.
function joinCanonicalPath(root: string, remainder: string, absolute: boolean): string {
  const segments: string[] = []
  for (const segment of remainder.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop()
        continue
      }
      if (!absolute) {
        segments.push('..')
      }
      continue
    }
    segments.push(segment)
  }

  if (segments.length === 0) {
    return root
  }

  if (!root) {
    return segments.join('/')
  }

  return root === '/' ? `/${segments.join('/')}` : `${root}${segments.join('/')}`
}

function canonicalizePath(path: string): string {
  const uncMatch = path.match(/^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/)
  if (uncMatch?.[1]) {
    return joinCanonicalPath(uncMatch[1], uncMatch[2] ?? '', true)
  }

  const driveMatch = path.match(/^([a-z]:\/)(.*)$/i)
  if (driveMatch?.[1] && driveMatch[2] !== undefined) {
    return joinCanonicalPath(`${driveMatch[1].charAt(0).toLowerCase()}${driveMatch[1].slice(1)}`, driveMatch[2], true)
  }

  if (path.startsWith('/')) {
    return joinCanonicalPath('/', path.slice(1), true)
  }

  return joinCanonicalPath('', path, false)
}

function stripTrailingPathSeparator(path: string): string {
  if (path === '/') return path
  if (/^[a-z]:\/$/i.test(path)) return path
  if (/^\/\/[^/]+\/[^/]+$/u.test(path)) return path
  return path.replace(/\/+$/, '')
}

function normalizePathToken(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const withForwardSlashes = trimmed.replace(/\\/g, '/')
  const normalizedDrivePrefix = /^[A-Z]:/.test(withForwardSlashes)
    ? `${withForwardSlashes.charAt(0).toLowerCase()}${withForwardSlashes.slice(1)}`
    : withForwardSlashes
  return stripTrailingPathSeparator(canonicalizePath(normalizedDrivePrefix))
}

function normalizeRepositoryPathToken(value: string): string {
  const normalized = normalizePathToken(value).replace(/^\.\//, '')
  return normalized === '.' ? '' : normalized
}

function usesWindowsPathSemantics(path: string): boolean {
  return /^[a-z]:\//i.test(path) || path.startsWith('//')
}

function comparablePath(path: string): string {
  return usesWindowsPathSemantics(path) ? path.toLowerCase() : path
}

function deriveRepositoryRelativePath(params: Readonly<{
  filePath: string
  repoRootPath: string | null | undefined
}>): string | null {
  const rootPath = typeof params.repoRootPath === 'string' ? normalizePathToken(params.repoRootPath) : ''
  const filePath = normalizePathToken(params.filePath)
  if (!rootPath || !filePath) return null

  const comparableRoot = comparablePath(rootPath)
  const comparableFile = comparablePath(filePath)
  if (comparableFile === comparableRoot) return ''

  const rootPrefix = comparableRoot.endsWith('/') ? comparableRoot : `${comparableRoot}/`
  if (!comparableFile.startsWith(rootPrefix)) return null

  return normalizeRepositoryPathToken(filePath.slice(rootPrefix.length))
}

function buildRepositoryPathCandidates(
  filePath: string,
  previousFilePath: string | null | undefined,
  repoRootPath: string | null | undefined,
): string[] {
  const rawCandidates = [filePath, previousFilePath ?? null]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  const candidates = rawCandidates.flatMap((value) => {
    const normalized = normalizeRepositoryPathToken(value)
    const relative = deriveRepositoryRelativePath({ filePath: value, repoRootPath })
    return [value.trim(), normalized, relative].filter((candidate): candidate is string => Boolean(candidate))
  })
  return Array.from(new Set(candidates))
}

// Index the edited paths once. Reconciliation runs on each Git status refresh,
// including renames where only the previous path appears in a tool's result.
export function reviewFileMatcher(edited: readonly string[], root?: string) {
  const windows = usesWindowsPathSemantics(normalizePathToken(root ?? ''))
  const key = (path: string) => windows ? path.toLowerCase() : path
  const paths = new Set(edited.flatMap(path => buildRepositoryPathCandidates(path, undefined, root)).map(key))
  return (path: string, previousPath?: string) => buildRepositoryPathCandidates(path, previousPath, root)
    .some(candidate => paths.has(key(candidate)))
}
