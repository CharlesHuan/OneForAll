import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'
import { readHarnessHistory } from '../src/harness-history.ts'

async function fixture(t) {
  const home = await mkdtemp(join(fileURLToPath(new URL('../', import.meta.url)), '.tmp-history-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const sessionId = 'session-' + randomUUID()
  const bucket = join(home, 'sessions', 'bucket')
  const folder = join(bucket, sessionId)
  await mkdir(folder, { recursive: true })
  return {
    home, sessionId, bucket, folder,
    header: { type: 'session', version: 4, id: sessionId },
    page: (request = {}) => readHarnessHistory(home, sessionId, request),
  }
}

const line = row => Buffer.from(JSON.stringify(row) + '\n')
const user = (seq, text, kind = 'user') => ({
  type: 'user/message', seq, time: 1000 + seq,
  data: { role: 'user', source: { kind, rpcId: 'internal' }, content: [{ type: 'text', text }] },
})
const answer = (seq, text) => ({
  type: 'assistant/message', seq, time: 1000 + seq,
  data: {
    stream: ['internal'],
    message: {
      role: 'assistant', source: { kind: 'model', replayState: 'internal' },
      content: [
        { type: 'reasoning', text: 'internal' },
        { type: 'tool-call', input: 'internal' },
        { type: 'text', text },
      ],
    },
  },
})

test('Harness reads concatenated Zstd frames, paging by original event sequence', {
  skip: typeof zlib.zstdCompressSync !== 'function',
}, async t => {
  const { header, folder, page } = await fixture(t)
  const rows = [header, user(1, '你好'), user(2, 'internal', 'plugin'), answer(3, '好'),
    { type: 'tool/result', seq: 4, data: { text: 'internal' } }, user(5, 'more'), answer(6, 'last')]
  const data = Buffer.concat(rows.map(line))
  const middle = data.indexOf('你') + 1
  const first = data.indexOf(10) + 1
  const frames = [data.subarray(0, first), data.subarray(first, middle), data.subarray(middle)]
  await writeFile(join(folder, 'session.v4.jsonl.zstd'), Buffer.concat(frames.map(b => zlib.zstdCompressSync(b))))
  const recent = await page({ maxMessages: 2, throughSeq: 5 })
  assert.equal(recent.cursor, 5)
  assert.equal(recent.hasMore, true)
  assert.deepEqual(recent.records.map(r => r.event.seq), [3, 5])
  assert.equal(recent.records[0].event.data.message.content[0].text, '好')
  assert.equal(JSON.stringify(recent).includes('internal'), false)
  const older = await page({ maxMessages: 2, beforeSeq: 3, throughSeq: recent.cursor })
  assert.equal(older.records.length, 1)
  assert.equal(older.hasMore, false)
  assert.equal(older.records[0].event.data.source.kind, 'user')
  assert.equal(older.records[0].event.data.content[0].text, '你好')
  assert.equal((await page({ maxMessages: 1 })).records[0].event.seq, 6)
})

test('plain legacy history projects only visible text and hides sensitive fields', async t => {
  const { header, folder, page } = await fixture(t)
  const messages = [header, user(0, 'password=internal'), answer(1, 'Bearer internal')]
  await writeFile(join(folder, 'session.jsonl'), Buffer.concat(messages.map(line)))
  const result = await page()
  assert.equal(result.records.length, 2)
  assert.equal(result.cursor, 1)
  assert.equal(JSON.stringify(result).includes('internal'), false)
})

test('Harness history rejects traversal, mismatched sessions, malformed data and linked files', async t => {
  const { home, sessionId, folder, header, page } = await fixture(t)
  const denied = { code: 'HARNESS_UNAVAILABLE' }
  await assert.rejects(readHarnessHistory(home, '../' + sessionId, {}), denied)
  const file = join(folder, 'session.jsonl')
  await writeFile(file, line({ ...header, id: 'different' }))
  await assert.rejects(page(), denied)
  await writeFile(file, 'internal')
  await assert.rejects(page(), e => e.code === denied.code && !e.message.includes('internal'))
  await writeFile(file, line(header))
  await link(file, join(home, 'another'))
  await assert.rejects(page(), denied)
})

test('Harness rejects a linked session directory', async t => {
  const { home, folder, header, page } = await fixture(t)
  const outside = join(home, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'session.jsonl'), line(header))
  await rm(folder, { recursive: true })
  await symlink(outside, folder, 'junction')
  await assert.rejects(page(), { code: 'SESSION_NOT_FOUND' })
})
