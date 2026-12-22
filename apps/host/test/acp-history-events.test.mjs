import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACP_HISTORY_SOFT_MAX_BYTES, AcpHistoryAccumulator, acpHistoryLimitsForBackend,
} from '../src/acp/history-events.ts'

function history(limits = acpHistoryLimitsForBackend('antigravity')) {
  const accumulator = new AcpHistoryAccumulator('session', 'antigravity', limits)
  return {
    push(update) {
      assert.equal(accumulator.push({
        kind: 'notification', method: 'session/update', params: { sessionId: 'session', update },
      }), true)
    },
    finish() {
      const { events, overflow, truncated } = accumulator.finish()
      assert.equal(overflow, false)
      assert.equal(truncated, false)
      return events.map(row => row.event)
    },
  }
}

const chunk = (sessionUpdate, text) => ({ sessionUpdate, messageId: undefined, content: { type: 'text', text } })
const suffix = '\n[truncated]'

test('AGY history keeps all 70 turns when large tool arguments and results exceed the replay budget', () => {
  const { push, finish } = history()
  const payload = 'x'.repeat(160_000)
  const prompt = i => 'question ' + i + ' ' + 'u'.repeat(9000)
  const reply = i => 'answer ' + i + ' ' + 'a'.repeat(9000)
  for (let i = 0; i < 70; i++) {
    const toolCallId = 'call-' + i
    push(chunk('user_message_chunk', prompt(i)))
    push({
      sessionUpdate: 'tool_call', toolCallId, name: 'tool-' + i,
      ...(i % 2 ? { rawInput: { body: payload } } : { args: payload }),
    })
    push({
      sessionUpdate: 'tool_call_update', toolCallId, status: i % 2 ? 'completed' : 'failed',
      rawOutput: i % 2 ? payload : { log: payload },
    })
    push(chunk('agent_message_chunk', reply(i)))
  }
  const events = finish()
  assert.ok(Buffer.byteLength(JSON.stringify(events)) < ACP_HISTORY_SOFT_MAX_BYTES)
  const data = type => events.filter(event => event.type === type).map(event => event.data)
  const users = data('user/message'), replies = data('assistant/message')
  const calls = data('tool/call'), results = data('tool/result')
  for (const rows of [users, replies, calls, results]) assert.equal(rows.length, 70)
  for (let i = 0; i < 70; i++) {
    assert.equal(users[i].content[0].text, prompt(i))
    assert.equal(replies[i].message.content[0].text, reply(i))
    assert.equal(calls[i].callId, 'call-' + i)
    assert.equal(calls[i].name, 'tool-' + i)
    assert.equal(calls[i].arguments.length, 2048)
    assert.ok(calls[i].arguments.startsWith(i % 2 ? '{"body":"x' : 'x'))
    assert.ok(calls[i].arguments.endsWith(suffix))
    const result = results[i].message.content[0]
    assert.equal(result.toolCallId, calls[i].callId)
    assert.equal(!!result.isError, i % 2 === 0)
    assert.equal(result.content[0].text.length, 2048)
    assert.ok(result.content[0].text.endsWith(suffix))
  }
})

test('pending tool previews replace previous output within budget and keep Unicode and structured blocks intact', () => {
  const { push, finish } = history({ maxBytes: 16 * 1024 })
  const prefix = limit => 'x'.repeat(limit - suffix.length - 1)
  const large = limit => prefix(limit) + '🚀' + 'y'.repeat(100_000)
  const tool = { sessionUpdate: 'tool_call_update', toolCallId: 'call' }
  push({ ...tool, sessionUpdate: 'tool_call', rawInput: large(2048), status: 'pending' })
  push({ ...tool, status: 'in_progress', rawOutput: 'old'.repeat(40_000) })
  const image = { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }
  const content = [{ type: 'text', text: large(2048) }, image, { type: 'text', text: 'small' }]
  push({ ...tool, status: 'in_progress', rawOutput: { content, isError: true } })
  push({ ...tool, status: 'completed' })
  const events = finish()
  assert.equal(events.find(e => e.type === 'tool/call').data.arguments, prefix(2048) + suffix)
  const result = events.find(e => e.type === 'tool/result').data.message.content[0]
  assert.equal(result.isError, true)
  assert.deepEqual(result.content, [{ type: 'text', text: prefix(2048) + suffix }, image, content[2]])
  assert.equal(content[0].text, large(2048))
})

test('inline tool results bound the number of ACP content blocks and retain short inputs unchanged', () => {
  const { push, finish } = history()
  const blocks = Array.from({ length: 50 }, (_, i) => ({ type: 'text', text: String(i) }))
  blocks[1] = { type: 'resource_link', uri: 'file:///document', name: 'document' }
  push({
    sessionUpdate: 'tool_call', toolCallId: 'read', status: 'completed', args: { offset: 0 },
    content: blocks.map(content => ({ type: 'content', content })),
  })
  const events = finish()
  assert.equal(events.find(e => e.type === 'tool/call').data.arguments, '{"offset":0}')
  assert.deepEqual(events.find(e => e.type === 'tool/result').data.message.content[0].content, blocks.slice(0, 32))
})

test('AGY history pairs anonymous reasoning with the following reply after prior assistant text', () => {
  const { push, finish } = history()
  push(chunk('user_message_chunk', 'start'))
  push(chunk('agent_message_chunk', 'first reply'))
  push(chunk('agent_thought_chunk', 'next'))
  push(chunk('agent_thought_chunk', ' thought'))
  push(chunk('agent_message_chunk', 'second'))
  push(chunk('agent_message_chunk', ' reply'))
  const replies = finish().filter(e => e.type === 'assistant/message')
  assert.deepEqual(replies.map(e => e.data.message.content), [
    [{ type: 'text', text: 'first reply' }],
    [{ type: 'reasoning', text: 'next thought' }, { type: 'text', text: 'second reply' }],
  ])
})
