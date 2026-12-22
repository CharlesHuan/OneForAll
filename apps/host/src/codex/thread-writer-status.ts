import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { win32 } from 'node:path'

export type NativeThreadWriterState = 'detected' | 'not_detected' | 'unsupported' | 'unavailable'

export interface NativeThreadWriterProcess {
  pid: number
  name: string
  parentName: string | null
  /** True only for a verified direct child of this Host process. */
  belongsToHost: boolean
}

export interface NativeThreadWriterStatus {
  state: NativeThreadWriterState
  processes: NativeThreadWriterProcess[]
}

export interface ThreadWriterPathInfo {
  file: boolean
  directory: boolean
  symbolicLink: boolean
  links: number
}

export interface ThreadWriterHelperOptions {
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  timeout: number
  maxBuffer: number
  windowsHide: true
}

/** Injection points keep native-resource and subprocess boundary checks testable. */
export interface ThreadWriterInspectorDependencies {
  platform?: string
  environment?: NodeJS.ProcessEnv
  homeDirectory?: string
  temporaryDirectory?: string
  hostProcessId?: number
  inspectPath?: (path: string) => Promise<ThreadWriterPathInfo>
  resolvePath?: (path: string) => Promise<string>
  executeHelper?: (binary: string, args: readonly string[], options: ThreadWriterHelperOptions) => Promise<string>
}

const MAX_PROCESSES = 8
const MAX_IN_FLIGHT = 1
const MAX_WAITERS = 16
const HELPER_TIMEOUT_MS = 6000
const HELPER_MAX_BYTES = 32 * 1024
const SAFE_THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/u
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const SAFE_PROCESS_NAME = /^[^<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]{1,128}$/u

// The program is fixed. The only resource path comes from the Host's local
// Codex home, after the native-id, file-kind and canonical-path checks below.
// Restart Manager is used only for resource registration/listing/end-session.
const WINDOWS_WRITER_QUERY = String.raw`
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$session = [uint32]0
$started = $false
try {
  $target = $env:DSH_CODEX_WRITER_FILE
  $hostProcessId = [int]$env:DSH_CODEX_WRITER_HOST_PID
  $file = Get-Item -LiteralPath $target -Force -ErrorAction Stop
  $directory = Get-Item -LiteralPath $file.DirectoryName -Force -ErrorAction Stop
  if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
      -not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'Invalid resource'
  }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;
using System.Text;
namespace DshCodexWriterReadOnly {
  [StructLayout(LayoutKind.Sequential)] public struct UniqueProcess {
    public int ProcessId;
    public FILETIME StartTime;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct ProcessInfo {
    public UniqueProcess Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string ServiceName;
    public int ApplicationType;
    public uint AppStatus;
    public uint SessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  public static class ResourceQuery {
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint session, uint fileCount, string[] files, uint appCount, IntPtr apps, uint serviceCount, string[] services);
    [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint session, out uint needed, ref uint count, [In,Out] ProcessInfo[] processes, ref uint reasons);
    [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint session);
    public static long StartTimeValue(FILETIME time) { return ((long)(uint)time.dwHighDateTime << 32) | (uint)time.dwLowDateTime; }
  }
}
'@
  $key = [Text.StringBuilder]::new(33)
  if ([DshCodexWriterReadOnly.ResourceQuery]::RmStartSession([ref]$session, 0, $key) -ne 0) { throw 'Resource session unavailable' }
  $started = $true
  if ([DshCodexWriterReadOnly.ResourceQuery]::RmRegisterResources($session, 1, @($target), 0, [IntPtr]::Zero, 0, $null) -ne 0) { throw 'Resource unavailable' }
  $needed = [uint32]0
  $count = [uint32]0
  $reasons = [uint32]0
  $code = [DshCodexWriterReadOnly.ResourceQuery]::RmGetList($session, [ref]$needed, [ref]$count, $null, [ref]$reasons)
  $owners = @()
  if ($code -eq 234 -and $needed -gt 0 -and $needed -le 8) {
    $entries = [DshCodexWriterReadOnly.ProcessInfo[]]::new(8)
    $count = [uint32]8
    if ([DshCodexWriterReadOnly.ResourceQuery]::RmGetList($session, [ref]$needed, [ref]$count, $entries, [ref]$reasons) -ne 0 -or $count -gt 8) { throw 'Resource changed' }
    for ($index = 0; $index -lt $count; $index++) {
      $entry = $entries[$index]
      if ($entry.Process.ProcessId -le 0) { throw 'Invalid process' }
      $process = CimCmdlets\Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $entry.Process.ProcessId)
      if ($null -eq $process) { continue }
      $expectedStart = [DateTime]::FromFileTimeUtc([DshCodexWriterReadOnly.ResourceQuery]::StartTimeValue($entry.Process.StartTime))
      if ($null -eq $process.CreationDate) { throw 'Process identity unavailable' }
      if ([Math]::Abs(($process.CreationDate.ToUniversalTime() - $expectedStart).TotalMilliseconds) -gt 1) { continue }
      $parentName = $null
      if ($process.ParentProcessId -gt 0) {
        $parent = CimCmdlets\Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $process.ParentProcessId)
        if ($null -ne $parent) { $parentName = [string]$parent.Name }
      }
      $owners += [ordered]@{
        pid = [int]$entry.Process.ProcessId
        name = [string]$process.Name
        parentName = $parentName
        belongsToHost = [bool]($process.ParentProcessId -eq $hostProcessId)
      }
    }
  } elseif ($code -ne 0) { throw 'Resource query unavailable' }
  $state = if ($owners.Count -gt 0) { 'detected' } else { 'not_detected' }
  [ordered]@{state=$state;processes=@($owners)} | ConvertTo-Json -Compress -Depth 4
} catch {
  '{"state":"unavailable","processes":[]}'
} finally {
  if ($started) { $null = [DshCodexWriterReadOnly.ResourceQuery]::RmEndSession($session) }
}
`

interface Flight {
  controller: AbortController
  waiters: Set<symbol>
  promise: Promise<NativeThreadWriterStatus>
  done: boolean
}

function empty(state: NativeThreadWriterState): NativeThreadWriterStatus {
  return { state, processes: [] }
}

function cloneStatus(result: NativeThreadWriterStatus): NativeThreadWriterStatus {
  return { state: result.state, processes: result.processes.map(item => ({ ...item })) }
}

function comparableWindowsPath(path: string): string {
  const plain = path.startsWith('\\\\?\\UNC\\') ? `\\\\${path.slice(8)}`
    : path.startsWith('\\\\?\\') ? path.slice(4) : path
  return win32.normalize(plain).replace(/\\+$/u, '').toLowerCase()
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function normalizeProbeResult(value: unknown): NativeThreadWriterStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return empty('unavailable')
  const raw = value as Record<string, unknown>
  if (raw.state === 'unavailable' || raw.state === 'unsupported') return empty(raw.state)
  if ((raw.state !== 'detected' && raw.state !== 'not_detected') || !Array.isArray(raw.processes)
    || raw.processes.length > MAX_PROCESSES) return empty('unavailable')
  const processes: NativeThreadWriterProcess[] = []
  const seen = new Set<number>()
  for (const candidate of raw.processes) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return empty('unavailable')
    const item = candidate as Record<string, unknown>
    if (typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid) || item.pid <= 0 || item.pid > 0x7fffffff
      || typeof item.name !== 'string' || !SAFE_PROCESS_NAME.test(item.name)
      || (item.parentName !== null && (typeof item.parentName !== 'string' || !SAFE_PROCESS_NAME.test(item.parentName)))
      || typeof item.belongsToHost !== 'boolean') return empty('unavailable')
    if (seen.has(item.pid)) continue
    seen.add(item.pid)
    processes.push({ pid: item.pid, name: item.name, parentName: item.parentName, belongsToHost: item.belongsToHost })
  }
  if ((raw.state === 'detected') !== (processes.length > 0)) return empty('unavailable')
  return { state: raw.state, processes }
}

async function defaultInspectPath(path: string): Promise<ThreadWriterPathInfo> {
  const info = await lstat(path)
  return { file: info.isFile(), directory: info.isDirectory(), symbolicLink: info.isSymbolicLink(), links: info.nlink }
}

function defaultExecuteHelper(binary: string, args: readonly string[], options: ThreadWriterHelperOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [...args], { ...options, encoding: 'utf8' }, (error, stdout) => {
      if (error !== null) reject(error)
      else resolve(stdout)
    })
    child.stdin?.end()
  })
}

/**
 * Inspect a single authorized thread's local writer resource. There is no lock
 * acquisition, process mutation, arbitrary remote path, or process-list route.
 */
export function createThreadWriterInspector(dependencies: ThreadWriterInspectorDependencies = {}) {
  const platform = dependencies.platform ?? process.platform
  const environment = dependencies.environment ?? process.env
  const localHome = dependencies.homeDirectory ?? homedir()
  const temporaryDirectory = dependencies.temporaryDirectory ?? tmpdir()
  const hostProcessId = dependencies.hostProcessId ?? process.pid
  const inspectPath = dependencies.inspectPath ?? defaultInspectPath
  const resolvePath = dependencies.resolvePath ?? (path => realpath(path))
  const executeHelper = dependencies.executeHelper ?? defaultExecuteHelper
  const flights = new Map<string, Flight>()

  const inspect = async (threadId: string, signal: AbortSignal): Promise<NativeThreadWriterStatus> => {
    let resourceValidated = false
    try {
      const configuredHome = environment.CODEX_HOME
      const home = configuredHome?.trim() ? configuredHome : win32.join(localHome, '.codex')
      if (!win32.isAbsolute(home) || home.includes('\0') || signal.aborted) return empty('unavailable')
      const canonicalHome = await resolvePath(home)
      if (!win32.isAbsolute(canonicalHome) || canonicalHome.includes('\0')) return empty('unavailable')
      const directory = win32.join(canonicalHome, 'thread-writer-locks')
      const directoryInfo = await inspectPath(directory)
      if (!directoryInfo.directory || directoryInfo.symbolicLink) return empty('unavailable')
      if (comparableWindowsPath(await resolvePath(directory)) !== comparableWindowsPath(directory)) return empty('unavailable')
      const file = win32.join(directory, `${threadId}.lock`)
      const fileInfo = await inspectPath(file)
      if (!fileInfo.file || fileInfo.symbolicLink || fileInfo.links !== 1) return empty('unavailable')
      const canonicalFile = await resolvePath(file)
      if (comparableWindowsPath(canonicalFile) !== comparableWindowsPath(file) || signal.aborted) return empty('unavailable')
      const systemRoot = environment.SystemRoot ?? environment.WINDIR
      if (!systemRoot || !win32.isAbsolute(systemRoot) || systemRoot.includes('\0')) return empty('unavailable')
      const powershellHome = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')
      resourceValidated = true
      const output = await executeHelper(win32.join(powershellHome, 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_WRITER_QUERY, 'utf16le').toString('base64')], {
          env: {
            SystemRoot: systemRoot, WINDIR: systemRoot,
            TEMP: environment.TEMP ?? temporaryDirectory, TMP: environment.TMP ?? temporaryDirectory,
            PSModulePath: win32.join(powershellHome, 'Modules'),
            DSH_CODEX_WRITER_FILE: canonicalFile,
            DSH_CODEX_WRITER_HOST_PID: String(hostProcessId),
          },
          signal, timeout: HELPER_TIMEOUT_MS, maxBuffer: HELPER_MAX_BYTES, windowsHide: true,
        })
      if (Buffer.byteLength(output, 'utf8') > HELPER_MAX_BYTES || signal.aborted) return empty('unavailable')
      return normalizeProbeResult(JSON.parse(output.trim().replace(/^\uFEFF/u, '')))
    } catch (error) {
      return empty(missing(error) && !resourceValidated && !signal.aborted ? 'not_detected' : 'unavailable')
    }
  }

  return (threadId: string, options: { signal?: AbortSignal } = {}): Promise<NativeThreadWriterStatus> => {
    if (typeof threadId !== 'string' || !SAFE_THREAD_ID.test(threadId) || RESERVED_WINDOWS_NAME.test(threadId)
      || options.signal?.aborted) return Promise.resolve(empty('unavailable'))
    if (platform !== 'win32') return Promise.resolve(empty('unsupported'))
    let flight = flights.get(threadId)
    if (flight === undefined) {
      if (flights.size >= MAX_IN_FLIGHT) return Promise.resolve(empty('unavailable'))
      flight = { controller: new AbortController(), waiters: new Set(), promise: Promise.resolve(empty('unavailable')), done: false }
      flights.set(threadId, flight)
      const ownedFlight = flight
      ownedFlight.promise = inspect(threadId, ownedFlight.controller.signal).finally(() => {
        ownedFlight.done = true
        if (flights.get(threadId) === ownedFlight) flights.delete(threadId)
      })
    }
    if (flight.waiters.size >= MAX_WAITERS) return Promise.resolve(empty('unavailable'))
    const ownedFlight = flight
    const waiter = Symbol()
    ownedFlight.waiters.add(waiter)
    return new Promise(resolve => {
      let settled = false
      const finish = (result: NativeThreadWriterStatus) => {
        if (settled) return
        settled = true
        options.signal?.removeEventListener('abort', onAbort)
        ownedFlight.waiters.delete(waiter)
        if (ownedFlight.waiters.size === 0 && !ownedFlight.done) ownedFlight.controller.abort()
        resolve(cloneStatus(result))
      }
      const onAbort = () => finish(empty('unavailable'))
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.signal?.aborted) onAbort()
      ownedFlight.promise.then(finish, () => finish(empty('unavailable')))
    })
  }
}

export const inspectThreadWriterStatus = createThreadWriterInspector()
