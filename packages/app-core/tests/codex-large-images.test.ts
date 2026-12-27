import { describe, expect, it, vi } from 'vitest'
import { CodexRemoteClient, projectCodexHistory, type RemoteClientCore } from '@dsh-remote/client-core'
import { CODEX_APP_TRANSFER_CHUNK_BYTES } from '@dsh-remote/protocol'
import { validatedImageDataUri } from '../src/services/chat-image-loader'
import { MAX_PREVIEW_BYTES } from '../src/services/workspace-file-preview'
import { foldHistory } from '../src/state/event-reducer'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const png = (bytes: number) => Buffer.concat([PNG, Buffer.alloc(bytes - PNG.length, 7)]).toString('base64')

/** The Host side of a chunked transfer, in front of one method. */
function hostWith(answer: unknown) {
  const response = Buffer.from(JSON.stringify(answer))
  const requests: Buffer[] = []
  const rpc = vi.fn(async (method: string, params: { transferId: string; index: number; data: string }) => {
    if (method === 'codex.app.call') return answer
    if (method === 'codex.app.transfer.chunk') requests.push(Buffer.from(params.data, 'base64'))
    if (method === 'codex.app.transfer.commit') return {
      kind: 'transfer', transferId: params.transferId, totalBytes: response.length, totalChunks: Math.ceil(response.length / CODEX_APP_TRANSFER_CHUNK_BYTES),
    }
    if (method === 'codex.app.transfer.read') {
      const start = params.index * CODEX_APP_TRANSFER_CHUNK_BYTES
      return { transferId: params.transferId, index: params.index, data: response.subarray(start, start + CODEX_APP_TRANSFER_CHUNK_BYTES).toString('base64') }
    }
    return {}
  })
  return { rpc, requests, client: new CodexRemoteClient({ rpc } as unknown as RemoteClientCore) }
}

describe('large CodeX pictures on the phone', () => {
  it('accepts every size inside the preview limit in history, live items and previews', () => {
    for (const bytes of [4_100_000, MAX_PREVIEW_BYTES]) {
      const data = png(bytes)
      const uri = `data:image/png;base64,${data}`
      const [row] = foldHistory([{ event: { type: 'user/message', seq: 1, time: 1, data: {
        id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Question' }, { type: 'image', mediaType: 'image/png', data, url: uri }],
      } } }], 'codex:t1')
      expect(row).toMatchObject({ kind: 'message', text: 'Question' })
      expect(row!.kind === 'message' && row!.images?.[0]?.uri === uri).toBe(true)
      const [live] = projectCodexHistory({ id: 't1', turns: [{ id: 'turn', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'image', mediaType: 'image/png', data }] }] }] })
      expect(live?.images?.[0]?.uri === uri).toBe(true)
      expect(validatedImageDataUri(uri) === uri).toBe(true)
    }
    const data = png(4_100_000)
    for (const broken of [`${data.slice(0, -8)}-${data.slice(-7)}`, data.slice(1)]) {
      const [row] = foldHistory([{ event: { type: 'user/message', seq: 1, time: 1, data: {
        id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Question' }, { type: 'image', mediaType: 'image/png', data: broken }],
      } } }], 'codex:t1')
      expect(row?.kind === 'message' && row.images).toBeFalsy()
      expect(() => validatedImageDataUri(`data:image/png;base64,${broken}`)).toThrow()
    }
  })

  it('reads an original in chunks, and a small one with a single call', async () => {
    const answer = { attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: 4_100_000 }, data: png(4_100_000) }
    const params = { threadId: 't1', attachmentId: 'a1' }
    const large = hostWith(answer)
    expect(await large.client.request('dsh/sessionAttachment', params)).toEqual(answer)
    expect(JSON.parse(Buffer.concat(large.requests).toString())).toEqual({ method: 'dsh/sessionAttachment', params })
    expect(large.rpc.mock.calls.map(([method]) => method)).not.toContain('codex.app.call')
    const small = hostWith({ ...answer, data: png(70) })
    await small.client.request('dsh/sessionAttachment', params, undefined, false)
    expect(small.rpc.mock.calls.map(([method]) => method)).toEqual(['codex.app.call'])
  })
})
