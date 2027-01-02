import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join, toNamespacedPath } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { CodexWorkspaceBridge } from '../src/codex-workspace-bridge.ts'

const denied = { code: 'CODEX_WORKSPACE_PATH_DENIED' }
const offer = path => '[表格](' + pathToFileURL(path) + ')'

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(process.cwd(), 'reply-test-')))
  const old = process.env.CODEX_HOME
  t.after(async () => {
    if (old === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = old
    await rm(home, { recursive: true, force: true })
  })
  process.env.CODEX_HOME = home
  const id = randomUUID()
  const root = join(home, 'project')
  const dir = join(home, 'sessions', '2026', '05', '01')
  const output = join(home, 'outputs')
  for (const path of [root, dir, output]) await mkdir(path, { recursive: true })
  const file = join(output, '月度 报告 (2).xlsx')
  const started = Math.floor(Date.now() / 1000) - 5
  await writeFile(file, 'abcdef')
  const log = join(dir, 'rollout-2026-05-01T08-00-00-' + id + '.jsonl')
  const complete = (text, start = started) => ({
    type: 'event_msg', timestamp: new Date(Math.ceil(Date.now() + 50)).toISOString(),
    payload: { type: 'task_complete', turn_id: 'turn', started_at: start, last_agent_message: text },
  })
  const store = (rows, owner = id) => writeFile(log, [{ type: 'session_meta', payload: { id: owner } }, ...rows]
    .map(r => JSON.stringify(r)).join('\n') + '\n')
  await store([complete(offer(file))])
  function connect() {
    const bridge = new CodexWorkspaceBridge(async () => toNamespacedPath(root), () => false, undefined, undefined,
      async () => toNamespacedPath(log))
    t.after(() => bridge.closeAll())
    const call = async (action, replyDownload, extra = {}) => {
      const args = { workspaceFileScopeId: 'codex:' + id, path: file, replyDownload, ...extra }
      return (await bridge.call('workspaceFiles/' + action, { args }, new AbortController().signal)).value
    }
    return { bridge, call, begin: (path = file) => call('stat', 'begin', { path }) }
  }
  return { ...connect(), id, connect, file, log, output, store, complete }
}

test('one verified version, one phone connection, one chat and one sequential transfer', async t => {
  const { call, begin, connect, bridge, file, output } = await fixture(t)
  await assert.rejects(call('stat'), { ...denied, details: { reason: 'outside-root' } })
  await assert.rejects(call('readBytes'), denied)
  const { downloadId: id, bytes } = await begin()
  assert.ok(id)
  assert.equal(bytes, 6)
  const other = join(output, 'other.xlsx')
  await writeFile(other, 'secret sibling')
  await assert.rejects(connect().call('readBytes', id), denied)
  await assert.rejects(call('readBytes', id, { workspaceFileScopeId: 'codex:' + randomUUID() }), denied)
  await assert.rejects(call('readBytes', id, { path: other }), denied)
  await assert.rejects(begin(other), denied)
  await assert.rejects(call('readBytes'), denied)
  for (const method of ['list', 'read', 'readAll', 'readRelated']) await assert.rejects(call(method, id), denied)
  const part = offset => call('readBytes', id, { range: { offset, length: 3 } })
  assert.equal(Buffer.from((await part(0)).data, 'base64').toString(), 'abc')
  assert.equal(Buffer.from((await part(3)).data, 'base64').toString(), 'def')
  assert.equal((await call('stat', id)).bytes, 6)
  await assert.rejects(part(0), denied)
  await assert.rejects(call('stat', id), denied)
  assert.equal((await stat(file)).size, 6)
  const next = await begin()
  await bridge.closeAll()
  await assert.rejects(call('readBytes', next.downloadId), denied)
})

test('a phone path, a different chat, link text, user text and tool output cannot authorize a file', async t => {
  const { file, store, complete, begin, call } = await fixture(t)
  const text = offer(file)
  await store([complete(text)], randomUUID())
  await assert.rejects(begin(), denied)
  const unrelated = complete(text)
  unrelated.payload.thread_id = randomUUID()
  await store([
    unrelated,
    { type: 'event_msg', payload: { type: 'user_message', message: text } },
    { type: 'response_item', payload: { type: 'function_call_output', output: text } },
    { ...complete(text), type: 'response_item' },
    complete('[' + file + '](https://example.org/other.xlsx)'),
    complete('[' + file + '](other.xlsx)'),
    complete('Nothing to download.'),
  ])
  await assert.rejects(call('stat', 'begin', { path: file, last_agent_message: text, thread: { path: file } }), denied)
  await store([complete(text, Math.floor(Date.now() / 1000) + 100)])
  await assert.rejects(begin(), denied)
  const old = complete(text)
  old.timestamp = new Date(Date.now() - 2000).toISOString()
  await store([old])
  await assert.rejects(begin(), denied)
})

test('the phone and Host understand the same local links, including spaces, parentheses and escaped characters', async t => {
  const { file, complete, store, begin } = await fixture(t)
  for (const answer of [offer(file), '[下载](' + file + ')', '[下载](' + encodeURI(file) + ')',
    '[第 12 行](' + encodeURI(file) + ':12)', '[第 12 行](' + encodeURI(file) + ':12:5)', '[第 12 行](' + encodeURI(file) + '#L12)',
    '已生成：' + file, '结果 `' + file + '`', '```\n' + file + '\n```']) {
    await store([complete(answer)])
    assert.ok((await begin()).downloadId)
  }
})

test('a later edit in this chat is allowed, replacement during transfer and stale ranges are refused', async t => {
  const { begin, file, complete, store, call } = await fixture(t)
  const link = offer(file)
  const first = complete(link)
  const largePhoto = { type: 'event_msg', payload: { type: 'user_message', images: ['x'.repeat(5 * 1024 * 1024)] } }
  await writeFile(file, 'updated')
  await store([first, largePhoto, complete(link)])
  const { downloadId } = await begin()
  await assert.rejects(call('readBytes', downloadId, { range: { offset: 1, length: 1 } }), denied)
  await assert.rejects(call('readBytes', downloadId), denied)
  const next = await begin()
  await call('readBytes', next.downloadId, { range: { offset: 0, length: 1 } })
  await writeFile(file, 'different')
  await assert.rejects(call('readBytes', next.downloadId, { range: { offset: 1, length: 1 } }), denied)
  const now = Date.now()
  await store([complete(link)])
  const expiring = await begin()
  t.mock.method(Date, 'now', () => now + 121000)
  await assert.rejects(call('readBytes', expiring.downloadId), denied)
})

test('the file may be made, changed and linked in different turns, while a change between the turns is refused', async t => {
  const { begin, file, store } = await fixture(t)
  const link = offer(file)
  const made = await stat(file)
  await sleep(100)
  await writeFile(file, 'updated')
  const changed = await stat(file)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 60_000)
  const turn = (from, to) => (text = 'Done.', type = 'task_complete') => ({
    type: 'event_msg', timestamp: new Date(to).toISOString(),
    payload: { type, turn_id: randomUUID(), started_at: from / 1000, last_agent_message: text },
  })
  const making = turn(made.birthtimeMs - 5, made.birthtimeMs + 40)
  const changing = turn(changed.mtimeMs - 5, Math.max(changed.mtimeMs, changed.ctimeMs) + 40)
  const later = turn(now + 10_000, now + 20_000)
  const others = Array.from({ length: 300 }, () => later())
  for (const [what, rows] of Object.entries({
    'asked for the link later': [making(), changing(), ...others, later(link)],
    'stopped while it was made': [making('', 'turn_aborted'), changing(), later(link)],
    'changed without a new link': [making(link), changing()],
    'stopped while it was changed': [making(link), changing('', 'turn_aborted')],
  })) {
    await store(rows)
    assert.ok((await begin()).downloadId, what)
  }
  const refused = async (what, ...rows) => {
    await store(rows)
    await assert.rejects(begin(), denied, what)
  }
  await refused('changed between the turns', making(), later(link))
  await refused('changed after the chat', making(link))
  await refused('made before the chat', changing(), later(link))
  await refused('never linked', making(), changing(), later())
  await refused('not linked in a final reply', making(), changing(), later(link, 'turn_aborted'))
  // Somebody replaced it and kept the dates.
  await sleep(100)
  await rename(file, file + '.old')
  await rename(file + '.old', file)
  await refused('replaced after the chat', making(link), changing())
  await store([making(link), changing(), later(link)])
  assert.ok((await begin()).downloadId, 'linked again')
})

test('even explicit reply links cannot share hidden paths, traversals, directory links or hard links', async t => {
  const { file, store, complete, begin, output } = await fixture(t)
  const hidden = join(output, '.private.xlsx')
  const hard = join(output, 'another.xlsx')
  const folder = join(output, 'nested')
  const redirect = join(output, 'shortcut')
  await writeFile(hidden, 'x')
  await mkdir(folder)
  await writeFile(join(folder, 'example.xlsx'), 'x')
  await symlink(folder, redirect, process.platform === 'win32' ? 'junction' : 'dir')
  await link(file, hard)
  const invalid = [hidden, file, hard, join(redirect, 'example.xlsx')]
  await store([complete(invalid.map(offer).join(' '))])
  for (const path of invalid) await assert.rejects(begin(path), denied)
  await assert.rejects(begin(folder + '/../.private.xlsx'), denied)
  await assert.rejects(begin('//server/share/test.xlsx'), denied)
  await assert.rejects(begin(file + ':alternate.xlsx'), denied)
})
