import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { access, readFile, readlink, stat } from 'node:fs/promises'
import { constants, existsSync } from 'node:fs'
import { release, userInfo } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { PassThrough } from 'node:stream'
import type { ActivityTracker } from './activity-tracker.js'
import { RpcError } from './safe-error.js'

export interface TerminalShell { path: string; args: string[]; name: string }
export interface TerminalActivity { state: 'idle' | 'busy' | 'unknown'; revision: number }
export interface RemoteTerminalSpec {
  argv: readonly string[]
  cwd: string
  cols: number
  rows: number
  terminalType: string
  env: Record<string, string>
  signal: AbortSignal
}
export interface RemoteTerminalProcess {
  output: AsyncIterable<string>
  write(data: string): void | Promise<void>
  resize(cols: number, rows: number): void | Promise<void>
  terminate(): void | Promise<void>
  completed: Promise<{ exitCode: number | null }>
  inspectActivity?(): Promise<TerminalActivity>
}
/** Injectable process seam; shell discovery stays in the same execution environment. */
export type RemoteTerminalSpawner = ((spec: RemoteTerminalSpec) => Promise<RemoteTerminalProcess>) & {
  shells?(signal: AbortSignal): Promise<TerminalShell[]>
}
export interface HostSubprocessLike {
  spawnTerminal(spec: RemoteTerminalSpec & { shellActivity: boolean; graceMs: number }): Promise<unknown>
  terminalEnvironment?(signal?: AbortSignal): Promise<{ platform: 'posix' | 'windows'; defaultShell?: string }>
  resolveExecutable?(file: string, env?: Record<string, string>, signal?: AbortSignal): Promise<string>
}
interface HostTerminalHandleLike {
  output: PassThrough
  write(data: string): void | Promise<void>
  resize(cols: number, rows: number): void | Promise<void>
  terminate(): void | Promise<void>
  done: Promise<{ exitCode?: number | null } | undefined>
  inspectActivity?(): Promise<TerminalActivity>
}

/** Match official shell profiles: ordinary shells are explicitly interactive. */
function profile(path: string): TerminalShell {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const kind = name.toLowerCase().replace(/\.exe$/u, '')
  return { path, name, args: kind === 'cmd' ? [] : ['pwsh', 'powershell'].includes(kind) ? ['-NoLogo'] : ['-i'] }
}

async function localExecutable(file: string, _env?: Record<string, string>, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const extensions = process.platform === 'win32' && !/\.[^\\/]+$/.test(file)
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : ['']
  const paths = isAbsolute(file) ? [file] : (process.env.PATH ?? '').split(delimiter)
    .map(dir => dir.trim().replace(/^"|"$/g, '')).filter(isAbsolute).map(dir => join(dir, file))
  for (const path of paths) for (const extension of extensions) {
    signal?.throwIfAborted()
    try {
      await access(path + extension, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
      if ((await stat(path + extension)).isFile()) return path + extension
    } catch { /* Unavailable PATH entry. */ }
  }
  throw new RpcError('TERMINAL_SHELL_UNAVAILABLE', 'The terminal shell is unavailable.')
}

function localEnvironment() {
  return { platform: process.platform === 'win32' ? 'windows' as const : 'posix' as const,
    defaultShell: process.platform === 'win32' ? process.env.ComSpec : process.env.SHELL || userInfo().shell || undefined }
}

export async function discoverTerminalShells(provider?: HostSubprocessLike, signal = new AbortController().signal): Promise<TerminalShell[]> {
  signal.throwIfAborted()
  if (provider?.terminalEnvironment && !provider.resolveExecutable) throw new RpcError('TERMINAL_SHELL_UNAVAILABLE', 'The terminal provider cannot verify its shells.')
  // Older providers lack discovery. Only that compatibility path uses Host-local facts.
  const environment = provider?.terminalEnvironment === undefined
    ? localEnvironment()
    : await provider.terminalEnvironment(signal)
  const resolve = provider?.resolveExecutable?.bind(provider) ?? localExecutable
  const preferred = profile(environment.defaultShell || (environment.platform === 'windows' ? 'cmd.exe' : '/bin/sh'))
  preferred.path = await resolve(preferred.path, undefined, signal)
  // Legacy providers do not distinguish missing candidates from transport
  // failures. Verify their default, without guessing which errors to swallow.
  if (provider && !provider.terminalEnvironment) return [preferred]
  const candidates = ['zsh', 'bash', 'fish', 'pwsh', 'powershell', 'cmd']
  const found = await Promise.all(candidates.map(async file => {
    try { return { ...profile(file), path: await resolve(file, undefined, signal) } }
    catch (error) {
      if (error instanceof RpcError && error.code === 'TERMINAL_SHELL_UNAVAILABLE'
        || error instanceof Error && error.name === 'SubprocessExecutableNotFoundError') return undefined
      throw error
    }
  }))
  signal.throwIfAborted()
  const shells = new Map<string, TerminalShell>()
  for (const shell of [preferred, ...found]) if (shell) {
    const kind = shell.name.toLowerCase().replace(/\.exe$/u, '')
    if (!shells.has(kind)) shells.set(kind, shell)
  }
  return [...shells.values()]
}

const runFile = promisify(execFile)
const windows = process.platform === 'win32'
const systemDirectory = windows && process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : undefined

/** Only shells selected by the terminal controller use a PTY. Custom processes keep exact argv and exit codes. */
function terminalCommand(spec: RemoteTerminalSpec, tty: boolean) {
  const direct = { file: spec.argv[0]!, args: spec.argv.slice(1), driver: 'pipe' }
  if (!tty || !/^(?:cmd|powershell|pwsh|bash|zsh|fish|dash|ksh|sh)(?:\.exe)?$/i.test(basename(direct.file))) return direct
  if (systemDirectory && Number(release().split('.')[2]) >= 17763) {
    const file = join(systemDirectory, 'conhost.exe')
    if (existsSync(file)) return {
      file, driver: 'conhost',
      args: ['--headless', '--width', String(spec.cols), '--height', String(spec.rows), ...spec.argv],
    }
  }
  if (process.platform === 'linux' && existsSync('/usr/bin/script') && existsSync('/usr/bin/stty')) {
    // script(1) requires a command string. Only the host-selected shell and its fixed profile arguments go here.
    const argv = spec.argv.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
    const command = '/usr/bin/stty rows "$LINES" cols "$COLUMNS"; exec ' + argv
    return { file: '/usr/bin/script', driver: 'script', args: ['-qefc', command, '/dev/null'] }
  }
  if (process.platform === 'darwin' && existsSync('/usr/bin/script') && existsSync('/bin/bash')) {
    // Node gives a child a socket as its input, and script(1) of macOS exits at once with that. Behind cat it is a pipe.
    const command = `exec /usr/bin/script -q /dev/null /bin/sh -c '/bin/stty rows "$LINES" cols "$COLUMNS"; exec "$@"' sh "$@" \
      < <(exec /bin/cat 2>/dev/null)`
    return { file: '/bin/bash', driver: 'bsd-script', args: ['-p', '-c', command, 'bash', ...spec.argv] }
  }
  return direct
}

async function resizeLinuxPty(pid: number, cols: number, rows: number): Promise<void> {
  // Resolve the PTY from our script process. Never use a path supplied in terminal output.
  const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')
  const shell = children.trim().split(/\s+/)[0]
  if (!shell || !/^\d+$/.test(shell)) return
  const terminal = await readlink(`/proc/${shell}/fd/0`)
  if (/^\/dev\/pts\/\d+$/.test(terminal)) {
    await runFile('/usr/bin/stty', ['-F', terminal, 'cols', String(cols), 'rows', String(rows)], { timeout: 2000 })
  }
}

async function waitForClose(closed: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function terminateTree(child: ChildProcessWithoutNullStreams, done: Promise<unknown>): Promise<void> {
  const pid = child.pid
  if (pid === undefined) return
  const alive = () => child.exitCode === null && child.signalCode === null
  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-pid, signal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  if (windows) {
    if (alive()) {
      // Walk descendants before killing the parent. Never target a process by executable name.
      const taskkill = systemDirectory ? join(systemDirectory, 'taskkill.exe') : 'taskkill.exe'
      try { await runFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }) }
      catch (error) { if (alive() && !await waitForClose(done, 500)) throw error }
    }
  } else {
    // detached:true creates a new session/process group on POSIX.
    signalGroup('SIGTERM')
    // A descendant can keep running after its parent closes all inherited pipes.
    await waitForClose(done, 1000)
    signalGroup('SIGKILL')
  }
  if (!await waitForClose(done, 5000)) throw new RpcError('TERMINAL_CLEANUP_FAILED', 'Terminal shutdown timed out.')
}

async function spawnLocalTerminal(spec: RemoteTerminalSpec, tty: boolean): Promise<HostTerminalHandleLike> {
  spec.signal.throwIfAborted()
  const command = terminalCommand(spec, tty)
  const child = spawn(command.file, command.args, {
    cwd: spec.cwd, stdio: 'pipe', windowsHide: true, detached: !windows,
    env: { ...process.env, ...spec.env, TERM: spec.terminalType, COLUMNS: String(spec.cols), LINES: String(spec.rows) },
  })
  const output = new PassThrough()
  child.stdout.pipe(output, { end: false })
  child.stderr.pipe(output, { end: false })
  // stdin can report EPIPE just after a normal exit. Each pending write reports its own error.
  child.stdin.on('error', () => {})
  let closed = false
  const done = new Promise<{ exitCode: number | null }>(resolve => {
    child.once('close', exitCode => {
      closed = true
      output.end()
      resolve({ exitCode })
    })
  })
  let stopping: Promise<void> | undefined
  const terminate = () => {
    if (closed) return done.then(() => {})
    stopping ??= terminateTree(child, done).catch(error => { stopping = undefined; throw error })
    return stopping
  }
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    spec.signal.throwIfAborted()
  } catch (error) {
    output.resume()
    await terminate()
    throw error
  }
  return {
    output, done, terminate,
    write(data) {
      if (closed || stopping) throw new RpcError('TERMINAL_NOT_FOUND', 'The terminal has closed.')
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(data, error => error ? reject(error) : resolve())
      })
    },
    async resize(cols, rows) {
      // The controller always resizes the xterm screen. Conhost CLI accepts geometry only at startup.
      if (!closed && !stopping && command.driver === 'script' && child.pid !== undefined) {
        await resizeLinuxPty(child.pid, cols, rows).catch(() => undefined)
      }
    },
  }
}

function localProvider(activity?: ActivityTracker): HostSubprocessLike {
  return {
    terminalEnvironment: async () => localEnvironment(),
    resolveExecutable: localExecutable,
    async spawnTerminal(spec) {
      const release = activity?.begin('active_terminals')
      try {
        const handle = await spawnLocalTerminal(spec, activity !== undefined)
        return { ...handle, done: handle.done.finally(release) }
      } catch (error) {
        release?.()
        throw error
      }
    },
  }
}

export function standaloneTerminalSpawner(activity: ActivityTracker): RemoteTerminalSpawner {
  return subprocessTerminalSpawner(localProvider(activity))
}

export function pipeTerminalSpawner(): RemoteTerminalSpawner {
  return subprocessTerminalSpawner(localProvider())
}

/** Reuse official PTY, shell activity integration and process-range termination. */
export function subprocessTerminalSpawner(subprocess: HostSubprocessLike): RemoteTerminalSpawner {
  return Object.assign(async (spec: RemoteTerminalSpec): Promise<RemoteTerminalProcess> => {
    spec.signal.throwIfAborted()
    const allocation = new AbortController()
    const abort = () => allocation.abort(spec.signal.reason)
    spec.signal.addEventListener('abort', abort, { once: true })
    let handle: HostTerminalHandleLike
    try {
      handle = await subprocess.spawnTerminal({ ...spec, signal: allocation.signal, argv: [...spec.argv], shellActivity: true, graceMs: 1000 }) as HostTerminalHandleLike
    } finally {
      // A completed allocation belongs to the Host, not the request timeout or
      // the physical connection, including on older subprocess providers.
      spec.signal.removeEventListener('abort', abort)
    }
    handle.output.setEncoding?.('utf8')
    const completed = handle.done.then(outcome => ({ exitCode: typeof outcome?.exitCode === 'number' ? outcome.exitCode : null }))
    void completed.catch(() => { handle.output.destroy() })
    return {
      output: handle.output as unknown as AsyncIterable<string>,
      write: data => handle.write(data), resize: (cols, rows) => handle.resize(cols, rows),
      terminate: () => handle.terminate(),
      completed,
      ...(handle.inspectActivity === undefined ? {} : { inspectActivity: () => handle.inspectActivity!() }),
    }
  }, { shells: (signal: AbortSignal) => discoverTerminalShells(subprocess, signal) })
}
