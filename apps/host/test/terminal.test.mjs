import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ActivityTracker } from '../src/activity-tracker.ts'
import { RemoteTerminalController, RemoteTerminalState } from '../src/remote-terminal-controller.ts'
import { standaloneTerminalSpawner } from '../src/remote-terminal-provider.ts'

const cwd = fileURLToPath(new URL('../', import.meta.url))
function spec(argv) {
  return {
    cwd, argv, cols: 97, rows: 31, terminalType: 'xterm-256color',
    env: { NODE_DISABLE_COMPILE_CACHE: '1' }, signal: new AbortController().signal,
  }
}

async function collect(output) {
  let text = ''
  for await (const data of output) text += data
  return text
}

test('local terminal reads and writes UTF-8, holds drain open, then releases on exit', { timeout: 12000 }, async t => {
  const tracker = new ActivityTracker()
  const spawn = standaloneTerminalSpawner(tracker)
  const request = spec([process.execPath, '-e', `
    process.stdin.once('data', data => {
      process.stdout.write(process.env.TERM + ':' + process.env.COLUMNS + ':' + process.env.LINES + ':' + data)
      process.stderr.write('stderr')
      process.exitCode = 23
      process.stdin.destroy()
    })
  `])
  const terminal = await spawn(request)
  t.after(() => terminal.terminate())
  const received = collect(terminal.output)
  assert.equal(tracker.snapshot().busy_detail.active_terminals, 1)
  assert.equal((await tracker.drain()).can_update, false)
  await assert.rejects(spawn(request), /draining/)
  const pending = tracker.drain(5000)
  await terminal.write('你好')
  assert.equal((await terminal.completed).exitCode, 23)
  const output = await received
  assert.match(output, /xterm-256color:97:31:你好/)
  assert.match(output, /stderr/)
  assert.equal((await pending).can_update, true)
})

test('allocation errors and aborts do not leak active terminals', async () => {
  const tracker = new ActivityTracker()
  const spawn = standaloneTerminalSpawner(tracker)
  const request = spec([join(cwd, 'missing-terminal-executable')])
  await assert.rejects(spawn(request), { code: 'ENOENT' })
  await assert.rejects(spawn({ ...request, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(tracker.snapshot().busy_detail.active_terminals, 0)
})

test('terminal termination reaps the process tree and is idempotent', { timeout: 15000 }, async t => {
  const tracker = new ActivityTracker()
  const spawn = standaloneTerminalSpawner(tracker)
  const terminal = await spawn(spec([process.execPath, '-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
      { stdio: 'ignore', windowsHide: true })
    child.once('spawn', () => console.log(child.pid))
  `]))
  t.after(() => terminal.terminate())
  const iterator = terminal.output[Symbol.asyncIterator]()
  const pid = Number((await iterator.next()).value.trim())
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  process.kill(pid, 0)
  await Promise.all([terminal.terminate(), terminal.terminate()])
  await terminal.completed
  for (let attempt = 0; attempt < 40; attempt++) {
    try { process.kill(pid, 0) } catch (error) {
      assert.equal(error.code, 'ESRCH')
      break
    }
    await delay(25)
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(tracker.snapshot().can_update, true)
})

test('shell discovery and interactive local shell accept input with initial geometry', { timeout: 12000 }, async t => {
  const tracker = new ActivityTracker()
  const spawn = standaloneTerminalSpawner(tracker)
  const shells = await spawn.shells(new AbortController().signal)
  assert.ok(shells.length > 0 && shells.every(shell => isAbsolute(shell.path)))
  const windows = process.platform === 'win32'
  const mac = process.platform === 'darwin'
  // Disable shell autorun/profile scripts and the history in this fixture.
  const request = spec(windows ? [process.env.ComSpec, '/D', '/Q'] : ['/bin/sh', '-i'])
  request.env.ENV = ''
  request.env.BASH_ENV = ''
  request.env.HISTFILE = ''
  const terminal = await spawn(request)
  t.after(() => terminal.terminate())
  const output = collect(terminal.output)
  await terminal.write(windows ? 'echo test-%COLUMNS%-%LINES%\r\nexit\r\n' : `echo test-$COLUMNS-$LINES${mac ? '; stty size; exit 7' : '\nexit'}\n`)
  const { exitCode } = await terminal.completed
  assert.ok((await output).includes('test-97-31'))
  if (mac) assert.deepEqual([(await output).match(/^\d+ \d+(?=\r?$)/mu)?.[0], exitCode], ['31 97', 7])
  assert.equal(tracker.snapshot().can_update, true)
})

test('terminal controller reconnects to the same screen without replaying input and cleans up on dispose', { timeout: 15000 }, async t => {
  const tracker = new ActivityTracker()
  const spawn = standaloneTerminalSpawner(tracker)
  spawn.shells = async () => [{
    name: 'fixture', path: process.execPath,
    args: ['-e', 'let n=0; process.stdin.on("data", data => process.stdout.write(++n + ":" + data))'],
  }]
  const shared = new RemoteTerminalState()
  t.after(() => shared.dispose())
  const controller = () => new RemoteTerminalController(shared, spawn, () => true, (_code, message) => new Error(message))
  const first = controller()
  const signal = new AbortController().signal
  const args = { id: 'one', attachmentId: 'phone' }
  await first.call('terminal/create', 'session', cwd, { request: { id: args.id } }, signal)
  const follow = async owner => (await owner.open('terminal/follow', 'session', args, signal))[Symbol.asyncIterator]()
  const stream = await follow(first)
  assert.equal((await stream.next()).value.type, 'snapshot')
  await first.call('terminal/resize', 'session', cwd, { ...args, cols: 100, rows: 33 }, signal)
  await first.call('terminal/write', 'session', cwd, { ...args, data: 'hello' }, signal)
  let frame
  do { frame = (await stream.next()).value } while (frame.type !== 'output')
  assert.equal(frame.data, '1:hello')
  first.closeAll()
  const next = controller()
  const reattached = await follow(next)
  const snapshot = (await reattached.next()).value
  assert.match(snapshot.screen, /1:hello/)
  assert.equal(snapshot.info.cols, 100)
  assert.equal(snapshot.info.rows, 33)
  assert.equal(tracker.snapshot().busy_detail.active_terminals, 1)
  await shared.dispose()
  assert.equal(tracker.snapshot().can_update, true)
})
