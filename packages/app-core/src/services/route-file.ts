import { EMPTY_ROUTES, MAX_ROUTES, normalizeRoutes, orderedPaths, withPaths, type RouteSettings } from './server-route'
import { mobilePairPathsSchema } from '@dsh-remote/protocol'
import { verifySignedText } from '@dsh-remote/crypto'
import { normalizeServerUrl, pairingOrigin } from '../lib/server-url'

const MAX_BYTES = 256 * 1024
// The old optional update URL is accepted on import only. normalizeRoutes drops it.
const mobileFields = new Set(['schemaVersion', 'paths', 'otaUrl', ...Object.keys(EMPTY_ROUTES)])
const hubFields = new Set([
  'id', 'name', 'realm_id', 'kind', 'endpoint', 'priority', 'force_relay', 'enabled', 'allow_http', 'ca_pem', 'notes',
])

function invalid(): never {
  throw new Error('INVALID_ROUTE_FILE')
}

/** A genuine answer of the Hub that only a file reviewed by the user may apply. */
export function reviewRequired(): never {
  throw new Error('ROUTE_IMPORT_REQUIRED')
}

/** The routes of the Hub are genuine, but do not fit next to those that were entered on the phone. Only the user
 * can remove one. Lists the [phone, Hub] addresses on the same origin, or nothing if there are just too many. */
export class RouteConflict extends Error {
  constructor(readonly pairs: readonly (readonly [phone: string, hub: string])[]) {
    super('ROUTE_CONFLICT')
  }
}

function fields(value: unknown, allowed: Set<string>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.has(key))) invalid()
  return value as Record<string, unknown>
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)) invalid()
  return value
}

function hubRow(value: unknown) {
  const row = fields(value, hubFields)
  const { kind = 'lan', priority = 10, realm_id = 'remote', enabled = true, force_relay = true,
    allow_http = false, ca_pem = '', notes = '' } = row
  if (typeof row.name !== 'string' || !row.name.trim() || typeof notes !== 'string'
    || typeof kind !== 'string' || !['public', 'relay', 'lan', 'zerotier'].includes(kind)
    || typeof row.endpoint !== 'string' || !/^https?:\/\//i.test(row.endpoint)
    || typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 10000
    || typeof enabled !== 'boolean' || typeof force_relay !== 'boolean' || typeof allow_http !== 'boolean'
    || typeof ca_pem !== 'string' || ca_pem.length > 65536
    || ca_pem.replace(/-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----/g, '').trim()) invalid()
  // normalizeServerUrl always rejects public HTTP. Other than loopback, a
  // private HTTP route also needs the explicit opt-in used by the Hub and Host.
  const url = normalizeServerUrl(row.endpoint)
  const { protocol, hostname } = new URL(url)
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)
  if (protocol === 'http:' && (ca_pem.trim() || (!loopback && !allow_http))) invalid()
  // A file can suggest an address, never a trust anchor or a transport policy.
  return { id: identifier(row.id), realm: identifier(realm_id), kind, priority, enabled, url }
}

function hubRoutes(values: unknown[], current: RouteSettings, signed = false): RouteSettings {
  const rows = values.map(hubRow)
  if (new Set(rows.map(row => row.id)).size !== rows.length) invalid()
  const enabled = rows.filter(row => row.enabled).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
  const first = enabled[0]
  if (!first || new Set(enabled.map(row => new URL(row.url).origin)).size !== enabled.length) invalid()
  // Keep an already selected registration even if a different realm's LAN
  // endpoint has higher connection priority than the usual sign-in URL.
  const primary = signed ? enabled.find(row => row.realm === 'main')
    : enabled.find(row => row.url === current.baseUrl) ?? first
  if (!primary) invalid()
  const realms = [...new Set(enabled.map(row => row.realm))]
  const anchors = new Map(realms.map(realm => {
    const group = enabled.filter(row => row.realm === realm)
    const previous = signed && current.paths?.find(path => path.realm === realm && path.anchor)
    const anchor = group.find(row => row.url === (previous ? previous.url : current.baseUrl))
      ?? group.find(row => row.kind !== 'lan') ?? group[0]!
    return [realm, anchor]
  }))
  const saved = signed ? orderedPaths(current) : []
  return normalizeRoutes(withPaths(current, enabled.map(row => {
    const own = saved.find(path => path.url === row.url)
    return {
      url: row.url, realm: signed ? row.realm : row.realm === primary.realm ? 'main' : 'r' + realms.indexOf(row.realm),
      anchor: anchors.get(row.realm) === row,
      // "relay" does not name a network. An address which this phone reaches over ZeroTier stays there.
      overlay: row.kind === 'zerotier' || (row.kind === 'relay' && own?.overlay === true
        && /^\d+\.\d+\.\d+\.\d+$/.test(new URL(row.url).hostname)),
      direct: own?.direct === true,
    }
  })))
}

const envelopeFields = new Set(['schemaVersion', 'publicKey', 'payload', 'signature'])
const payloadFields = new Set(['type', 'nonce', 'routes'])
const signedFields = new Set(['id', 'name', 'realm_id', 'kind', 'endpoint', 'priority', 'allow_http'])

/** Offline trust starts with the file the user reviews. Online replies must also
 * match its pinned signer and a fresh challenge, including over private HTTP. */
export function readHubProfile(value: unknown, current: RouteSettings, nonce = ''): RouteSettings {
  const { schemaVersion, publicKey, payload, signature } = fields(value, envelopeFields)
  if (schemaVersion !== 3 || typeof publicKey !== 'string' || typeof signature !== 'string'
    || typeof payload !== 'string' || payload.length > MAX_BYTES
    || !verifySignedText(payload, signature, publicKey)) invalid()
  const body = fields(JSON.parse(payload), payloadFields)
  if (body.type !== 'oneforall.mobile-routes.v1' || body.nonce !== nonce ||
      !Array.isArray(body.routes) || body.routes.length > MAX_ROUTES) invalid()
  // A Hub that was installed again has a new key. Never follow it without a new file.
  if (nonce && publicKey !== current.subscription?.publicKey) reviewRequired()
  for (const value of body.routes) {
    const row = fields(value, signedFields)
    if (Object.keys(row).length !== signedFields.size || typeof row.endpoint !== 'string' ||
        typeof row.realm_id !== 'string' || !/^(main|node-[0-9a-f]{16})$/.test(row.realm_id) ||
        (row.kind === 'public' && !/^https:\/\//i.test(row.endpoint))) invalid()
    pairingOrigin(row.endpoint)
  }
  const downloaded = hubRoutes(body.routes, current, true)
  const managed = downloaded.paths!.map(path => path.url)
  // A Hub never owns routes entered locally. On a deliberate import,
  // matching addresses become managed only after the review screen.
  const saved = orderedPaths(current)
  const local = saved.filter(path => !current.subscription?.managed.includes(path.url))
  const theirs = new Set(downloaded.paths!.map(path => path.realm))
  const taken = new Set([...theirs, ...saved.map(path => path.realm)])
  const realms = new Map<string, string>()
  for (const path of saved.filter(path => path.anchor)) {
    const adopted = downloaded.paths!.find(row => row.url === path.url)
    // An alias entered here stays with its login, also when the Hub now manages that login.
    if (adopted?.anchor) realms.set(path.realm, adopted.realm)
    // This login is gone: the Hub moved, removed or merged it, or has another main address.
    // Its aliases must not get the login of the address that follows.
    else if (adopted || path.realm === 'main' || !local.includes(path)) continue
    else if (!theirs.has(path.realm)) realms.set(path.realm, path.realm)
    else {
      // A node of the Hub that was edited after following was stopped is a server of its own.
      let i = 1
      while (taken.has('r' + i)) ++i
      taken.add('r' + i)
      realms.set(path.realm, 'r' + i)
    }
  }
  const kept = local.flatMap(path => {
    const realm = realms.get(path.realm)
    return realm && !managed.includes(path.url) ? [{ ...path, realm }] : []
  })
  // Without the review screen, nothing that was entered here may go or change hands.
  if (nonce && kept.length < local.length) reviewRequired()
  // normalizeRoutes allows an origin only once. The user has to know which address stands in the way.
  const pairs = kept.flatMap(({ url }) => managed
    .filter(hub => new URL(hub).origin === new URL(url).origin).map(hub => [url, hub] as const))
  if (pairs.length || managed.length + kept.length > MAX_ROUTES) throw new RouteConflict(pairs)
  return normalizeRoutes({ ...withPaths(current, [...downloaded.paths!, ...kept]), subscription: { publicKey, managed } })
}

/** Addresses entered on the phone that saving an imported file would remove. The review screen names them. */
export function droppedRoutes(before: RouteSettings, after: RouteSettings): string[] {
  const kept = new Set(orderedPaths(after).map(path => path.url))
  return orderedPaths(before).map(path => path.url)
    .filter(url => !kept.has(url) && !before.subscription?.managed.includes(url))
}

/** Compact QR input goes through the same realm and URL checks as a route file. */
export function pairingRoutes(server: string, paths?: string): RouteSettings {
  try {
    const initial = { ...EMPTY_ROUTES, baseUrl: pairingOrigin(server) }
    if (paths === undefined) return normalizeRoutes(initial)
    if (paths.length > 1500) invalid()
    const rows = mobilePairPathsSchema.parse(JSON.parse(paths))
    const groups = new Set(rows.map(([group]) => group))
    const authorities = new Set<string>()
    const sockets = new Set<string>()
    const values = rows.map(([group, kind, input], i) => {
      if (group >= groups.size || group >= MAX_ROUTES) invalid()
      const endpoint = pairingOrigin(input)
      const address = new URL(endpoint)
      // Match the Hub's unique authorities even across HTTP/HTTPS and
      // root-dot aliases. A QR cannot opt a public route into cleartext.
      if (kind === 'public' && address.protocol === 'http:') invalid()
      const authority = address.host.replace(/\.(?=:|$)/, '')
      const socket = authority + (address.port ? '' : address.protocol === 'https:' ? ':443' : ':80')
      if (authorities.has(authority) || sockets.has(socket)) invalid()
      authorities.add(authority)
      sockets.add(socket)
      return { id: String(i), name: String(i), realm_id: String(group), kind, endpoint,
        priority: i, allow_http: kind !== 'public' }
    })
    if (!values.some(row => row.realm_id === '0' && row.endpoint === initial.baseUrl)) invalid()
    return hubRoutes(values, initial)
  } catch {
    invalid()
  }
}

export function parseRouteFile(text: string, current: RouteSettings) {
  try {
    if (text.length > MAX_BYTES) invalid()
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (Array.isArray(value)) return { routes: hubRoutes(value, current), hub: true }
    if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 3) {
      return { routes: readHubProfile(value, current), hub: true }
    }
    const data = fields(value, mobileFields)
    if (data.schemaVersion !== (data.paths === undefined ? 1 : 2)
      || typeof data.baseUrl !== 'string' || !data.baseUrl.trim()) invalid()
    const routes = normalizeRoutes({ ...EMPTY_ROUTES, ...data })
    return { routes, hub: false }
  } catch (error) {
    if (error instanceof RouteConflict) throw error
    // Avoid reflecting invalid JSON, paths or addresses in a dialog or a log.
    invalid()
  }
}

export function encodeRouteFile(settings: RouteSettings): string {
  // Old profiles keep their original portable format. No credentials or trust anchors.
  const { subscription: _subscription, ...routes } = normalizeRoutes(settings)
  if (!routes.baseUrl) invalid()
  return JSON.stringify({ schemaVersion: routes.paths ? 2 : 1, ...routes }, null, 2) + '\n'
}

export async function pickRouteFile(current: RouteSettings) {
  const [picker, fs] = await Promise.all([import('expo-document-picker'), import('expo-file-system/legacy')])
  const result = await picker.getDocumentAsync({
    type: ['application/json', 'text/plain'], multiple: false, copyToCacheDirectory: true,
  })
  if (result.canceled) return undefined
  const uri = result.assets[0]?.uri
  // Only read and remove the private temporary copy made by DocumentPicker.
  if (!uri || !fs.cacheDirectory || !uri.startsWith(fs.cacheDirectory + 'DocumentPicker/')) invalid()
  try {
    const info = await fs.getInfoAsync(uri)
    if (!info.exists || info.isDirectory || info.size < 1 || info.size > MAX_BYTES) invalid()
    return parseRouteFile(await fs.readAsStringAsync(uri), current)
  } finally {
    await fs.deleteAsync(uri, { idempotent: true })
  }
}

export async function exportRouteFile(saved: RouteSettings): Promise<boolean> {
  const text = encodeRouteFile(saved)
  const { StorageAccessFramework: saf, writeAsStringAsync } = await import('expo-file-system/legacy')
  const target = await saf.requestDirectoryPermissionsAsync()
  if (!target.granted) return false
  const uri = await saf.createFileAsync(target.directoryUri, 'eva-routes-' + Date.now(), 'application/json')
  await writeAsStringAsync(uri, text)
  return true
}
