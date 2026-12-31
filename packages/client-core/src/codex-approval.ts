import { CODEX_TOOL_APPROVAL_METHOD, type CodexDecision, type CodexFileChange, type CodexRequestedAccess } from '@dsh-remote/protocol'

/** Something that CodeX only does if the user agrees, as the PC has described it. */
export interface CodexApprovalRequest {
  kind: 'command' | 'input' | 'network' | 'file-change' | 'permissions' | 'tool'
  /** What the user can choose from. */
  decisions: readonly CodexDecision[]
  /** For `input` this is the terminal that already runs, and then what is typed into it. */
  command?: string
  cwd?: string
  /** Another computer on which CodeX does this for the PC. */
  environment?: string
  host?: string
  protocol?: string
  /** What CodeX may do beyond the workspace. */
  requested?: readonly CodexRequestedAccess[]
  /** The files that change. An older Host does not say it. */
  changes?: readonly CodexFileChange[]
  /** CodeX may write in this folder until the end of the conversation. */
  grantRoot?: string
  server?: string
  tool?: string
  arguments?: ReadonlyArray<{ name: string; value: string }>
  message?: string
  reason?: string
}

/** How long CodeX may do what the user has agreed to. */
export type CodexApprovalScope = 'once' | 'turn' | 'conversation'

export function codexApprovalScope(request: CodexApprovalRequest, decision: CodexDecision): CodexApprovalScope {
  if (decision === 'acceptForSession' || request.grantRoot !== undefined) return 'conversation'
  return request.kind === 'permissions' ? 'turn' : 'once'
}

/** What CodeX calls the computer on which it runs. */
const HERE = 'local'

const DECISIONS: readonly CodexDecision[] = ['accept', 'acceptForSession', 'decline', 'cancel']

/** Undefined for every other frame. */
export function readCodexApproval(method: string, params: Record<string, unknown>): CodexApprovalRequest | undefined {
  const kind = kindOf(method, params)
  if (kind === undefined) return undefined
  const { availableDecisions } = params
  const network = record(params.networkApprovalContext)
  const requested = list(params.requested).map(accessOf)
  const given = list(params.arguments).map(record)
  const changes = list(params.changes).map(record).filter(({ path }) => typeof path === 'string') as unknown as CodexFileChange[]
  return {
    kind,
    decisions: Array.isArray(availableDecisions) ? DECISIONS.filter(decision => availableDecisions.includes(decision)) : ['accept', 'decline'],
    ...texts({
      command: Array.isArray(params.command) ? params.command.filter(part => typeof part === 'string').join(' ') : params.command,
      cwd: params.cwd, environment: params.environmentId === HERE ? undefined : params.environmentId, host: network.host, protocol: network.protocol, grantRoot: params.grantRoot,
      server: params.server, tool: params.tool, message: params.message, reason: params.reason,
    }),
    ...(requested.length === 0 ? {} : { requested }),
    ...(changes.length === 0 ? {} : { changes }),
    ...(given.length === 0 ? {} : { arguments: given.map(({ name, value }) => ({ name: String(name ?? ''), value: String(value ?? '') })) }),
  }
}

function kindOf(method: string, params: Record<string, unknown>): CodexApprovalRequest['kind'] | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return typeof record(params.networkApprovalContext).host === 'string' ? 'network' : params.kind === 'writeStdin' ? 'input' : 'command'
    case 'item/fileChange/requestApproval': return 'file-change'
    case 'item/permissions/requestApproval': return 'permissions'
    case CODEX_TOOL_APPROVAL_METHOD: return 'tool'
    default: return undefined
  }
}

/** The user agrees to everything that is listed, so what is not known here is shown as it is. */
function accessOf(value: unknown): CodexRequestedAccess {
  const { access, path, place } = record(value)
  if (access === 'network') return { access }
  if (access === 'read' || access === 'write' || access === 'deny') {
    if (place === 'root' || place === 'minimal' || place === 'project_roots' || place === 'tmpdir' || place === 'slash_tmp') {
      return { access, place, ...(typeof path === 'string' ? { path } : {}) }
    }
    if (typeof path === 'string') return { access, path }
  }
  const { text } = record(value)
  return { access: 'other', text: typeof text === 'string' ? text : JSON.stringify(value) ?? '' }
}

const texts = <Name extends string>(values: Record<Name, unknown>): Partial<Record<Name, string>> =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => typeof value === 'string' && value.trim() !== '')) as Partial<Record<Name, string>>

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
