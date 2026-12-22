import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { writePrivateFile } from './private-file.js'

// This file is never populated from a relay, a session RPC or a release.
const policySchema = z.object({
  codex_full_access: z.boolean().default(false),
  acp_auto_approve: z.boolean().default(false),
  remote_terminal: z.boolean().default(false),
}).strict()

export type HostPolicy = Readonly<z.infer<typeof policySchema>>
export const restrictedPolicy: HostPolicy = Object.freeze(policySchema.parse({}))

export async function assertPhysicalPath(path: string, directory: boolean) {
  const info = await lstat(path)
  const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
  if (normalize(await realpath(path)) !== normalize(resolve(path)) ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new Error('Expected a local, unlinked profile path')
  }
}

// Verify and read the same locked file. Nothing from the file is executed.
const readWindowsPolicy = `
$ErrorActionPreference = 'Stop'
$f = [IO.File]::Open($env:EVA_HOST_POLICY, 'Open', 'Read', 'Read')
try {
  $acl = $f.GetAccessControl()
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $type = [Security.Principal.SecurityIdentifier]
  $rules = $acl.GetAccessRules($true, $true, $type)
  if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($type) -ne $sid -or
      $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $f.Length -gt 4096) { exit 2 }
  [Console]::Write([IO.StreamReader]::new($f).ReadToEnd())
} finally { $f.Dispose() }
`

async function readLocal(path: string): Promise<string> {
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    return (await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', readWindowsPolicy], {
      windowsHide: true, env: { ...process.env, EVA_HOST_POLICY: path }, timeout: 15_000, maxBuffer: 8192,
    })).stdout
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (info.uid !== process.getuid?.() || info.size > 4096 || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
      throw new Error('Host policy must be private to its owner')
    }
    return await file.readFile('utf8')
  } finally { await file.close() }
}

export async function loadHostPolicy(home: string): Promise<HostPolicy> {
  const path = join(home, 'host-policy.json')
  try { await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return restrictedPolicy
    throw error
  }
  await assertPhysicalPath(path, false)
  return Object.freeze(policySchema.parse(JSON.parse(await readLocal(path))))
}

export async function setHostPolicy(home: string, selected: string) {
  const flags = selected === 'off' ? [] : selected.split(',')
  if (!flags.every(name => Object.hasOwn(restrictedPolicy, name))) throw new Error('Unknown Host permission')
  const policy = policySchema.parse(Object.fromEntries(flags.map(name => [name, true])))
  const path = join(home, 'host-policy.json')
  await mkdir(home, { recursive: true, mode: 0o700 })
  await assertPhysicalPath(home, true)
  await writePrivateFile(path, JSON.stringify(policy, null, 2) + '\n', () => assertPhysicalPath(home, true))
  return loadHostPolicy(home)
}
