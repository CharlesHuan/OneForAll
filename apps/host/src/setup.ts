import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseConfig, readConfig, type Route } from './route-manager.js'
import { routeTransport } from './route-transport.js'
import { resolveRealmStorage } from './realm-storage.js'
import { writePrivateFile } from './private-file.js'
import { HostServerApi, ServerApiError } from './server-api.js'
import { WORKSPACE_WIRE_VERSION } from './service.js'

export class SetupError extends Error {}

async function readPassword() {
  const input = process.stdin
  // Support Unicode editing and Ctrl+C while discarding all echo and history.
  const output = new Writable({ write(_chunk, _encoding, done) { done() } })
  const rl = createInterface({ input, output, terminal: !!input.isTTY, historySize: 0 })
  rl.once('SIGINT', () => rl.close())
  if (input.isTTY) process.stderr.write('Relay password (hidden): ')
  try {
    for await (const line of rl) {
      if (!line || line.length > 1024) break
      return line
    }
    throw new SetupError('Enter a relay password between 1 and 1024 characters.')
  } finally {
    rl.close()
    if (input.isTTY) process.stderr.write('\n')
  }
}

export async function enrollHost(home: string, routes: Route[], email: string, password: string, name?: string) {
  const route = routes[0]
  const { identities, store } = await resolveRealmStorage(home, routes, name, true)
  const api = new HostServerApi(route.endpoint, store, routeTransport(route).fetch)
  try {
    api.setHarnessVersion(WORKSPACE_WIRE_VERSION)
    await api.enroll(identities.current(), email, password)
    return identities.current().fingerprint
  } finally { api.close() }
}

export async function setupHost(home: string, configPath: string, options: {
  server?: string, email?: string, name?: string, realm?: string, 'allow-http'?: boolean, 'ca-file'?: string,
}) {
  const email = options.email?.trim()
  const name = options.name?.trim() ?? 'EVA Remote'
  if (!options.server || !email || email.length > 254 || !name || name.length > 80) {
    throw new SetupError('Use --setup --server URL --email EMAIL [--name NAME].')
  }
  const ca = options['ca-file'] ? await readFile(options['ca-file'], 'utf8') : ''
  const config = parseConfig({
    remote_enabled: true,
    routes: [{ id: 'relay', realm_id: 'relay', kind: 'relay', name: 'Relay', endpoint: options.server,
      priority: 1, allow_http: options['allow-http'] === true, ca_pem: ca }],
  })
  const route = config.routes[0]
  if (options.realm !== undefined) {
    const existing = (await readConfig(configPath)).routes.filter(r => r.enabled && r.realm_id === options.realm)
    if (existing.length !== 1 || existing[0].identity_realm || existing[0].endpoint !== route.endpoint || existing[0].ca_pem !== route.ca_pem) {
      throw new SetupError('Select the original realm, URL and certificate in the current profile.')
    }
    route.realm_id = options.realm
  } else {
    route.realm_id = createHash('sha256').update(JSON.stringify([route.endpoint, email.toLowerCase()])).digest('hex')
  }
  if (route.endpoint.startsWith('http:')) {
    console.error('HTTP does not protect credentials in transit. Use HTTPS outside a trusted test network.')
  }
  try {
    const fingerprint = await enrollHost(home, config.routes, email, await readPassword(), name)
    if (options.realm === undefined) await writePrivateFile(configPath, JSON.stringify(config, null, 2) + '\n')
    console.log('Host registered. Fingerprint: ' + fingerprint)
    console.log('Run the Host without --setup to connect.')
  } catch (error) {
    if (error instanceof ServerApiError) {
      throw new SetupError(error.status === 401 || error.status === 403
        ? 'Relay rejected login or device registration. Check the account and password.'
        : 'Registration failed. Check the relay URL, certificate and network, then retry.')
    }
    throw error
  }
}
