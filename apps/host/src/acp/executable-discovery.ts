import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

interface SearchEnvironment {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  arch?: string
  node?: string
}

function executable(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (!windows) accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function windowsCodexBuilds(root: string): string[] {
  const bin = win32.join(root, 'OpenAI', 'Codex', 'bin')
  try {
    const builds = readdirSync(bin, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .flatMap(entry => {
        const file = win32.join(bin, entry.name, 'codex.exe')
        try { return [{ file, time: statSync(file).mtimeMs }] } catch { return [] }
      })
    return [...builds.sort((a, b) => b.time - a.time).map(build => build.file), win32.join(bin, 'codex.exe')]
  } catch {
    return []
  }
}

/** Discover native executables without invoking npm or loading user package entry points. */
export function discoverExecutables(name: 'codex' | 'agy', {
  env = process.env, home = homedir(), platform = process.platform, arch = process.arch, node = process.execPath,
}: SearchEnvironment = {}): string[] {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const { join } = path
  const pathDirs = (env.PATH ?? env.Path ?? '').split(path.delimiter)
    .map(entry => entry.trim().replace(/^"|"$/g, '')).filter(path.isAbsolute)
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const file = windows ? name + '.exe' : name
  const candidates = new Set<string>()
  if (name === 'agy' && windows) candidates.add(join(local, 'agy', 'bin', file))
  if (name === 'codex' && windows) {
    for (const build of windowsCodexBuilds(local)) candidates.add(build)
  }
  candidates.add(join(home, '.local', 'bin', file))
  for (const dir of pathDirs) candidates.add(join(dir, file))

  if (name === 'agy') {
    if (windows) {
      candidates.add(join(home, '.antigravity', 'antigravity-cli', 'bin', file))
      candidates.add(join(local, 'antigravity', 'bin', file))
      for (const dir of [join(local, 'Programs'), env.ProgramFiles]) {
        if (!dir) continue
        candidates.add(join(dir, 'Antigravity', file))
        candidates.add(join(dir, 'Antigravity', 'resources', 'app', 'bin', file))
      }
    } else if (platform === 'darwin') {
      for (const dir of ['/Applications', join(home, 'Applications')]) {
        candidates.add(join(dir, 'Antigravity.app', 'Contents', 'MacOS', file))
        candidates.add(join(dir, 'Antigravity.app', 'Contents', 'Resources', 'bin', file))
      }
    }
  } else {
    const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : undefined
    const target = windows ? 'pc-windows-msvc' : platform === 'linux' ? 'unknown-linux-musl'
      : platform === 'darwin' ? 'apple-darwin' : undefined
    const prefixes = new Set([
      env.npm_config_prefix, env.NPM_CONFIG_PREFIX,
      windows ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm') : join(home, '.npm-global'),
      ...[path.dirname(node), ...pathDirs].map(dir => windows ? dir : path.dirname(dir)),
    ])
    for (const prefix of prefixes) {
      if (!prefix || !path.isAbsolute(prefix)) continue
      candidates.add(join(prefix, windows ? '' : 'bin', file))
      if (!cpu || !target) continue
      const scope = join(prefix, windows ? '' : 'lib', 'node_modules', '@openai')
      const pkg = join(scope, 'codex')
      const alias = 'codex-' + platform + '-' + arch
      // npm can hoist the platform package or install it under @openai/codex.
      for (const root of [join(pkg, 'node_modules', '@openai', alias), join(scope, alias), pkg]) {
        candidates.add(join(root, 'vendor', cpu + '-' + target, 'codex', file))
      }
    }
  }
  return [...candidates].filter(candidate => path.isAbsolute(candidate) && executable(candidate, windows))
}
