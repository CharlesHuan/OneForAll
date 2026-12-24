import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { IdentityStore } from './identity-store.js'

// Independent realms have their own Host identity. Paired nodes use the one of their owner.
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
export async function trustPhone(home: string, key: string, id?: string, json = false): Promise<string | undefined> {
  const requests = (await Promise.all((await identities(home)).map(async store =>
    (await store.peerRequests()).map(request => ({ ...request, store })))))
    .flat().sort((a, b) => b.requestedAt - a.requestedAt)
  if (key !== 'list') {
    // The key says which phone, the ID which of its requests. Every realm needs its own approval.
    const request = requests.find(peer => peer.id === id && peer.publicKey === key)
    if (!request) return undefined
    const { name } = await request.store.approvePeer(request)
    return 'Approved ' + plain(name) + ' in realm ' + request.realm + ' on ' + request.relay + '. Connect again on the phone.'
  }
  if (json) return JSON.stringify(requests.map(({ id, name, platform, publicKey, realm, relay, requestedAt }) =>
    ({ id, name: plain(name), platform: plain(platform), publicKey, realm, relay, requestedAt })))
  if (!requests.length) return 'No phone is waiting for approval in ' + home + '\nConnect from the new phone first.'
  return 'Phones waiting for approval, newest first:\n\n' + requests.map(peer =>
    plain(peer.name) + ' (' + plain(peer.platform) + ') in realm ' + peer.realm + ' on ' + peer.relay +
    ', last tried ' + new Date(peer.requestedAt).toLocaleString() +
    '\n  --trust-phone=' + peer.publicKey + ' --request=' + peer.id + '\n\n').join('') +
    'On the phone, open Settings > Network details > Security key and compare the whole key.\n' +
    'To approve it in that realm, run this command again with the whole matching line. Ignore phones you do not know.'
}
