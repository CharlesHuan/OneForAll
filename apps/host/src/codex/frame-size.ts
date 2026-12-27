import { createEvent, encodeMessage, isCanonicalBase64, MAX_SECURE_MESSAGE_BYTES } from '@dsh-remote/protocol'

type CodexFrame = { method: string; params: unknown }

const MAX_STREAM_ID_PROBE = 'x'.repeat(128)
/** The phone shows at most 256 KiB of one text, so the first step loses nothing visible. */
const TEXT_LIMITS = [256 * 1024, 16 * 1024]

export function isOversizedCodexFrame(frame: CodexFrame): boolean {
  return encodeMessage(createEvent('codex.app.frame', { streamId: MAX_STREAM_ID_PROBE, frame })).byteLength > MAX_SECURE_MESSAGE_BYTES
}

/**
 * Codex repeats every picture of a message in item/started, item/completed and turn/completed, so two
 * ordinary photos already exceed one encrypted message. The notification is delivered without the picture
 * bytes, which stay readable through the history and dsh/sessionAttachment. Undefined if nothing helps.
 */
export function fitCodexFrame(frame: CodexFrame): CodexFrame | undefined {
  if (!isOversizedCodexFrame(frame)) return frame
  let params = frame.params
  for (const limit of TEXT_LIMITS) {
    params = shortenTexts(frame.params, limit)
    if (!isOversizedCodexFrame({ method: frame.method, params })) return { method: frame.method, params }
  }
  // The items of a turn were already announced one by one.
  if (!isRecord(params) || !isRecord(params.turn)) return undefined
  const short = { method: frame.method, params: { ...params, turn: { ...params.turn, items: [] } } }
  return isOversizedCodexFrame(short) ? undefined : short
}

function shortenTexts(value: unknown, limit: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= limit) return value
    // Half a picture is unusable.
    return value.startsWith('data:') || isCanonicalBase64(value) ? '' : `${value.slice(0, limit)}\n…`
  }
  if (Array.isArray(value)) return value.map(child => shortenTexts(child, limit))
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, shortenTexts(child, limit)]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
