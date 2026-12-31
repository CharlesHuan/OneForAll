import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { discoverExecutables } from '../src/acp/executable-discovery.ts'
import { AcpRemoteGateway, cursorBinaryCandidates } from '../src/acp/gateway.ts'
import { readAntigravityUsage } from '../src/acp/adapters/antigravity-usage.ts'
import { readPortableSummaries, selfTestPortableSqlite } from '../src/acp/adapters/antigravity/portable-sqlite.ts'
import { discoverAntigravitySessions, discoverAntigravityWorkspaces } from '../src/acp/adapters/antigravity/transcript-loader.ts'
import { parseCodexCall } from '../src/codex/method-policy.ts'
import { parseAcpCall } from '../src/acp/method-policy.ts'
import { CodexAppServerClient } from '../src/codex/app-server.ts'
import { groupDesktopThreads, isCodexCatalogThread, normalizeCodexPathForCompare } from '../src/codex/desktop-groups.ts'
import { CodexRemoteDomain, codexBinaryCandidates } from '../src/codex/domain.ts'
import { paginateCodexNativeHistory, projectCodexNativeHistory } from '../src/codex/virtual-history.ts'
import { RpcRouter } from '../src/rpc-router.ts'
import { RpcError } from '../src/safe-error.ts'
import { createRpcRequest, decodeMessage, encodeMessage, MAX_SECURE_MESSAGE_BYTES, rpcErrorPayloadSchema } from '../src/vendor/protocol/index.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const logger = { info() {}, warn() {}, debug() {}, error() {} }
const context = { connectionId: 'first', peerDeviceId: 'phone' }

async function assertHostPolicyDenied(router, endpoint, method, params) {
  const request = createRpcRequest(endpoint, { method, params })
  const response = await router.handle(decodeMessage(encodeMessage(request)))
  const wire = decodeMessage(encodeMessage(response))
  assert.equal(wire.type, 'rpc.error')
  assert.deepEqual(rpcErrorPayloadSchema.parse(wire.payload), {
    requestId: request.id,
    code: 'PERMISSION_DENIED',
    details: { reason: 'host-policy' },
    message: 'This Host requires workspace-write with interactive approval.',
    retryable: false,
  })
}

test('inline SQLite discovers AGY projects and sessions from a read-only snapshot, including committed WAL pages', async t => {
  const folder = await mkdtemp(join(root, '.agy-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  await selfTestPortableSqlite()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(folder, 'main.db'))
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT, step_count INTEGER, last_modified_time TEXT)')
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)')
    for (const n of [1, 2]) {
      const path = join(folder, 'project #' + n)
      await mkdir(path)
      if (n === 2) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
      insert.run('session-' + n, 'Session ' + n, JSON.stringify([pathToFileURL(path).href]), n, '2026-01-0' + n + 'T00:00:00Z')
      await copyFile(join(folder, 'main.db'), join(folder, n === 1 ? 'base.db' : 'live.db'))
    }
    await copyFile(join(folder, 'main.db-wal'), join(folder, 'live.db-wal'))
  } finally { db.close() }
  const base = join(folder, 'base.db')
  const live = join(folder, 'live.db')
  const files = await readdir(folder)
  const before = await Promise.all([live, live + '-wal'].map(file => readFile(file)))
  const project = join(folder, 'project #1')
  const next = join(folder, 'project #2')
  assert.deepEqual(await discoverAntigravityWorkspaces(base, folder, readPortableSummaries), [project])
  assert.deepEqual(await discoverAntigravityWorkspaces(live, folder, readPortableSummaries), [next, project])
  const sessions = await discoverAntigravitySessions(next, 30, folder, live, readPortableSummaries)
  assert.deepEqual(sessions.map(session => session.title), ['Session 2'])
  assert.deepEqual(await readdir(folder), files)
  assert.ok((await readFile(live)).equals(before[0]))
  assert.ok((await readFile(live + '-wal')).equals(before[1]))
  // A damaged final frame must never become authority for a new workspace.
  const corrupted = Buffer.from(before[1])
  corrupted[corrupted.length - 1] ^= 1
  const broken = join(folder, 'broken.db')
  await writeFile(broken, before[0])
  await writeFile(broken + '-wal', corrupted)
  assert.deepEqual(await discoverAntigravityWorkspaces(broken, folder, readPortableSummaries), [project])
})

function fakeBackend(call) {
  return {
    async start() { this.ready = true },
    async close() { this.ready = false },
    isReady() { return this.ready },
    onInbound(handler) { this.emit = handler; return () => {} },
    onUnavailable() { return () => {} },
    async respond() {},
    async respondError() {},
    call,
  }
}

test('native CLI discovery covers PATH, local agy and npm nested, hoisted and legacy vendor packages', async t => {
  const home = await mkdtemp(join(root, '.cli-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const windows = process.platform === 'win32'
  const ext = windows ? '.exe' : ''
  const env = { PATH: join(home, 'path with space'), NPM_CONFIG_PREFIX: join(home, 'npm') }
  const options = { home, env, arch: 'x64', node: join(home, 'bin', 'node' + ext) }
  const pathCli = join(env.PATH, 'codex' + ext)
  const agy = join(home, '.local', 'bin', 'agy' + ext)
  const pathAgy = join(env.PATH, 'agy' + ext)
  const scope = join(env.NPM_CONFIG_PREFIX, windows ? '' : 'lib', 'node_modules', '@openai')
  const target = windows ? 'pc-windows-msvc' : process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl'
  const alias = 'codex-' + process.platform + '-x64'
  const vendors = [join(scope, 'codex', 'node_modules', '@openai', alias), join(scope, alias), join(scope, 'codex')]
    .map(pkg => join(pkg, 'vendor', 'x86_64-' + target, 'codex', 'codex' + ext))
  const bundled = join(home, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin', 'build-id', 'codex.exe')
  const codexFiles = [...(windows ? [bundled] : []), pathCli, ...vendors]
  for (const file of [agy, pathAgy, ...codexFiles]) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '', { mode: 0o700 })
  }
  assert.deepEqual(discoverExecutables('codex', options), codexFiles)
  assert.deepEqual(discoverExecutables('agy', options), [agy, pathAgy])
  assert.deepEqual(cursorBinaryCandidates(pathAgy), [pathAgy])
  assert.deepEqual(codexBinaryCandidates(pathCli), [pathCli])
})

test('Codex stdio client initializes a local subprocess, correlates RPCs and awaits shutdown', async t => {
  let child
  const client = new CodexAppServerClient('test-codex', logger, () => {
    child = spawn(process.execPath, ['-e', `
      const rl = require('node:readline').createInterface({ input: process.stdin })
      let ready = false
      rl.on('line', line => {
        const {id, method} = JSON.parse(line)
        if (method === 'initialized') ready = true
        else console.log(JSON.stringify({ id, result: { ready, method } }))
      })
    `], { windowsHide: true, cwd: root, env: { NODE_DISABLE_COMPILE_CACHE: '1' } })
    return child
  })
  t.after(() => client.close())
  await client.start()
  assert.deepEqual(await client.call('model/list', {}), { ready: true, method: 'model/list' })
  await client.close()
  assert.equal(client.isReady(), false)
  assert.ok(child.exitCode !== null || child.signalCode !== null)
})

for (const kib of [100, 3072]) {
  test(`Codex preserves a ${kib} KiB image prompt's identity on an isolated history page`, () => {
    const url = 'data:image/png;base64,' + Buffer.alloc(kib * 1024, 17).toString('base64')
    const digest = createHash('sha256').update(url).digest('base64url')
    const history = projectCodexNativeHistory({
      id: 'thread',
      turns: [{ id: 'native-turn', status: 'completed', items: [
        { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: 'look' }, { type: 'image', url }] },
        { id: 'item-2', type: 'agentMessage', text: 'reply' },
        { id: 'item-3', type: 'userMessage', content: [{ type: 'text', text: 'continue' }] },
      ] }],
    }, 'codex:thread')
    const latest = paginateCodexNativeHistory(history, { maxMessages: 16 })
    assert.equal(latest.hasMore, true)
    assert.deepEqual(latest.records.map(row => row.event.type), ['assistant/message', 'user/message', 'step/end', 'turn/end'])
    assert.equal(latest.records[0].event.data.codexTurnId, 'native-turn')
    assert.equal(latest.records[1].event.data.codexTurnOpener, false)
    assert.equal(latest.records.at(-1).event.data.nativeTurnId, 'native-turn')
    const older = paginateCodexNativeHistory(history, { beforeSeq: latest.records[0].event.seq, maxMessages: 60 })
    assert.deepEqual(older.records.map(row => row.event.type), ['user/message'])
    const prompt = JSON.parse(JSON.stringify(older)).records[0].event.data
    assert.equal(prompt.id, 'item-1')
    assert.equal(prompt.codexTurnId, 'native-turn')
    assert.equal(prompt.codexTurnOpener, true)
    const image = prompt.content[1]
    assert.equal(image.contentSha256, digest)
    assert.equal(image.attachment.bytes, kib * 1024)
    assert.equal(typeof image.attachment.attachmentId, 'string')
    assert.equal('data' in image, kib === 100)
    assert.equal('url' in image, kib === 100)
  })
}

test('Codex preserves distinct user image digests even in a minimal page stub', () => {
  const pictures = ['QUJD', 'QUJE'].map(data => ({ type: 'image', mediaType: 'image/png', data }))
  const digests = pictures.map(image => createHash('sha256').update('data:image/png;base64,' + image.data).digest('base64url'))
  const history = projectCodexNativeHistory({
    id: 'thread',
    turns: [{ id: 'native-turn', status: 'completed', items: [
      { id: 'first', type: 'userMessage', content: 'look' },
      { id: 'reply', type: 'agentMessage', content: pictures },
      { id: 'second', type: 'userMessage', content: [
        ...pictures, ...Array.from({ length: 20 }, () => ({ type: 'text', text: 'x'.repeat(400) })),
      ] },
    ] }],
  }, 'codex:thread', 'v3')
  const answer = history.entries.find(row => row.event.type === 'assistant/message').event
  assert.equal(answer.data.message.content[0].contentSha256, undefined)
  const page = paginateCodexNativeHistory(history, {
    beforeSeq: answer.seq + 2, maxBytes: 1600, hardMaxBytes: 1600,
  })
  assert.equal(page.records.length, 1)
  const prompt = page.records[0].event.data
  assert.equal(prompt.truncated, true)
  assert.equal(prompt.codexTurnId, 'native-turn')
  assert.equal(prompt.codexTurnOpener, false)
  assert.deepEqual(prompt.content.filter(block => block.type === 'image').map(block => block.contentSha256), digests)
})

test('Codex catalog matches the shared Windows and Python title, scope, archive and grouping cases', async t => {
  const home = await mkdtemp(join(root, '.codex-catalog-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const { settings, projects, threads } = JSON.parse(await readFile(join(root, 'test/codex-catalog.json'), 'utf8'))
  const hostMap = settings['app-server-project-id-by-legacy-project-id-by-host']
  hostMap['local:' + home] = hostMap['local:HOME']
  delete hostMap['local:HOME']
  await writeFile(join(home, '.codex-global-state.json'), JSON.stringify(settings))
  const nativeNames = new Map(projects.map(p => [p.id, p.name]))
  const rows = await groupDesktopThreads(threads.filter(isCodexCatalogThread), nativeNames, home)
  const actual = new Map(rows.map(row => [row.id, {
    project: row.projectId === '__eva_unassigned__' ? '未分组' : row.desktopProjectName ?? nativeNames.get(row.projectId),
    title: row.name,
    archived: row.archived === true,
  }]))
  for (const { id, expected } of threads) assert.deepEqual(actual.get(id) ?? null, expected, id)
  assert.equal(rows.length, threads.filter(row => row.expected !== null).length)
})

test('Codex catalog applies local renames and safe title fallbacks without granting a project', async t => {
  const home = await mkdtemp(join(root, '.codex-title-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const live = new Map([['native', 'Old']])
  const entries = [
    { id: 'indexed', projectId: 'native', name: '# AGENTS.md instructions', preview: 'wrong' },
    { id: 'preview', name: '', preview: '🪐'.repeat(101) },
    { id: 'starter-id', name: '<environment_context>', preview: '<instructions>skip' },
  ]
  const file = join(home, '.codex-global-state.json')
  await writeFile(file, JSON.stringify({
    'local-projects': { local: { name: 'Renamed', rootPaths: [] } },
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + home]: { local: 'native' } },
  }))
  await writeFile(join(home, 'session_index.jsonl'), '{"id":"indexed","thread_name":"old"}\n{"id":"indexed","thread_name":"new"}\n{"id":')
  const data = await groupDesktopThreads(entries, live, home)
  assert.deepEqual(data.map(row => row.name), ['new', '🪐'.repeat(100) + '…', 'Codex 对话 · starter-'])
  assert.equal(data[0].projectId, '__eva_desktop__:local')
  assert.equal(data[0].desktopProjectName, 'Renamed')
  assert.equal(live.get('native'), 'Old')
  await writeFile(file, JSON.stringify({ 'local-projects': {} }))
  assert.equal((await groupDesktopThreads(entries, live, home))[0].projectId, '__eva_unassigned__')
  await writeFile(file, '{}')
  assert.equal((await groupDesktopThreads(entries, live, home))[0].projectId, 'native')
})

test('Codex desktop assignments override paths without exposing synthetic projects as roots', async t => {
  const home = await mkdtemp(join(root, '.codex-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const settings = {
    'local-projects': {
      first: { name: 'First', rootPaths: ['C:\\demo'] },
      second: { name: 'Second', rootPaths: ['\\\\?\\UNC\\NAS\\Repo'] },
    },
    'thread-project-assignments': {
      pinned: { projectKind: 'local', projectId: 'second' },
      none: { projectKind: 'local', projectId: 'second' },
    },
    'projectless-thread-ids': ['none'],
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + home]: { first: 'live' } },
  }
  const legacy = join(home, '.codex-global-state.json')
  await writeFile(legacy, JSON.stringify(settings))
  const input = [
    { id: 'pinned', cwd: 'C:/demo', projectId: 'live' },
    { id: 'none', cwd: 'C:/demo', projectId: 'live' },
    { id: 'inferred', cwd: '\\\\?\\C:\\DeMo\\' },
    { id: 'unc', cwd: '\\\\nas\\repo' },
    { id: 'sibling', cwd: 'C:/demo-other' },
  ]
  const check = async () => {
    const data = await groupDesktopThreads(input, new Map([['live', 'First']]), home)
    assert.deepEqual(data.map(row => row.projectId),
      ['__eva_desktop__:second', '__eva_unassigned__', 'live', '__eva_desktop__:second', '__eva_unassigned__'])
    assert.equal(data[0].desktopProjectName, 'Second')
    assert.equal(data[1].desktopProjectName, undefined)
    assert.equal(input[0].projectId, 'live')
  }
  await check()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, '.codex-global-state.sqlite'))
  try {
    db.exec('create table settings(scope text,key text,value text)')
    const insert = db.prepare("insert into settings values('global',?,?)")
    for (const [key, value] of Object.entries(JSON.parse(await readFile(legacy, 'utf8')))) {
      insert.run(key, JSON.stringify(value))
    }
  } finally { db.close() }
  await writeFile(legacy, '{}')
  await check()
  assert.equal(normalizeCodexPathForCompare('C:/demo/../Else'), 'c:/else')
  assert.notEqual(normalizeCodexPathForCompare('/tmp/Case'), normalizeCodexPathForCompare('/tmp/case'))
})

test('Codex interactive index grants existing threads only, never arbitrary roots, children or stale ids', async t => {
  const outside = dirname(root.replace(/[\\/]+$/, ''))
  const demo = { id: 'demo', name: 'Demo', roots: [{ path: root }] }
  const thread = { id: 'outside', cwd: outside, source: 'vscode', name: 'Indexed' }
  let present = true
  let readCwd = outside
  let projectSupport = true
  const calls = []
  const app = fakeBackend(async (method, params) => {
    calls.push(method)
    if (method === 'account/read') return { requiresOpenaiAuth: false }
    if (method === 'project/list') return { data: projectSupport ? [demo] : [] }
    if (method === 'thread/list') {
      assert.equal(params.useStateDbOnly, true)
      if (!params.modelProviders) return { data: [{ id: 'normal', cwd: root, source: 'cli' }] }
      assert.deepEqual(params.modelProviders, [])
      if (params.archived) return { data: [
        { id: 'archived-ok', cwd: root, source: 'cli', title: 'Legacy title\nSecond line' },
        { id: 'outside-archived', cwd: outside, source: 'vscode' },
        { id: 'active', cwd: root, source: 'vscode', archived: false },
      ] }
      if (!params.cursor) return { data: [
        { id: 'normal', cwd: root, source: 'cli' },
        { id: 'bot', cwd: root, source: 'exec' },
        { id: 'nested', cwd: root, source: 'vscode', parentThreadId: 'normal' },
        { id: 'sub', projectId: demo.id, source: 'cli', threadSource: 'subagent' },
        { id: 'archived-inside', cwd: root, source: 'cli', archived: true },
      ], nextCursor: 'second' }
      return { data: [
        ...(present ? [thread] : []),
        { ...thread, id: 'child', parentThreadId: 'normal' },
        { ...thread, id: 'review', threadSource: 'guardian_review' },
        { ...thread, id: 'automation', source: 'exec' },
        { ...thread, id: 'archived', archived: true },
        { ...thread, id: 'relative', cwd: '..' },
      ] }
    }
    if (method === 'thread/read') return { thread: { ...thread, id: params.threadId, cwd: readCwd } }
    throw new Error('Unexpected Codex method ' + method)
  })
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' }, logger, () => app, [])
  t.after(() => domain.close())
  await domain.start()
  const peer = domain.createPeer(context, async () => {})
  const call = (method, params) => peer.call({ method, params })
  const page = await call('thread/list', { archived: false })
  assert.equal(page.nextCursor, 'second')
  assert.deepEqual(page.data.map(t => t.id), ['normal'])
  assert.equal(page.data[0].archived, false)
  const archived = await call('thread/list', { archived: true })
  assert.deepEqual(archived.data.map(t => t.id), ['archived-ok'])
  assert.equal(archived.data[0].archived, true)
  assert.equal(archived.data[0].name, 'Legacy title')
  assert.equal(archived.data[0].title, undefined)
  const second = await call('thread/list', { archived: false, cursor: page.nextCursor })
  assert.deepEqual(second.data.map(t => t.id), ['outside'])
  assert.equal(second.data[0].source, undefined)
  const read = id => call('thread/read', { threadId: id, includeTurns: false })
  assert.equal((await read(thread.id)).thread.id, thread.id)
  await assert.rejects(read('unknown'), { code: 'CODEX_THREAD_NOT_ALLOWED' })
  await assert.rejects(read('child'), { code: 'CODEX_THREAD_NOT_ALLOWED' })
  await assert.rejects(domain.resolveThreadWorkspace(context.connectionId, thread.id), { code: 'CODEX_THREAD_UNAVAILABLE' })
  await assert.rejects(call('thread/fork', { threadId: thread.id }), { code: 'CODEX_PATH_NOT_ALLOWED' })
  await assert.rejects(call('thread/start', { cwd: outside }), { code: 'CODEX_PATH_NOT_ALLOWED' })
  await assert.rejects(call('dsh/directoryList', { path: outside }), { code: 'CODEX_PATH_NOT_ALLOWED' })
  assert.equal(calls.includes('thread/fork') || calls.includes('thread/start'), false)
  readCwd = dirname(outside)
  await assert.rejects(read(thread.id), { code: 'CODEX_THREAD_NOT_ALLOWED' })
  readCwd = outside
  present = false
  await assert.rejects(read(thread.id), { code: 'CODEX_THREAD_NOT_ALLOWED' })
  present = true
  projectSupport = false
  assert.equal((await call('thread/list', {})).data[0].projectId, undefined)
  assert.equal((await call('thread/list', { cursor: 'second' })).data[0].projectId, '__eva_unassigned__')
  assert.equal((await read(thread.id)).thread.id, thread.id)
  await assert.rejects(call('thread/start', { cwd: outside }), { code: 'CODEX_PATH_NOT_ALLOWED' })
})

test('Codex keeps a confirmed selection only for the same thread and live connection', async t => {
  const project = { id: 'project', name: 'Demo', roots: [{ path: root }] }
  const thread = { id: 'selected', cwd: root, projectId: project.id, status: { type: 'active' } }
  const threadId = thread.id
  const resumes = [], turns = []
  let persisted = true
  const app = fakeBackend(async (method, params) => {
    switch (method) {
      case 'account/read': return { requiresOpenaiAuth: false }
      case 'project/list': return { data: [project] }
      case 'thread/list': return { data: [thread] }
      case 'thread/read': return { thread }
      case 'thread/goal/get': return { goal: null }
      case 'thread/unsubscribe': return { status: 'notLoaded' }
      case 'thread/settings/update':
        if (!persisted) throw new RpcError('CODEX_UPSTREAM_ERROR', 'not persisted yet')
        return {}
      case 'thread/resume':
        resumes.push(params)
        if (!persisted) throw new RpcError('CODEX_UPSTREAM_ERROR', 'not persisted yet')
        return { thread, approvalPolicy: params.approvalPolicy ?? 'never', sandbox: params.sandbox ?? 'danger-full-access' }
      case 'thread/start': return { thread, approvalPolicy: params.approvalPolicy, sandbox: params.sandbox }
      case 'turn/start': turns.push(params); return { turn: { id: 'turn' } }
      default: throw new Error('Unexpected Codex call ' + method)
    }
  })
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' }, logger,
    () => app, [], 0, 0, 60, undefined, undefined, async () => ({ state: 'not_detected', processes: [] }), true)
  t.after(() => domain.close())
  await domain.start()
  const peer = domain.createPeer(context, async () => {})
  const other = domain.createPeer({ connectionId: 'other', peerDeviceId: 'other-phone' }, async () => {})
  const resume = (client, permissionPreset) => client.call({ method: 'thread/resume', params: { threadId, permissionPreset } })
  await peer.call({ method: 'thread/start', params: { cwd: root, permissionPreset: 'danger-full-access' } })
  await resume(peer)
  assert.equal('sandbox' in resumes.at(-1), false)
  await resume(other)
  assert.equal(resumes.at(-1).sandbox, 'workspace-write')
  await resume(peer)
  assert.equal(resumes.at(-1).sandbox, 'workspace-write')
  await resume(peer, 'danger-full-access')
  await resume(peer, 'workspace-write')
  await resume(peer)
  assert.equal(resumes.at(-1).sandbox, 'workspace-write')
  persisted = false
  await assert.rejects(resume(peer, 'danger-full-access'), { code: 'CODEX_UPSTREAM_ERROR' })
  persisted = true
  await resume(peer)
  assert.equal(resumes.at(-1).sandbox, 'workspace-write')
  await resume(peer, 'danger-full-access')
  await resume(peer)
  assert.equal('approvalPolicy' in resumes.at(-1), false)
  await peer.call({ method: 'turn/start', params: {threadId, input: [{type: 'text', text: 'continue'}]} })
  assert.equal('sandboxPolicy' in turns[0], false)
  await peer.closeAll()
  const reconnected = domain.createPeer(context, async () => {})
  await resume(reconnected)
  assert.equal(resumes.at(-1).sandbox, 'workspace-write')
})

test('Codex thread summaries, resumes and forks stay small even if Codex sends turns', async t => {
  const picture = 'data:image/png;base64,' + 'A'.repeat(MAX_SECURE_MESSAGE_BYTES)
  const turns = [{ id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', id: 'item-1', content: [{ type: 'image', url: picture }] }] }]
  const thread = { id: 'thread-1', cwd: root, projectId: 'project', name: 'Pictures', status: { type: 'idle' }, turns }
  const permission = { approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' }, model: 'test-model' }
  const calls = []
  let resumed = { ...thread }
  const app = fakeBackend(async (method, params) => {
    calls.push([method, params.excludeTurns])
    switch (method) {
      case 'account/read': return { requiresOpenaiAuth: false }
      case 'project/list': return { data: [{ id: 'project', name: 'Demo', roots: [{ path: root }] }] }
      case 'thread/list': return { data: [] }
      case 'thread/read': return { thread }
      case 'thread/settings/update': return {}
      case 'thread/resume':
        if (resumed === undefined) throw new RpcError('CODEX_UPSTREAM_ERROR', 'already loaded')
        return { thread: resumed, ...permission }
      case 'thread/fork': return { thread: { ...thread, id: 'thread-2' }, ...permission }
      case 'thread/goal/get': return { goal: null }
      case 'thread/unsubscribe': return { status: 'notLoaded' }
      default: throw new Error('Unexpected Codex call ' + method)
    }
  })
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' }, logger,
    () => app, [], 0, 0, 60, undefined, undefined, async () => ({ state: 'not_detected', processes: [] }))
  t.after(() => domain.close())
  await domain.start()
  const router = new RpcRouter(undefined, logger, undefined, undefined, undefined, domain.createPeer(context, async () => {}))
  const call = async (method, params) => {
    const reply = await router.handle(createRpcRequest('codex.app.call', { method, params: { threadId: thread.id, ...params } }))
    return { ...reply.payload, bytes: encodeMessage(reply).byteLength }
  }
  const metadata = { ...thread, turns: [] }
  for (const [method, expected] of [['thread/resume', metadata], ['thread/fork', { ...metadata, id: 'thread-2' }]]) {
    const { result, bytes } = await call(method)
    assert.deepEqual(result, { thread: expected, ...permission })
    assert.ok(bytes < 1_000)
    assert.deepEqual(calls.filter(([name]) => name === method), [[method, true]])
  }
  // Changing the permission, and a thread that Codex has loaded already, are answered with what was read to check the access.
  const { result: changed } = await call('thread/resume', { permissionPreset: 'workspace-write' })
  assert.deepEqual([changed.thread, changed.approvalPolicy], [metadata, 'on-request'])
  resumed = undefined
  assert.deepEqual((await call('thread/resume')).result, { thread: metadata })
  for (const options of [{}, { includeTurns: false }]) {
    const read = await call('thread/read', options)
    assert.ok(read.bytes < 2048, 'Summary reads must not echo photos or turns')
    assert.deepEqual(read.result, { thread: metadata })
  }
  // The check comes first, and a history that was asked for keeps its turns.
  resumed = { ...thread, projectId: 'other', cwd: join(root, '..') }
  assert.equal((await call('thread/resume')).code, 'CODEX_THREAD_NOT_ALLOWED')
  assert.deepEqual((await call('thread/read', { includeTurns: true })).result, { thread })
})

for (const elevated of [false, true]) test('Codex history, permissions and detached approvals, full access ' + elevated, async t => {
  const threadId = 'test-thread'
  const project = { id: 'project', name: 'Demo', roots: [{ path: root }] }
  const thread = { id: threadId, cwd: root, projectId: project.id, status: { type: 'active' } }
  const quota = { usedPercent: 25, windowDurationMins: 300 }
  const prompts = []
  const app = fakeBackend(async (method, params) => {
    switch (method) {
      case 'account/read': return { requiresOpenaiAuth: false }
      case 'account/rateLimits/read': return { rateLimits: { primary: quota } }
      case 'project/list': return { data: [project] }
      case 'thread/list': return { data: [thread] }
      case 'thread/read':
      case 'thread/resume': return { thread }
      case 'thread/goal/get': return { goal: null }
      case 'thread/unsubscribe': return { status: 'notLoaded' }
      case 'thread/turns/list': return { data: [{
        id: 'history', status: 'completed', itemsView: 'full',
        items: [
          { type: 'userMessage', id: 'user', text: 'hello' },
          { type: 'subAgentActivity', id: 'task', agentThreadId: 'worker', kind: 'started' },
          { type: 'subAgentActivity', id: 'result', agentThreadId: 'worker', kind: 'completed' },
          { type: 'agentMessage', id: 'assistant', text: 'done' },
        ],
      }] }
      case 'turn/start': prompts.push(params); return { turn: { id: 'turn' } }
      default: throw new Error('Unexpected Codex call ' + method)
    }
  })
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' }, logger,
    () => app, [], 0, 0, 60, undefined, undefined, async () => ({ state: 'not_detected', processes: [] }), elevated)
  t.after(() => domain.close())
  await domain.start()
  const peer = domain.createPeer(context, async () => {})
  const call = (method, params = {}) => peer.call({ method, params })
  assert.deepEqual((await call('project/list')).data, [project])
  assert.equal((await call('thread/list')).data[0].id, threadId)
  assert.deepEqual((await call('account/rateLimits/read')).windows, [quota])
  const history = await call('dsh/sessionHistory', { threadId })
  const events = history.records.map(record => record.event)
  assert.equal(events.filter(event => event.type === 'tool/call' && event.data.name === 'codex.subagent').length, 1)
  assert.ok(events.some(event => event.type === 'assistant/message'))
  await call('thread/resume', { threadId, model: 'test-model' })
  const turn = { threadId, input: [{ type: 'text', text: 'continue' }], model: 'test-model', serviceTierForTurn: 'priority' }
  const explicit = { ...turn, permissionPreset: 'danger-full-access' }
  if (!elevated) {
    const router = new RpcRouter(undefined, logger, undefined, undefined, undefined, peer)
    const permissionPreset = explicit.permissionPreset
    await assertHostPolicyDenied(router, 'codex.app.call', 'thread/start', { cwd: root, permissionPreset })
    await assertHostPolicyDenied(router, 'codex.app.call', 'thread/resume', { threadId, permissionPreset })
    await assertHostPolicyDenied(router, 'codex.app.call', 'turn/start', explicit)
  }
  await call('turn/start', elevated ? explicit : turn)
  assert.equal(prompts[0].model, 'test-model')
  assert.equal(prompts[0].approvalPolicy, elevated ? 'never' : 'on-request')
  assert.equal(prompts[0].sandboxPolicy.type, elevated ? 'dangerFullAccess' : 'workspaceWrite')
  if (!elevated) assert.equal(prompts[0].sandboxPolicy.networkAccess, false)
  assert.equal('permissionPreset' in prompts[0], false)
  assert.equal(prompts[0].serviceTierForTurn, 'priority')
  assert.equal((await call('dsh/threadWriterStatus', { threadId })).remoteOwner, 'this_device')
  await peer.closeAll()
  app.emit({ kind: 'request', id: 1, method: 'item/fileChange/requestApproval', params: { threadId } })
  await setImmediate()
  assert.deepEqual(domain.activity(), { active_turns: 1, pending_approvals: 1 })
  domain.createPeer({ ...context, connectionId: 'second' }, async () => {})
  app.emit({ kind: 'notification', method: 'serverRequest/resolved', params: { threadId, requestId: 1 } })
  app.emit({ kind: 'notification', method: 'turn/completed', params: { threadId, turn: { id: 'turn' } } })
  await setImmediate()
  assert.deepEqual(domain.activity(), { active_turns: 0, pending_approvals: 0 })
  assert.equal(prompts.length, 1)
})

/** One running Codex chat, the phones that open it and what they get to see of its approvals. */
async function codexApprovals(t) {
  const threadId = 'test-thread'
  const thread = { id: threadId, cwd: root, projectId: 'project', status: { type: 'active' } }
  const held = []
  let holding = false
  const app = fakeBackend(async method => {
    if (holding && method.startsWith('turn/')) await new Promise((accept, refuse) => held.push({ accept, refuse }))
    switch (method) {
      case 'account/read': return { requiresOpenaiAuth: false }
      case 'project/list': return { data: [{ id: 'project', name: 'Demo', roots: [{ path: root }] }] }
      case 'thread/list': return { data: [thread] }
      case 'thread/read': return { thread }
      case 'thread/goal/get': return { goal: null }
      case 'thread/unsubscribe': return { status: 'notLoaded' }
      case 'turn/start': return { turn: { id: 'turn' } }
      case 'turn/steer': return { turnId: 'turn' }
      default: throw new Error('Unexpected Codex call ' + method)
    }
  })
  // Codex takes its time with a turn: do something else before it accepts or refuses the call.
  const meanwhile = async (call, action, outcome) => {
    holding = true
    const settled = call().then(() => undefined, error => error)
    while (held.length === 0) await setImmediate()
    holding = false
    await action()
    held.pop()[outcome](new Error('Refused by Codex'))
    return settled
  }
  const answers = []
  const settle = id => app.emit({ kind: 'notification', method: 'serverRequest/resolved', params: { threadId, requestId: id } })
  // Codex reports every settled request, also the ones this Host refused by itself.
  app.respond = async (id, { decision }) => { answers.push([id, decision]); settle(id) }
  app.respondError = async id => settle(id)
  const domain = new CodexRemoteDomain({ enabled: true, binary: 'test-codex' }, logger,
    () => app, [], 0, 0, 60, undefined, undefined, async () => ({ state: 'not_detected', processes: [] }))
  t.after(() => domain.close())
  await domain.start()
  const connect = async (connectionId, peerDeviceId = 'phone', beforeCard = async () => {}) => {
    const cards = []
    const resolved = []
    const peer = domain.createPeer({ connectionId, peerDeviceId }, async (_, { frame }) => {
      if (frame?.method === 'item/commandExecution/requestApproval') {
        await beforeCard(cards.length)
        cards.push(frame.params)
      }
      if (frame?.method === 'serverRequest/resolved') resolved.push(frame.params.requestHandle)
    })
    await peer.openStream({ streamId: 'chat', threadId })
    return {
      peer, cards, resolved,
      commands: () => cards.map(card => card.command),
      answer: (card, decision) => peer.respond({ requestHandle: card.requestHandle, decision }),
      start: () => peer.call({ method: 'turn/start', params: { threadId, input: [{ type: 'text', text: 'go' }] } }),
      steer: () => peer.call({ method: 'turn/steer', params: { threadId, input: [{ type: 'text', text: 'more' }], expectedTurnId: 'turn' } }),
    }
  }
  const ask = async (id, method = 'item/commandExecution/requestApproval') => {
    app.emit({ kind: 'request', id, method, params: { threadId, turnId: 'turn', command: 'test ' + id } })
    await setImmediate()
  }
  const turn = async (method, id) => {
    app.emit({ kind: 'notification', method, params: { threadId, turn: { id } } })
    await setImmediate()
  }
  return { domain, answers, settle, connect, ask, turn, meanwhile }
}

test('Codex approvals reach every open chat that may answer, and each resolved message names its approval', async t => {
  const { domain, answers, connect, ask, turn } = await codexApprovals(t)
  const first = await connect('first')
  await first.start()
  await turn('turn/started', 'turn')
  await first.peer.closeAll()
  // The same phone is back in the chat before Codex asks.
  const second = await connect('second')
  await ask(1)
  assert.deepEqual(second.commands(), ['test 1'])
  await ask(2)
  await ask(3, 'item/tool/requestUserInput')
  assert.deepEqual(second.resolved, [])
  assert.deepEqual(domain.activity(), { active_turns: 1, pending_approvals: 2 })
  // The older one was answered first. The message must not be taken for the newer one.
  await second.answer(second.cards[0], 'accept')
  await setImmediate()
  assert.deepEqual(answers, [[1, 'accept']])
  assert.deepEqual(second.resolved, [second.cards[0].requestHandle])

  // The answer made this phone the owner. Another device gets the approval only when the owner is gone.
  const other = await connect('other', 'tablet')
  await ask(4)
  assert.deepEqual(second.commands(), ['test 1', 'test 2', 'test 4'])
  assert.deepEqual(other.cards, [])
  await assert.rejects(other.answer(second.cards[1], 'accept'), { code: 'CODEX_TURN_OWNED' })
  await second.peer.closeAll()
  await setImmediate()
  assert.deepEqual(other.commands(), ['test 2', 'test 4'])
  for (const card of [...other.cards].reverse()) await other.answer(card, 'decline')
  await setImmediate()
  assert.deepEqual(answers.slice(1), [[4, 'decline'], [2, 'decline']])
  assert.deepEqual(other.resolved, other.cards.map(card => card.requestHandle).reverse())
  await turn('turn/completed', 'turn')

  // Codex starts the next turn of a goal by itself, nobody disconnected.
  const third = await connect('third')
  await turn('turn/started', 'next')
  await ask(5)
  for (const { cards } of [third, other]) assert.equal(cards.at(-1).command, 'test 5')
  await other.answer(other.cards.at(-1), 'accept')
  await setImmediate()
  assert.deepEqual(third.resolved, [third.cards[0].requestHandle])
  await assert.rejects(third.answer(third.cards[0], 'accept'), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.equal(answers.filter(([id]) => id === 5).length, 1)
})

test('Codex approvals that arrive or are settled while a chat is opened are not lost', async t => {
  const { settle, connect, ask, turn } = await codexApprovals(t)
  await turn('turn/started', 'turn')
  const first = await connect('first')
  await ask(1)
  await ask(2)
  await first.peer.closeAll()
  const second = await connect('second', 'phone', async shown => {
    if (shown !== 0) return
    settle(1)
    await ask(3)
  })
  assert.deepEqual(second.commands(), ['test 1', 'test 2', 'test 3'])
  assert.deepEqual(second.resolved, [second.cards[0].requestHandle])
})

test('A phone that returns over another relay keeps its Codex turn and approvals before the old connection ends', async t => {
  const { answers, connect, ask, turn } = await codexApprovals(t)
  const old = await connect('old')
  await old.start()
  await turn('turn/started', 'turn')
  await ask(1)
  const tablet = await connect('tablet', 'tablet')
  const back = await connect('back')
  await ask(2)
  assert.deepEqual([old.commands(), back.commands(), tablet.commands()], [['test 1'], ['test 1', 'test 2'], []])
  await old.peer.closeAll()
  await setImmediate()
  await back.answer(back.cards[0], 'accept')
  assert.deepEqual(answers, [[1, 'accept']])

  // Both connections had the chat open before the first one was used once more.
  const again = await connect('again')
  await back.steer()
  await ask(3)
  assert.deepEqual([back.commands().at(-1), again.commands()], ['test 3', ['test 2']])
  await again.steer()
  await back.peer.closeAll()
  await setImmediate()
  assert.deepEqual(again.commands(), ['test 2', 'test 3'])
  await again.answer(again.cards[1], 'decline')
  assert.deepEqual(answers.at(-1), [3, 'decline'])
  assert.deepEqual(tablet.cards, [])
})

test('An old connection that fails late only refuses the approvals that are still its own', async t => {
  const { answers, connect, ask, turn } = await codexApprovals(t)
  let fail
  const sending = new Promise((_, refuse) => { fail = refuse })
  const old = await connect('old', 'phone', () => sending)
  await old.start()
  await turn('turn/started', 'turn')
  await ask(1)
  assert.deepEqual(old.cards, [])
  // The phone switches to another relay while the old one still tries to send the approval.
  const back = await connect('back', 'phone', shown => { if (shown === 1) throw new Error('Not sent') })
  assert.deepEqual(back.commands(), ['test 1'])
  await old.peer.closeAll()
  fail(new Error('Not sent'))
  await setImmediate()
  assert.deepEqual(answers, [])
  await back.answer(back.cards[0], 'accept')
  assert.deepEqual(answers, [[1, 'accept']])
  // Nobody else can have seen this one.
  await ask(2)
  assert.deepEqual(answers.slice(1), [[2, 'decline']])
})

test('A turn that changes its connection while Codex decides about a call follows the decision', async t => {
  const { connect, ask, turn, meanwhile } = await codexApprovals(t)
  const tablet = await connect('tablet', 'tablet')
  const old = await connect('old')
  let back
  // The old connection ends, but Codex has started the turn: it belongs to the phone.
  assert.equal((await meanwhile(old.start, async () => {
    back = await connect('back')
    await old.peer.closeAll()
  }, 'accept')).code, 'CODEX_CONNECTION_CLOSED')
  await assert.rejects(tablet.start(), { code: 'CODEX_TURN_OWNED' })
  await ask(1)
  assert.deepEqual([back.commands(), tablet.commands()], [['test 1'], []])
  await back.answer(back.cards[0], 'accept')

  // A refused message does not give the turn back to a connection that the phone has left.
  let again
  assert.ok(await meanwhile(back.steer, async () => { again = await connect('again') }, 'refuse'))
  let last
  assert.ok(await meanwhile(back.steer, async () => { last = await connect('last') }, 'refuse'))
  await ask(2)
  assert.deepEqual([back.commands(), again.commands(), last.commands()], [['test 1'], [], ['test 2']])
  await last.answer(last.cards[0], 'accept')
  await turn('turn/completed', 'turn')

  // Without a turn nobody keeps the chat from the tablet.
  assert.ok(await meanwhile(last.start, () => connect('next'), 'refuse'))
  await tablet.start()
})

for (const enabled of [false, true]) test('Antigravity quota, workspace, detached prompts, auto-approval ' + enabled, async t => {
  const command = 'test-agy'
  const backend = 'antigravity'
  const sessionId = 'test-conversation'
  const usage = await readAntigravityUsage(command, {
    force: true,
    exec: async (file, args) => {
      assert.equal(file, command)
      assert.deepEqual(args, ['usage', '--json'])
      return { stdout: JSON.stringify({ groups: [{ name: 'test', buckets: [{ remaining_fraction: 0.72 }] }] }) }
    },
  })
  assert.equal(usage.groups[0].buckets[0].remainingPercent, 72)
  let finish
  let promptCount = 0
  const acp = fakeBackend(async method => {
    if (method === 'session/new') return { sessionId }
    if (method === 'session/prompt') {
      promptCount++
      return new Promise(resolve => { finish = resolve })
    }
    throw new Error('Unexpected ACP call ' + method)
  })
  const gateway = new AcpRemoteGateway({
    enabled: true, backends: [{ id: backend, enabled: true, command, args: ['acp'] }],
  }, logger, () => acp, undefined, undefined, undefined, undefined, undefined, undefined, undefined, enabled)
  t.after(() => gateway.close())
  await gateway.start()
  const peer = gateway.createPeer(context, async () => {})
  assert.deepEqual(await peer.call({ method: 'dsh/usage', params: { backend } }), usage)
  const workspace = await peer.call({ method: 'dsh/workspaceCreate', params: { backend, path: root, title: 'Test' } })
  assert.equal(workspace.title, 'Test')
  assert.equal((await peer.call({ method: 'session/new', params: { backend, cwd: root } })).sessionId, sessionId)
  const select = preset => peer.call({ method: 'dsh/selectPermission', params: { backend, sessionId, preset } })
  const replies = []
  acp.respond = async (...args) => { replies.push(args) }
  const options = [{ optionId: 'no', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' }]
  if (enabled) {
    await select('danger-full-access')
    acp.emit({ kind: 'request', id: 2, method: 'session/request_permission', params: { sessionId, options } })
    await setImmediate()
    assert.deepEqual(replies, [[2, { outcome: { outcome: 'selected', optionId: 'yes' } }]])
    assert.equal(await gateway.workspaceStore.getSessionPermission(sessionId), undefined)
    await select('workspace-write')
    assert.equal(gateway.autoApproveOwners.has(sessionId), false)
    await select('danger-full-access')
  } else {
    const router = new RpcRouter(undefined, logger, undefined, undefined, undefined, undefined, peer)
    await assertHostPolicyDenied(router, 'agent.acp.call', 'dsh/selectPermission', {
      backend, sessionId, preset: 'danger-full-access',
    })
    assert.equal(gateway.autoApproveOwners.has(sessionId), false)
  }
  const prompt = { method: 'session/prompt', params: { backend, sessionId, prompt: [{ type: 'text', text: 'hello' }] } }
  assert.equal((await peer.call(prompt)).accepted, true)
  await assert.rejects(peer.call(prompt), { code: 'PROMPT_IN_PROGRESS' })
  await peer.closeAll()
  assert.equal(gateway.autoApproveOwners.has(sessionId), false)
  acp.emit({
    kind: 'request', id: 3, method: 'session/request_permission',
    params: { sessionId, options },
  })
  await setImmediate()
  assert.deepEqual(gateway.activity(), { active_turns: 1, pending_approvals: 1 })
  const frames = []
  const next = gateway.createPeer({ ...context, connectionId: 'next' }, async (_, data) => frames.push(data.frame))
  await next.openStream({ sessionId, streamId: 'reconnected' })
  const approval = frames.find(frame => frame.method === 'session/request_permission')
  assert.ok(approval)
  await next.respond({ requestHandle: approval.params.requestHandle, decision: 'reject-once' })
  assert.deepEqual(gateway.activity(), { active_turns: 1, pending_approvals: 0 })
  finish({ stopReason: 'end_turn' })
  await setImmediate()
  assert.equal(gateway.activity().active_turns, 0)
  assert.equal(promptCount, 1)
})

test('malformed permission requests remain invalid, even when requesting full access', () => {
  const threadId = 'thread'
  const sessionId = 'session'
  const preset = 'danger-full-access'
  assert.throws(() => parseCodexCall('thread/start', { cwd: '', permissionPreset: preset }), { code: 'INVALID_MESSAGE' })
  assert.throws(() => parseCodexCall('thread/resume', { threadId, permissionPreset: 'unknown' }), { code: 'INVALID_MESSAGE' })
  assert.throws(() => parseCodexCall('turn/start', { threadId, input: [], permissionPreset: preset }), { code: 'INVALID_MESSAGE' })
  assert.throws(() => parseAcpCall('dsh/selectPermission', { sessionId: '', preset }), { code: 'INVALID_MESSAGE' })
  assert.throws(() => parseAcpCall('dsh/selectPermission', { sessionId, preset: 'unknown' }), { code: 'INVALID_MESSAGE' })
  for (const modeId of ['auto', 'bypassPermissions', 'yolo', 'acceptEdits']) {
    assert.throws(() => parseAcpCall('session/set_mode', { sessionId, modeId }), { code: 'INVALID_MESSAGE' })
  }
  assert.doesNotThrow(() => parseCodexCall('thread/resume', { threadId, permissionPreset: 'workspace-write' }))
  assert.doesNotThrow(() => parseAcpCall('dsh/selectPermission', { sessionId, preset: 'workspace-write' }))
  assert.doesNotThrow(() => parseAcpCall('session/set_mode', { sessionId, modeId: 'plan' }))
  assert.throws(() => parseAcpCall('session/set_mode', { sessionId, modeId: 'auto' }, true), { code: 'INVALID_MESSAGE' })
  assert.throws(() => parseCodexCall('thread/resume', { threadId, sandbox: preset }, true), { code: 'INVALID_MESSAGE' })
})
