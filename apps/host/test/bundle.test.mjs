import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { resolveRealmStorage } from '../src/realm-storage.ts'
import { generateKeyPair } from '../src/vendor/crypto/index.ts'

const binary = 'eva-remote-host.mjs'
const input = new URL('../dist/' + binary, import.meta.url)
async function isolated(t) {
  // The bundle test uses its own user profile and no global NODE_PATH.
  const dir = await mkdtemp(fileURLToPath(new URL('../.tmp-eva-bundle-', import.meta.url)))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  await mkdir(bin)
  await copyFile(input, join(bin, binary))
  const run = (...args) => {
    const child = spawn(process.execPath, ['--no-global-search-paths', binary, ...args], {
      cwd: bin, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, DSH_HOME: join(dir, 'env-home'),
        CODEX_HOME: join(dir, 'empty-codex'), NODE_PATH: '', NODE_OPTIONS: '', TMP: dir, TEMP: dir, TMPDIR: dir },
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', b => { stdout += b })
    child.stderr.on('data', b => { stderr += b })
    const done = once(child, 'close').then(([code]) => ({ code, stdout, stderr }))
    return { child, done }
  }
  return { dir, run }
}

test('isolated bundle with no node_modules runs --version and offline --self-test', { timeout: 30000 }, async t => {
  const { dir, run } = await isolated(t)
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const version = await run('--version').done
  assert.equal(version.code, 0)
  assert.equal(version.stdout.trim(), metadata.version)
  const result = await run('--self-test').done
  assert.equal(result.code, 0)
  assert.match(result.stdout, /self-test OK/)
  assert.deepEqual(await readdir(join(dir, 'bin')), [binary])
  assert.ok(!existsSync(join(dir, 'node_modules')))
})

test('single-file daemon enforces the lock, reloads to disabled and removes IPC on shutdown', { timeout: 30000 }, async t => {
  const { dir, run } = await isolated(t)
  const server = createServer((_request, response) => response.writeHead(200).end())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const lock = join(dir, 'host.lock'), ipc = join(dir, 'ipc.json'), config = join(dir, 'config.json')
  const args = ['--lock-file', lock, '--ipc-file', ipc, '--config', config,
    '--data-dir', join(dir, 'profile'), '--service-mode', 'windows_service']
  // No device credentials, so this process cannot start any real backend.
  await writeFile(config, JSON.stringify({ remote_enabled: true, selection: 'auto', routes: [{
    id: 'loop', kind: 'lan', priority: 1, realm_id: 'example', name: 'local',
    endpoint: 'http://127.0.0.1:' + server.address().port, enabled: true, force_relay: true, ca_pem: '',
  }] }))
  const first = run(...args)
  try {
    for (let i = 0; i < 500 && !existsSync(ipc) && first.child.exitCode === null; i++) await wait(20)
    assert.ok(existsSync(ipc))
    const { token, port, pid } = JSON.parse(await readFile(ipc, 'utf8'))
    assert.equal(pid, first.child.pid)
    const invoke = async path => {
      const response = await fetch('http://127.0.0.1:' + port + '/' + path, {
        method: path === 'status' ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token },
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    const status = await invoke('status')
    assert.equal(status.service_mode, 'windows_service')
    assert.ok(status.host_device_id && status.host_fingerprint)
    assert.equal(status.routes.length, 1)
    assert.ok(existsSync(join(dir, 'profile', 'realms')))
    assert.ok(!existsSync(join(dir, 'env-home')))
    const duplicate = await run(...args).done
    assert.equal(duplicate.code, 2)
    assert.match(duplicate.stderr, /already running/)
    await writeFile(config, JSON.stringify({ remote_enabled: false }))
    assert.equal((await invoke('reload-config')).state, 'disabled')
    assert.equal((await invoke('drain')).can_update, true)
    assert.equal((await invoke('shutdown')).ok, true)
    const result = await first.done
    assert.equal(result.code, 0)
    assert.equal(existsSync(ipc), false)
    assert.equal(existsSync(lock), false)
    assert.ok(![result.stderr, result.stdout, duplicate.stderr].some(s => s.includes(token)))
  } finally {
    if (first.child.exitCode === null) first.child.kill()
    await first.done
    server.closeAllConnections()
    server.close()
  }
})

test('standalone setup never persists or echoes the password or login session, even on rejection',
  { timeout: 30_000 }, async t => {
    const { dir, run } = await isolated(t)
    const password = randomUUID(), session = randomUUID(), account = 'owner@example.invalid'
    const access = randomUUID(), refresh = randomUUID()
    const attempts = []
    let reject = true
    const server = createServer(async (req, res) => {
      const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
      let body = ''
      for await (const chunk of req) body += chunk
      const data = JSON.parse(body || '{}')
      attempts.push(req.url)
      if (req.method === 'POST' && req.url === '/api/v1/auth/login' && data.email === account &&
          data.password === password && !req.headers.authorization) return reply(200, { token: session })
      if (req.headers.authorization === 'Bearer ' + session && req.method === 'POST') {
        if (req.url === '/api/v1/auth/logout') return reply(200, { status: 'ok' })
        if (req.url === '/api/v1/devices/register' && !reject && data.v === 1 && data.device?.role === 'host' &&
            data.device?.name === 'Test PC' && data.device?.identityKey && !data.device.privateKey) {
          return reply(200, { accessToken: access, refreshToken: refresh, accessTokenExpiresAt: Date.now() + 60000,
            refreshTokenExpiresAt: Date.now() + 120000 })
        }
      }
      return reply(401, { error: { code: 'AUTH_INVALID', message: session + password, retryable: false } })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    const profile = join(dir, 'profile')
    const config = join(profile, 'remote-config.json')
    const serverUrl = 'http://127.0.0.1:' + server.address().port
    const setup = async (line, ...options) => {
      const process = run('--setup', '--server', serverUrl + '/', '--name', 'Test PC', '--data-dir', profile, '--email', account, ...options)
      process.child.stdin.end(line + '\n')
      const { code, stdout, stderr } = await process.done
      assert.ok(![password, session, access, refresh, account].some(secret => (stdout + stderr).includes(secret)))
      return code
    }
    assert.equal(await setup('wrong'), 1)
    assert.ok(!existsSync(config))
    assert.equal(await setup(password), 1)
    assert.ok(!existsSync(config))
    assert.equal(attempts.at(-1), '/api/v1/auth/logout')
    reject = false
    assert.equal(await setup(password), 0)
    assert.deepEqual(attempts.slice(-3), ['/api/v1/auth/login', '/api/v1/devices/register', '/api/v1/auth/logout'])
    const saved = JSON.parse(await readFile(config, 'utf8'))
    assert.equal(saved.routes[0].endpoint, serverUrl)
    assert.equal(saved.routes[0].force_relay, true)
    const external = JSON.stringify({ ...saved, revision: 'retained' })
    await writeFile(config, external)
    const baseline = attempts.length
    assert.equal(await setup(password, '--realm', 'unknown'), 1)
    assert.equal(attempts.length, baseline)
    assert.equal(await setup(password, '--realm', saved.routes[0].realm_id), 0)
    assert.equal(await readFile(config, 'utf8'), external)
    assert.ok(!existsSync(join(dir, 'env-home')))
    let credentialCount = 0
    for (const entry of await readdir(profile, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const content = await readFile(join(entry.parentPath, entry.name), 'utf8')
      assert.ok(![password, session, account].some(secret => content.includes(secret)))
      if (entry.name === 'server-credentials.json') {
        credentialCount++
        assert.ok(content.includes(access) && content.includes(refresh))
      } else assert.ok(!content.includes(access) && !content.includes(refresh))
    }
    assert.equal(credentialCount, 1)
  })

test('the owner lists and approves one waiting request on the command line', { timeout: 60000 }, async t => {
  const { dir, run } = await isolated(t)
  const home = join(dir, 'remote-host')
  const cli = (...args) => run('--data-dir', home, ...args).done
  assert.match((await cli('--trust-phone=list')).stdout, /^No phone is waiting/)
  assert.equal((await cli('--trust-phone=list', '--json')).stdout, '[]\n')
  const [identities, second] = await Promise.all(['one', 'two'].map(async realm_id =>
    (await resolveRealmStorage(home, [{ realm_id, endpoint: 'https://127.0.0.1:9' }])).identities))
  // One key in 64 starts with a dash, which a separate argument could not pass.
  let { publicKey } = generateKeyPair()
  while (!publicKey.startsWith('-')) ({ publicKey } = generateKeyPair())
  const deviceId = randomUUID()
  const relay = 'https://relay.example'
  // The same phone waits in two realms behind one address, first in the one it gets approved for.
  for (const store of [identities, second]) {
    await store.requestTrust({ deviceId, publicKey, platform: 'android', membershipId: 'account:one',
      name: 'Pixel\u001b[2J\r\n\u202e--trust-phone=fake' }, relay)
    await wait(2)
  }

  const list = await cli('--trust-phone=list')
  assert.equal(list.code, 0)
  const lines = list.stdout.split('\n')
  const [id, otherId] = ['one', 'two'].map(realm => {
    const entry = lines.findIndex(line => line.startsWith('Pixel [2J --trust-phone=fake (android) in realm ' + realm + ' on ' + relay + ', '))
    const [, key, request] = /^  --trust-phone=(\S+) --request=([0-9a-f]{16})$/.exec(lines[entry + 1])
    assert.equal(key, publicKey)
    return request
  })
  assert.notEqual(id, otherId)
  // The Windows client reads this form and hands the key and the ID back unchanged.
  const items = JSON.parse((await cli('--trust-phone=list', '--json')).stdout)
  assert.ok(items.every(item => Date.now() - item.requestedAt < 60000) && items[0].requestedAt > items[1].requestedAt)
  assert.deepEqual(items, [['two', otherId], ['one', id]].map(([realm, id], i) => ({ id, name: 'Pixel [2J --trust-phone=fake',
    platform: 'android', publicKey, realm, relay, requestedAt: items[i].requestedAt })))
  for (const [args, message] of [
    [['--trust-phone=' + publicKey, '--request=' + id, '--service-mode', 'windows_service'], /Only use --trust-phone locally/],
    [['--trust-phone=' + publicKey], /including --request/],
    [['--trust-phone=list', '--request=' + id], /including --request/],
    [['--trust-phone=' + deviceId, '--request=' + id], /No request with this ID and key is waiting/],
    [['--trust-phone=' + publicKey, '--request=' + id.slice(1)], /No request with this ID and key is waiting/],
    [['--trust-phone=' + publicKey, '--request=' + id, '--json'], /only with --trust-phone=list/],
    [['--json'], /only with --trust-phone=list/],
    [['--trust-phone=' + publicKey, '--server', relay], /Only use relay and account options with --setup/],
    [['--request=' + id], /Use --request only with --trust-phone/],
  ]) {
    const refused = await cli(...args)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, message)
  }
  assert.equal(await identities.lookupPeer(deviceId), undefined)
  const approved = await cli('--trust-phone=' + publicKey, '--request=' + id)
  assert.equal(approved.code, 0)
  assert.match(approved.stdout, /^Approved Pixel .* in realm one on /)
  assert.equal((await identities.lookupPeer(deviceId)).publicKey, publicKey)
  assert.equal(await second.lookupPeer(deviceId), undefined)
  const { stdout: left } = await cli('--trust-phone=list')
  assert.ok(!left.includes(id) && left.includes('  --trust-phone=' + publicKey + ' --request=' + otherId + '\n'))
})

test('only a local owner can write the opt-in policy used by managed and standalone hosts', { timeout: 30000 }, async t => {
  const { dir, run } = await isolated(t)
  const args = ['--data-dir', join(dir, 'remote-host'), '--set-host-policy']
  const policy = join(dir, 'remote-host', 'host-policy.json')
  const selected = 'codex_full_access,acp_auto_approve,remote_terminal'
  assert.equal((await run(...args, 'invalid').done).code, 1)
  assert.equal((await run(...args, selected, '--service-mode', 'windows_service').done).code, 1)
  assert.equal(existsSync(policy), false)
  assert.equal((await run(...args, selected).done).code, 0)
  assert.deepEqual(JSON.parse(await readFile(policy, 'utf8')), {
    codex_full_access: true, acp_auto_approve: true, remote_terminal: true,
  })
  assert.equal((await run(...args, 'off').done).code, 0)
  assert.deepEqual(JSON.parse(await readFile(policy, 'utf8')), {
    codex_full_access: false, acp_auto_approve: false, remote_terminal: false,
  })
})
