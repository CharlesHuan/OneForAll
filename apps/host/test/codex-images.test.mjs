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

/** Reads page after page like a phone that scrolls up. A page with pictures must stay small, because it carries only references. */
async function allPages(read, maxLength = 256 * 1024) {
  const records = []
  for (let page; page === undefined || page.hasMore;) {
    page = await read(records[0]?.event.seq)
    assert.ok(JSON.stringify(page).length < maxLength)
    records.unshift(...page.records)
  }
  return records
}

/** Sends one request in chunks. The Host keeps a long answer until it has been fetched, or until the transfer is closed. */
function transferred(peer, method, params) {
  const request = Buffer.from(JSON.stringify({ method, params }))
  const transferId = randomUUID()
  peer.openTransfer({ transferId, totalBytes: request.length, totalChunks: 1 })
  peer.appendTransfer({ transferId, index: 0, data: request.toString('base64') })
  return { transferId, answer: peer.commitTransfer({ transferId }) }
}

const history = peer => beforeSeq => peer.call({ method: 'dsh/sessionHistory', params: { threadId: THREAD, ...(beforeSeq === undefined ? {} : { beforeSeq }) } })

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
    const projected = projectCodexNativeHistory(thread([userMessage, toolCall, answer]), `codex:${THREAD}`)
    const message = (entries, type) => entries.find(entry => entry.event.type === type).event.data
    const [, asked] = message(projected.entries, 'user/message').content
    const [, drawn] = message(projected.entries, 'assistant/message').message.content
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
  const records = await allPages(history(peer))
  const picture = records.find(entry => entry.event.type === 'user/message').event.data.content[1]
  assert.equal(picture.attachment.bytes, 4_100_000)
  // The original is larger than one message, so it is read in chunks.
  const wanted = { threadId: THREAD, attachmentId: picture.attachment.attachmentId }
  const { transferId, answer: committed } = transferred(peer, 'dsh/sessionAttachment', wanted)
  const { totalBytes, totalChunks } = await committed
  const chunks = []
  for (let index = 0; index < totalChunks; index += 1) {
    chunks.push(Buffer.from(peer.readTransfer({ transferId, index }).data, 'base64'))
    assert.ok(chunks[index].length <= CODEX_APP_TRANSFER_CHUNK_BYTES)
  }
  const answer = Buffer.concat(chunks)
  assert.equal(answer.length, totalBytes)
  assert.equal(JSON.parse(answer).data, png(4_100_000))
  // There are two places. Whoever leaves before the answer is there takes none of them.
  for (let time = 0; time < 3; time += 1) {
    const left = transferred(peer, 'dsh/sessionAttachment', wanted)
    assert.deepEqual(peer.closeTransfer({ transferId: left.transferId }), { closed: true, transferId: left.transferId })
    await assert.rejects(left.answer, { code: 'TRANSFER_NOT_FOUND' })
  }
  const others = [1, 2].map(() => transferred(peer, 'dsh/sessionAttachment', wanted))
  assert.deepEqual((await Promise.all(others.map(other => other.answer))).map(({ kind }) => kind), ['chunked', 'chunked'])
  await assert.rejects(transferred(peer, 'dsh/sessionAttachment', wanted).answer, { code: 'RATE_LIMITED' })
  for (const { transferId: id } of others) assert.equal(peer.closeTransfer({ transferId: id }).closed, true)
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

test('a picture is identified by its content, because Codex numbers items again after a rollback', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const { peer } = codex.connect()
  const reference = async () => {
    const page = await peer.call({ method: 'dsh/sessionHistory', params: { threadId: THREAD } })
    return page.records.find(entry => entry.event.type === 'user/message').event.data.content[1]
  }
  const read = attachmentId => peer.call({ method: 'dsh/sessionAttachment', params: { threadId: THREAD, attachmentId } })
  codex.turn([text('First'), image(72_000, 1)], 'One')
  await codex.settled()
  const first = await reference()
  assert.equal(codex.turns[0].items[0].disk.id, 'item-1')
  // Rollback and another prompt: again item-1 with one picture of the same size, but not the same picture.
  const items = codex.turns.splice(0)[0].items
  codex.turn([text('Second'), image(72_000, 2)], 'Two')
  codex.turns[0].id = 'turn-after-rollback'
  codex.turns[0].items[0].disk.id = 'item-1'
  await codex.settled()
  const second = await reference()
  assert.notEqual(second.attachment.attachmentId, first.attachment.attachmentId)
  assert.deepEqual({ ...second.attachment, attachmentId: '' }, { ...first.attachment, attachmentId: '' })
  assert.equal((await read(second.attachment.attachmentId)).data, png(72_000, 2))
  // An id means one picture for ever, also when that is no longer part of the chat.
  assert.equal((await read(first.attachment.attachmentId)).data, png(72_000, 1))
  await assert.rejects(read(`codex-image:${'A'.repeat(43)}`), { code: 'CODEX_ATTACHMENT_NOT_FOUND' })
  // The same picture keeps its id under any item id. An id saved from an earlier Host still finds what is there now and says which picture it is.
  codex.turns[0].items[0].disk.id = 'item-7'
  assert.deepEqual((await reference()).attachment, second.attachment)
  codex.turns[0].items[0].disk.id = 'item-1'
  const earlier = `codex-image:${fnv(`codex:${THREAD}:item-1:0`)}:0`
  const found = await read(earlier)
  assert.equal(found.attachment.attachmentId, earlier)
  assert.equal(found.contentSha256, second.contentSha256)
  assert.equal(found.data, png(72_000, 2))
  codex.turns[0].items = items
  assert.equal((await read(first.attachment.attachmentId)).data, png(72_000, 1))
  // Two pictures that both had this id: better none than the wrong one.
  codex.turn([text('Third'), image(72_000, 3)], 'Three')
  codex.last().items[0].disk.id = 'item-1'
  await codex.settled()
  await assert.rejects(read(earlier), { code: 'CODEX_ATTACHMENT_NOT_FOUND' })
  codex.last().items[0].disk.content[1] = items[0].disk.content[1]
  assert.equal((await read(earlier)).data, png(72_000, 1))
})

function fnv(value) {
  let hash = 2166136261
  for (const character of value) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619)
  return (hash >>> 0).toString(16).padStart(8, '0')
}

test('a notification that is too large loses picture bytes, never the words of a message, and always arrives', async t => {
  const small = { method: 'item/completed', params: { item: { type: 'agentMessage', text: 'x' } } }
  assert.equal(fitCodexFrame(small), small)
  // Texts that look like Base64 or like a data URI are texts.
  const words = 'word'.repeat(1_200_000)
  const said = fitCodexFrame({ method: 'item/completed', params: { threadId: THREAD, turnId: 'turn-1', item: { id: 'a', type: 'agentMessage', text: words } } }).params
  assert.equal(said.turnId, 'turn-1')
  assert.ok(said.item.text.startsWith(words.slice(0, 256 * 1024)))
  assert.match(said.item.text, /\[Shortened for live delivery\.\]$/)
  const quoted = `data:${'text/plain,'.repeat(30_000)}`
  const generated = png(3_000_000)
  for (const item of [
    { id: 'b', type: 'userMessage', content: [text(quoted), image(1_650_000, 1), image(1_650_000, 2)] },
    { id: 'c', type: 'mcpToolCall', result: { content: [text(quoted), { type: 'image', mimeType: 'image/png', data: png(4_100_000) }] } },
    { id: 'd', type: 'dynamicToolCall', contentItems: [text(quoted), { type: 'inputImage', imageUrl: `data:image/png;base64,${generated}` }, { type: 'image', url: `data:image/bmp;base64,${generated}` }] },
    { id: 'e', type: 'imageGeneration', revisedPrompt: quoted, result: png(4_100_000) },
  ]) {
    const sent = fitCodexFrame({ method: 'item/completed', params: { item } }).params.item
    assert.ok(JSON.stringify(sent).includes(JSON.stringify(quoted)), item.type)
    assert.ok(JSON.stringify(sent).length < quoted.length + 2000, item.type)
    assert.equal(sent.id, item.id)
  }
  const output = 'line\n'.repeat(MB)
  const long = fitCodexFrame({ method: 'item/completed', params: { item: { id: 'a', type: 'commandExecution', aggregatedOutput: output } } })
  assert.equal(long.params.item.id, 'a')
  assert.ok(long.params.item.aggregatedOutput.startsWith(output.slice(0, 256 * 1024)))
  // The items of a turn were reported one by one before, so they are left out rather than shortened.
  const turn = { id: 'turn-1', status: 'failed', error: { message: 'no' }, items: Array.from({ length: 400 }, (_, id) => ({ id: String(id), type: 'agentMessage', text: 'word '.repeat(5000) })) }
  const completed = fitCodexFrame({ method: 'turn/completed', params: { threadId: THREAD, turn } })
  assert.deepEqual(completed.params, { threadId: THREAD, turn: { ...turn, items: [] } })
  // Whatever cannot be shortened still arrives with its identity and state.
  const changes = Array.from({ length: 400 }, (_, path) => ({ path: String(path), diff: 'word '.repeat(5000) }))
  const minimal = fitCodexFrame({ method: 'item/completed', params: { threadId: THREAD, turnId: 'turn-1', item: { id: 'f', type: 'fileChange', status: 'completed', changes } } })
  assert.deepEqual(minimal, { method: 'item/completed', params: { threadId: THREAD, turnId: 'turn-1', item: { id: 'f', type: 'fileChange', status: 'completed', changes: [] } } })
  const nested = { method: 'thread/other', params: { threadId: THREAD, a: { b: { c: { d: { e: 1 } } } }, list: Array.from({ length: 5_000_000 }, () => 1) } }
  assert.deepEqual(fitCodexFrame(nested).params, { threadId: THREAD, a: { b: { c: {} } }, list: [] })
  assert.equal(isOversizedCodexFrame(fitCodexFrame(nested)), false)

  // Up to the limit of one message the history has the complete text of what was shortened live.
  const codex = await codexFixture()
  t.after(() => codex.close())
  const { peer, frames } = codex.connect()
  await peer.openStream({ streamId: 'stream', threadId: THREAD })
  const answer = 'word '.repeat(700_000)
  codex.begin([text(answer.slice(0, 1_000_000)), text(answer.slice(0, 1_000_000)), text(answer.slice(0, 1_000_000)), text(answer.slice(0, 1_000_000)), text(answer.slice(0, 500_000))])
  codex.say(answer)
  codex.finish()
  await codex.settled()
  assert.deepEqual(frames().map(frame => frame.method), ['turn/started', 'item/started', 'item/completed', 'item/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'])
  const records = await allPages(history(peer), MAX_SECURE_MESSAGE_BYTES)
  assert.equal(records.find(entry => entry.event.type === 'assistant/message').event.data.message.content[0].text, answer)
})
