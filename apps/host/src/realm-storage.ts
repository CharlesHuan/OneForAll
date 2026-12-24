import { createHash } from 'node:crypto'
import { mkdir, readdir, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { assertPhysicalPath } from './host-policy.js'
import { IdentityStore, IdentityInvalidError } from './identity-store.js'
import { writePrivateFile } from './private-file.js'
import { readPrivateJson, ServerCredentialStore } from './server-credentials.js'
import { routeBinding, type Route } from './route-manager.js'

export class NodeGrantPending extends Error {}

function realmPath(home: string, id: string) {
  return join(home, 'realms', createHash('sha256').update(id).digest('hex'))
}

// A paired node may use the primary's in-memory identity and existing pins.
// Its own directory only holds a public reference and node-specific credentials.
async function bindNode(realm: string, owner: IdentityStore, grant: boolean) {
  const path = join(realm, 'paired-identity.json')
  const { deviceId, publicKey } = owner.current()
  const reference = createHash('sha256').update(JSON.stringify([
    basename(realm), basename(owner.directory), deviceId, publicKey,
  ])).digest('hex')
  await mkdir(realm, { recursive: true, mode: 0o700 })
  await assertPhysicalPath(realm, true)
  const files = await readdir(realm)
  if (files.length === 0) {
    if (!grant) throw new NodeGrantPending('Waiting for the paired node grant')
    await writePrivateFile(path, JSON.stringify(reference) + '\n', undefined, true)
  } else {
    if (files.some(file => ['device.key', 'device.json', 'trusted-peers.json', 'eva-pins', 'pending-pairing.json'].includes(file)) ||
        await readPrivateJson(path) !== reference) {
      throw new IdentityInvalidError('Node identity conflicts with an existing realm')
    }
    await assertPhysicalPath(path, false)
  }
}

export async function resolveRealmStorage(home: string, routes: Route[], name = 'EVA Remote', reauthorize = false,
  owner?: IdentityStore) {
  const { realm_id: id, identity_realm: source } = routes[0]
  const realm = realmPath(home, id)
  if (routes.some(r => r.realm_id !== id || r.identity_realm !== source) ||
      (source ? source === id || owner?.directory !== realmPath(home, source) : !!owner)) {
    throw new IdentityInvalidError('Invalid node identity owner')
  }
  if (owner) await bindNode(realm, owner, reauthorize)
  else if (await readPrivateJson(join(realm, 'paired-identity.json')) !== undefined) {
    throw new IdentityInvalidError('A paired node cannot become an independent realm')
  }
  const identities = owner ?? new IdentityStore({ directory: realm, realm: id })
  const binding = routeBinding(routes)
  const marker = join(realm, 'pending-pairing.json')
  const pending = await readPrivateJson(marker)
  const current = owner ? owner.current() : await identities.loadOrCreate(name, pending === undefined)
  if (pending !== undefined && (!pending || typeof pending !== 'object' ||
    !('binding' in pending) || pending.binding !== binding ||
    !('deviceId' in pending) || pending.deviceId !== current.deviceId)) {
    throw new IdentityInvalidError('Imported pairing belongs to a different relay or device')
  }
  // Older standalone credentials only identified a single system-trusted URL.
  const legacy = !owner && pending === undefined && routes.length === 1 && !routes[0].ca_pem
  const store = new ServerCredentialStore(realm, binding, legacy, identities.directory)
  // Changing priorities must not invalidate a registration. Only accept its
  // original origin if still explicitly configured for this realm.
  let credentialUrl: string | undefined
  for (const { endpoint } of routes) {
    let missing = false
    const found = await store.load(endpoint, current.deviceId, reason => {
      if (reason === 'device_id_mismatch') throw new IdentityInvalidError('Unexpected device identity')
      missing = reason === 'credentials_missing'
    })
    // A newly issued, scoped credential takes over enforcement after enrollment.
    if (found && pending !== undefined && found.routeBinding === binding) await unlink(marker)
    if (missing || found) { credentialUrl = endpoint; break }
  }
  // Only explicit setup or a fresh scoped Hub grant can replace a binding.
  // The store still refuses the old credential during this registration.
  if (!credentialUrl && reauthorize) credentialUrl = routes[0].endpoint
  if (!credentialUrl) throw new IdentityInvalidError('Unexpected authorization scope')
  return { identities, store, credentialUrl, realm, binding }
}

export type RealmStorage = Awaited<ReturnType<typeof resolveRealmStorage>>
