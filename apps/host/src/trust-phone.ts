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

// The owner pastes this into a shell. Only quote an address that needs it, because cmd.exe keeps the quotes.
const argument = (relay: string) => /^[\w:/.-]+$/.test(relay) ? relay : "'" + relay + "'"

/** Local CLI only. A running Host reads the new pin on the phone's next attempt. */
export async function trustPhone(home: string, key: string, relay?: string): Promise<string | undefined> {
  const requests = (await Promise.all((await identities(home)).map(async store =>
    (await store.peerRequests()).map(peer => ({ ...peer, store, relay: peer.relay.replaceAll("'", '%27') })))))
    .flat().sort((a, b) => b.requestedAt - a.requestedAt)
  if (key !== 'list') {
    // The same phone can wait on several relays. Each one needs its own approval.
    const request = requests.find(peer => peer.publicKey === key && peer.relay === relay)
    const approved = await request?.store.approvePeer(key)
    return approved && 'Approved ' + plain(approved.name) + ' on ' + relay + '. Connect again on the phone.'
  }
  if (!requests.length) return 'No phone is waiting for approval in ' + home + '\nConnect from the new phone first.'
  return 'Phones waiting for approval, newest first:\n\n' + requests.map(peer =>
    plain(peer.name) + ' (' + plain(peer.platform) + ') on ' + peer.relay +
    ', last tried ' + new Date(peer.requestedAt).toLocaleString() +
    '\n  --trust-phone=' + peer.publicKey + ' --server ' + argument(peer.relay) + '\n\n').join('') +
    'On the phone, open Settings > Network details > Security key and compare the whole key.\n' +
    'To approve it on that relay, run this command again with the whole matching line. Ignore phones you do not know.'
}
