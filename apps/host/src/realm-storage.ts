import { createHash } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { IdentityStore, IdentityInvalidError } from './identity-store.js'
import { readPrivateJson, ServerCredentialStore } from './server-credentials.js'
import { routeBinding, type Route } from './route-manager.js'

// Each relay has its own identity, credentials and pinned peers. Never scan
// other applications or reuse an identity from a different relay.
export async function resolveRealmStorage(home: string, routes: Route[], name = 'EVA Remote', reauthorize = false) {
  const key = createHash('sha256').update(routes[0].realm_id).digest('hex')
  const realm = join(home, 'realms', key)
  const identities = new IdentityStore({ directory: realm })
  const binding = routeBinding(routes)
  const marker = join(realm, 'pending-pairing.json')
  const pending = await readPrivateJson(marker)
  const current = await identities.loadOrCreate(name, pending === undefined)
  if (pending !== undefined && (!pending || typeof pending !== 'object' ||
    !('binding' in pending) || pending.binding !== binding ||
    !('deviceId' in pending) || pending.deviceId !== current.deviceId)) {
    throw new IdentityInvalidError('Imported pairing belongs to a different relay or device')
  }
  // Older standalone credentials only identified a single system-trusted URL.
  const store = new ServerCredentialStore(realm, binding, pending === undefined && routes.length === 1 && !routes[0].ca_pem)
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
