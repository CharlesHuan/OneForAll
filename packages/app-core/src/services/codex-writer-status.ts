import type { CodexRemoteClient } from '@dsh-remote/client-core'
import {
  CODEX_THREAD_WRITER_STATUS_METHOD,
  codexThreadWriterStatusParamsSchema,
  codexThreadWriterStatusSchema,
  type CodexThreadWriterStatus,
} from '@dsh-remote/protocol'
import { strings } from '../locales/i18n'

/** Read one authorized thread; older Hosts must never receive this optional RPC. */
export async function loadCodexWriterStatus(
  client: Pick<CodexRemoteClient, 'request'>,
  threadId: string,
  signal: AbortSignal,
  supported: boolean,
): Promise<CodexThreadWriterStatus> {
  if (!supported) throw new Error(strings.writerStatus.unknown)
  if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
  const params = codexThreadWriterStatusParamsSchema.safeParse({ threadId })
  if (!params.success) throw new Error(strings.runtime.codexInvalidResponse)
  const response = await client.request(CODEX_THREAD_WRITER_STATUS_METHOD, params.data, signal)
  if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
  const result = codexThreadWriterStatusSchema.safeParse(response)
  if (!result.success || result.data.threadId !== threadId) throw new Error(strings.runtime.codexInvalidResponse)
  return result.data
}
