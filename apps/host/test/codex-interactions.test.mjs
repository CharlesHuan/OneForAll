// What CodeX asks the user: confirmations, questions that stop it and questions that do not. The requests have the
// form in which CodeX 0.177.4 and 0.180.0 send them.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, link, mkdir, mkdtemp, open, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { StoredQuestions } from '../src/codex/stored-questions.ts'
import { CodexAppServerError } from '../src/codex/app-server.ts'
import { PromptReceipts } from '../src/prompt-receipts.ts'
import { codexFixture, text, THREAD, timelinePhone } from './codex-fixture.mjs'

const COMMAND = 'item/commandExecution/requestApproval'
const FILE_CHANGE = 'item/fileChange/requestApproval'
const PERMISSIONS = 'item/permissions/requestApproval'
const QUESTION = 'item/tool/requestUserInput'
const FORM = 'mcpServer/elicitation/request'

const newPhone = (codex, connection = 'first', device = 'phone') => timelinePhone(codex, connection, device, { interactions: true })
/** The questions in the chat, from top to bottom. */
const asked = phone => phone.view.turns.flatMap(turn => turn.records.flatMap(({ event }) => event.data.asked ?? []))
/** Everything that is said in it. */
const spoken = phone => phone.view.turns.flatMap(turn => turn.records.filter(({ event }) => event.type.endsWith('/message'))
  .map(({ event }) => (event.data.content ?? event.data.message.content).map(block => block.text).join('')))
const respond = async (phone, requestHandle, answer, threadId = THREAD) => phone.peer.respond({ requestHandle, threadId, ...answer })
/** A chat in which CodeX works, and a phone that has it open. */
async function working(t, options) {
  const codex = await codexFixture(options)
  t.after(() => codex.close())
  const phone = newPhone(codex)
  await phone.open()
  await phone.call('thread/resume', {})
  await phone.call('turn/start', { input: [text('Deploy the site')] })
  await phone.take()
  return { codex, phone }
}

const once = { accept: { decision: 'accept' }, decline: { decision: 'decline' }, cancel: { decision: 'cancel' } }
const formAnswer = (action, content = null) => ({ action, content, _meta: null })
const CONFIRMATIONS = {
  'a command, which CodeX lets the user allow or stop': [COMMAND, {
    command: 'npm test', cwd: '/project/web', reason: 'Run the tests?', proposedExecpolicyAmendment: ['npm', 'test'],
    availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'test'] } }, 'cancel'],
  }, { command: 'npm test', cwd: '/project/web', reason: 'Run the tests?', availableDecisions: ['accept', 'cancel'] }, once],
  'a host in the network, also for the rest of the conversation': [COMMAND, {
    command: null, cwd: null, networkApprovalContext: { host: 'example.com', protocol: 'https' },
    proposedNetworkPolicyAmendments: [{ host: 'example.com', action: 'allow' }],
    availableDecisions: ['accept', 'acceptForSession', { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action: 'allow' } } }, 'cancel'],
  }, {
    command: null, cwd: null, networkApprovalContext: { host: 'example.com', protocol: 'https' }, availableDecisions: ['accept', 'acceptForSession', 'cancel'],
  }, { ...once, acceptForSession: { decision: 'acceptForSession' } }],
  'a command with more permissions than usual': [COMMAND, {
    command: 'make install', cwd: '/project', availableDecisions: ['accept', 'cancel'],
    additionalPermissions: { network: { enabled: true }, fileSystem: { read: null, write: ['/opt/tools'], entries: [{ path: { type: 'path', path: '/opt/tools' }, access: 'write' }] } },
  }, {
    command: 'make install', cwd: '/project', availableDecisions: ['accept', 'cancel'], requested: [{ access: 'network' }, { access: 'write', path: '/opt/tools' }],
  }, once],
  'a command of a CodeX that does not say what it offers': [COMMAND, { command: 'ls', cwd: '/project' },
    { command: 'ls', cwd: '/project', availableDecisions: ['accept', 'decline', 'cancel'] }, once],
  'a command that only the PC can allow': [COMMAND, {
    command: 'ls', availableDecisions: [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ['ls'] } }, 'decline'],
  }, { command: 'ls', availableDecisions: ['decline'] }, { decline: once.decline }],
  'a folder that stays writable until the conversation ends': [FILE_CHANGE, { reason: 'Write there?', grantRoot: '/other' },
    { reason: 'Write there?', grantRoot: '/other', availableDecisions: ['accept', 'decline', 'cancel'] }, once],
  'permissions': [PERMISSIONS, {
    cwd: '/project', reason: 'Build the image', environmentId: null,
    permissions: {
      network: { enabled: true },
      fileSystem: {
        read: ['/etc/hosts'], write: null,
        entries: [
          { path: { type: 'path', path: '/etc/hosts' }, access: 'read' },
          { path: { type: 'glob_pattern', pattern: '/srv/**' }, access: 'write' },
          { path: { type: 'special', value: { kind: 'project_roots', subpath: 'dist' } }, access: 'write' },
          { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
          { path: { type: 'special', value: { kind: 'unknown', path: ':new_place' } }, access: 'write' },
          { path: { type: 'path', path: '/secret' }, access: 'deny' },
        ],
      },
      camera: { enabled: true },
    },
  }, {
    cwd: '/project', reason: 'Build the image', availableDecisions: ['accept', 'decline'],
    requested: [
      { access: 'network' }, { access: 'read', path: '/etc/hosts' }, { access: 'write', path: '/srv/**' },
      { access: 'write', place: 'project_roots', path: 'dist' }, { access: 'read', place: 'root' },
      { access: 'other', text: '{"path":{"type":"special","value":{"kind":"unknown","path":":new_place"}},"access":"write"}' },
      { access: 'deny', path: '/secret' }, { access: 'other', text: '{"camera":{"enabled":true}}' },
    ],
  }, {
    decline: { permissions: {}, scope: 'turn' },
    // Never more than what was asked for and can be granted, and never beyond this turn.
    accept: request => ({ permissions: { network: request.permissions.network, fileSystem: request.permissions.fileSystem }, scope: 'turn' }),
  }],
  'a tool of a server': [FORM, {
    itemId: undefined, serverName: 'tickets', mode: 'form', message: 'Allow the tickets MCP server to run tool "close"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'close', tool_title: 'Close a ticket',
      tool_params: { id: 7 }, tool_params_display: [{ name: 'id', value: 7, display_name: 'Ticket' }, { name: 'note', value: 'x'.repeat(5_000), display_name: 'Note' }],
    },
  }, {
    server: 'tickets', message: 'Allow the tickets MCP server to run tool "close"?', tool: 'Close a ticket', availableDecisions: ['accept', 'decline', 'cancel'],
    arguments: [{ name: 'Ticket', value: '7' }, { name: 'Note', value: `${'x'.repeat(4_000)}… (+1000)` }],
  }, { accept: formAnswer('accept'), decline: formAnswer('decline'), cancel: formAnswer('cancel') }],
  'what a server wants to have confirmed': [FORM, {
    itemId: undefined, turnId: null, serverName: 'tickets', mode: 'form', message: 'Delete all tickets?', requestedSchema: { type: 'object', properties: {} }, _meta: null,
  }, {
    server: 'tickets', message: 'Delete all tickets?', availableDecisions: ['accept', 'decline', 'cancel'],
  }, { accept: formAnswer('accept'), decline: formAnswer('decline'), cancel: formAnswer('cancel') }],
}
for (const [name, [method, params, shown, results]] of Object.entries(CONFIRMATIONS)) {
  test(`the phone shows ${name}, and CodeX gets what the user decides`, async t => {
    const { codex, phone } = await working(t)
    for (const [decision, result] of Object.entries(results)) {
      const request = codex.request(method, params)
      await phone.take()
      const { requestHandle, threadId, turnId, itemId, ...frame } = phone.other.at(-1).params
      assert.equal(phone.other.at(-1).method, method === FORM ? 'item/mcpToolCall/requestApproval' : method)
      assert.deepEqual(frame, shown)
      assert.deepEqual([threadId, turnId], [THREAD, params.turnId === null ? undefined : codex.last().id])
      // Nothing is decided that CodeX or the PC does not offer, and nothing without a decision.
      for (const other of ['accept', 'acceptForSession'].filter(other => !shown.availableDecisions.includes(other))) {
        await assert.rejects(respond(phone, requestHandle, { decision: other }), { code: 'CODEX_INVALID_ANSWER' })
      }
      await assert.rejects(respond(phone, requestHandle, { answers: [] }), { code: 'CODEX_INVALID_ANSWER' })
      await assert.rejects(respond(phone, requestHandle, {}), { code: 'INVALID_MESSAGE' })
      assert.deepEqual(request.answers, [])
      await respond(phone, requestHandle, { decision })
      assert.deepEqual(request.answers, [typeof result === 'function' ? result(params) : result])
      await phone.take()
      assert.deepEqual(phone.other.at(-1), { method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: request.id, requestHandle } })
    }
  })
}

test('a change names every file, and shows what changes as far as there is room', async t => {
  const { codex, phone } = await working(t)
  const changes = [
    { path: '/project/new.ts', kind: { type: 'add' }, diff: 'a\n' },
    { path: '/project/old.ts', kind: { type: 'update', move_path: '/project/moved.ts' }, diff: 'x'.repeat(5_000) },
    { path: '/project/gone.ts', kind: { type: 'delete' }, diff: '' },
    ...Array.from({ length: 20 }, (_, index) => ({ path: `/project/${index}.ts`, kind: { type: 'update', move_path: null }, diff: 'y'.repeat(4_000) })),
  ]
  codex.tool({ type: 'fileChange', status: 'completed', changes })
  const shownFor = async itemId => {
    codex.request(FILE_CHANGE, { reason: null, grantRoot: null, itemId })
    await phone.take()
    return phone.other.at(-1).params.changes
  }
  const shown = await shownFor(codex.last().items.at(-1).live.id)
  assert.deepEqual(shown.map(({ path }) => path), changes.map(({ path }) => path))
  assert.deepEqual(shown.slice(0, 3), [
    { path: '/project/new.ts', kind: 'add', diff: 'a\n' },
    { path: '/project/old.ts', kind: 'update', movedTo: '/project/moved.ts', diff: `${'x'.repeat(4_000)}… (+1000)` },
    { path: '/project/gone.ts', kind: 'delete' },
  ])
  assert.deepEqual(shown.at(-1), { path: '/project/19.ts', kind: 'update', diff: '… (+4000)' })
  assert.ok(JSON.stringify(shown).length < 40_000)
  assert.equal(await shownFor('unknown'), undefined)
})

const QUESTIONS = [
  { id: 'place', header: 'Place', question: 'Where?', isOther: true, isSecret: false, options: [{ label: 'Staging', description: 'For tests' }, { label: 'Production', description: '' }] },
  { id: 'key', header: 'Key', question: 'Which key?', isOther: false, isSecret: true, options: null },
]
const SHOWN_QUESTIONS = [
  { id: 'place', header: 'Place', question: 'Where?', options: [{ label: 'Staging', description: 'For tests' }, { label: 'Production' }], custom: true },
  { id: 'key', header: 'Key', question: 'Which key?', options: [], custom: true, secret: true },
]
const FIELDS = {
  name: { type: 'string', title: 'Name', description: 'Who is it?', minLength: 2, maxLength: 5 },
  color: { type: 'string', oneOf: [{ const: '#f00', title: 'Red' }, { const: '#0f0', title: 'Green' }] },
  size: { type: 'string', enum: ['s', 'l'], enumNames: ['Small', 'Large'] },
  days: { type: 'array', items: { enum: ['Mon', 'Tue', 'Wed'] }, minItems: 1, maxItems: 2 },
  count: { type: 'integer', minimum: 1, maximum: 9 },
  share: { type: 'number' },
  sure: { type: 'boolean' },
}
const form = { itemId: undefined, serverName: 'tickets', mode: 'form', message: 'More, please', requestedSchema: { type: 'object', properties: FIELDS, required: ['name', 'days'] }, _meta: null }
const filled = { name: ['Ada'], color: 'Red', size: 'Large', days: 'Mon Wed', count: ['3'], share: ['0.5'], sure: 'False' }
/** Written answers are in an array, chosen ones in a text. */
const answersOf = values => Object.entries(values).map(([id, value]) => Array.isArray(value) ? { id, selected: [], custom: value[0] } : { id, selected: value.split(' ') })
const ANSWERS = {
  'the questions of CodeX': [QUESTION, { questions: QUESTIONS, isBlocking: true }, { questions: SHOWN_QUESTIONS, blocking: true }, [
    [{ answers: [{ id: 'place', selected: ['Staging'], custom: 'the small one' }, { id: 'key', selected: [], custom: 'abc' }] },
      { answers: { place: { answers: ['Staging', 'user_note: the small one'] }, key: { answers: ['user_note: abc'] } } },
      [{ id: 'place', text: 'Staging\nthe small one' }, { id: 'key' }]],
    [{ answers: [{ id: 'place', selected: [], custom: 'nowhere' }, { id: 'key', selected: [], custom: 'abc' }] },
      { answers: { place: { answers: ['None of the above', 'user_note: nowhere'] }, key: { answers: ['user_note: abc'] } } },
      [{ id: 'place', text: 'nowhere' }, { id: 'key' }]],
    [{ decision: 'decline' }, { answers: {} }, []],
  ], [
    { answers: [] },
    { answers: [{ id: 'place', selected: ['Staging'] }] },
    { answers: [{ id: 'place', selected: ['Staging'] }, { id: 'key', selected: [], custom: ' ' }] },
    { answers: [{ id: 'place', selected: ['Moon'] }, { id: 'key', selected: [], custom: 'abc' }] },
    { answers: [{ id: 'place', selected: ['Staging', 'Production'] }, { id: 'key', selected: [], custom: 'abc' }] },
    { answers: [{ id: 'place', selected: ['Staging'] }, { id: 'key', selected: [], custom: 'abc' }, { id: 'other', selected: [], custom: 'x' }] },
    { answers: [{ id: 'place', selected: ['Staging'] }, { id: 'key', selected: [], custom: 'abc' }, { id: 'key', selected: [], custom: 'def' }] },
    { decision: 'accept' }, { decision: 'acceptForSession' },
  ]],
  'the form of a server': [FORM, form, {
    blocking: true, server: 'tickets', message: 'More, please', questions: [
      { id: 'name', question: 'Who is it?', header: 'Name', options: [], custom: true },
      { id: 'color', question: 'color', options: [{ label: 'Red' }, { label: 'Green' }], optional: true },
      { id: 'size', question: 'size', options: [{ label: 'Small' }, { label: 'Large' }], optional: true },
      { id: 'days', question: 'days', options: [{ label: 'Mon' }, { label: 'Tue' }, { label: 'Wed' }], multiple: true },
      { id: 'count', question: 'count', options: [], custom: true, optional: true },
      { id: 'share', question: 'share', options: [], custom: true, optional: true },
      { id: 'sure', question: 'sure', options: [{ label: 'True' }, { label: 'False' }], optional: true },
    ],
  }, [
    [{ answers: answersOf(filled) }, formAnswer('accept', { name: 'Ada', color: '#f00', size: 'l', days: ['Mon', 'Wed'], count: 3, share: 0.5, sure: false }), [
      { id: 'name', text: 'Ada' }, { id: 'color', text: 'Red' }, { id: 'size', text: 'Large' }, { id: 'days', text: 'Mon\nWed' },
      { id: 'count', text: '3' }, { id: 'share', text: '0.5' }, { id: 'sure', text: 'False' },
    ]],
    [{ answers: answersOf({ name: ['Ada'], days: 'Tue' }) }, formAnswer('accept', { name: 'Ada', days: ['Tue'] }), [{ id: 'name', text: 'Ada' }, { id: 'days', text: 'Tue' }]],
    [{ decision: 'cancel' }, formAnswer('decline'), []],
  ], [
    { answers: answersOf({ name: ['Ada'] }) }, { answers: answersOf({ ...filled, name: ['A'] }) }, { answers: answersOf({ ...filled, name: ['Adalbert'] }) },
    { answers: answersOf({ ...filled, days: 'Mon Tue Wed' }) }, { answers: answersOf({ ...filled, color: ['blue'] }) }, { answers: answersOf({ ...filled, color: '#f00' }) },
    { answers: answersOf({ ...filled, count: ['10'] }) }, { answers: answersOf({ ...filled, count: ['1.5'] }) }, { answers: answersOf({ ...filled, count: ['one'] }) },
    { answers: answersOf({ ...filled, share: ['NaN'] }) }, { answers: answersOf({ ...filled, sure: 'Yes' }) },
  ]],
}
for (const [name, [method, params, shown, given, wrong]] of Object.entries(ANSWERS)) {
  test(`${name} are a message of the chat, and CodeX gets the answers as the user has given them`, async t => {
    const { codex, phone } = await working(t)
    codex.say('First the settings.')
    for (const [answer, result, said] of given) {
      const request = codex.request(method, params)
      await phone.take()
      const { requestHandle, ...now } = asked(phone).at(-1)
      assert.deepEqual(now, shown)
      // What does not fit does not reach CodeX. The user can answer again.
      for (const other of wrong) await assert.rejects(respond(phone, requestHandle, other), { code: 'CODEX_INVALID_ANSWER' }, JSON.stringify(other))
      await phone.take()
      assert.equal(asked(phone).at(-1).requestHandle, requestHandle)
      assert.deepEqual(request.answers, [])
      await respond(phone, requestHandle, answer)
      assert.deepEqual(request.answers, [result])
      await phone.take()
      assert.deepEqual(asked(phone).at(-1), { ...shown, answers: said })
    }
    // They stand where CodeX has asked, also when the turn is over and has been read back without them.
    codex.say('Done.')
    codex.finish()
    await phone.take()
    codex.domain.timelines.settleMs = 0
    await phone.call('dsh/timeline', {})
    await phone.take()
    assert.equal(asked(phone).length, given.length)
    assert.deepEqual([spoken(phone).at(0), spoken(phone).at(1), spoken(phone).at(-1)], ['Deploy the site', 'First the settings.', 'Done.'])
  })
}

test('what the phone could not show completely is refused, never allowed', async t => {
  const { codex, phone } = await working(t)
  const refused = [
    ['item/tool/call', { tool: 'other' }],
    [PERMISSIONS, { permissions: {} }], [PERMISSIONS, { permissions: null }],
    [PERMISSIONS, { permissions: { fileSystem: { read: Array.from({ length: 3_000 }, (_, index) => `/a/very/long/path/to/number/${index}`) } } }],
    [QUESTION, { questions: [] }], [QUESTION, { questions: [QUESTIONS[0], { id: 'a' }] }], [QUESTION, { questions: [QUESTIONS[0], QUESTIONS[0]] }],
    [FORM, { ...form, mode: 'url', url: 'https://example.com' }], [FORM, { ...form, mode: 'openai/form' }], [FORM, { ...form, _meta: { codex_approval_kind: 'browser_auth' } }],
    [FORM, { ...form, requestedSchema: { type: 'object', properties: { ...FIELDS, deep: { type: 'object', properties: {} } } } }],
    [FORM, { ...form, requestedSchema: { type: 'object', properties: FIELDS, required: ['missing'] } }],
    [FORM, { ...form, requestedSchema: { type: 'object', properties: { twice: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'A' }] } } } }],
  ]
  for (const [method, params] of refused) {
    const request = codex.request(method, params)
    await phone.take()
    assert.deepEqual(request.answers, [-32601], JSON.stringify(params).slice(0, 200))
  }
  assert.deepEqual(phone.other.filter(({ method }) => method !== 'serverRequest/resolved'), [])
  assert.deepEqual(asked(phone), [])
})

const ONE = { questions: [QUESTIONS[0]], isBlocking: true }
const STAGING = { answers: [{ id: 'place', selected: ['Staging'] }] }
const command = { command: 'npm test', cwd: '/project', availableDecisions: ['accept', 'cancel'] }
const handles = phone => phone.other.filter(({ method }) => method.endsWith('/requestApproval')).map(({ params }) => params.requestHandle)

test('an answer reaches CodeX once, and only the request in the chat where the user has seen it', async t => {
  const { codex, phone } = await working(t, { others: ['thread-2'] })
  // CodeX asks again for the same command, for example to run it outside its sandbox.
  const first = codex.request(COMMAND, { ...command, itemId: 'call-same' })
  const again = codex.request(COMMAND, { ...command, itemId: 'call-same', approvalId: 'sandbox-retry:1' })
  const question = codex.request(QUESTION, ONE)
  await phone.take()
  const [firstHandle, againHandle] = handles(phone)
  const questionHandle = asked(phone)[0].requestHandle
  assert.equal(new Set([firstHandle, againHandle, questionHandle]).size, 3)
  for (const [handle, answer] of [[firstHandle, { decision: 'accept' }], [againHandle, { decision: 'cancel' }], [questionHandle, STAGING]]) {
    await assert.rejects(respond(phone, handle, answer, 'thread-2'), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  }
  assert.deepEqual([first.answers, again.answers, question.answers], [[], [], []])
  await respond(phone, againHandle, { decision: 'cancel' })
  assert.deepEqual([first.answers, again.answers, question.answers], [[], [{ decision: 'cancel' }], []])
  // The confirmation of an answer can get lost. The phone tries again, or the user has chosen something else meanwhile.
  for (const _attempt of [1, 2]) assert.deepEqual(await respond(phone, questionHandle, STAGING), { resolved: true })
  assert.deepEqual(await respond(phone, againHandle, { decision: 'cancel' }), { resolved: true })
  await assert.rejects(respond(phone, againHandle, { decision: 'accept' }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  await assert.rejects(respond(phone, questionHandle, { answers: [{ id: 'place', selected: ['Production'] }] }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual([first.answers, again.answers, question.answers], [[], [{ decision: 'cancel' }], [{ answers: { place: { answers: ['Staging'] } } }]])
  // Nobody else has given this answer.
  const other = newPhone(codex, 'second', 'another phone')
  await other.open()
  await assert.rejects(respond(other, againHandle, { decision: 'cancel' }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  const both = [respond(phone, firstHandle, { decision: 'accept' }), respond(phone, firstHandle, { decision: 'accept' })]
  await Promise.all(both)
  assert.deepEqual(first.answers, [{ decision: 'accept' }])
})

test('for an older phone, a confirmation that was answered is over', async t => {
  const { codex, phone } = await working(t)
  const request = codex.request(COMMAND, command)
  await phone.take()
  const answer = { requestHandle: handles(phone)[0], decision: 'accept' }
  assert.deepEqual(await phone.peer.respond(answer), { resolved: true })
  await assert.rejects(phone.peer.respond(answer), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual(request.answers, [{ decision: 'accept' }])
})

test('an answer that has not reached CodeX is not taken for one that has', async t => {
  const { codex, phone } = await working(t)
  codex.request(COMMAND, command)
  await phone.take()
  codex.app.respond = async () => { throw Object.assign(new Error('It has ended.'), { code: 'CODEX_UNAVAILABLE' }) }
  for (const code of ['CODEX_UNAVAILABLE', 'CODEX_APPROVAL_NOT_FOUND']) await assert.rejects(respond(phone, handles(phone)[0], { decision: 'accept' }), { code })
})

test('what CodeX has asked while the chat was closed waits there, on the same phone and after its restart', async t => {
  const { codex, phone } = await working(t)
  await phone.close()
  codex.say('First the settings.')
  const question = codex.request(QUESTION, ONE)
  const approval = codex.request(COMMAND, command)
  await codex.settled()
  await phone.open()
  const [{ requestHandle }] = asked(phone)
  assert.equal(handles(phone).length, 1)
  await phone.peer.closeAll()
  await codex.domain.detachPeer('first')
  const restarted = newPhone(codex, 'after the restart')
  await restarted.open()
  assert.deepEqual([asked(restarted), handles(restarted)], [asked(phone), handles(phone)])
  await assert.rejects(respond(phone, requestHandle, STAGING), { code: 'CODEX_CONNECTION_CLOSED' })
  await respond(restarted, requestHandle, STAGING)
  await respond(restarted, handles(restarted)[0], { decision: 'accept' })
  assert.deepEqual([question.answers, approval.answers], [[{ answers: { place: { answers: ['Staging'] } } }], [{ decision: 'accept' }]])
  // What has been answered is still in the chat, but is not asked again.
  const later = newPhone(codex, 'later')
  await later.open()
  assert.deepEqual([asked(later), handles(later)], [[{ questions: [SHOWN_QUESTIONS[0]], blocking: true, answers: [{ id: 'place', text: 'Staging' }] }], []])
})

test('every phone sees a question, and the one that runs the turn answers it', async t => {
  const { codex, phone } = await working(t)
  const other = newPhone(codex, 'second', 'another phone')
  await other.open()
  const question = codex.request(QUESTION, ONE)
  await phone.take()
  await other.take()
  assert.deepEqual(asked(other), asked(phone))
  const [{ requestHandle }] = asked(other)
  await assert.rejects(respond(other, requestHandle, STAGING), { code: 'CODEX_TURN_OWNED' })
  assert.deepEqual(question.answers, [])
  // Without that phone any other one may answer.
  await codex.domain.detachPeer('first')
  await respond(other, requestHandle, STAGING)
  assert.deepEqual(question.answers, [{ answers: { place: { answers: ['Staging'] } } }])
})

test('an older phone gets the confirmations it understands, and CodeX is refused everything else', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = timelinePhone(codex)
  await phone.open()
  await phone.call('turn/start', { input: [text('Deploy the site')] })
  const refused = [
    codex.request(QUESTION, ONE), codex.request(FORM, form), codex.request(FORM, { ...form, requestedSchema: { type: 'object', properties: {} } }), codex.request(PERMISSIONS, { permissions: { network: { enabled: true } } }),
    // It would say that only this command is allowed.
    codex.request(COMMAND, { ...command, additionalPermissions: { network: { enabled: true } } }), codex.request(FILE_CHANGE, { grantRoot: '/other' }),
  ]
  const plain = codex.request(COMMAND, command)
  await phone.take()
  assert.deepEqual(refused.map(({ answers }) => answers), refused.map(() => [-32601]))
  assert.equal(handles(phone).length, 1)
  assert.deepEqual(asked(phone), [])
  await phone.peer.respond({ requestHandle: handles(phone)[0], decision: 'decline' })
  assert.deepEqual(plain.answers, [{ decision: 'decline' }])
  // The same if it was the last one that had the chat open, or if a stream does not ask for the timeline.
  await phone.close()
  const newer = newPhone(codex, 'newer', 'another phone')
  for (const [last, answers] of [[phone, [-32601]], [newer, []], [phone, [-32601]]]) {
    await last.open()
    await last.close()
    const alone = codex.request(QUESTION, ONE)
    await codex.settled()
    assert.deepEqual(alone.answers, answers)
  }
})

test('an older phone beside a newer one does not get what it could not show', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const [older, newer] = [timelinePhone(codex, 'older', 'old phone'), newPhone(codex, 'newer', 'new phone')]
  await older.open()
  await newer.open()
  // CodeX works for neither of them, so both may answer.
  codex.begin([text('Deploy the site')])
  codex.request(COMMAND, { ...command, additionalPermissions: { network: { enabled: true } } })
  codex.request(COMMAND, command)
  await older.take()
  await newer.take()
  const [, plain] = handles(newer)
  assert.deepEqual(handles(older), [plain])
  await older.close()
  await older.open()
  assert.deepEqual(handles(older), [plain, plain])
})

test('CodeX takes its questions back when the turn is stopped, and nothing is answered for the user', async t => {
  const { codex, phone } = await working(t)
  const question = codex.request(QUESTION, ONE)
  const approval = codex.request(COMMAND, command)
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  await phone.call('turn/interrupt', { turnId: codex.last().id })
  await phone.take()
  assert.deepEqual([question.answers, approval.answers], [[], [{ decision: 'decline' }]])
  assert.deepEqual(asked(phone), [{ questions: [SHOWN_QUESTIONS[0]], blocking: true, answers: [] }])
  await assert.rejects(respond(phone, requestHandle, STAGING), { code: 'CODEX_APPROVAL_NOT_FOUND' })
})

test('no question waits in a turn that is over, even if CodeX has not said so', async t => {
  const { codex, phone } = await working(t)
  codex.request(QUESTION, ONE)
  await phone.take()
  assert.notEqual(asked(phone)[0].requestHandle, undefined)
  codex.silent = true
  codex.finish('interrupted')
  codex.silent = false
  // CodeX had the time to store it. The PC finds it out when it reads the chat again.
  codex.domain.timelines.settleMs = 0
  await phone.close()
  await phone.open()
  while (phone.view.activeTurnId !== null) await phone.take()
  assert.deepEqual(asked(phone), [{ questions: [SHOWN_QUESTIONS[0]], blocking: true, answers: [] }])
})

/** What waits for the user, as the PC lists it. */
function waitingList() {
  const waiting = new Map()
  return { waiting, attention: new Proxy({}, { get: (_target, event) => value => {
    if (event === 'onInteractionPending') waiting.set(value.id, [value.status, value.summary])
    if (event === 'onInteractionResolved') waiting.delete(value)
    // Nothing of a chat that is no longer loaded is listed.
    if (event === 'onSessionRemoved') waiting.clear()
  } }) }
}

for (const [name, params, time] of [
  ['when CodeX says so', { isBlocking: false, autoResolutionMs: 8_000 }, 8_000],
  ['after the two minutes that the terminal of CodeX waits', { isBlocking: false, autoResolutionMs: null }, 120_000],
  ['after the time that earlier versions have named', { autoResolutionMs: 60_000 }, 60_000],
]) {
  test(`a question on which CodeX does not insist is over ${name}, for a phone that is there and for one that comes back`, async t => {
    const passed = async ms => { t.mock.timers.tick(ms); await setImmediate() }
    for (const [isAway, confirms] of [[false, true], [false, false], [true, true], [true, false]]) {
      const { waiting, attention } = waitingList()
      const { codex, phone } = await working(t, { attention })
      codex.confirms = confirms
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
      const endsAt = Date.now() + time
      const request = codex.request(QUESTION, { questions: [QUESTIONS[0]], ...params })
      await phone.take()
      const [{ requestHandle }] = asked(phone)
      assert.deepEqual(asked(phone), [{ questions: [SHOWN_QUESTIONS[0]], blocking: true, requestHandle, endsAt }])
      if (isAway) {
        await phone.close()
        await codex.domain.detachPeer('first')
      }
      await passed(time - 1)
      assert.deepEqual([request.answers, waiting.size], [[], 1])
      await passed(1)
      // As the terminal of CodeX answers for its user.
      assert.deepEqual([request.answers, waiting.size], [[{ answers: {} }], 0])
      const later = isAway ? newPhone(codex, 'later') : phone
      if (isAway) await later.open()
      codex.say('Then I take staging.')
      await later.take()
      assert.deepEqual(asked(later), [{ questions: [SHOWN_QUESTIONS[0]], blocking: true, answers: [] }])
      assert.deepEqual([spoken(later).at(-1), later.view.activeTurnId], ['Then I take staging.', 'turn-1'])
      await assert.rejects(respond(later, requestHandle, STAGING), { code: 'CODEX_APPROVAL_NOT_FOUND' })
      await passed(24 * 60 * 60_000)
      assert.equal(request.answers.length, 1)
      t.mock.timers.reset()
    }
  })
}

test('an answer in time is the only one, and a clock that is set back delays the end', { timeout: 20_000 }, async t => {
  const { codex, phone } = await working(t)
  const now = Date.now
  let behind = 0
  t.mock.method(Date, 'now', () => now() - behind)
  const ask = () => codex.request(QUESTION, { questions: [QUESTIONS[0]], isBlocking: false, autoResolutionMs: 200 })
  const first = ask()
  await phone.take()
  await respond(phone, asked(phone)[0].requestHandle, STAGING)
  const second = ask()
  await phone.take()
  behind = 100
  while (second.answers.length === 0) await setImmediate()
  await phone.take()
  assert.deepEqual([first.answers, second.answers], [[{ answers: { place: { answers: ['Staging'] } } }], [{ answers: {} }]])
  assert.deepEqual(asked(phone).map(({ answers }) => answers), [[{ id: 'place', text: 'Staging' }], []])
})

test('the time for an answer is one in which somebody can answer, and that a timer can wait', async t => {
  const { codex, phone } = await working(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  for (const autoResolutionMs of [0, -5, '8000', 1e15]) codex.request(QUESTION, { questions: [QUESTIONS[0]], isBlocking: false, autoResolutionMs })
  await phone.take()
  assert.deepEqual(asked(phone).map(({ endsAt }) => endsAt - Date.now()), [120_000, 120_000, 120_000, 24 * 60 * 60_000])
})

test('the phones learn from the PC that a confirmation is over, also if CodeX does not say so', async t => {
  const { codex, phone } = await working(t)
  codex.confirms = false
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const over = () => phone.other.filter(({ method }) => method === 'serverRequest/resolved').map(({ params }) => params)
  const slow = codex.request(COMMAND, command)
  await phone.take()
  t.mock.timers.tick(5 * 60_000)
  await phone.take()
  assert.deepEqual([slow.answers, over()], [[{ decision: 'decline' }], [{ threadId: THREAD, requestHandle: handles(phone)[0] }]])
  // The user stops the turn instead of answering.
  const stopped = codex.request(COMMAND, command)
  await phone.take()
  await phone.call('turn/interrupt', { turnId: 'turn-1' })
  await phone.take()
  assert.deepEqual([stopped.answers, over().map(({ requestHandle }) => requestHandle)], [[{ decision: 'decline' }], handles(phone)])
})

test('a confirmation has an end, a question waits as long as CodeX does', async t => {
  const { codex, phone } = await working(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  // The user is slow, and the timer is late.
  const [inTime, late] = [codex.request(COMMAND, command), codex.request(COMMAND, command)]
  await phone.take()
  t.mock.timers.tick(5 * 60_000 - 1)
  await respond(phone, handles(phone)[0], { decision: 'accept' })
  t.mock.timers.tick(1)
  await assert.rejects(respond(phone, handles(phone)[1], { decision: 'accept' }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual([inTime.answers, late.answers], [[{ decision: 'accept' }], [{ decision: 'decline' }]])
  // Here only the first of the two says whether CodeX waits.
  const question = codex.request(QUESTION, { ...ONE, isBlocking: true, autoResolutionMs: 8_000 })
  const approval = codex.request(COMMAND, command)
  await phone.take()
  assert.equal(asked(phone)[0].endsAt, undefined)
  await phone.close()
  await codex.domain.detachPeer('first')
  t.mock.timers.tick(24 * 60 * 60_000)
  const back = newPhone(codex, 'back')
  await back.open()
  assert.deepEqual([question.answers, approval.answers, handles(back)], [[], [{ decision: 'decline' }], []])
  await respond(back, asked(back)[0].requestHandle, STAGING)
  assert.deepEqual(question.answers, [{ answers: { place: { answers: ['Staging'] } } }])
})

const ASKED = [{ title: 'Which environment?', options: ['Staging', 'Production'] }, { title: 'Which deadline?', options: null }]
const SHOWN = [
  { id: '0', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Production' }], custom: true },
  { id: '1', question: 'Which deadline?', options: [], custom: true },
]
const chosen = (id, ...selected) => ({ id, selected })
const written = (id, custom) => ({ id, selected: [], custom })
/** The message in which every client of CodeX sends such answers. */
const envelope = (itemId, ...answers) => `<send_user_message_question_reply>\n${JSON.stringify(answers.map(([index, answer]) =>
  ({ answer, question: ASKED[index].title, questionItemId: JSON.stringify(['request_user_input_async', itemId, index]) })))}\n</send_user_message_question_reply>`
const sent = (codex, method) => codex.calls.filter(call => call.method === method).map(({ params }) => params.input.map(part => part.text).join('|'))

test('questions that do not stop CodeX are answered in the running turn, each when the user wants to', async t => {
  const { codex, phone } = await working(t)
  codex.say('I look at the settings.')
  const itemId = codex.ask(ASKED)
  codex.say('I go on meanwhile.')
  await phone.take()
  const [{ requestHandle, ...shown }] = asked(phone)
  assert.deepEqual(shown, { questions: SHOWN })
  for (const wrong of [{ answers: [] }, { answers: [written('0', ' ')] }, { answers: [chosen('0', 'Moon')] }, { answers: [chosen('2', 'Staging')] }, { decision: 'accept' }]) {
    await assert.rejects(respond(phone, requestHandle, wrong), { code: 'CODEX_INVALID_ANSWER' }, JSON.stringify(wrong))
  }
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] }, 'thread-2'), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual(sent(codex, 'turn/steer'), [])
  for (const _attempt of [1, 2]) await respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] })
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN, answers: [{ id: '0', text: 'Staging' }], requestHandle }])
  // An answer that was given counts.
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Production')] }), { code: 'CODEX_INVALID_ANSWER' })
  await respond(phone, requestHandle, { answers: [written('1', 'Friday')] })
  await phone.take()
  assert.deepEqual(sent(codex, 'turn/steer'), [envelope(itemId, [0, 'Staging']), envelope(itemId, [1, 'Friday'])])
  const answers = [{ id: '0', text: 'Staging' }, { id: '1', text: 'Friday' }]
  assert.deepEqual(asked(phone), [{ questions: SHOWN, answers }])
  await assert.rejects(respond(phone, requestHandle, { answers: [written('1', 'Monday')] }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual(spoken(phone).slice(-2), ['Which environment?\nStaging', 'Which deadline?\nFriday'])
  codex.finish()
  // The chat says the same after a restart of the phone and of the PC, and nothing is asked again.
  const pc = await codexFixture({ turns: codex.turns })
  t.after(() => pc.close())
  for (const place of [codex, pc]) {
    const later = newPhone(place, 'later')
    await later.open()
    assert.deepEqual(asked(later), [{ questions: SHOWN, answers }])
    assert.deepEqual(spoken(later), spoken(phone))
  }
})

/** What happens just before CodeX gets a call. */
function before(codex, wanted, happens) {
  const { call } = codex.app
  codex.app.call = async (method, params) => {
    if (method === wanted) {
      codex.app.call = call
      happens()
    }
    return call.call(codex.app, method, params)
  }
}

test('after the turn, the answer to a question begins the next one, but only if the user knows that', async t => {
  const { codex, phone } = await working(t)
  const itemId = codex.ask(ASKED)
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle }])
  codex.finish()
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle, startsTurn: true }])
  const answers = [chosen('0', 'Staging'), written('1', 'Friday\nor later')]
  await assert.rejects(respond(phone, requestHandle, { answers }), { code: 'CODEX_TURN_ENDED' })
  assert.deepEqual([sent(codex, 'turn/steer'), sent(codex, 'turn/start')], [[], ['Deploy the site']])
  for (const newTurn of [true, true, undefined]) await respond(phone, requestHandle, { answers, newTurn })
  await phone.take()
  assert.deepEqual([sent(codex, 'turn/steer'), sent(codex, 'turn/start')], [[], ['Deploy the site', envelope(itemId, [0, 'Staging'], [1, 'Friday\nor later'])]])
  assert.deepEqual(asked(phone), [{ questions: SHOWN, answers: [{ id: '0', text: 'Staging' }, { id: '1', text: 'Friday\nor later' }] }])
  assert.equal(phone.view.turns.length, 2)
  // The turn ends while the answer is on its way. Nobody has told the user what would happen then.
  codex.ask(ASKED)
  await phone.take()
  const [, { requestHandle: second }] = asked(phone)
  before(codex, 'turn/steer', () => codex.finish())
  await assert.rejects(respond(phone, second, { answers: [chosen('0', 'Production')] }), { code: 'CODEX_TURN_ENDED' })
  await phone.take()
  assert.equal(sent(codex, 'turn/start').length, 2)
  assert.deepEqual(asked(phone)[1], { questions: SHOWN, requestHandle: second, startsTurn: true })
  // The first answer starts a new turn. A second tap can arrive before the phone sees that.
  await respond(phone, second, { answers: [chosen('0', 'Production')], newTurn: true })
  await phone.take()
  assert.deepEqual(asked(phone)[1], { questions: SHOWN, requestHandle: second, answers: [{ id: '0', text: 'Production' }] })
  const steers = sent(codex, 'turn/steer').length
  await assert.rejects(respond(phone, second, { answers: [written('1', 'Monday')], newTurn: true }), { code: 'CODEX_TURN_BEGAN' })
  assert.equal(sent(codex, 'turn/steer').length, steers)
  await respond(phone, second, { answers: [written('1', 'Monday')] })
  assert.ok(sent(codex, 'turn/steer').at(-1).includes('"answer":"Monday"'))
  assert.equal(sent(codex, 'turn/start').length, 3)
})

for (const [name, stop] of [
  ['it was stopped', codex => codex.finish('interrupted')],
  ['it has failed', codex => codex.finish('failed', { message: 'Usage limit' })],
  ['CodeX has closed the chat', codex => codex.emit('thread/closed', {})],
  ['only the disk says that it was stopped', async (codex, phone, waiting) => {
    codex.silent = true
    codex.finish('interrupted')
    codex.silent = false
    await phone.call('dsh/timeline', {})
    while (waiting.size > 0) await setImmediate()
  }],
]) {
  test(`what CodeX has asked until then is over with a turn if ${name}`, { timeout: 20_000 }, async t => {
    const { waiting, attention } = waitingList()
    const { codex, phone } = await working(t, { attention })
    codex.domain.timelines.settleMs = 0
    // One question of a turn that has ended as usual, and one of the turn that does not.
    codex.ask(ASKED)
    codex.finish()
    await phone.take()
    await respond(phone, asked(phone)[0].requestHandle, { answers: [chosen('0', 'Staging')], newTurn: true })
    codex.ask(ASKED)
    await phone.take()
    const open = asked(phone).map(({ requestHandle }) => requestHandle)
    assert.equal(new Set(open).size, 2)
    assert.equal(waiting.size, 2)
    await stop(codex, phone, waiting)
    // At once, before a phone looks at the chat.
    assert.equal(waiting.size, 0)
    for (const handle of open) for (const newTurn of [undefined, true]) {
      await assert.rejects(respond(phone, handle, { answers: [written('1', 'Friday')], newTurn }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
    }
    await phone.take()
    assert.deepEqual(asked(phone), [{ questions: SHOWN, answers: [{ id: '0', text: 'Staging' }] }, { questions: SHOWN }])
    assert.deepEqual([sent(codex, 'turn/steer').length, sent(codex, 'turn/start').length], [0, 2])
  })
}

test('a question that is over before CodeX gets the answer never begins a turn', async t => {
  const { codex, phone } = await working(t)
  const answers = [chosen('0', 'Staging')]
  // The turn is stopped while the answer is on its way.
  for (const newTurn of [undefined, true]) {
    codex.ask(ASKED)
    await phone.take()
    const handle = asked(phone).at(-1).requestHandle
    if (newTurn) {
      // A stale new-turn button cannot steer. The request is still open after the rejection.
      await assert.rejects(respond(phone, handle, { answers, newTurn }), { code: 'CODEX_TURN_BEGAN' })
    }
    before(codex, 'turn/steer', () => codex.finish('interrupted'))
    await assert.rejects(respond(phone, handle, { answers }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
    codex.begin([text('Once more')])
  }
  // The user has gone on with something else.
  codex.ask(ASKED)
  codex.finish()
  await phone.take()
  before(codex, 'thread/resume', () => codex.turn([text('Something else')], 'Yes.'))
  await assert.rejects(respond(phone, asked(phone).at(-1).requestHandle, { answers, newTurn: true }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual(sent(codex, 'turn/start'), ['Deploy the site'])
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN }, { questions: SHOWN }, { questions: SHOWN }])
})

test('an answer never takes the place of the message that has begun the turn, or its number', async t => {
  const codex = await codexFixture()
  t.after(() => codex.close())
  const phone = newPhone(codex)
  const folder = await mkdtemp(join(tmpdir(), 'ofa-questions-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  phone.peer.receipts = new PromptReceipts(folder).forPeer('phone')
  await phone.open()
  await phone.call('thread/resume', {})
  /** The messages of the user: the text, the number that the phone has given it, and whether it has begun the turn. */
  const prompts = () => phone.view.turns.at(-1).records.flatMap(({ event: { type, data } }) =>
    type === 'user/message' ? [[data.content[0].text, data.source.rpcId, data.codexTurnOpener]] : [])
  const [first, second] = [randomUUID(), randomUUID()]
  const { steer } = codex
  // CodeX does not report the message that has begun the turn.
  codex.steer = input => { codex.silent = true; steer(input); codex.silent = false }
  await phone.call('turn/start', { input: [text('Deploy the site')], clientPromptId: first })
  codex.steer = steer
  codex.ask([ASKED[0]])
  await phone.take()
  await respond(phone, asked(phone)[0].requestHandle, { answers: [chosen('0', 'Staging')] })
  await phone.take()
  assert.deepEqual(prompts(), [['Which environment?\nStaging', undefined, false]])
  codex.finish()
  await phone.take()
  assert.deepEqual(prompts().filter(([, id]) => id !== undefined).map(([words, id]) => [words, id]), [['Deploy the site', first]])
  // Nor is what the user adds taken for the beginning if an answer has begun the turn.
  codex.begin([text('Go on')])
  codex.ask([ASKED[0]])
  codex.finish()
  await phone.take()
  await respond(phone, asked(phone)[1].requestHandle, { answers: [chosen('0', 'Production')], newTurn: true })
  await phone.call('turn/steer', { expectedTurnId: codex.last().id, input: [text('And tell me')], clientPromptId: second })
  await phone.take()
  assert.deepEqual(prompts(), [['Which environment?\nProduction', undefined, false], ['And tell me', second, false]])
})

test('another turn can begin while a new-turn answer is resuming the thread', async t => {
  const { codex, phone } = await working(t)
  const itemId = codex.ask(ASKED)
  codex.finish()
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  before(codex, 'thread/resume', () => codex.begin([text(envelope(itemId, [1, 'Friday']))]))
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Staging')], newTurn: true }), { code: 'CODEX_TURN_BEGAN' })
  assert.deepEqual(sent(codex, 'turn/steer'), [])
  assert.deepEqual(sent(codex, 'turn/start'), ['Deploy the site'])
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle, answers: [{ id: '1', text: 'Friday' }] }])
})

test('an answer that CodeX did not take can be given again', async t => {
  const { codex, phone } = await working(t)
  codex.ask(ASKED)
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  const call = codex.app.call
  let failures = 1
  codex.app.call = async (method, params) => {
    if (method === 'turn/steer' && failures-- > 0) throw Object.assign(new Error('busy'), { code: 'CODEX_UPSTREAM_ERROR', rpcCode: -32600 })
    return call.call(codex.app, method, params)
  }
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] }))
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle }])
  // Two phones can answer at the same time. One answer counts.
  const answers = [respond(phone, requestHandle, { answers: [chosen('0', 'Production')] }), respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] })]
  const outcomes = await Promise.allSettled(answers)
  assert.deepEqual(outcomes.map(({ status }) => status), ['fulfilled', 'rejected'])
  assert.equal(outcomes[1].reason.code, 'CODEX_THREAD_BUSY')
  assert.equal(sent(codex, 'turn/steer').length, 1)
  await phone.take()
  assert.deepEqual(asked(phone)[0].answers, [{ id: '0', text: 'Production' }])
})

test('an answer that may have arrived is not sent again by itself', async t => {
  const { codex, phone } = await working(t)
  codex.ask(ASKED)
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  const { call } = codex.app
  codex.app.call = async (method, params) => {
    if (method !== 'turn/steer') return call.call(codex.app, method, params)
    codex.finish()
    throw new CodexAppServerError('CODEX_REQUEST_TIMEOUT', 'No answer.')
  }
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] }), { code: 'CODEX_REQUEST_TIMEOUT' })
  assert.deepEqual(sent(codex, 'turn/start'), ['Deploy the site'])
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle, startsTurn: true }])
})

test('an answer that is lost with its turn leaves the question open', async t => {
  const { codex, phone } = await working(t)
  codex.ask(ASKED)
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  // CodeX has accepted the answer, but the turn ends before it gets to it.
  const steer = codex.steer
  codex.steer = () => {}
  await respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] })
  codex.steer = steer
  await phone.take()
  assert.deepEqual(asked(phone)[0].answers, [{ id: '0', text: 'Staging' }])
  codex.finish()
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle, startsTurn: true }])
  // The same answer is not taken for a repetition.
  for (const _attempt of [1, 2]) await respond(phone, requestHandle, { answers: [chosen('0', 'Staging')], newTurn: true })
  await phone.take()
  assert.deepEqual(asked(phone)[0].answers, [{ id: '0', text: 'Staging' }])
  assert.deepEqual([sent(codex, 'turn/steer').length, sent(codex, 'turn/start').length], [1, 2])
})

for (const [name, forget] of [
  ['while somebody reads the chat', () => {}],
  ['while the PC does not have the chat', codex => codex.domain.timelines.timelines.clear()],
]) {
  test(`an answer is gone when another client takes its turn back ${name}`, async t => {
    const { codex, phone } = await working(t)
    codex.domain.timelines.settleMs = 0
    const itemId = codex.ask(ASKED)
    codex.finish()
    await phone.take()
    const [{ requestHandle }] = asked(phone)
    await respond(phone, requestHandle, { answers: [chosen('0', 'Staging')], newTurn: true })
    codex.finish()
    await phone.take()
    assert.deepEqual(asked(phone), [{ questions: SHOWN, answers: [{ id: '0', text: 'Staging' }], requestHandle, startsTurn: true }])
    codex.turns.pop()
    await phone.close()
    forget(codex)
    await phone.open()
    assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle, startsTurn: true }])
    await respond(phone, requestHandle, { answers: [chosen('0', 'Staging'), written('1', 'Friday')], newTurn: true })
    await phone.take()
    assert.deepEqual(asked(phone), [{ questions: SHOWN, answers: [{ id: '0', text: 'Staging' }, { id: '1', text: 'Friday' }] }])
    assert.equal(sent(codex, 'turn/start').at(-1), envelope(itemId, [0, 'Staging'], [1, 'Friday']))
  })
}

test('a question is over when the user goes on with something else, and in every history', async t => {
  const { codex, phone } = await working(t)
  codex.ask(ASKED)
  codex.finish()
  await phone.take()
  const [{ requestHandle }] = asked(phone)
  assert.notEqual(requestHandle, undefined)
  // The answer would get into the turn of something else if it counted what the phone has seen last.
  codex.begin([text('Something else')])
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Staging')], newTurn: true }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.deepEqual(sent(codex, 'turn/steer'), [])
  codex.finish()
  await phone.take()
  assert.deepEqual(asked(phone), [{ questions: SHOWN }])
  await assert.rejects(respond(phone, requestHandle, { answers: [chosen('0', 'Staging')] }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  // What was asked before the PC program began, or in another program, is only shown.
  codex.begin([text('Once more')])
  codex.ask(ASKED)
  codex.request(QUESTION, ONE)
  await phone.take()
  assert.equal(asked(phone).filter(({ requestHandle }) => requestHandle !== undefined).length, 2)
  const pc = await codexFixture({ turns: codex.turns })
  t.after(() => pc.close())
  const later = newPhone(pc, 'later')
  await later.open()
  assert.deepEqual(asked(later), [{ questions: SHOWN }, { questions: SHOWN }])
  await assert.rejects(respond(later, requestHandle, { answers: [chosen('0', 'Staging')] }), { code: 'CODEX_APPROVAL_NOT_FOUND' })
  assert.equal(pc.calls.filter(({ method }) => method.startsWith('turn/') || method.startsWith('respond')).length, 0)
})

test('the list of what waits has every question until it is answered or over', async t => {
  const { waiting, attention } = waitingList()
  const { codex, phone } = await working(t, { attention })
  const listed = async () => { await phone.take(); return [...waiting.values()] }
  codex.ask(ASKED)
  codex.request(QUESTION, ONE)
  codex.request(COMMAND, command)
  assert.deepEqual(await listed(), [['waiting_question', 'Which environment?'], ['waiting_question', 'Where?'], ['waiting_approval', 'npm test']])
  const [open, blocking] = asked(phone)
  assert.deepEqual([...waiting.keys()], [open.requestHandle, blocking.requestHandle, handles(phone)[0]].map(handle => `codex:approval:${handle}`))
  await respond(phone, blocking.requestHandle, STAGING)
  await respond(phone, handles(phone)[0], { decision: 'accept' })
  await respond(phone, open.requestHandle, { answers: [chosen('0', 'Staging')] })
  assert.deepEqual(await listed(), [['waiting_question', 'Which environment?']])
  codex.finish()
  // CodeX closes a chat that nobody looks at. The question can still be answered.
  codex.emit('thread/closed', {})
  assert.deepEqual(await listed(), [['waiting_question', 'Which environment?']])
  await respond(phone, open.requestHandle, { answers: [written('1', 'Friday')], newTurn: true })
  assert.deepEqual(await listed(), [])
  codex.ask(ASKED)
  codex.finish()
  assert.equal((await listed()).length, 1)
  codex.turn([text('Something else')], 'Yes.')
  assert.deepEqual(await listed(), [])
  // CodeX has accepted the answers, but the turn ends before it gets to them.
  codex.begin([text('Once more')])
  codex.ask(ASKED)
  await phone.take()
  const { steer } = codex
  codex.steer = () => {}
  await respond(phone, asked(phone).at(-1).requestHandle, { answers: [chosen('0', 'Staging'), written('1', 'Friday')] })
  codex.steer = steer
  assert.deepEqual(await listed(), [])
  codex.finish()
  assert.equal((await listed()).length, 1)
  // The last turn is taken back, and its question with it.
  codex.begin([text('Once more')])
  codex.ask(ASKED)
  codex.finish()
  assert.equal((await listed()).length, 1)
  codex.turns.pop()
  codex.domain.timelines.settleMs = 0
  await phone.close()
  await phone.open()
  assert.deepEqual(await listed(), [])
})

const SAVED = '12345678-1234-1234-1234-123456789012'
const home = process.env.CODEX_HOME
const line = (type, payload) => JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type, payload })
const event = payload => line('event_msg', payload)
/** How CodeX writes the messages of a chat. An older chat has events without an id. */
const FORMS = {
  events: {
    user: message => event({ type: 'user_message', message, images: [] }),
    said: message => event({ type: 'agent_message', message, phase: null }),
  },
  items: {
    user: (message, turnId, id) => event({ type: 'item_completed', thread_id: THREAD, turn_id: turnId, item: { type: 'UserMessage', id, content: [{ type: 'text', text: message }] } }),
    said: (message, turnId, id) => event({ type: 'item_completed', thread_id: THREAD, turn_id: turnId, item: { type: 'AgentMessage', id, content: [{ type: 'Text', text: message }], phase: null } }),
  },
}
const ASKED_TEXT = 'Which environment?\n- Staging\n- Production\n\nWhich deadline?'
const asItem = turnId => event({ type: 'item_completed', thread_id: THREAD, turn_id: turnId, item: {
  type: 'AgentMessage', id: 'call_1', content: [{ type: 'Text', text: ASKED_TEXT }], phase: 'final_answer', delivery: 'async', questions: ASKED,
} })
const asEvent = more => event({ type: 'agent_message', message: ASKED_TEXT, phase: 'final_answer', ...more })
const begun = turnId => event({ type: 'task_started', turn_id: turnId })
const step = (id, value) => event({ type: 'item_completed', thread_id: THREAD, turn_id: 'turn-1', item: { type: 'CommandExecution', id, command: ['ls'], ...value } })
const call = (id, input, name = 'request_user_input') => line('response_item', { type: 'function_call', id: `fc_${id}`, name, arguments: typeof input === 'string' ? input : JSON.stringify(input), call_id: id })
const output = (id, value) => line('response_item', { type: 'function_call_output', id: `fco_${id}`, call_id: id, output: JSON.stringify(value) })

async function sessionFile(t, lines) {
  const root = await mkdtemp(join(tmpdir(), 'ofa-questions-'))
  t.after(async () => {
    if (home === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = home
    await rm(root, { recursive: true, force: true })
  })
  process.env.CODEX_HOME = root
  const folder = join(root, 'sessions', '2026', '01', '01')
  await mkdir(folder, { recursive: true })
  const path = join(folder, `rollout-2026-01-01T00-00-00-${SAVED}.jsonl`)
  await writeFile(path, [line('session_meta', { id: SAVED }), ...lines].map(value => value.replaceAll(THREAD, SAVED) + '\n').join(''))
  return path
}

/** A PC on which another program has run a chat, with the file it has written. */
async function readBack(t, turns, lines) {
  const path = await sessionFile(t, lines)
  const codex = await codexFixture({ threadId: SAVED, turns: turns.map((items, index) => ({
    id: `turn-${index + 1}`, status: 'completed', startedAt: 1_700_000_000_000 + index * 1000, completedAt: 1_700_000_000_500 + index * 1000, items: items.map(disk => ({ live: {}, disk })),
  })) })
  t.after(() => codex.close())
  codex.path = path
  const phone = newPhone(codex)
  await phone.open()
  return { codex, phone, path }
}
const user = value => ({ type: 'userMessage', content: [text(value)] })
const answer = (value, more) => ({ type: 'agentMessage', text: value, ...more })

test('a question follows a photo opener even when the rollout skipped its entire image line', async t => {
  const image = 'data:image/png;base64,' + 'A'.repeat(180_000)
  const opener = { type: 'userMessage', content: [{ type: 'image', url: image }] }
  const path = await sessionFile(t, [
    begun('turn-1'), event({ type: 'user_message', message: '', images: [image] }),
    call('call_blocking', { questions: [QUESTIONS[0]] }), asItem('turn-1'),
  ])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const restore = async items => (await index.addTo(SAVED, [{ id: 'turn-1', items }]))[0].items
  for (const first of [opener, user('Examine the photo')]) {
    const restored = await restore([first, answer('Done')])
    assert.deepEqual(restored.map(item => item.type), ['userMessage', 'userInput', 'agentMessage', 'agentMessage'])
    assert.equal(restored[2].id, 'call_1')
    assert.equal(restored[3].text, 'Done')
  }
})

for (const typed of ['text', 'image', 'item']) {
  test('question follows a photo sent midway through a turn (' + typed + ')', async t => {
    const image = 'data:image/png;base64,' + 'A'.repeat(5 * 1024 * 1024)
    const first = FORMS.events.user('Review these')
    const caption = typed === 'image' ? '' : 'And this one'
    const middle = typed === 'item'
      ? event({ type: 'item_completed', thread_id: THREAD, turn_id: 'turn-1', item: {
          type: 'UserMessage', id: 'image-1', content: [{ type: 'image', url: image }, { type: 'text', text: caption }],
        } })
      : event({ type: 'user_message', message: caption, images: [image] })
    const path = await sessionFile(t, [begun('turn-1'), first, FORMS.events.said('Reading'), middle, asItem('turn-1')])
    const index = new StoredQuestions()
    index.locate(SAVED, path)
    const photo = { type: 'userMessage', id: 'renumbered-photo', content: [{ type: 'image', url: '' }, text(caption)] }
    const [turn] = await index.addTo(SAVED, [{ id: 'turn-1', items: [user('Review these'), answer('Reading'), photo, answer('Done')] }])
    assert.strictEqual(turn.items[2], photo)
    assert.equal(turn.items[3].id, 'call_1')
  })
}

for (const field of ['local_images','item']) {
  test('a question after a captionless local photo stays after the photo (' + field + ')', async t => {
    const image = { type: 'localImage', path: '/example/frame.png' }
    const middle = field === 'local_images'
      ? event({ type: 'user_message', message: '', images: [], local_images: [image.path] })
      : event({ type: 'item_completed', thread_id: THREAD, turn_id: 'turn-1', item: {
          type: 'UserMessage', id: 'photo', content: [{ ...image, type: 'LocalImage' }],
        } })
    const path = await sessionFile(t, [begun('turn-1'), FORMS.events.user('Start'), FORMS.events.said('Reviewing'), middle, asItem('turn-1')])
    const index = new StoredQuestions()
    index.locate(SAVED, path)
    const photo = { type: 'userMessage', content: [image] }
    const [turn] = await index.addTo(SAVED, [{ id: 'turn-1', items: [user('Start'), answer('Reviewing'), photo, answer('Done')] }])
    assert.strictEqual(turn.items[2], photo)
    assert.equal(turn.items[3].id, 'call_1')
  })
}

test('questions on early pages survive more than 64 later requests', async t => {
  const turns = Array.from({ length: 100 }, (_, n) => ({ id: 'turn-' + n, items: [user('Task ' + n), answer('Done')] }))
  const path = await sessionFile(t, turns.flatMap(({ id }) => [begun(id), asItem(id).replace('call_1', 'question-' + id)]))
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  // Cross the cache boundary in both directions, and include older clients' single whole-history read.
  for (const end of [100, 20, 10, 70, 90, 30, 40]) {
    const older = await index.addTo(SAVED, turns.slice(end - 10, end))
    assert.deepEqual(older.map(({ items }) => items[1].id), older.map(({ id }) => 'question-' + id))
  }
  const all = await index.addTo(SAVED, turns)
  assert.deepEqual(all.map(({ items }) => items[1].id), turns.map(({ id }) => 'question-' + id))
})

test('a transient read failure does not lose a page of questions or cause retries on denied access', async t => {
  const path = await sessionFile(t, [begun('turn-1'), asItem('turn-1')])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const probe = await open(path, 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const read = proto.read
  const load = () => index.addTo(SAVED, [{ id: 'turn-1', items: [user('Review')] }])
  let errors = ['EIO']
  let calls = 0
  t.mock.method(proto, 'read', async function (...args) {
    calls++
    if (errors.length) throw Object.assign(new Error('unable to read'), { code: errors.shift() })
    return read.apply(this, args)
  })
  assert.equal((await load())[0].items[1]?.id, 'call_1')
  assert.equal(calls, 2)
  await appendFile(path, '\n')
  errors = ['EAGAIN', 'EAGAIN']
  assert.equal((await load())[0].items.length, 1)
  assert.equal(calls, 4)
  errors = ['EACCES']
  assert.equal((await load())[0].items.length, 1)
  assert.equal(calls, 5)
})

test('a refresh during a pending read sees newly appended questions without a third refresh', { timeout: 5000 }, async t => {
  const path = await sessionFile(t, [begun('turn-1'), asItem('turn-1')])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const probe = await open(path, 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const stat = proto.stat
  const measured = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let reads = 0
  t.mock.method(proto, 'stat', async function (...args) {
    const result = await stat.apply(this, args)
    reads++
    measured.resolve()
    await gate.promise
    return result
  })
  const first = index.addTo(SAVED, [{ id: 'turn-1', items: [user('First')] }])
  const refresh = () => index.addTo(SAVED, [{ id: 'turn-2', items: [user('Second')] }])
  const following = []
  try {
    await measured.promise
    await appendFile(path, begun('turn-2') + '\n' + asItem('turn-2').replace(THREAD, SAVED).replace('call_1', 'call_2') + '\n')
    following.push(refresh(), refresh())
  } finally {
    gate.resolve()
  }
  assert.equal((await first)[0].items[1]?.id, 'call_1')
  for (const [turn] of await Promise.all(following)) assert.equal(turn.items[1]?.id, 'call_2')
  assert.equal(reads, 2)
})

test('a recovered question precedes its reply even on a page beginning with that reply', async t => {
  const path = await sessionFile(t, [begun('turn-1'), asItem('turn-1')])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const reply = user(envelope('call_1', [0, 'Staging']))
  const [{ items }] = await index.addTo(SAVED, [{ id: 'turn-1', items: [reply] }])
  assert.deepEqual(items.map(item => item.type), ['agentMessage', 'userMessage'])
})

test('a blocking question following a multi-megabyte photo stays with the right turn', async t => {
  const path = await sessionFile(t, [begun('turn-1')])
  await truncate(path, 120_000)
  await appendFile(path, '\n' + begun('turn-2') + '\n')
  await truncate(path, 5 * 1024 * 1024)
  await appendFile(path, '\n' + [
    call('call_after_photo', { questions: [QUESTIONS[0]] }),
    output('call_after_photo', { answers: { place: { answers: ['Staging'] } } }),
    begun('turn-3'),
  ].join('\n') + '\n')
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const pages = ['turn-1', 'turn-2', 'turn-3'].map(id => ({ id, items: [user(id)] }))
  const restored = await index.addTo(SAVED, pages)
  assert.deepEqual(restored.map(turn => turn.items.map(item => item.type)), [['userMessage'], ['userMessage', 'userInput'], ['userMessage']])
  assert.deepEqual(restored[1].items[1].asked.answers, [{ id: 'place', text: 'Staging' }])
})

test('resolve a linked Codex home but do not follow a substituted directory below it', async t => {
  const path = await sessionFile(t, [begun('turn-1'), asItem('turn-1')])
  const original = process.env.CODEX_HOME
  const dir = await mkdtemp(join(tmpdir(), 'ofa-link-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const alias = join(dir, 'home')
  await symlink(original, alias, 'junction')
  process.env.CODEX_HOME = alias
  const index = new StoredQuestions()
  const rows = async file => {
    index.locate(SAVED, file)
    return (await index.addTo(SAVED, [{ id: 'turn-1', items: [] }]))[0].items.map(item => item.id)
  }
  assert.deepEqual(await rows(await realpath(path)), ['call_1'])
  assert.deepEqual(await rows(path.replace(original, alias)), ['call_1'])
  process.env.CODEX_HOME = dir
  await symlink(join(original, 'sessions'), join(dir, 'sessions'), 'junction')
  assert.deepEqual(await rows(path.replace(original, dir)), [])
  assert.deepEqual(await rows(path), [])
})

test('a long session header is verified even in a photo-heavy chat', async t => {
  const path = await sessionFile(t, [])
  const write = id => writeFile(path, [
    line('session_meta', { base_instructions: { text: 'x'.repeat(70 * 1024) }, id }),
    'x'.repeat(6 * 1024 * 1024), asItem('turn-1').replace(THREAD, SAVED), '',
  ].join('\n'))
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const rows = async () => (await index.addTo(SAVED, [{ id: 'turn-1', items: [] }]))[0].items
  await write('not-this-session')
  assert.deepEqual(await rows(), [])
  await write(SAVED)
  assert.deepEqual((await rows()).map(item => item.id), ['call_1'])
})

test('older questions survive added photos and a cold reopen without a visible reply', async t => {
  const path = await sessionFile(t, [
    begun('turn-1'), 'x'.repeat(1024 * 1024),
    call('call_photo', { questions: [QUESTIONS[0]] }),
    output('call_photo', { answers: { place: { answers: ['Staging'] } } }),
    asItem('turn-1'),
  ])
  const open = () => {
    const index = new StoredQuestions()
    index.locate(SAVED, path)
    return index
  }
  const check = async index => {
    const [turn] = await index.addTo(SAVED, [{ id: 'turn-1', items: [user('Photo'), answer('Done')] }])
    assert.deepEqual(turn.items.map(item => item.id).filter(Boolean), ['call_photo', 'call_1'])
    assert.deepEqual(turn.items[1].asked.answers, [{ id: 'place', text: 'Staging' }])
    assert.equal(turn.items[1].asked.requestHandle, undefined)
  }
  const active = open()
  await check(active)
  await truncate(path, 7 * 1024 * 1024)
  await appendFile(path, '\n' + begun('turn-2') + '\n')
  await check(active)
  await check(open())
})

test('compaction inside a turn does not hide a question before the last photo', async t => {
  const path = await sessionFile(t, [begun('turn-1'), 'x'.repeat(128 * 1024), asItem('turn-1')])
  await truncate(path, 6 * 1024 * 1024)
  await appendFile(path, '\n' + line('turn_context', { turn_id: 'turn-1' }) + '\n' + FORMS.events.said('Done') + '\n')
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const [turn] = await index.addTo(SAVED, [{ id: 'turn-1', items: [user('Photo'), answer('Done')] }])
  assert.deepEqual(turn.items.map(item => item.id).filter(Boolean), ['call_1'])
})

for (const older of [false, true]) {
  test(`questions on a slow ${older ? 'older' : 'current'} page arrive once without reading again`, { timeout: 9000 }, async t => {
    const path = await sessionFile(t, [begun('turn-1'), 'x'.repeat(128 * 1024), asItem('turn-1')])
    const turns = Array.from({ length: older ? 12 : 2 }, (_, n) => ({
      id: 'turn-' + (n + 1), status: 'completed', startedAt: 1_700_000_000_000 + n * 1000, completedAt: 1_700_000_000_500 + n * 1000,
      items: [user(n === 1 ? envelope('call_1', [0, 'Staging']) : 'Task ' + n), answer('Done')].map(disk => ({ live: {}, disk })),
    }))
    if (older) {
      await truncate(path, 6 * 1024 * 1024)
      await appendFile(path, '\n' + turns.slice(1).map(turn => begun(turn.id)).join('\n') + '\n')
    }
    const codex = await codexFixture({ threadId: SAVED, pageTurns: 4, turns })
    t.after(() => codex.close())
    codex.path = path
    const phone = newPhone(codex)
    if (older) {
      await phone.open()
      await phone.older()
    }
    const probe = await open(path, 'r')
    const proto = Object.getPrototypeOf(probe)
    await probe.close()
    const stat = proto.stat
    const gate = Promise.withResolvers()
    let reads = 0
    t.mock.method(proto, 'stat', async function (...args) {
      reads += 1
      await gate.promise
      return stat.apply(this, args)
    })
    try {
      if (older) await phone.all()
      else await phone.open()
      assert.equal(phone.view.turns.length, turns.length)
      assert.equal(asked(phone).length, 0)
    } finally {
      gate.resolve()
    }
    const { epoch } = phone.view
    for (let n = 0; n < 70 && !asked(phone).length; n++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      await phone.take()
    }
    assert.equal(asked(phone).length, 1)
    assert.equal(asked(phone)[0].answers[0].text, 'Staging')
    assert.equal(asked(phone)[0].requestHandle, undefined)
    assert.equal(phone.view.epoch, epoch)
    assert.equal(reads, 1)
  })
}

test('overlapping slow refreshes keep known questions and apply the newest result', { timeout: 8400 }, async t => {
  const { phone, codex, path } = await readBack(t, [[user('Start'), answer('Done')]], [begun('turn-1'), asItem('turn-1')])
  assert.equal(asked(phone).length, 1)
  const probe = await open(path, 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const addQuestion = id => appendFile(path, asItem('turn-1').replace(THREAD, SAVED).replace('call_1', id) + '\n')
  await addQuestion('call_2')
  const gate = Promise.withResolvers()
  const stat = proto.stat
  t.mock.method(proto, 'stat', async function (...args) {
    const snapshot = await stat.apply(this, args)
    await gate.promise
    return snapshot
  })
  codex.turns.push({ id: 'turn-2', status: 'completed', startedAt: 1_700_000_010_000, completedAt: 1_700_000_010_500,
    items: [user('Second'), answer('Done')].map(disk => ({ live: {}, disk })) })
  try {
    await phone.call('dsh/timeline', {})
    await phone.take()
    assert.equal(phone.view.turns.length, 2)
    assert.equal(asked(phone).length, 1)
    // The native page still has the same messages. Only the rollout has more questions.
    await addQuestion('call_3')
    await phone.call('dsh/timeline', {})
    await phone.take()
    assert.equal(asked(phone).length, 1)
  } finally {
    gate.resolve()
  }
  for (let n = 0; n < 70 && asked(phone).length < 3; n++) {
    await new Promise(resolve => setTimeout(resolve, 20))
    await phone.take()
  }
  assert.equal(asked(phone).length, 3)
})

test('tool activity in a long turn cannot evict its earlier questions', async t => {
  const path = await sessionFile(t, [
    begun('turn-1'), asItem('turn-1'), call('call_early', { questions: [QUESTIONS[0]] }),
    ...Array.from({ length: 4_200 }, (_, index) => step('tool-' + index)),
    output('call_early', { answers: { place: { answers: ['Staging'] } } }),
  ])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const [turn] = await index.addTo(SAVED, [{ id: 'turn-1', items: [user('Photo')] }])
  assert.deepEqual(turn.items.map(item => item.id).filter(Boolean), ['call_1', 'call_early'])
  assert.deepEqual(turn.items[2].asked.answers, [{ id: 'place', text: 'Staging' }])
})

test('only a matching single-link Codex rollout may supply questions, even after the first read', async t => {
  const path = await sessionFile(t, [begun('turn-1'), asItem('turn-1')])
  const index = new StoredQuestions()
  const rows = async () => (await index.addTo(SAVED, [{ id: 'turn-1', items: [] }]))[0].items
  const other = '12345678-1234-1234-1234-123456789099'
  const another = path.replace(SAVED, other)
  const copy = id => line('session_meta', { id }) + '\n' + asItem('turn-1').replace(THREAD, SAVED) + '\n'
  await writeFile(another, copy(SAVED))
  const outside = join(process.env.CODEX_HOME, `rollout-2026-01-01T00-00-00-${SAVED}.jsonl`)
  await writeFile(outside, copy(SAVED))
  for (const candidate of [outside, another, 'relative.jsonl', null]) {
    index.locate(SAVED, candidate)
    assert.deepEqual(await rows(), [])
  }
  index.locate(SAVED, path)
  assert.equal((await rows()).length, 1)
  await link(path, path + '.link')
  assert.deepEqual(await rows(), [])
  await rm(path)
  await writeFile(path, copy(other))
  assert.deepEqual(await rows(), [])
  await writeFile(path, copy(SAVED))
  assert.equal((await rows()).length, 1)
  index.locate(SAVED, undefined)
  assert.deepEqual(await rows(), [])
})

test('opening a large chat reads bounded edges once and looks back only for a visible native answer', async t => {
  const path = await sessionFile(t, [begun('turn-1')])
  const mib = 1024 * 1024
  await truncate(path, 2 * mib - 245)
  await appendFile(path, '\n' + asItem('turn-1').replace(THREAD, SAVED) + '\n')
  await truncate(path, 12 * mib)
  await appendFile(path, '\n' + asItem('turn-2').replace(THREAD, SAVED).replace('call_1', 'call_2') + '\n')
  const probe = await open(path, 'r')
  const proto = Object.getPrototypeOf(probe)
  await probe.close()
  const read = proto.read
  let bytes = 0
  t.mock.method(proto, 'read', async function (...args) {
    const result = await read.apply(this, args)
    bytes += result.bytesRead
    return result
  })
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const latest = () => index.addTo(SAVED, [{ id: 'turn-2', items: [] }])
  for (const turns of await Promise.all([latest(), latest(), latest()])) assert.deepEqual(turns[0].items.map(i => i.id), ['call_2'])
  assert.ok(bytes > 0 && bytes < 5 * mib)
  const first = bytes
  await latest()
  assert.equal(bytes, first)
  const older = () => index.addTo(SAVED, [{ id: 'turn-1', items: [user(envelope('call_1', [0, 'Staging']))] }])
  assert.deepEqual((await older())[0].items.map(item => item.type), ['agentMessage', 'userMessage'])
  assert.ok(bytes > first)
  const total = bytes
  await older()
  assert.equal(bytes, total)
})

test('a later reply restores the correct original turn across a large gap and separate history pages', async t => {
  const path = await sessionFile(t, [begun('turn-1')])
  await truncate(path, 1024 * 1024)
  await appendFile(path, '\n' + asItem('turn-1').replace(THREAD, SAVED) + '\n')
  await truncate(path, 8 * 1024 * 1024)
  await appendFile(path, '\n' + begun('turn-2') + '\n')
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const response = user(envelope('call_1', [0, 'Staging']))
  const [later] = await index.addTo(SAVED, [{ id: 'turn-2', items: [response] }])
  assert.deepEqual(later.items, [response])
  for (const included of [[], [answer(ASKED_TEXT, { id: 'call_1' })], [answer(ASKED_TEXT)]]) {
    const first = { id: 'turn-1', items: [user('Export'), ...included] }
    const [original] = await index.addTo(SAVED, [first])
    assert.deepEqual(original.items.map(item => item.type), ['userMessage', 'agentMessage'])
    assert.deepEqual(original.items[1].questions, ASKED)
    assert.equal(original.items[1].requestHandle, undefined)
  }
})

test('identical questions keep their ids and file order when the newer answer is read first', async t => {
  const path = await sessionFile(t, [begun('turn-1')])
  const item = asItem('turn-1').replace(THREAD, SAVED)
  await truncate(path, 128 * 1024)
  await appendFile(path, '\n' + item + '\n' + item.replace('call_1', 'call_2') + '\n')
  await truncate(path, 8 * 1024 * 1024)
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  await Promise.all(['call_2', 'call_1'].map(id =>
    index.addTo(SAVED, [{ id: 'turn-2', items: [user(envelope(id, [0, 'Staging']))] }])))
  const [restored] = await index.addTo(SAVED, [{ id: 'turn-1', items: [] }])
  assert.deepEqual(restored.items.map(item => item.id), ['call_1', 'call_2'])
  assert.deepEqual(await index.addTo(SAVED, [restored]), [restored])
})

test('only native Codex records can add questions, including at the exact tail boundary', async t => {
  const valid = asItem('turn-1')
  const falseItem = asItem('turn-2').replace('"event_msg"', '"response_item"')
  const falseCall = call('call_2', { questions: QUESTIONS }).replace('"response_item"', '"event_msg"')
  const rest = [valid, begun('turn-2'), falseItem, falseCall].join('\n') + '\n'
  const tail = rest + 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(rest.replaceAll(THREAD, SAVED)) - 1)
  const path = await sessionFile(t, ['x'.repeat(128 * 1024), tail])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const turns = await index.addTo(SAVED, ['turn-1', 'turn-2'].map(id => ({ id, items: [] })))
  assert.deepEqual(turns.map(t => t.items.map(i => i.id)), [['call_1'], []])
})

test('an item with a known id and missing options is supplemented once', async t => {
  const path = await sessionFile(t, [begun('turn-1'), asItem('turn-1')])
  const index = new StoredQuestions()
  index.locate(SAVED, path)
  const [turn] = await index.addTo(SAVED, [{ id: 'turn-1', items: [answer(ASKED_TEXT, { id: 'call_1' })] }])
  assert.equal(turn.items.length, 1)
  assert.deepEqual(turn.items[0].questions, ASKED)
})

for (const [name, write, given] of [
  ['as an item, which CodeX leaves out of an older chat', () => [asItem('turn-1')], []],
  ['by a program that puts blanks into its lines', () => [asItem('turn-1').replaceAll('":', '": ').replaceAll(',"', ', "')], []],
  ['as an item and as an event, which comes back under a number', () => [asItem('turn-1'), asEvent({ delivery: 'async', questions: ASKED })], [answer(ASKED_TEXT, { delivery: 'async', questions: ASKED })]],
  ['as an event with only the text, and as an item', () => [asEvent(), asItem('turn-1')], [answer(ASKED_TEXT)]],
  ['as an event with the questions, which CodeX has not understood', () => [asEvent({ delivery: 'async', questions: ASKED })], [answer(ASKED_TEXT)]],
]) {
  test(`a question that was stored ${name} is shown with its answers and cannot be answered`, async t => {
    const { user: asks, said } = FORMS.events
    const reply = envelope('call_1', [0, 'Staging'], [1, 'Friday'])
    const turns = [
      [user('Deploy the site'), answer('I look at the settings.'), ...given, answer('I go on meanwhile.')],
      [user(reply), answer('Staging, by Friday.')],
    ]
    const { codex, phone } = await readBack(t, turns, [
      begun('turn-1'), asks('Deploy the site'), said('I look at the settings.'), ...write(), said('I go on meanwhile.'),
      begun('turn-2'), asks(reply), said('Staging, by Friday.'),
    ])
    assert.deepEqual(asked(phone), [{ questions: SHOWN, answers: [{ id: '0', text: 'Staging' }, { id: '1', text: 'Friday' }] }])
    assert.deepEqual(spoken(phone), [
      'Deploy the site', 'I look at the settings.', ASKED_TEXT, 'I go on meanwhile.', 'Which environment?\nStaging\n\nWhich deadline?\nFriday', 'Staging, by Friday.',
    ])
    // Phones without a timeline read the same.
    const records = (await phone.call('dsh/sessionHistory')).records.filter(({ event }) => event.type.endsWith('/message'))
    assert.equal(records.filter(({ event }) => JSON.stringify(event).includes('- Production')).length, 1)
    assert.equal(codex.calls.filter(({ method }) => method.startsWith('turn/')).length, 0)
  })
}

for (const form of ['events', 'items']) {
  test(`questions that have stopped CodeX are found in the file of a chat (${form}), without what was secret`, async t => {
    const { user: asks, said } = FORMS[form]
    const id = number => form === 'items' ? { id: `message-${number}` } : {}
    const tool = number => ({ type: 'commandExecution', id: `tool-${number}`, command: 'ls', status: 'completed', aggregatedOutput: '' })
    const { phone, path, codex } = await readBack(t, [
      [{ ...user('Deploy the site'), ...id(1) }, answer('Same words.', id(2)), tool(1), tool(2), answer('Same words.', id(3))],
      [{ ...user('Go on'), ...id(4) }, answer('Yes.', id(5))],
    ], [
      begun('turn-1'), asks('Deploy the site', 'turn-1', 'message-1'), said('Same words.', 'turn-1', 'message-2'),
      ...form === 'items' ? [step('tool-1', { aggregated_output: 'x'.repeat(5_000) })] : [],
      call('call_1', { questions: [{ ...QUESTIONS[0], isOther: undefined }, QUESTIONS[1]] }),
      output('call_other', { answers: { place: { answers: ['Production'] } } }),
      output('call_1', { answers: { place: { answers: ['Staging', 'user_note: the small one'] }, key: { answers: ['user_note: test-only-hidden-text'] } } }),
      ...form === 'items' ? [step('tool-2')] : [], said('Same words.', 'turn-1', 'message-3'),
      begun('turn-2'), asks('Go on', 'turn-2', 'message-4'),
      call('call_2', { questions: [QUESTIONS[0]] }), output('call_2', { answers: { place: { answers: ['None of the above', 'user_note: nowhere'] } } }),
      call('call_3', { questions: [QUESTIONS[0]] }), output('call_3', { answers: {} }),
      call('call_4', 'not json'), call('call_5', { questions: [QUESTIONS[0]] }, 'another_tool'), call('call_6', { questions: [QUESTIONS[0]] }),
    ])
    const [place] = SHOWN_QUESTIONS
    const { custom: _custom, ...chosenOnly } = place
    assert.deepEqual(asked(phone), [
      { questions: [chosenOnly, SHOWN_QUESTIONS[1]], blocking: true, answers: [{ id: 'place', text: 'Staging\nthe small one' }, { id: 'key' }] },
      { questions: [place], blocking: true, answers: [{ id: 'place', text: 'nowhere' }] },
      { questions: [place], blocking: true, answers: [] },
      // Nobody knows whether the other program still waits for this one.
      { questions: [place], blocking: true },
    ])
    assert.ok(!JSON.stringify(phone.view).includes('test-only-hidden-text'))
    const order = phone.view.turns[0].records.map(({ event: { type, data } }) => data.asked ? 'question' : type).filter(type => !type.startsWith('turn/') && type !== 'tool/result')
    assert.deepEqual(order, form === 'items'
      ? ['user/message', 'assistant/message', 'tool/call', 'question', 'tool/call', 'assistant/message']
      : ['user/message', 'assistant/message', 'question', 'tool/call', 'tool/call', 'assistant/message'])
    // The other program goes on. Only what is new is read, also if a line was not complete yet.
    const rest = `${output('call_6', { answers: { place: { answers: ['Production'] } } })}\n`
    await appendFile(path, rest.slice(0, 100))
    await phone.call('dsh/timeline', {})
    await phone.take()
    assert.equal(asked(phone).at(-1).answers, undefined)
    await appendFile(path, rest.slice(100))
    await phone.call('dsh/timeline', {})
    await phone.take()
    assert.deepEqual(asked(phone).at(-1).answers, [{ id: 'place', text: 'Production' }])
    assert.equal(codex.calls.filter(({ method }) => method.startsWith('turn/')).length, 0)
  })
}

test('a chat is shown without its file, and with one that has other or endless lines', async t => {
  const turns = [[user('Deploy the site'), answer('Yes.')]]
  for (const lines of [[], ['', 'no json', '{"type":"item_completed"', event({ type: 'item_completed' }), event({ type: 'item_completed', item: 7 }), line('turn_context', null), `{"type":"agent_message","payload":{"message":"${'x'.repeat(5 * 1024 * 1024)}"}}`, call('call_1', { questions: 7 }), output('call_1', 7)]]) {
    const { phone, codex } = await readBack(t, turns, lines)
    assert.deepEqual([spoken(phone), asked(phone)], [['Deploy the site', 'Yes.'], []])
    codex.path = join(tmpdir(), 'not there', 'chat.jsonl')
    await phone.call('dsh/timeline', {})
    await phone.take()
    assert.deepEqual([spoken(phone), asked(phone)], [['Deploy the site', 'Yes.'], []])
  }
  // A question after such a line is found.
  const { phone } = await readBack(t, turns, [begun('turn-1'), FORMS.events.user('Deploy the site'), event({ type: 'other', text: 'x'.repeat(9 * 1024 * 1024) }), asItem('turn-1'), FORMS.events.said('Yes.')])
  assert.deepEqual([spoken(phone), asked(phone)], [['Deploy the site', ASKED_TEXT, 'Yes.'], [{ questions: SHOWN }]])
})

for (const withFile of [false, true]) {
  test(`a question in an older chat stays there when the turn is over, and can still be answered (${withFile ? 'with' : 'without'} its file)`, async t => {
    const { codex, phone } = await working(t, { threadId: SAVED })
    codex.domain.timelines.settleMs = 0
    codex.say('I look at the settings.')
    const itemId = codex.ask(ASKED, null)
    codex.say('I go on meanwhile.')
    codex.finish()
    await phone.take()
    const [{ requestHandle }] = asked(phone)
    if (withFile) {
      const { user: asks, said } = FORMS.events
      codex.path = await sessionFile(t, [begun('turn-1'), asks('Deploy the site'), said('I look at the settings.'), asItem('turn-1').replace('call_1', itemId), said('I go on meanwhile.')])
    }
    // CodeX does not give the question back.
    for (const _reading of [1, 2]) {
      await phone.call('dsh/timeline', {})
      await phone.take()
      assert.deepEqual(asked(phone), [{ questions: SHOWN, requestHandle, startsTurn: true }])
      assert.deepEqual(spoken(phone), ['Deploy the site', 'I look at the settings.', ASKED_TEXT, 'I go on meanwhile.'])
    }
  await respond(phone, requestHandle, { answers: [chosen('0', 'Staging')], newTurn: true }, SAVED)
  await phone.take()
    assert.deepEqual(asked(phone)[0].answers, [{ id: '0', text: 'Staging' }])
  })
}
