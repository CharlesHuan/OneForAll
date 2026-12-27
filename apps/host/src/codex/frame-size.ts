import { createEvent, encodeMessage, MAX_SECURE_MESSAGE_BYTES } from '@dsh-remote/protocol'
import { withoutPictureBytes } from './codex-image-codec.js'

type CodexFrame = { method: string; params: unknown }

const MAX_STREAM_ID_PROBE = 'x'.repeat(128)
/** The phone shows at most 256 KiB of one live text. */
const VISIBLE_TEXT = 256 * 1024
const SHORT_TEXT = 16 * 1024
const IDENTITY_TEXT = 1024
const SHORTENED = '\n[Shortened for live delivery.]'

export function isOversizedCodexFrame(frame: CodexFrame): boolean {
  return encodeMessage(createEvent('codex.app.frame', { streamId: MAX_STREAM_ID_PROBE, frame })).byteLength > MAX_SECURE_MESSAGE_BYTES
}

/**
 * Codex repeats every picture of a message in item/started, item/completed and turn/completed, so two
 * ordinary photos already exceed one encrypted message. Such a notification loses the picture bytes first,
 * then the end of long texts. It is never dropped: at least its identity and status reach the phone.
 * Pictures stay readable through dsh/sessionAttachment. The history repeats texts as far as its own limits allow.
 */
export function fitCodexFrame(frame: CodexFrame): CodexFrame {
  if (!isOversizedCodexFrame(frame)) return frame
  const params = withoutPictureBytes(frame.params)
  for (const shorter of shorterParams(params)) {
    const candidate = { method: frame.method, params: shorter() }
    if (!isOversizedCodexFrame(candidate)) return candidate
  }
  return { method: frame.method, params: identity(params) }
}

function shorterParams(params: unknown): Array<() => unknown> {
  const visible = () => shortenTexts(params, VISIBLE_TEXT)
  // The items of a turn were already reported one by one; shorter copies would replace them on the phone.
  if (isRecord(params) && isRecord(params.turn)) {
    const { turn } = params
    return [() => params, visible, () => ({ ...params, turn: { ...turn, items: [] } })]
  }
  return [() => params, visible, () => shortenTexts(params, SHORT_TEXT)]
}

export function shortenTexts(value: unknown, limit: number): unknown {
  if (typeof value === 'string') return value.length <= limit ? value : value.slice(0, limit) + SHORTENED
  if (Array.isArray(value)) return value.map(child => shortenTexts(child, limit))
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, shortenTexts(child, limit)]))
}

/** Ids, types, states and the start of texts, without lists. */
function identity(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return shortenTexts(value, IDENTITY_TEXT)
  if (Array.isArray(value)) return []
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).slice(0, 64)
    .filter(([, child]) => depth < 3 || !isRecord(child))
    .map(([key, child]) => [key, identity(child, depth + 1)]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
