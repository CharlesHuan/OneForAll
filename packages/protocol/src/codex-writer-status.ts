import { z } from 'zod'

export const CODEX_THREAD_WRITER_STATUS_CAPABILITY = 'codex.thread.writer-status.v1' as const
export const CODEX_THREAD_WRITER_STATUS_METHOD = 'dsh/threadWriterStatus' as const

export const codexThreadWriterStatusParamsSchema = z.object({
  threadId: z.string().min(1).max(256),
}).strict()

// Display names only: native paths, command lines and other process details never
// form part of this read-only contract.
const processName = z.string().min(1).max(128).refine(
  value => value === value.trim() && !/[\\/\u0000-\u001f\u007f]/u.test(value),
)

export const codexThreadWriterProcessSchema = z.object({
  pid: z.number().int().min(1).max(2_147_483_647),
  name: processName,
  parentName: processName.nullable(),
  belongsToHost: z.boolean(),
}).strict()

export const codexNativeWriterStatusSchema = z.object({
  state: z.enum(['detected', 'not_detected', 'unsupported', 'unavailable']),
  processes: z.array(codexThreadWriterProcessSchema).max(8),
}).strict().refine(
  value => value.state === 'detected' ? value.processes.length > 0 : value.processes.length === 0,
  { message: 'Only detected native writers include processes.' },
)

export const codexThreadWriterStatusSchema = z.object({
  threadId: z.string().min(1).max(256),
  observedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  threadStatus: z.enum(['idle', 'active', 'notLoaded', 'systemError', 'unknown']),
  remoteOwner: z.enum(['none', 'this_device', 'other_device']),
  hostPendingApproval: z.boolean(),
  hostGoal: z.enum(['active', 'inactive', 'unknown']),
  nativeWriter: codexNativeWriterStatusSchema,
}).strict()

export type CodexThreadWriterProcess = z.infer<typeof codexThreadWriterProcessSchema>
export type CodexNativeWriterStatus = z.infer<typeof codexNativeWriterStatusSchema>
export type CodexThreadWriterStatus = z.infer<typeof codexThreadWriterStatusSchema>
