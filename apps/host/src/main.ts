import { selfTestPortableSqlite } from './acp/adapters/antigravity/portable-sqlite.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { generateKeyPair, NoiseIkSession } from '@dsh-remote/crypto'
import { importPairing } from './import-pairing.js'
import { loadHostPolicy, setHostPolicy } from './host-policy.js'
import { RemoteEngine } from './engine.js'
import { readConfig } from './route-manager.js'
import { setupHost, SetupError } from './setup.js'
import { IdentityStore } from './identity-store.js'
import { acquireInstanceLock, InstanceLockedError } from './instance-lock.js'
import { startIpcServer } from './ipc-server.js'
import { trustPhone } from './trust-phone.js'
import { loadWeriftFactory } from './werift-rtc.js'

declare const EVA_REMOTE_VERSION: string
const version = EVA_REMOTE_VERSION
type Ipc = Awaited<ReturnType<typeof startIpcServer>>

async function selfTest() {
  // No inherited profile, backend discovery or remote transport.
  const root = await mkdtemp(join(tmpdir(), 'eva-remote-check-'))
  const ipcFile = join(root, 'ipc.json')
  const engine = new RemoteEngine({ configPath: join(root, 'empty.json'), dshHome: root, backends: false })
  let ipc: Ipc | undefined
  try {
    const directory = join(root, 'identity')
    const host = await new IdentityStore({ directory }).loadOrCreate('self-test')
    const reloaded = await new IdentityStore({ directory }).loadExisting()
    if (reloaded?.fingerprint !== host.fingerprint || reloaded.deviceId !== host.deviceId) throw new Error()
    const peer = generateKeyPair()
    const prologue = new Uint8Array(8)
    const a = new NoiseIkSession({ role: 'initiator', localPrivateKey: peer.privateKey,
      localPublicKey: peer.publicKey, remotePublicKey: host.publicKey, prologue })
    const b = new NoiseIkSession({ role: 'responder', localPrivateKey: host.privateKey,
      localPublicKey: host.publicKey, remotePublicKey: peer.publicKey, prologue })
    b.readHandshake(a.writeHandshake())
    a.readHandshake(b.writeHandshake())
    if (b.decrypt(a.encrypt(Uint8Array.of(1)))[0] !== 1) throw new Error()
    a.destroy()
    b.destroy()
    if (!await loadWeriftFactory({ preferredHostIpv4Candidates: [] })) throw new Error()
    await selfTestPortableSqlite()
    await engine.routes.reload()
    await engine.routes.checkNow()
    ipc = await startIpcServer({
      ipcFile, version, serviceMode: 'user_daemon', activity: engine.activity, status: () => engine.status(),
      reload: () => engine.routes.reload(), shutdown: () => engine.close(),
    })
    const { token } = JSON.parse(await readFile(ipcFile, 'utf8'))
    const response = await fetch('http://127.0.0.1:' + ipc.port + '/status', {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000),
    })
    if (!response.ok || (await response.json() as { state: string }).state !== 'disabled') throw new Error()
  } finally {
    try { await ipc?.close(); await engine.close() }
    finally { await rm(root, { recursive: true, force: true }) }
  }
  console.log('EVA Remote ' + version + ' self-test OK (identity, Noise IK, WebRTC, SQLite, routes, IPC)')
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, 'ipc-file': { type: 'string' }, 'lock-file': { type: 'string' },
    'data-dir': { type: 'string' }, 'dsh-home': { type: 'string' }, 'service-mode': { type: 'string' },
    'set-host-policy': { type: 'string' }, 'trust-phone': { type: 'string' }, request: { type: 'string' }, json: { type: 'boolean' },
    'import-pairing': { type: 'string' }, realm: { type: 'string' },
    setup: { type: 'boolean' }, server: { type: 'string' }, email: { type: 'string' }, name: { type: 'string' },
    'ca-file': { type: 'string' }, 'allow-http': { type: 'boolean' }, help: { type: 'boolean' },
    'no-backends': { type: 'boolean' }, 'enable-terminal': { type: 'boolean' },
    version: { type: 'boolean' }, 'self-test': { type: 'boolean' },
  } })
  if (values.help) {
    console.log('EVA Remote Host\n' +
      '  --setup --server URL --email EMAIL [--name NAME] [--ca-file FILE] [--allow-http]\n' +
      '  [--no-backends] [--enable-terminal]\n' +
      '  --set-host-policy off | codex_full_access,acp_auto_approve,remote_terminal\n' +
      '  --trust-phone=list [--json] | --trust-phone=KEY --request=ID\n' +
      '  --import-pairing OLD_DSH_HOME --realm ID --config FILE --data-dir DIR\n' +
      '  --setup --realm ID --config FILE --data-dir DIR --server URL --email EMAIL\n' +
      '  --version | --self-test | --help\n' +
      'Use --data-dir DIR for an isolated profile on both setup and startup.\n' +
      'The password is read from the terminal or one UTF-8 line on stdin.')
    return
  }
  if (values.version) { console.log(version); return }
  if (values['self-test']) return selfTest()
  if (!values.setup && (values.server || values.email || values.name || values['ca-file'] || values['allow-http'])) {
    throw new SetupError('Only use relay and account options with --setup.')
  }
  if (values.json && values['trust-phone'] !== 'list') throw new SetupError('Use --json only with --trust-phone=list.')
  // Older Windows supervisors supplied another app's home. Never use its
  // identities. Keep managed state beside the external Hub configuration.
  const managed = values['dsh-home'] && values.config && values['service-mode']
    ? join(dirname(resolve(values.config)), 'remote-host') : undefined
  const home = resolve(values['data-dir'] ?? managed ?? join(homedir(), '.eva-remote-clean'))
  if (values['import-pairing'] !== undefined) {
    if (!values['import-pairing'] || !values.realm || !values.config || !values['data-dir'] ||
        Object.keys(values).some(option => !['import-pairing', 'realm', 'config', 'data-dir'].includes(option))) {
      throw new SetupError('Only use --import-pairing locally with --realm, --config and --data-dir.')
    }
    try {
      const count = await importPairing(resolve(values['import-pairing']), home, values.realm, resolve(values.config))
      console.log('Imported Host identity and ' + count + ' verified peers. Reauthorize via Hub or --setup --realm.')
    } catch (error) {
      if (error instanceof InstanceLockedError) throw error
      throw new SetupError('Cannot safely import this pairing. Keep the original profile and pair again.')
    }
    return
  }
  if (values.realm !== undefined && !values.setup) throw new SetupError('Use --realm only with --setup or --import-pairing.')
  if (values['set-host-policy'] !== undefined) {
    if (Object.keys(values).some(option => !['set-host-policy', 'data-dir'].includes(option))) {
      throw new SetupError('Only use --set-host-policy locally, optionally with --data-dir.')
    }
    try { await setHostPolicy(home, values['set-host-policy']) }
    catch { throw new SetupError('Cannot write the selected private Host policy. Use --help for available options.') }
    console.log('Local Host policy updated. Restart the Host to apply it.')
    return
  }
  if (values['trust-phone'] !== undefined) {
    if (Object.keys(values).some(option => !['trust-phone', 'request', 'data-dir', 'json'].includes(option))) {
      throw new SetupError('Only use --trust-phone locally, optionally with --data-dir.')
    }
    if ((values['trust-phone'] === 'list') !== (values.request === undefined)) {
      throw new SetupError('To approve a phone, use its whole line from --trust-phone=list, including --request.')
    }
    const result = await trustPhone(home, values['trust-phone'], values.request, values.json)
    if (!result) throw new SetupError('No request with this ID and key is waiting. Check it with --trust-phone=list.')
    console.log(result)
    return
  }
  if (values.request !== undefined) throw new SetupError('Use --request only with --trust-phone.')
  const configPath = resolve(values.config ?? join(home, 'remote-config.json'))
  const ipcFile = resolve(values['ipc-file'] ?? join(home, 'remote-host.ipc.json'))
  const lockFile = resolve(values['lock-file'] ?? join(home, 'remote-host.lock'))
  if (new Set([configPath, ipcFile, lockFile].map(p => process.platform === 'win32' ? p.toLowerCase() : p)).size !== 3) {
    throw new Error('Control paths must differ')
  }
  const policy = await loadHostPolicy(home).catch(() => {
    throw new SetupError('Invalid or unprotected host-policy.json. Run --set-host-policy off to reset it.')
  })
  const lock = await acquireInstanceLock(lockFile)
  if (values.setup) {
    try { await setupHost(home, configPath, values) }
    finally { await lock.release() }
    return
  }
  const config = await readConfig(configPath)
  if (!config.remote_enabled || !config.routes.some(route => route.enabled)) {
    await lock.release()
    throw new SetupError('Host not configured. Run --setup --server URL --email EMAIL first.')
  }
  const engine = new RemoteEngine({ configPath, dshHome: home, policy,
    backends: !values['no-backends'], terminal: !values['service-mode'] && values['enable-terminal'] === true })
  let ipc: Ipc | undefined
  let closing: Promise<void> | undefined
  let initialError = false
  const shutdown = () => closing ??= (async () => {
    try {
      await engine.close()
    } finally {
      try { await ipc?.close() } finally { await lock.release() }
    }
  })()
  const reload = async () => {
    await engine.routes.reload()
    initialError = false
  }
  try {
    try { await reload() }
    catch {
      initialError = true
      console.error('EVA Remote configuration or identity rejected. Check local files and reload.')
    }
    ipc = await startIpcServer({
      ipcFile, version, serviceMode: values['service-mode'] ?? 'user_daemon', activity: engine.activity,
      reload, shutdown, status: () => initialError
        ? { ...engine.status(), state: 'error', last_error: 'configuration_or_identity_invalid' } : engine.status(),
    })
    let state = ''
    const report = () => {
      const next = engine.status().state
      if (state !== next) console.log('Host ' + next)
      state = next
    }
    report()
    const monitor = setInterval(report, 1000)
    monitor.unref()
    const stop = () => { void shutdown().catch(() => { process.exitCode = 1 }) }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    if (process.platform === 'win32') process.once('SIGBREAK', stop)
  } catch (error) {
    await shutdown()
    throw error
  }
}

main().catch(error => {
  const locked = error instanceof InstanceLockedError
  console.error(locked ? 'EVA Remote is already running.' : error instanceof SetupError ? error.message :
    'EVA Remote failed. Use --help and check the URL (HTTPS required by default), file permissions and runtime.')
  process.exitCode = locked ? 2 : 1
})
