import { mobilePairLinkSchema } from '@dsh-remote/protocol'
import type { PairLink } from '../types'
import { strings as zhCN } from '../locales/i18n'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '10.0.2.2', '::1', '[::1]'])

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname
}

function isPrivateIpv6(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname).toLowerCase()
  if (!host.includes(':') || !/^[0-9a-f:]+$/.test(host)) return false
  if (host === '::1') return true
  // Unique Local Addresses (fc00::/7) and link-local (fe80::/10)
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)
}

/** Private-network IPv4/IPv6 ranges reachable only on loopback, LAN, link-local, or CGNAT/VPN. */
function isPrivateHostname(hostname: string): boolean {
  if (LOCAL_HOSTS.has(hostname)) return true
  if (isPrivateIpv6(hostname)) return true
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname)
  if (match === null) return false
  const octets = match.slice(1).map(Number)
  if (octets.some(value => value > 255)) return false
  const [a = 0, b = 0] = octets
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

export function normalizeServerUrl(input: string): string {
  const value = input.trim()
  if (value.length === 0) throw new Error(zhCN.validation.serverRequired)

  if (value.length > 2048 || /[\s\\?#@]/.test(value)) throw new Error(zhCN.validation.serverPartsForbidden)
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`
  if (!/^https?:\/\/[^/]/i.test(withScheme) || /^https?:(?!\/\/)/i.test(value)
    || /^https?:\/\/[^/]*:(?:\/|$)/i.test(withScheme)) throw new Error(zhCN.validation.serverInvalid)
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(zhCN.validation.serverInvalid)
  }

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHostname(url.hostname))) {
    throw new Error(zhCN.validation.httpsRequired)
  }
  if (!url.hostname || url.port === '0' || url.username || url.password || url.search || url.hash) {
    throw new Error(zhCN.validation.serverPartsForbidden)
  }
  return url.toString().replace(/\/+$/, '')
}

export function websocketUrl(baseUrl: string): string {
  const url = new URL(normalizeServerUrl(baseUrl))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = url.pathname.replace(/\/$/, '') + '/ws/v1/connect'
  return url.toString()
}

/** QR addresses are explicit origins. Do not let URL parsing erase a path or credentials. */
export function pairingOrigin(value: string): string {
  if (!/^https?:\/\/[^/?#@\\\s%]+\/?$/i.test(value)) throw new Error(zhCN.validation.serverInvalid)
  const origin = normalizeServerUrl(value)
  const { protocol, hostname } = new URL(origin)
  // WHATWG URL expands shorthand and alternate-radix IPv4 spellings. The
  // console authorizes only literal private addresses for cleartext routes.
  if (protocol === 'http:' && !hostname.includes(':') &&
      value.slice(7).split(/[:/]/, 1)[0]?.toLowerCase() !== hostname) throw new Error(zhCN.validation.serverInvalid)
  return origin
}

export function parsePairLink(url: string): PairLink {
  try {
    if (url.length > 1500 || !url.startsWith('evaclean://pair?') || /[\s#\\]/.test(url)) return {}
    const parsed = new URL(url)
    const fields = new Map<string, string>()
    parsed.searchParams.forEach((value, name) => {
      if (fields.has(name)) throw new Error(zhCN.validation.serverInvalid)
      fields.set(name, value)
    })
    const data = mobilePairLinkSchema.parse(Object.fromEntries(fields))
    const server = pairingOrigin(data.server)
    if (!('host' in data)) return { server }
    const now = Date.now() / 1000
    if (data.until <= now || data.until > now + 360) return {}
    return { server, host: data.host, key: data.key, until: data.until, paths: data.paths }
  } catch {
    return {}
  }
}
