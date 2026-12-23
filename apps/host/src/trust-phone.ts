import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { IdentityStore } from './identity-store.js'

// Independent relays have their own Host identity. Paired nodes use the one of their owner.
async function identities(home: string) {
  const root = join(home, 'realms')
  const stores: IdentityStore[] = []
  for (const name of existsSync(root) ? await readdir(root) : []) {
    const directory = join(root, name)
    if (!/^[0-9a-f]{64}$/.test(name) || !existsSync(join(directory, 'device.json'))) continue
    const store = new IdentityStore({ directory })
    await store.loadOrCreate('', false)
    stores.push(store)
  }
  return stores
}

// Names come from an unapproved device. Never let them control the terminal.
const plain = (text: string) => text.replace(/[\p{C}\p{Z}]+/gu, ' ').trim()

/** Local CLI only. A running Host reads the new pin on the phone's next attempt. */
export async function trustPhone(home: string, key: string): Promise<string | undefined> {
  const stores = await identities(home)
  if (key !== 'list') {
    const approved = (await Promise.all(stores.map(store => store.approvePeer(key)))).find(peer => peer)
    return approved && 'Approved ' + plain(approved.name) + '. Connect again on the phone.'
  }
  const requests = (await Promise.all(stores.map(store => store.peerRequests()))).flat()
  if (!requests.length) return 'No phone is waiting for approval in ' + home + '\nConnect from the new phone first.'
  return 'Phones waiting for approval, newest first:\n\n' + requests.map(peer =>
    plain(peer.name) + ' (' + plain(peer.platform) + '), last tried ' + new Date(peer.requestedAt).toLocaleString() +
    '\n  --trust-phone=' + peer.publicKey + '\n\n').join('') +
    'On the phone, open Settings > Network details > Security key and compare the whole key.\n' +
    'To approve it, run this command again with the matching line. Ignore phones you do not know.'
}
