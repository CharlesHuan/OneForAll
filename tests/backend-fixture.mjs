// The Host bundle is unmodified. Replace only the two external executables, so
// app-server/ACP subprocess startup, JSONL parsing and lifetimes are exercised.
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(import.meta.url)
const cwd = process.env.EVA_E2E_WORKSPACE
if (!cwd || !process.permission) throw new Error('Run via tests/test_backend_e2e.py')

if (process.argv[1] === file) {
  await serve(process.argv[2], process.argv.slice(3))
} else {
  if (cwd !== join(process.cwd(), 'Demo') || process.env.PATH !== process.cwd()) {
    throw new Error('Expected an isolated profile')
  }
  const block = () => { throw Object.assign(new Error('No external programs in this test'), { code: 'ENOENT' }) }
  const spawn = childProcess.ChildProcess.prototype.spawn
  childProcess.ChildProcess.prototype.spawn = function (options) {
    const name = basename(options.file).toLowerCase().replace(/\.exe$/, '')
    if (name === 'codex' || name === 'agy') {
      return spawn.call(this, { ...options, file: process.execPath, windowsVerbatimArguments: false,
        args: [process.execPath, '--permission', '--allow-fs-read=' + file, file, name, ...options.args.slice(1)] })
    }
    // The Windows Host atomically creates its own files with protected DACLs.
    if (process.platform === 'win32' && name === 'powershell' &&
        options.args.some(arg => arg.includes('$env:EVA_PRIVATE_TEMP')) &&
        options.envPairs.some(pair => pair.startsWith('EVA_PRIVATE_TEMP='))) {
      return spawn.call(this, options)
    }
    block()
  }
  childProcess.spawnSync = childProcess.execSync = childProcess.execFileSync = block
  syncBuiltinESMExports()
}

// Same protocol shapes as apps/host/test/{backends,antigravity-alignment}.test.mjs.
// No network, model, disk state, tools or command execution in either agent.
async function serve(agent, args) {
  if (args[0] !== (agent === 'codex' ? 'app-server' : 'acp')) throw new Error('Unexpected CLI')
  if (args.includes('--help')) return
  const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  const project = { id: 'fixture-project', name: 'Demo', roots: [{ path: cwd }] }
  const threadId = 'fixture-thread'
  const thread = { id: threadId, cwd, projectId: project.id, name: 'Demo conversation', status: { type: 'idle' } }
  // This agent sends all turns with every thread, whatever it was asked for. With these pictures they fit into no message.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const picture = fill => ({ type: 'image',
    url: 'data:image/png;base64,' + Buffer.concat([png, Buffer.alloc(1_650_000 - png.length, fill)]).toString('base64') })
  const turns = [{ id: 'history', status: 'completed', itemsView: 'full', items: [
    { type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'hello' }, picture(1), picture(2)] },
    { type: 'agentMessage', id: 'assistant', text: 'history reply' },
  ] }]
  const turnId = 'fixture-turn'
  const requestId = 'fixture-approval'
  let prompt
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line)
    if (id === undefined) continue
    const reply = result => send({ id, result })
    const error = () => send({ id, error: { code: -32601, message: 'Unsupported offline request' } })
    if (agent === 'agy') {
      switch (method) {
        case 'initialize': reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }); break
        case 'session/list': reply({ sessions: [{ sessionId: 'agy-demo', cwd, title: 'Demo ACP' }] }); break
        case 'session/new': reply({ sessionId: 'agy-new' }); break
        case 'session/load':
          send({ method: 'session/update', params: { sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'previous ACP reply' } } } })
          reply({ sessionId: params.sessionId })
          break
        case 'session/prompt':
          send({ method: 'session/update', params: { sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP: ' + params.prompt[0].text } } } })
          reply({ stopReason: 'end_turn' })
          break
        default: error()
      }
      continue
    }
    if (method === undefined && id === requestId && prompt) {
      const item = { type: 'agentMessage', id: 'answer',
        text: result?.decision === 'accept' ? 'Approved: ' + prompt : 'Declined' }
      const turn = { id: turnId, status: 'completed', itemsView: 'full', items: [
        { type: 'userMessage', id: 'question', text: prompt }, item,
      ] }
      turns.unshift(turn)
      prompt = undefined
      send({ method: 'serverRequest/resolved', params: { threadId, requestId } })
      send({ method: 'item/completed', params: { threadId, turnId, item } })
      send({ method: 'turn/completed', params: { threadId, turn } })
      continue
    }
    switch (method) {
      case 'initialize': reply({ userAgent: 'offline' }); break
      case 'account/read': reply({ requiresOpenaiAuth: false }); break
      case 'project/list': reply({ data: [project] }); break
      case 'thread/list': reply({ data: [thread] }); break
      case 'thread/start':
        if (params.cwd !== cwd || params.approvalPolicy !== 'on-request' || params.sandbox !== 'workspace-write') error()
        else reply({ thread: { ...thread, id: 'new-thread' }, approvalPolicy: params.approvalPolicy, sandbox: params.sandbox })
        break
      case 'thread/settings/update':
        if (params.threadId !== threadId || params.approvalPolicy !== 'on-request' ||
            params.sandboxPolicy?.type !== 'workspaceWrite' || params.sandboxPolicy.networkAccess) error()
        else reply({})
        break
      case 'thread/read':
      case 'thread/resume': reply({ thread: { ...thread, turns: [...turns].reverse() } }); break
      case 'thread/goal/get': reply({ goal: null }); break
      case 'thread/unsubscribe': reply({ status: 'notLoaded' }); break
      case 'thread/turns/list': reply({ data: turns }); break
      case 'turn/start':
        if (params.threadId !== threadId || params.approvalPolicy !== 'on-request' ||
            params.sandboxPolicy?.type !== 'workspaceWrite' || params.sandboxPolicy.networkAccess) {
          error()
          break
        }
        prompt = params.input[0].text
        reply({ turn: { id: turnId } })
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } })
        send({ id: requestId, method: 'item/fileChange/requestApproval',
          params: { threadId, turnId, itemId: 'change', reason: 'Offline demo' } })
        break
      default: error()
    }
  }
}
