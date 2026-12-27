import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { fitCodexFrame, isOversizedCodexFrame } from '../src/codex/frame-size.ts'
import { paginateCodexNativeHistory, projectCodexNativeHistory } from '../src/codex/virtual-history.ts'
import { projectCodexHistory } from '../src/vendor/client-core/codex-client.ts'
import { CODEX_APP_TRANSFER_CHUNK_BYTES, isCanonicalBase64, MAX_SECURE_MESSAGE_BYTES, parseImageDataUrl } from '../src/vendor/protocol/index.ts'
import { codexFixture, image, png, text, THREAD } from './codex-fixture.mjs'

const MB = 1024 * 1024
const PREVIEW_BYTES = 8 * MB

/** Reads page after page like a phone that scrolls up. No page may carry the picture itself. */
async function allPages(read) {
  const records = []
  for (let page; page === undefined || page.hasMore;) {
    page = await read(records[0]?.event.seq)
    assert.ok(JSON.stringify(page).length < 256 * 1024)
    records.unshift(...page.records)
  }
  return records
}

test('the base64 check keeps its rules and has no size at which it fails', () => {
  const grouped = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
  const alphabet = ['A', 'z', '/', '+', '=', ' ', '-']
  for (let length = 0; length <= 5; length += 1) {
    for (let number = 0; number < alphabet.length ** length; number += 1) {
      let value = ''
      for (let rest = number, index = 0; index < length; index += 1, rest = Math.floor(rest / alphabet.length)) value += alphabet[rest % alphabet.length]
      assert.equal(isCanonicalBase64(value), value.length >= 4 && value.length % 4 === 0 && grouped.test(value), JSON.stringify(value))
    }
  }
  for (const bytes of [4_100_000, 4_100_001, 4_100_002, PREVIEW_BYTES, 24_000_000]) {
    const value = png(bytes)
    assert.equal(isCanonicalBase64(value), true, `${bytes} bytes`)
    assert.deepEqual(parseImageDataUrl(`data:image/png;base64,${value}`), { mediaType: 'image/png', data: value })
    const half = Math.floor(value.length / 8) * 4
    for (const broken of [`-${value.slice(1)}`, `${value.slice(0, half)}====${value.slice(half + 4)}`, value.slice(1), `${value.slice(0, -4)}A===`, `${value.slice(0, -1)}\n`]) {
      assert.equal(isCanonicalBase64(broken), false)
      assert.equal(parseImageDataUrl(`data:image/png;base64,${broken}`), undefined)
    }
  }
  for (const value of ['data:image/svg+xml;base64,AAAA', 'data:image/png,AAAA', 'https://example.test/a.png', 'data:image/png;base64,']) assert.equal(parseImageDataUrl(value), undefined)
})

test('one large picture inside the preview limit is projected, listed by reference and read back unchanged', async t => {
  for (const bytes of [4_100_000, PREVIEW_BYTES]) {
    const data = png(bytes)
    const userMessage = { type: 'userMessage', id: 'item-1', content: [text('Question'), image(bytes)] }
    const toolCall = { type: 'mcpToolCall', id: 'item-2', server: 's', tool: 'draw', status: 'completed', result: { content: [{ type: 'image', mimeType: 'image/png', data }] } }
    const answer = { type: 'agentMessage', id: 'item-3', text: 'Answer' }
    const thread = items => ({ id: THREAD, preview: '', turns: [{ id: 'turn-1', status: 'completed', items }] })
    const history = projectCodexNativeHistory(thread([userMessage, toolCall, answer]), `codex:${THREAD}`)
    const message = (entries, type) => entries.find(entry => entry.event.type === type).event.data
    const [, asked] = message(history.entries, 'user/message').content
    const [, drawn] = message(history.entries, 'assistant/message').message.content
    for (const picture of [asked, drawn]) {
      assert.equal(picture.data, data)
      assert.deepEqual(picture.attachment, { attachmentId: picture.attachment.attachmentId, mediaType: 'image/png', bytes, width: 1, height: 1 })
    }
    assert.equal(projectCodexHistory(thread([userMessage]))[0].images[0].uri, `data:image/png;base64,${data}`)
    const plain = projectCodexNativeHistory(thread([userMessage, answer]), `codex:${THREAD}`)
    const records = await allPages(beforeSeq => paginateCodexNativeHistory(plain, { maxMessages: 60, beforeSeq }))
    assert.deepEqual(message(records, 'user/message').content[1].attachment, asked.attachment)
    assert.equal(message(records, 'assistant/message').message.content[0].text, 'Answer')
  }

  const codex = await codexFixture()
  t.after(() => codex.close())
  codex.turn([text('Question'), image(4_100_000)], 'Answer')
  await codex.settled()
  const { peer } = codex.connect()
  const records = await allPages(beforeSeq => peer.call({ method: 'dsh/sessionHistory', params: { threadId: THREAD, ...(beforeSeq === undefined ? {} : { beforeSeq }) } }))
  const picture = records.find(entry => entry.event.type === 'user/message').event.data.content[1]
  assert.equal(picture.attachment.bytes, 4_100_000)
  // The original is larger than one message, so it is read in chunks.
  const request = Buffer.from(JSON.stringify({ method: 'dsh/sessionAttachment', params: { threadId: THREAD, attachmentId: picture.attachment.attachmentId } }))
  const transferId = randomUUID()
  peer.openTransfer({ transferId, totalBytes: request.length, totalChunks: 1 })
  peer.appendTransfer({ transferId, index: 0, data: request.toString('base64') })
  const { totalBytes, totalChunks } = await peer.commitTransfer({ transferId })
  const chunks = []
  for (let index = 0; index < totalChunks; index += 1) {
    chunks.push(Buffer.from(peer.readTransfer({ transferId, index }).data, 'base64'))
    assert.ok(chunks[index].length <= CODEX_APP_TRANSFER_CHUNK_BYTES)
  }
  const answer = Buffer.concat(chunks)
  assert.equal(answer.length, totalBytes)
  assert.equal(JSON.parse(answer).data, png(4_100_000))
})

test('notifications with large pictures do not end the chat', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const { peer, events, frames } = codex.connect()
  await peer.call({ method: 'dsh/sessionHistory', params: { threadId: THREAD } })
  await peer.openStream({ streamId: 'stream', threadId: THREAD })
  codex.begin([text('Look at both'), image(1_650_000, 1), image(1_650_000, 2)])
  codex.say('Seen')
  codex.finish()
  await codex.settled()
  assert.deepEqual(frames().map(frame => frame.method), ['turn/started', 'item/started', 'item/completed', 'item/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'])
  assert.equal(events.some(entry => entry.event === 'codex.app.stream.closed'), false)
  assert.ok(Math.max(...events.map(entry => entry.bytes)) <= MAX_SECURE_MESSAGE_BYTES)
  assert.equal(frames()[2].params.item.content[0].text, 'Look at both')
  assert.deepEqual(frames().at(-1).params.turn.items.map(item => item.type), ['userMessage', 'agentMessage'])
  codex.turn([text('Next')], 'Still connected')
  await codex.settled()
  assert.equal(frames().at(-1).params.turn.items[1].text, 'Still connected')
  // Without an open chat the same notifications wait in the buffer.
  await peer.closeStream({ streamId: 'stream' })
  const seen = frames().length
  codex.begin([text('Both again'), image(1_650_000, 3), image(1_650_000, 4)])
  await codex.settled()
  assert.deepEqual(await peer.openStream({ streamId: 'later', threadId: THREAD }), { opened: true, streamId: 'later', threadId: THREAD })
  assert.deepEqual(frames().slice(seen).map(frame => frame.method), ['turn/started', 'item/started', 'item/completed'])
  assert.equal(codex.logs.some(entry => /oversized/i.test(entry.message)), false)
})

test('a notification that is too large loses picture bytes first, then the end of long texts, then repeated items', () => {
  const small = { method: 'item/completed', params: { item: { type: 'agentMessage', text: 'x' } } }
  assert.equal(fitCodexFrame(small), small)
  const output = 'line\n'.repeat(MB)
  const long = fitCodexFrame({ method: 'item/completed', params: { item: { id: 'a', type: 'commandExecution', aggregatedOutput: output } } })
  assert.equal(long.params.item.id, 'a')
  assert.ok(long.params.item.aggregatedOutput.startsWith(output.slice(0, 256 * 1024)))
  const turn = { id: 'turn-1', status: 'failed', error: { message: 'no' }, items: Array.from({ length: 400 }, (_, id) => ({ id: String(id), type: 'agentMessage', text: 'word '.repeat(5000) })) }
  const completed = fitCodexFrame({ method: 'turn/completed', params: { threadId: THREAD, turn } })
  assert.deepEqual(completed.params, { threadId: THREAD, turn: { ...turn, items: [] } })
  const hopeless = { method: 'item/completed', params: { item: { type: 'fileChange', changes: Array.from({ length: 400 }, () => ({ diff: 'word '.repeat(5000) })) } } }
  assert.equal(isOversizedCodexFrame(hopeless), true)
  assert.equal(fitCodexFrame(hopeless), undefined)
})
