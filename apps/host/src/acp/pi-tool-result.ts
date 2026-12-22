export type ToolResultBlock =
  | { type: 'text'; text: string }
  | ({ type: 'image' | 'audio' | 'resource_link' | 'resource' } & Record<string, unknown>)

function resultBlock(value: any): ToolResultBlock[] {
  if (value?.type === 'text' && typeof value.text === 'string') return [{ type: 'text', text: value.text }]
  if ((value?.type === 'image' || value?.type === 'audio') && typeof value.data === 'string' && typeof value.mimeType === 'string') return [value]
  if (value?.type === 'resource_link' && typeof value.uri === 'string' && typeof value.name === 'string') return [value]
  if (value?.type === 'resource' && typeof value.resource?.uri === 'string'
    && (typeof value.resource.text === 'string' || typeof value.resource.blob === 'string')) return [value]
  return []
}

/** Browser-safe decoding of published pi-acp tool result notifications. */
export function piToolResult(update: Record<string, any>): { content: ToolResultBlock[]; isError: boolean } {
  let content: ToolResultBlock[] = Array.isArray(update.content)
    ? update.content.flatMap((item: any) => {
      if (item?.type === 'content') return resultBlock(item.content)
      if (item?.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string'
        && (item.oldText === null || typeof item.oldText === 'string')) {
        return [{ type: 'text' as const, text: `File: ${item.path}\n--- before\n${item.oldText ?? ''}\n+++ after\n${item.newText}` }]
      }
      return []
    }) : []
  if (!content.length && Array.isArray(update.rawOutput?.content)) content = update.rawOutput.content.flatMap(resultBlock)
  const output = update._meta?.terminal_output?.data
  if (typeof output === 'string') content.push({ type: 'text', text: output })
  return { content, isError: update.status === 'failed' || update.rawOutput?.isError === true }
}
