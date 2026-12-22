import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { createServer, globalAgent } from 'node:https'
import { test } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import { parseConfig } from '../src/route-manager.ts'
import { probeRoute, routeTransport } from '../src/route-transport.ts'

// Pass only a public key to the test CA. All private keys stay in their
// originating process and neither side creates certificate files.
const python = process.platform === 'win32' ? 'python' : 'python3'
function certificates() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const certs = JSON.parse(execFileSync(python, ['-B', '-c', `
import datetime, ipaddress, json, sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

now = datetime.datetime.now(datetime.timezone.utc)
leaf = serialization.load_der_public_key(sys.stdin.buffer.read())
ca = ec.generate_private_key(ec.SECP256R1())
other = ec.generate_private_key(ec.SECP256R1())

def issue(signer, address=None):
    name = lambda text: x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, text)])
    issuer = name('EVA ephemeral CA')
    builder = (x509.CertificateBuilder().serial_number(x509.random_serial_number())
               .issuer_name(issuer).subject_name(name('probe') if address else issuer)
               .not_valid_before(now - datetime.timedelta(minutes=1))
               .not_valid_after(now + datetime.timedelta(hours=1))
               .public_key(leaf if address else signer.public_key())
               .add_extension(x509.BasicConstraints(ca=not address, path_length=None), critical=True))
    if address:
        san = x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(address))])
        builder = (builder.add_extension(san, critical=False)
                   .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False))
    return builder.sign(signer, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode()

print(json.dumps(dict(ca=issue(ca), wrong=issue(other), cert=issue(ca, '127.0.0.1'),
                      mismatch=issue(ca, '127.0.0.2'))))
`], {
    input: publicKey.export({ type: 'spki', format: 'der' }), windowsHide: true,
    encoding: 'utf8', timeout: 10_000,
  }))
  return { ...certs, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
}

async function fixture(t, key, cert) {
  const requests = []
  const connections = new Set()
  let healthStatus = 200
  let routingStatus = 401
  const server = createServer({ key, cert }, (request, response) => {
    requests.push(request.url)
    const status = request.url === '/mount/health' ? healthStatus :
      request.url === '/mount/api/v1/routing/host' ? routingStatus : 401
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}')
  })
  server.on('connection', socket => {
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (_, request) => requests.push(request.url))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of connections) socket.destroy()
    wss.close()
    await new Promise(resolve => server.close(resolve))
  })
  const endpoint = `https://127.0.0.1:${server.address().port}/mount`
  return {
    requests, endpoint, health: endpoint + '/health', socket: endpoint.replace('https:', 'wss:') + '/control',
    setHealth: status => { healthStatus = status },
    setRouting: status => { routingStatus = status },
  }
}

function route(endpoint, ca_pem) {
  return parseConfig({ remote_enabled: true, routes: [
    { id: 'test', realm_id: 'local', kind: 'lan', name: 'Test', endpoint, priority: 1, ca_pem },
  ] }).routes[0]
}

function connect(open, url) {
  return new Promise((resolve, reject) => {
    const socket = open(url)
    socket.onerror = event => reject(event.error ?? new Error('WebSocket rejected'))
    socket.onopen = () => { socket.close(); resolve() }
  })
}

test('route CA covers HTTPS probes and WSS only for its configured origin', { timeout: 20_000 }, async t => {
  if (spawnSync(python, ['-B', '-c', 'import cryptography'], { windowsHide: true }).status !== 0) {
    return t.skip('Install Python with cryptography to exercise the optional test CA.')
  }
  const { ca, wrong, key, cert, mismatch } = certificates()
  const host = await fixture(t, key, cert)
  const alternate = await fixture(t, key, cert)
  const badName = await fixture(t, key, mismatch)
  const tlsSetting = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  const agentCA = globalAgent.options.ca
  const configured = route(host.endpoint, ca)
  const transport = routeTransport(configured)
  const probe = r => probeRoute(r, AbortSignal.timeout(3000))

  assert.equal(await probe(configured), true)
  await connect(transport.webSocket, host.socket)
  assert.deepEqual(host.requests.splice(0), ['/mount/health', '/mount/control'])
  host.setHealth(404)
  assert.equal(await probe(configured), true)
  assert.deepEqual(host.requests.splice(0), ['/mount/health', '/mount/api/v1/routing/host'])
  host.setRouting(404)
  assert.equal(await probe(configured), true)
  assert.deepEqual(host.requests.splice(0), ['/mount/health', '/mount/api/v1/routing/host', '/mount/api/v1/devices?limit=1'])
  host.setHealth(503)
  assert.equal(await probe(configured), false)
  assert.deepEqual(host.requests.splice(0), ['/mount/health'])
  host.setHealth(200)

  for (const [server, trust] of [[host, ''], [host, wrong], [badName, ca]]) {
    const invalid = route(server.endpoint, trust)
    const denied = routeTransport(invalid)
    await assert.rejects(probe(invalid))
    await assert.rejects(async () => denied.fetch(server.health))
    await assert.rejects(connect(denied.webSocket, server.socket))
    assert.deepEqual(server.requests, [])
  }
  // An unrelated origin can present a perfectly valid certificate under the same CA.
  await assert.rejects(async () => transport.fetch(alternate.health))
  await assert.rejects(connect(transport.webSocket, alternate.socket))
  await assert.rejects(transport.fetch(host.health.replace('/mount/', '/mount-other/')))
  await assert.rejects(connect(transport.webSocket, host.socket.replace('/mount/', '/mount-other/')))
  await assert.rejects(probeRoute(configured, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(alternate.requests, [])
  assert.equal(await probe(route(alternate.endpoint, ca)), true)

  assert.equal(globalAgent.options.ca, agentCA)
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, tlsSetting)
  await assert.rejects(fetch(host.health))
  await assert.rejects(connect(url => new WebSocket(url), host.socket))
  assert.deepEqual(host.requests, [])
  assert.equal((await transport.fetch(host.health)).status, 200)
})
