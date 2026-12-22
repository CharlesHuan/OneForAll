import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AntigravityNativeAcpClient } from '../src/acp/adapters/antigravity-acp.ts'
import { AntigravityAcpClient } from '../src/acp/adapters/antigravity-process.ts'
import { discoverAntigravitySessions, loadTranscriptEvents, loadTranscriptPage } from '../src/acp/adapters/antigravity/transcript-loader.ts'
import { TranscriptWatcher } from '../src/acp/adapters/antigravity/transcript-watcher.ts'
import { CursorAcpClient, CursorAcpError } from '../src/acp/adapters/cursor-process.ts'
import { discoverExecutables } from '../src/acp/executable-discovery.ts'
import { AcpRemoteGateway } from '../src/acp/gateway.ts'
import { acpHistoryEvents } from '../src/acp/history-events.ts'

test('Windows discovers the official agy.exe first, including with no PATH', { skip: process.platform !== 'win32' }, async t => {
  const home = await mkdtemp(fileURLToPath(new URL('../.tmp-agy-', import.meta.url)))
  t.after(() => rm(home, { recursive: true, force: true }))
  const local = join(home, 'Local App Data')
  const files = [
    join(local, 'agy', 'bin', 'agy.exe'),
    join(home, '.antigravity', 'antigravity-cli', 'bin', 'agy.exe'),
    join(local, 'antigravity', 'bin', 'agy.exe'),
  ]
  for (const path of files) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
  }
  assert.deepEqual(discoverExecutables('agy', { home, env: { LOCALAPPDATA: local } }), files)
})

function fakeAcpProcess() {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.writes = []
  child.send = message => child.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'))
  child.stdin = {
    writable: true,
    write(line) {
      const message = JSON.parse(line)
      child.writes.push(message)
      child.onWrite?.(message)
      if (message.method === 'initialize') child.send({ id: message.id, result: {} })
      return true
    },
  }
  child.kill = signal => {
    child.killed = true
    child.signalCode = signal
    child.emit('exit', null, signal)
    return true
  }
  return child
}

async function nativeAgy(t, options = {}, spawn = fakeAcpProcess) {
  const children = [], warnings = [], failures = []
  const logger = { info() {}, warn: message => warnings.push(message) }
  const client = new AntigravityNativeAcpClient('fake-agy', logger, () => {
    const child = spawn(children.length)
    children.push(child)
    return child
  }, { hasDesktopStore: () => true, ...options })
  t.after(() => client.close())
  client.onUnavailable(code => failures.push(code))
  await client.start()
  return { client, children, cli: children[0], desktop: children[1], warnings, failures }
}

test('native agy respects explicit app data flags, disabled or absent stores and custom arguments', async t => {
  let probes = 0
  for (const flag of ['--app-data-dir', '--app_data_dir']) {
    for (const args of [['acp', flag, 'chosen'], ['acp', flag + '=chosen']]) {
      const { client, children } = await nativeAgy(t, { args, hasDesktopStore: () => ++probes })
      assert.equal(children.length, 1)
      assert.deepEqual(client.cli.options.args, args)
    }
  }
  assert.equal(probes, 0)
  for (const options of [{ desktopAppDataDir: false }, { hasDesktopStore: () => false }]) {
    assert.equal((await nativeAgy(t, options)).children.length, 1)
  }
  const args = ['acp', '--verbose']
  const { client, children } = await nativeAgy(t, { args, desktopAppDataDir: 'custom', cwd: process.cwd() })
  await client.start()
  assert.equal(children.length, 2)
  assert.deepEqual(client.cli.options.args, args)
  assert.deepEqual(client.desktop.options.args, [...args, '--app-data-dir', 'custom'])
  assert.equal(client.desktop.options.cwd, process.cwd())
  const legacy = await nativeAgy(t, { args: ['--input-format', 'stream-json'] })
  assert.deepEqual(legacy.client.cli.options.args, ['acp'])
  assert.deepEqual(legacy.client.desktop.options.args, ['acp', '--app-data-dir', 'antigravity'])
})

test('native agy tolerates a failed Desktop start or listing and keeps primary diagnostics', async t => {
  await assert.rejects(nativeAgy(t, {}, () => { throw new Error('missing primary') }), { code: 'ANTIGRAVITY_BINARY_UNAVAILABLE' })
  for (const failure of ['spawn', 'list']) {
    const { client, cli, desktop, warnings, failures } = await nativeAgy(t, {}, index => {
      if (index && failure === 'spawn') throw new Error('unavailable')
      return fakeAcpProcess()
    })
    const result = { sessions: [{ sessionId: 'local' }] }
    cli.onWrite = ({ id }) => cli.send({ id, result })
    if (desktop) desktop.onWrite = ({ id }) => desktop.send({ id, error: { code: -32603 } })
    assert.deepEqual(await client.call('session/list', {}), result)
    assert.equal(client.isReady(), true)
    assert.ok(warnings.some(message => message.includes('Desktop')))
    assert.deepEqual(failures, [])
    assert.deepEqual(client.diagnostics(), client.cli.diagnostics())
    assert.deepEqual(client.capabilities(), client.cli.capabilities())
    assert.deepEqual(client.authMethods(), client.cli.authMethods())
  }
})

test('native agy merges first pages with CLI precedence and routes fork, models, modes, commands and prompts', async t => {
  const { client, cli, desktop } = await nativeAgy(t)
  const sessionId = 'desktop-session'
  const local = { sessionId: 'local', title: 'CLI' }
  const remote = { sessionId }
  cli.onWrite = ({ id, method }) => {
    if (id !== undefined) cli.send({ id, result: method === 'session/list' ? { sessions: [local], nextCursor: null } : { sessionId: 'new' } })
  }
  desktop.onWrite = ({ method, id, params }) => {
    if (id === undefined) return
    if (method === 'session/list') {
      desktop.send({ id, result: { sessions: [{ ...local, title: 'duplicate' }, remote, remote], nextCursor: 'more' } })
    } else if (method === 'session/load') {
      desktop.send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'test' }],
      } } })
      desktop.send({ id, result: {
        sessionId: params.sessionId,
        modes: { currentModeId: 'plan', availableModes: [{ id: 'auto', name: 'Auto' }] },
        models: { currentModelId: 'first', availableModels: [{ modelId: 'second', name: 'Second' }] },
      } })
    } else if (method === 'session/fork') desktop.send({ id, result: { sessionId: 'fork' } })
    else desktop.send({ id, result: {} })
  }
  const query = { cwd: process.cwd() }
  assert.deepEqual(await client.call('session/list', query), { sessions: [local, remote], nextCursor: 'desktop:more' })
  assert.deepEqual(cli.writes.at(-1).params, query)
  assert.deepEqual(desktop.writes.at(-1).params, query)
  const call = (method, params) => client.call(method, { sessionId, ...params })
  await call('session/load')
  assert.ok(client.isSessionLoaded(sessionId))
  assert.equal((await call('dsh/sessionModels')).current.model, 'first')
  assert.equal((await call('dsh/selectModel', { model: 'second' })).selected.model, 'second')
  assert.equal((await call('dsh/sessionModes')).currentModeId, 'plan')
  assert.equal((await call('session/set_mode', { modeId: 'auto' })).currentModeId, 'auto')
  assert.deepEqual(await call('dsh/sessionCommands'), { commands: [{ name: 'test' }] })
  await call('session/prompt')
  await call('session/cancel')
  await call('session/fork')
  assert.ok(client.isSessionLoaded('fork'))
  await call('session/prompt', { sessionId: 'fork' })
  assert.deepEqual(desktop.writes.slice(2).map(m => m.method), [
    'session/load', 'session/set_model', 'session/set_mode', 'session/prompt', 'session/cancel', 'session/fork', 'session/prompt',
  ])
  await call('session/new')
  assert.ok(client.isSessionLoaded('new'))
  await call('session/cancel', { sessionId: 'new' })
  await call('session/cancel', local)
  assert.deepEqual(cli.writes.slice(2).map(m => m.method), ['session/new', 'session/cancel', 'session/cancel'])
})

test('native agy pagination keeps identical opaque cursors separate and switches stores exactly once', async t => {
  const { client, cli, desktop } = await nativeAgy(t)
  const query = { cwd: process.cwd() }
  for (const [child, store] of [[cli, 'cli'], [desktop, 'desktop']]) {
    child.onWrite = ({ id, params }) => {
      if (id !== undefined) child.send({ id, result: {
        sessions: [{ sessionId: store + (params.cursor ? '2' : '1') }],
        nextCursor: params.cursor ? null : 'token:1',
      } })
    }
  }
  let cursor
  for (const [sessionId, next] of [['cli1', 'cli:token:1'], ['cli2', 'desktop:__start__'],
    ['desktop1', 'desktop:token:1'], ['desktop2', undefined]]) {
    const result = await client.call('session/list', { ...query, cursor })
    assert.deepEqual(result.sessions, [{ sessionId }])
    assert.equal(result.nextCursor, next)
    cursor = next
  }
  for (const child of [cli, desktop]) {
    assert.deepEqual(child.writes.slice(1).map(m => m.params), [query, { ...query, cursor: 'token:1' }])
  }
  await client.call('session/cancel', { sessionId: 'desktop2' })
  assert.equal(desktop.writes.at(-1).method, 'session/cancel')
})

test('unlisted session loads coalesce across fallback and only unknown loads try another store', async t => {
  const { client, cli, desktop } = await nativeAgy(t)
  const params = { sessionId: 'unknown' }
  const load = () => client.call('session/load', params)
  cli.onWrite = ({ id }) => cli.send({ id, error: { message: 'belongs to another app' } })
  const first = load(), second = load()
  await setImmediate()
  const pending = client.pendingSessionLoad(params.sessionId)
  assert.ok(pending)
  assert.equal(cli.writes.length, 2)
  assert.equal(desktop.writes.length, 2)
  desktop.send({ id: desktop.writes.at(-1).id, result: params })
  assert.deepEqual(await Promise.all([first, second, pending]), [params, params, params])
  assert.equal(client.pendingSessionLoad(params.sessionId), undefined)
  assert.ok(client.isSessionLoaded(params.sessionId))
  await load()
  await client.call('session/cancel', params)
  assert.equal(desktop.writes.at(-1).method, 'session/cancel')
  await assert.rejects(client.call('session/prompt', { sessionId: 'other' }), { code: 'ANTIGRAVITY_UPSTREAM_ERROR' })
  assert.equal(desktop.writes.length, 3)
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessions: [{ sessionId: 'listed' }] } })
  desktop.onWrite = ({ id }) => desktop.send({ id, result: { sessions: [] } })
  await client.call('session/list', {})
  cli.onWrite = ({ id }) => cli.send({ id, error: { message: 'failed' } })
  await assert.rejects(client.call('session/load', { sessionId: 'listed' }), { code: 'ANTIGRAVITY_UPSTREAM_ERROR' })
  assert.equal(desktop.writes.at(-1).method, 'session/list')
})

test('native agy uses isolated history readers, caches the successful store and respects aborts', async t => {
  const { client, children, desktop } = await nativeAgy(t)
  const sessionId = 'prior'
  const inbound = []
  client.onInbound(message => inbound.push(message))
  client.prewarmHistory()
  const [, , cliReader, desktopReader] = children
  cliReader.onWrite = ({ id }) => cliReader.send({ id, error: { message: 'not found' } })
  const reply = reader => {
    reader.onWrite = ({ id }) => {
      for (const update of [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } },
        { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'history' }] },
      ]) reader.send({ method: 'session/update', params: { sessionId, update } })
      reader.send({ id, result: { sessionId } })
    }
  }
  reply(desktopReader)
  const history = () => client.history(sessionId, process.cwd())
  const events = await history()
  assert.equal(events.find(e => e.event.type === 'assistant/message').event.data.message.content[0].text, 'old answer')
  assert.equal(client.isSessionLoaded(sessionId), false)
  assert.deepEqual(inbound, [])
  assert.deepEqual(client.lastHistoryMetadata(sessionId).commands, [{ name: 'history' }])
  client.invalidateHistoryMetadata(sessionId)
  assert.equal(client.lastHistoryMetadata(sessionId), undefined)
  client.prewarmHistory()
  reply(children[5])
  assert.deepEqual(await history(), events)
  assert.equal(children[4].writes.length, 1)
  await client.call('session/cancel', { sessionId })
  assert.equal(desktop.writes.at(-1).method, 'session/cancel')
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(client.history('another', process.cwd(), abort.signal), { name: 'AbortError' })
  assert.equal(children.length, 6)
  await client.close()
  assert.ok(children.every(child => child.killed))
})

test('native agy isolates permission IDs and clears only the failed store until close', async t => {
  const { client, cli, desktop, failures, warnings } = await nativeAgy(t)
  const messages = []
  const unsubscribe = client.onInbound(message => messages.push(message))
  const request = (child, id) => {
    child.send({ method: 'session/request_permission', id, params: {} })
    return messages.at(-1).id
  }
  const first = request(cli, 1), second = request(desktop, 1)
  assert.notEqual(first, second)
  assert.equal(typeof first, 'string')
  assert.equal(typeof second, 'string')
  await client.respondError(second, -32602, 'invalid')
  await client.respond(first, { outcome: 'ok' })
  assert.deepEqual(desktop.writes.at(-1), { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid' } })
  assert.deepEqual(cli.writes.at(-1), { jsonrpc: '2.0', id: 1, result: { outcome: 'ok' } })
  await assert.rejects(client.respond(first, {}), { code: 'ACP_CALLBACK_NOT_FOUND' })
  await assert.rejects(client.respond(second, {}), { code: 'ACP_CALLBACK_NOT_FOUND' })
  const local = request(cli, 'shared'), remote = request(desktop, 'shared')
  desktop.emit('exit', 1)
  assert.ok(client.isReady())
  assert.deepEqual(failures, [])
  assert.ok(warnings.some(message => message.includes('Desktop')))
  await assert.rejects(client.respond(remote, {}), { code: 'ACP_CALLBACK_NOT_FOUND' })
  await client.respond(local, {})
  assert.equal(cli.writes.at(-1).id, 'shared')
  const orphan = request(cli, 7)
  unsubscribe()
  cli.send({ method: 'progress', params: {} })
  assert.equal(messages.length, 5)
  cli.emit('exit', 1)
  assert.deepEqual(failures, ['ANTIGRAVITY_ACP_EXITED'])
  await assert.rejects(client.respond(orphan, {}), { code: 'ACP_CALLBACK_NOT_FOUND' })
  assert.equal(client.isReady(), false)
})

test('closing native agy retires callbacks and prevents a concurrent start from orphaning Desktop', async t => {
  const { client, children, desktop } = await nativeAgy(t)
  let request
  client.onInbound(message => { request = message.id })
  desktop.send({ id: 'ask', method: 'session/request_permission' })
  await client.close()
  assert.ok(children.every(child => child.killed))
  await assert.rejects(client.respond(request, {}), { code: 'ACP_CALLBACK_NOT_FOUND' })

  let probes = 0
  const racing = await nativeAgy(t, { hasDesktopStore: () => ++probes > 1 })
  const start = racing.client.start()
  await racing.client.close()
  await assert.rejects(start, { code: 'ANTIGRAVITY_UNAVAILABLE' })
  assert.equal(racing.children.length, 1)
})

function replay(...updates) {
  return acpHistoryEvents(updates.map(update => ({
    kind: 'notification', method: 'session/update', params: { sessionId: 'test', update },
  })), 'test', 'antigravity').map(item => item.event)
}

test('AGY history emits each terminal tool immediately and once, with a usable name', () => {
  const tool = { sessionUpdate: 'tool_call', status: 'completed' }
  const events = replay(
    { ...tool, toolCallId: 'a', title: '', name: 'read', rawOutput: 'contents' },
    { ...tool, toolCallId: 'b', title: '  ', name: ' ', status: 'failed', rawOutput: 'failure' },
    { ...tool, toolCallId: 'c', title: 'Third', name: 'fallback', status: 'pending' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed', rawOutput: 'done' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' },
  ).filter(event => event.type.startsWith('tool/'))
  assert.deepEqual(events.map(e => e.type), Array(3).fill(['tool/call', 'tool/result']).flat())
  assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.name), ['read', 'tool', 'Third'])
  const results = events.filter(e => e.type === 'tool/result').map(e => e.data.message.content[0])
  assert.deepEqual(results.map(r => [r.toolCallId, r.content[0].text, !!r.isError]), [
    ['a', 'contents', false], ['b', 'failure', true], ['c', 'done', false],
  ])
})

test('AGY history splits assistant steps on changed message IDs but retains anonymous and same-ID chunks', () => {
  const chunk = (messageId, text, sessionUpdate = 'agent_message_chunk') => ({
    sessionUpdate, messageId, content: { type: 'text', text },
  })
  const events = replay(
    chunk('u1', 'one', 'user_message_chunk'), chunk('u2', ' question', 'user_message_chunk'),
    chunk(undefined, 'first'), chunk('a', ' step'), chunk('', '.'), chunk('a', '!'),
    chunk('b', 'thinking', 'agent_thought_chunk'), chunk('b', 'response'),
    chunk('c', 'last'),
  )
  assert.equal(events.find(e => e.type === 'user/message').data.content[0].text, 'one question')
  const messages = events.filter(e => e.type === 'assistant/message').map(e => e.data.message)
  assert.deepEqual(messages.map(m => m.content), [
    [{ type: 'text', text: 'first step.!' }],
    [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'response' }],
    [{ type: 'text', text: 'last' }],
  ])
  assert.equal(new Set(messages.map(m => m.id)).size, 3)
})

async function timedAcpClient(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const child = fakeAcpProcess()
  const client = new CursorAcpClient('fake', undefined, () => child, {
    backend: 'antigravity', authenticationMethod: null,
  })
  t.after(() => client.close())
  await client.start()
  return { child, client }
}

test('ACP streaming and permission requests refresh only the matching prompt idle timer', async t => {
  const { child, client } = await timedAcpClient(t)
  const minute = 60_000
  const active = client.call('session/prompt', { sessionId: 'active' })
  const activeId = child.writes.at(-1).id
  const idle = client.call('session/prompt', { sessionId: 'idle' })
  const other = client.call('session/list', { sessionId: 'active' }, 10 * minute)
  t.mock.timers.tick(9 * minute)
  child.send({ method: 'session/update', params: { sessionId: 'active', update: { sessionUpdate: 'agent_message_chunk' } } })
  t.mock.timers.tick(minute)
  await assert.rejects(idle, { code: 'ANTIGRAVITY_REQUEST_TIMEOUT' })
  await assert.rejects(other, { code: 'ANTIGRAVITY_REQUEST_TIMEOUT' })
  const cancel = child.writes.at(-1)
  assert.equal(cancel.method, 'session/cancel')
  assert.deepEqual(cancel.params, { sessionId: 'idle' })
  assert.equal(cancel.id, undefined)
  assert.ok(!client.rpc.pending.has(cancel.id))
  t.mock.timers.tick(8 * minute)
  child.send({ id: 'approval', method: 'session/request_permission', params: { sessionId: 'active' } })
  t.mock.timers.tick(9 * minute)
  child.send({ id: activeId, result: { stopReason: 'end_turn' } })
  assert.deepEqual(await active, { stopReason: 'end_turn' })
  assert.equal(client.rpc.pending.size, 0)
  t.mock.timers.tick(60 * minute)
  assert.equal(child.writes.filter(m => m.method === 'session/cancel').length, 1)
})

test('continuous ACP activity stops at one hour and a late result cannot settle the next turn', async t => {
  const { child, client } = await timedAcpClient(t)
  const params = { sessionId: 'long' }
  const prompt = client.call('session/prompt', params)
  const oldId = child.writes.at(-1).id
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(9 * 60_000)
    child.send({ method: 'progress', params })
  }
  t.mock.timers.tick(6 * 60_000 - 1)
  assert.ok(client.rpc.pending.has(oldId))
  t.mock.timers.tick(1)
  await assert.rejects(prompt, { code: 'ANTIGRAVITY_REQUEST_TIMEOUT' })
  const cancel = child.writes.at(-1)
  assert.equal(cancel.method, 'session/cancel')
  assert.deepEqual(cancel.params, params)
  assert.equal(cancel.id, undefined)
  const next = client.call('session/prompt', params)
  const nextId = child.writes.at(-1).id
  child.send({ id: oldId, result: 'stale' })
  child.send({ id: nextId, result: 'current' })
  assert.equal(await next, 'current')
})

test('ACP honors longer explicit prompt budgets and never cancels ordinary upstream errors', async t => {
  const { child, client } = await timedAcpClient(t)
  const prompt = client.call('session/prompt', { sessionId: 'custom' }, 61 * 60_000)
  const id = child.writes.at(-1).id
  t.mock.timers.tick(60 * 60_000)
  child.send({ id, error: { code: -32603, message: 'test failure' } })
  await assert.rejects(prompt, { code: 'ANTIGRAVITY_UPSTREAM_ERROR' })
  t.mock.timers.tick(61 * 60_000)
  assert.equal(child.writes.some(m => m.method === 'session/cancel'), false)
})

async function gatewayPeer(t, client, onFrame) {
  const gateway = new AcpRemoteGateway({
    enabled: true, backends: [{ id: 'antigravity', enabled: true, command: 'test-agy', args: ['acp'] }],
  }, { info() {}, warn() {} }, () => client, [], undefined, undefined, {
    async getSessionPermission() {},
    async getSessionTitles() { return new Map() },
    async getPinnedSessions() { return [] },
  })
  t.after(() => gateway.close())
  await gateway.start()
  const peer = gateway.createPeer({ connectionId: 'test', peerDeviceId: 'test' }, onFrame)
  return { gateway, call: (method, params) => peer.call({ method, params }) }
}

test('Windows gateway retries empty filtered catalogs and loads the encoded Desktop workspace', {
  skip: process.platform !== 'win32',
}, async t => {
  const { client, cli, desktop } = await nativeAgy(t)
  const { call } = await gatewayPeer(t, client, async () => {})
  const path = process.cwd()
  const cwd = pathToFileURL(path.toLowerCase()).pathname.replace(':', '%3A')
  const sessionId = 'desktop-only'
  const backend = 'antigravity'
  const item = { sessionId, cwd, title: 'Previous conversation' }
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessions: [] } })
  desktop.onWrite = ({ id, method, params }) => {
    if (method === 'session/list') desktop.send({ id, result: { sessions: params.cwd ? [] : [item] } })
    else if (method === 'session/load') desktop.send({ id, result: { sessionId } })
  }
  const list = () => call('dsh/sessionList', { backend, path, prewarm: false })
  const { items } = await list()
  assert.deepEqual(items.map(({ conversationId, title }) => [conversationId, title]), [[sessionId, item.title]])
  for (const child of [cli, desktop]) {
    assert.deepEqual(child.writes.slice(1).map(m => m.params.cwd?.toLowerCase()), [path.toLowerCase(), undefined])
  }
  await call('session/load', { backend, sessionId })
  assert.equal(desktop.writes.at(-1).method, 'session/load')
  assert.equal(desktop.writes.at(-1).params.cwd.toLowerCase(), path.toLowerCase())
  // A later CLI duplicate must never redirect a live session's cancel.
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessions: [item] } })
  assert.equal((await list()).items.length, 1)
  await call('session/cancel', { sessionId })
  assert.equal(desktop.writes.at(-1).method, 'session/cancel')
})

async function alignmentGateway(t, native = true) {
  const backend = 'antigravity'
  // The dot keeps fallback reads out of the real transcript store.
  const sessionId = 'alignment.test'
  const frames = []
  const cancels = []
  const client = {
    async start() {},
    async close() {},
    isReady: () => true,
    onInbound(handler) { this.emit = handler; return () => {} },
    onUnavailable: () => () => {},
    async call(method, params) {
      if (method === 'session/new' || method === 'session/load') return { sessionId }
      if (method === 'session/list') return { sessions: [{ sessionId, cwd: 'Workspace' }] }
      if (method === 'session/prompt') return new Promise((resolve, reject) => {
        this.finish = resolve
        this.fail = reject
      })
      if (method === 'session/cancel') {
        cancels.push(params)
        if (this.failCancel) throw new Error('cancel failed')
        return { stopReason: 'cancelled' }
      }
      throw new Error('Unexpected call ' + method)
    },
  }
  if (native) client.history = async () => []
  const { gateway, call } = await gatewayPeer(t, client, async (_, { frame }) => {
    if (client.offline) throw new Error('offline')
    frames.push(frame)
  })
  await call('session/new', { backend, cwd: process.cwd() })
  return {
    client, gateway, frames, cancels, sessionId, call,
    update(update, method = 'session/update') {
      client.emit({ kind: 'notification', method, params: { sessionId, update } })
      return gateway.inboundChain
    },
    prompt: () => call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] }),
    history: options => call('dsh/sessionHistory', { sessionId: 'acp:' + sessionId, ...options }),
    cancel: () => call('session/cancel', { sessionId }),
    buffered: () => gateway.recentFrames.has(sessionId),
  }
}

test('native turn output is gated before delivery, catch-up and replay while metadata stays live', async t => {
  const { client, frames, update, buffered, prompt, cancel } = await alignmentGateway(t)
  const output = ['agent_message_chunk', 'agent_message', 'agent_thought_chunk', 'agent_thought',
    'tool_call', 'tool_call_update', 'user_message_chunk']
  const metadata = ['session_info_update', 'available_commands_update', 'usage_update',
    'current_mode_update', 'model_selection', 'plan']
  for (const sessionUpdate of output) await update({ sessionUpdate })
  await update({ type: 'agent_message_chunk' })
  assert.equal(frames.length, 0)
  for (const sessionUpdate of metadata) await update({ sessionUpdate })
  await update({}, 'cursor/update_todos')
  assert.deepEqual(frames.slice(0, -1).map(f => f.params.update.sessionUpdate), metadata)
  assert.equal(frames.at(-1).method, 'cursor/update_todos')
  frames.length = 0
  await prompt()
  for (const sessionUpdate of output) await update({ sessionUpdate })
  assert.deepEqual(frames.map(f => f.params.update.sessionUpdate), output)
  await cancel()
  client.offline = true
  for (const type of output) await update({ type })
  await update({ sessionUpdate: 'agent_message' })
  assert.equal(buffered(), false)
  client.offline = false
  await update({ sessionUpdate: 'usage_update' })
  assert.equal(frames.at(-1).params.update.sessionUpdate, 'usage_update')
  client.finish({ stopReason: 'cancelled' })
  await setImmediate()
  assert.deepEqual(frames.at(-1).params.update.catchUp.map(f => f.params.update.sessionUpdate), output)
})

for (const native of [true, false]) {
  test(`${native ? 'native' : 'legacy'} history clears idle buffers and preserves active turns`, async t => {
    const { client, update, buffered, prompt, cancel, history } = await alignmentGateway(t, native)
    client.offline = true
    for (const options of [{}, { maxMessages: 2 }]) {
      await update({ sessionUpdate: native ? 'plan' : 'agent_message' })
      assert.ok(buffered())
      assert.equal((await history(options)).running, false)
      assert.equal(buffered(), false)
    }
    await update({ sessionUpdate: 'plan' })
    assert.ok(buffered())
    await prompt()
    assert.equal(buffered(), false)
    await update({ sessionUpdate: 'agent_message_chunk' })
    assert.equal((await history()).running, true)
    assert.ok(buffered())
    await cancel()
    assert.equal(buffered(), false)
    client.finish({ stopReason: 'cancelled' })
    await setImmediate()
    assert.ok(buffered())
    await prompt()
    assert.equal(buffered(), false)
    client.finish({ stopReason: 'end_turn' })
    await setImmediate()
  })
}

test('gateway cancels a timed-out prompt and reports the original error even when cancellation fails', async t => {
  const { client, cancels, sessionId, frames, prompt, update } = await alignmentGateway(t)
  client.failCancel = true
  for (const code of ['ANTIGRAVITY_REQUEST_TIMEOUT', 'ANTIGRAVITY_UPSTREAM_ERROR']) {
    await prompt()
    client.fail(new CursorAcpError(code, 'rejected'))
    await setImmediate()
    assert.equal(frames.at(-1).params.update.sessionUpdate, 'prompt_failed')
    assert.equal(frames.at(-1).params.update.code, code)
    await update({ sessionUpdate: 'agent_message_chunk' })
    assert.equal(frames.at(-1).params.update.sessionUpdate, 'prompt_failed')
  }
  assert.deepEqual(cancels, [{ sessionId }])
})

test('catalog and scoped workspace checks ignore case only on Windows and still reject a different path', async t => {
  const { gateway, sessionId, call } = await alignmentGateway(t)
  const backend = 'antigravity'
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  t.after(() => Object.defineProperty(process, 'platform', platform))
  // Simulate different realpath casing on each lookup independently of the test filesystem.
  gateway.requireExistingDirectory = async path => path
  gateway.sessionCwds.set(sessionId, { backend, cwd: 'WORKSPACE' })
  const list = () => call('dsh/sessionList', { backend, path: 'workspace' })
  const status = workspacePath => call('dsh/sessionStatus', { backend, sessionId, workspacePath })
  Object.defineProperty(process, 'platform', { value: 'linux' })
  assert.deepEqual((await list()).items, [])
  Object.defineProperty(process, 'platform', { value: 'win32' })
  assert.deepEqual((await list()).items.map(item => item.conversationId), [sessionId])
  gateway.requireExistingDirectory = async () => 'WORKSPACE'
  assert.deepEqual(await status('workspace'), { status: 'idle' })
  await assert.rejects(status('other'), { code: 'ACP_WORKSPACE_UNAVAILABLE' })
  Object.defineProperty(process, 'platform', { value: 'linux' })
  await assert.rejects(status('WORKSPACE'), { code: 'ACP_WORKSPACE_UNAVAILABLE' })
})

async function legacyTranscript(t, rows) {
  const baseDir = await mkdtemp(fileURLToPath(new URL('../.tmp-legacy-', import.meta.url)))
  t.after(() => rm(baseDir, { recursive: true, force: true }))
  const id = 'legacy-session'
  const logs = join(baseDir, id, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const file = join(logs, 'transcript.jsonl')
  if (rows) await writeFile(file, rows.map(r => JSON.stringify(r) + '\n').join(''))
  return { baseDir, id, file }
}

test('resumed transcript snapshots bytes before the first poll, even with no file yet', async t => {
  for (const exists of [true, false]) {
    const old = { type: 'PLANNER_RESPONSE', step_index: 1, thinking: '旧的思考' }
    const { baseDir, id, file } = await legacyTranscript(t, exists ? [old] : undefined)
    const watcher = new TranscriptWatcher(id, baseDir, { startFromEnd: true })
    const seen = []
    watcher.on('thinking', event => seen.push(event.thinking))
    watcher.start()
    try {
      appendFileSync(file, JSON.stringify({ ...old, step_index: 2, thinking: 'new' }) + '\n')
      await watcher.flush()
      await watcher.flush()
      assert.deepEqual(seen, ['new'])
    } finally {
      watcher.stop()
    }
  }
})

function fakeAgyStream(id) {
  const child = fakeAcpProcess()
  queueMicrotask(() => child.send({ event: 'init', conversation_id: id }))
  return child
}

test('legacy stream starts fresh, interrupts on timeout and resumes without old thoughts or late results', async t => {
  const { baseDir, id, file } = await legacyTranscript(t, [
    { type: 'PLANNER_RESPONSE', step_index: 1, thinking: 'initial' },
  ])
  const children = []
  const client = new AntigravityAcpClient('fake-agy', undefined, (_, args) => {
    const child = fakeAgyStream(id)
    children.push({ child, args })
    return child
  }, { brainDir: baseDir, sessionWorker: true })
  t.after(() => client.close())
  const thoughts = []
  client.onInbound(frame => thoughts.push(frame.params.update.text.trim()))
  await client.start()
  await client.watcher.flush()
  assert.deepEqual(thoughts, ['initial'])
  assert.ok(!children[0].args.includes('--conversation'))

  const params = { sessionId: id, prompt: [{ type: 'text', text: 'go' }] }
  let expire
  const timer = t.mock.method(globalThis, 'setTimeout', fn => { expire = fn; return {} }, { times: 1 })
  const timedOut = client.call('session/prompt', params, 100)
  assert.equal(timer.mock.calls[0].arguments[1], 100)
  expire()
  await assert.rejects(timedOut, { code: 'ANTIGRAVITY_REQUEST_TIMEOUT' })
  assert.equal(children[0].child.signalCode, 'SIGINT')
  await client.start()
  assert.deepEqual(children[1].args.slice(-2), ['--conversation', id])
  await client.watcher.flush()
  assert.deepEqual(thoughts, ['initial'])

  const next = client.call('session/prompt', params)
  children[0].child.send({ event: 'result', result: { response: 'late' } })
  appendFileSync(file, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, thinking: 'new' }) + '\n')
  children[1].child.send({ event: 'result', result: { response: 'ok' } })
  assert.equal((await next).response, 'ok')
  assert.deepEqual(thoughts, ['initial', 'new'])
})

test('legacy history keeps repeated tool calls and MODEL results in order across page boundaries', async t => {
  const { baseDir, id } = await legacyTranscript(t, [
    { type: 'USER_INPUT', step_index: 1, content: 'go' },
    { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [
      { name: 'read', status: 'SUCCESS' },
      { name: 'inline', status: 'SUCCESS', result: { size: 3 } },
      { name: 'read', status: 'EXECUTING' },
    ] },
    { type: 'GENERIC', source: 'SYSTEM', content: 'ignore' },
    { type: 'GENERIC', source: 'MODEL', content: 'first' },
    { type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: 'second' },
    { type: 'GENERIC', source: 'MODEL', content: 'extra' },
    { type: 'PLANNER_RESPONSE', step_index: 7, content: 'done' },
  ])
  const history = await loadTranscriptEvents(id, id, baseDir)
  const pages = []
  let beforeSeq
  for (let i = 0; i < 3; i++) {
    const page = await loadTranscriptPage(id, id, { baseDir, maxMessages: 1, beforeSeq })
    assert.equal(page.hasMore, i < 2)
    beforeSeq = page.oldestSeq
    pages.unshift(page.events)
  }
  for (const records of [history, pages.flat()]) {
    const events = records.map(r => r.event)
    assert.ok(events.every((e, i) => i === 0 || e.seq > events[i - 1].seq))
    assert.deepEqual(events.filter(e => e.type.startsWith('tool/')).map(e => e.type), [
      'tool/call', 'tool/call', 'tool/result', 'tool/call', 'tool/result', 'tool/result',
    ])
    const outputs = events.filter(e => e.type === 'tool/result').map(e => e.data.message.content[0])
    assert.deepEqual(outputs.map(r => [r.toolCallId, r.content[0].text, !!r.isError]), [
      ['2:inline', '{"size":3}', false], ['2:read', 'first', false], ['2:read:1', 'second', true],
    ])
  }
})

test('legacy history cannot pair an unfinished tool with output from a later turn', async t => {
  const { baseDir, id } = await legacyTranscript(t, [
    { type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'read', status: 'CALLING' }] },
    { type: 'USER_INPUT', step_index: 2, content: 'next' },
    { type: 'GENERIC', source: 'MODEL', content: 'unrelated' },
  ])
  const page = await loadTranscriptPage(id, id, { baseDir })
  assert.equal(page.events.filter(r => r.event.type === 'tool/result').length, 0)
})

test('legacy workspace URIs and transcript paths tolerate case changes only on Windows', async t => {
  const { baseDir, id } = await legacyTranscript(t, [{ type: 'USER_INPUT', step_index: 1, content: 'hello' }])
  const workspace = join(baseDir, 'Project #1')
  const query = async () => [{ conversation_id: id, workspace_uris: JSON.stringify([pathToFileURL(workspace).href]) }]
  const discover = cwd => discoverAntigravitySessions(cwd, 10, baseDir, '', query)
  assert.equal((await discover(workspace))[0].title, 'hello')
  assert.deepEqual(await discover(workspace + '-copy'), [])
  const windows = process.platform === 'win32'
  assert.equal((await discover(workspace.toUpperCase())).length, windows ? 1 : 0)
  assert.equal((await loadTranscriptEvents(id.toUpperCase(), id, baseDir)).length > 0, windows)
  assert.deepEqual(await loadTranscriptEvents('../' + id, id, baseDir), [])
})

test('native agy starts both stores in the home directory unless a cwd is configured', async t => {
  for (const cwd of [undefined, process.cwd()]) {
    const { client } = await nativeAgy(t, { cwd })
    for (const store of [client.cli, client.desktop]) assert.equal(store.options.cwd, cwd ?? homedir())
  }
})

test('Windows gateway keeps CLI matches and scans encoded Desktop workspaces across pages', {
  skip: process.platform !== 'win32',
}, async t => {
  const { client, cli, desktop } = await nativeAgy(t)
  const { call } = await gatewayPeer(t, client, async () => {})
  const path = process.cwd()
  const cwd = pathToFileURL(path.toLowerCase()).pathname.replace(':', '%3A')
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessions: [{ sessionId: 'cli', cwd: path }] } })
  desktop.onWrite = ({ id, params }) => {
    if (params.cwd) desktop.send({ id, result: { sessions: [] } })
    else if (params.cursor) desktop.send({ id, result: { sessions: [{ sessionId: 'desktop', cwd }] } })
    else desktop.send({ id, result: { sessions: [{ sessionId: 'other', cwd: dirname(path) }], nextCursor: 'more' } })
  }
  const { items } = await call('dsh/sessionList', { backend: 'antigravity', path, prewarm: false })
  assert.deepEqual(items.map(item => item.conversationId), ['cli', 'desktop'])
  assert.equal(cli.writes.length, 2)
  const filtered = cli.writes[1].params
  assert.equal(filtered.cwd.toLowerCase(), path.toLowerCase())
  assert.deepEqual(desktop.writes.slice(1).map(m => m.params), [filtered, {}, { cursor: 'more' }])
})

test('Windows gateway retries each empty native agy store only once', {
  skip: process.platform !== 'win32',
}, async t => {
  const { client, cli, desktop } = await nativeAgy(t)
  const { call } = await gatewayPeer(t, client, async () => {})
  const path = process.cwd()
  for (const child of [cli, desktop]) {
    child.onWrite = ({ id }) => child.send({ id, result: { sessions: [], nextCursor: null } })
  }
  const { items } = await call('dsh/sessionList', { backend: 'antigravity', path, prewarm: false })
  assert.deepEqual(items, [])
  for (const child of [cli, desktop]) {
    assert.deepEqual(child.writes.slice(1).map(m => m.params.cwd?.toLowerCase()), [path.toLowerCase(), undefined])
  }
})

test('Windows gateway retains the unfiltered retry for adapters without native store handling', {
  skip: process.platform !== 'win32',
}, async t => {
  const { client, call } = await alignmentGateway(t)
  const path = process.cwd()
  const queries = []
  client.call = async (method, params) => {
    assert.equal(method, 'session/list')
    queries.push(params.cwd?.toLowerCase())
    return { sessions: params.cwd ? [] : [{ sessionId: 'other', cwd: path }] }
  }
  const { items } = await call('dsh/sessionList', { backend: 'antigravity', path, prewarm: false })
  assert.deepEqual(items.map(item => item.conversationId), ['other'])
  assert.deepEqual(queries, [path.toLowerCase(), undefined])
})

test('native agy keeps Desktop ownership across recycle, reload and a simultaneous CLI duplicate', async t => {
  const appDataRoot = await mkdtemp(fileURLToPath(new URL('../.tmp-agy-', import.meta.url)))
  t.after(() => rm(appDataRoot, { recursive: true, force: true }))
  const sessionId = 'shared'
  const params = { sessionId, cwd: process.cwd(), mcpServers: [] }
  const item = { sessionId, title: 'Desktop' }
  let duplicate = false
  let duringReload
  let client
  const list = () => client.call('session/list', {})
  const attachDesktop = child => {
    child.onWrite = ({ id, method }) => {
      if (id === undefined || method === 'initialize') return
      if (method === 'session/list') child.send({ id, result: { sessions: [item] } })
      else if (method === 'session/load' && duplicate) {
        duringReload = list().finally(() => child.send({ id, result: { sessionId } }))
      } else child.send({ id, result: { sessionId } })
    }
    return child
  }
  const spawned = await nativeAgy(t, { appDataRoot }, index => {
    const child = fakeAcpProcess()
    if (index >= 1) attachDesktop(child)
    return child
  })
  client = spawned.client
  const { cli, children, failures } = spawned
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessions: duplicate ? [{ sessionId }] : [] } })
  await list()
  await client.call('session/load', params)
  await client.call('session/close', { sessionId })
  assert.equal(client.isSessionLoaded(sessionId), false)
  await client.call('session/load', params)
  const logs = join(appDataRoot, 'antigravity', 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript.jsonl'), '{}\n')
  duplicate = true
  await client.call('session/prompt', { sessionId, prompt: [] })
  assert.deepEqual(await duringReload, { sessions: [item] })
  assert.ok(client.isSessionLoaded(sessionId))
  assert.equal(children.length, 3)
  assert.equal(children[1].killed, true)
  assert.deepEqual(failures, [])
  await client.call('session/cancel', { sessionId })
  assert.deepEqual(children[2].writes.slice(1).map(m => m.method),
    ['session/load', 'session/list', 'session/prompt', 'session/cancel'])
})

async function nativeTranscript(t, store = 'antigravity-cli', args, onSpawn) {
  const appDataRoot = await mkdtemp(fileURLToPath(new URL('../.tmp-agy-', import.meta.url)))
  t.after(() => rm(appDataRoot, { recursive: true, force: true }))
  const sessionId = 'conversation'
  const file = join(appDataRoot, store, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, '{}\n')
  const { client, cli, children, failures } = await nativeAgy(t, { appDataRoot, args, desktopAppDataDir: false }, index => {
    const child = fakeAcpProcess()
    onSpawn?.(child, index)
    return child
  })
  return { client, cli, children, failures, file, sessionId }
}

test('native agy recycles idle subprocess on external edits, suppresses replay and recognizes its own writes', async t => {
  let revision = 0
  const inbound = []
  let file
  let sessionId
  const setup = child => {
    child.onWrite = ({ id, method }) => {
      if (method === 'initialize') return
      if (method === 'session/load' || method === 'session/prompt') {
        const live = method === 'session/prompt'
        if (live) appendFileSync(file, '{"source":"host"}\n')
        else revision++
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: live ? 'reply' : 'history' } }
        child.send({ method: 'session/update', params: { sessionId, update } })
      }
      child.send({ id, result: { sessionId, revision } })
    }
  }
  const env = await nativeTranscript(t, 'antigravity-cli', undefined, setup)
  const { client, cli, children, failures } = env
  file = env.file
  sessionId = env.sessionId
  const params = { sessionId, cwd: process.cwd(), mcpServers: [] }
  const load = () => client.call('session/load', params)
  const prompt = () => client.call('session/prompt', { sessionId, prompt: [] })
  client.onInbound(message => inbound.push(message.params.update.content.text))

  assert.equal((await load()).revision, 1)
  assert.equal((await load()).revision, 1)
  await prompt()
  await prompt()
  assert.equal(children.length, 1)
  assert.deepEqual(cli.writes.slice(1).map(m => m.method), ['session/load', 'session/prompt', 'session/prompt'])

  appendFileSync(file, '{"source":"external"}\n')
  const latest = { ...params, cwd: dirname(params.cwd) }
  assert.equal((await client.call('session/load', latest)).revision, 2)
  assert.equal(children.length, 2)
  assert.equal(children[0].killed, true)
  assert.deepEqual(children[1].writes.slice(1).map(m => m.method), ['session/load'])
  assert.deepEqual(children[1].writes.at(-1).params, latest)

  appendFileSync(file, '{"source":"external"}\n')
  await prompt()
  assert.equal(children.length, 3)
  assert.equal(children[1].killed, true)
  assert.deepEqual(children[2].writes.slice(1).map(m => m.method), ['session/load', 'session/prompt'])
  assert.deepEqual(children[2].writes.at(-2).params, latest)
  assert.equal((await load()).revision, 3)
  assert.equal(children[2].writes.at(-1).method, 'session/prompt')
  assert.deepEqual(inbound, ['reply', 'reply', 'reply'])
  assert.deepEqual(failures, [])
})

test('native agy falls back to session/close when another session is actively prompting', async t => {
  const { client, cli, children, file, sessionId } = await nativeTranscript(t)
  const otherId = 'other-active'
  let resolveOtherPrompt
  let markOtherStarted
  const otherStarted = new Promise(resolve => { markOtherStarted = resolve })
  cli.onWrite = ({ id, method, params }) => {
    if (method === 'initialize') return
    if (method === 'session/prompt' && params?.sessionId === otherId) {
      resolveOtherPrompt = () => cli.send({ id, result: {} })
      markOtherStarted()
      return
    }
    cli.send({ id, result: { sessionId: params?.sessionId ?? sessionId } })
  }
  await client.call('session/load', { sessionId, cwd: process.cwd(), mcpServers: [] })
  await client.call('session/load', { sessionId: otherId, cwd: process.cwd(), mcpServers: [] })
  const activePrompt = client.call('session/prompt', { sessionId: otherId, prompt: [] })
  await otherStarted
  appendFileSync(file, '{"source":"external"}\n')
  await client.call('session/load', { sessionId, cwd: process.cwd(), mcpServers: [] })
  assert.equal(children.length, 1)
  assert.equal(cli.killed, undefined)
  assert.deepEqual(cli.writes.slice(-2).map(m => m.method), ['session/close', 'session/load'])
  resolveOtherPrompt()
  await activePrompt
})

test('native agy remembers new and forked load parameters and honors custom transcript stores', async t => {
  for (const [method, args] of [
    ['session/new', ['acp', '--app-data-dir', 'custom']],
    ['session/fork', ['acp', '--app_data_dir=custom']],
  ]) {
    let sessionId = 'conversation'
    const { client, children, file } = await nativeTranscript(t, 'custom', args, child => {
      child.onWrite = ({ id, method: m }) => {
        if (m !== 'initialize') child.send({ id, result: { sessionId } })
      }
    })
    const cwd = process.cwd()
    await client.call(method, method === 'session/new' ? { cwd } : { cwd, sessionId: 'parent' })
    await client.call('session/prompt', { sessionId })
    appendFileSync(file, '{}\n')
    await client.call('session/prompt', { sessionId })
    assert.equal(children.length, 2)
    assert.deepEqual(children[0].writes.slice(1).map(m => m.method), [method, 'session/prompt'])
    assert.deepEqual(children[1].writes.slice(1).map(m => m.method), ['session/load', 'session/prompt'])
    assert.deepEqual(children[1].writes.at(-2).params, { sessionId, cwd, mcpServers: [] })
  }
})

test('native agy ignores transcript paths containing traversal or separators', async t => {
  const { client, cli, file, sessionId } = await nativeTranscript(t)
  cli.onWrite = ({ id, params }) => cli.send({ id, result: { sessionId: params.sessionId } })
  for (const prefix of ['../brain/', '..\\brain\\', './', '.\\']) {
    const params = { sessionId: prefix + sessionId }
    await client.call('session/load', params)
    appendFileSync(file, '{}\n')
    await client.call('session/load', params)
  }
  assert.deepEqual(cli.writes.slice(1).map(m => m.method), Array(4).fill('session/load'))
})

test('native agy protects active prompts and joins concurrent loads during stale refresh', async t => {
  let holdLoad
  const { client, cli, children, file, sessionId } = await nativeTranscript(t, 'antigravity-cli', undefined, (child, index) => {
    if (index === 0) return
    child.onWrite = ({ id, method }) => {
      if (method === 'initialize') return
      if (method === 'session/load') {
        holdLoad = () => child.send({ id, result: { sessionId, refreshed: true } })
        return
      }
      child.send({ id, result: { sessionId, refreshed: true } })
    }
  })
  const params = { sessionId, cwd: process.cwd(), mcpServers: [] }
  const load = () => client.call('session/load', params)
  const prompt = () => client.call('session/prompt', { sessionId, prompt: [] })
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessionId } })
  await load()
  const started = new Promise(resolve => { cli.onWrite = resolve })
  const running = prompt()
  const request = await started
  assert.equal(request.method, 'session/prompt')
  appendFileSync(file, '{}\n')
  await load()
  assert.equal(cli.writes.at(-1).method, 'session/prompt')
  cli.send({ id: request.id, result: {} })
  await running

  appendFileSync(file, '{}\n')
  const next = prompt()
  while (!holdLoad) await setImmediate()
  const concurrent = load()
  holdLoad()
  await next
  assert.equal((await concurrent).refreshed, true)
  assert.equal(children.length, 2)
  assert.deepEqual(children[1].writes.slice(1).map(m => m.method), ['session/load', 'session/prompt'])
})

test('native agy rejects a prompt if stale replay fails and can retry the load', async t => {
  let failReload = true
  let sessionId = 'conversation'
  const { client, children, file } = await nativeTranscript(t, 'antigravity-cli', undefined, (child, index) => {
    child.onWrite = ({ id, method }) => {
      if (method === 'initialize') return
      if (index === 1 && method === 'session/load' && failReload) {
        failReload = false
        child.send({ id, error: { code: -32603 } })
        return
      }
      child.send({ id, result: { sessionId } })
    }
  })
  const load = () => client.call('session/load', { sessionId, cwd: process.cwd(), mcpServers: [] })
  await load()
  appendFileSync(file, '{}\n')
  await assert.rejects(client.call('session/prompt', { sessionId }), { code: 'ANTIGRAVITY_UPSTREAM_ERROR' })
  assert.equal(children.length, 2)
  assert.deepEqual(children[1].writes.slice(1).map(m => m.method), ['session/load'])
  assert.equal(client.isSessionLoaded(sessionId), false)
  await load()
  assert.ok(client.isSessionLoaded(sessionId))
})

test('native agy shutdown during stale recycle cannot reopen or prompt the session', async t => {
  let releaseExit
  const { client, cli, children, file, sessionId } = await nativeTranscript(t, 'antigravity-cli', undefined, (child, index) => {
    if (index !== 0) return
    child.kill = signal => {
      child.killed = true
      child.signalCode = signal
      releaseExit = () => child.emit('exit', null, signal)
      return true
    }
  })
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessionId } })
  await client.call('session/load', { sessionId, cwd: process.cwd(), mcpServers: [] })
  appendFileSync(file, '{}\n')
  const rejected = assert.rejects(client.call('session/prompt', { sessionId }), { code: 'ACP_CLOSED' })
  while (!releaseExit) await setImmediate()
  const closing = client.close()
  releaseExit()
  await Promise.all([closing, rejected])
  assert.equal(client.isSessionLoaded(sessionId), false)
  assert.equal(children.length, 1)
})

test('cancelling during a stale recycle prevents the pending agy prompt from starting', async t => {
  let holdLoad
  const { client, cli, children, file, sessionId } = await nativeTranscript(t, 'antigravity-cli', undefined, (child, index) => {
    if (index === 0) return
    child.onWrite = ({ id, method }) => {
      if (method === 'initialize') return
      if (method === 'session/load') {
        holdLoad = () => child.send({ id, result: { sessionId } })
        return
      }
      child.send({ id, result: { sessionId } })
    }
  })
  cli.onWrite = ({ id }) => cli.send({ id, result: { sessionId } })
  await client.call('session/load', { sessionId, cwd: process.cwd(), mcpServers: [] })
  appendFileSync(file, '{}\n')
  const prompt = client.call('session/prompt', { sessionId })
  while (!holdLoad) await setImmediate()
  await client.call('session/cancel', { sessionId })
  holdLoad()
  assert.deepEqual(await prompt, { stopReason: 'cancelled' })
  assert.equal(children.length, 2)
  assert.deepEqual(children[1].writes.slice(1).map(m => m.method), ['session/load'])
  await client.call('session/prompt', { sessionId })
  assert.equal(children[1].writes.at(-1).method, 'session/prompt')
})
