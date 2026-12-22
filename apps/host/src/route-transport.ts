import { request as https } from 'node:https'
import { request as http } from 'node:http'
import WebSocket from 'ws'
import type { FetchImplementation } from './server-api.js'
import type { WebSocketFactory } from './server-connection.js'
import type { Route } from './route-manager.js'

/** The CA is a property of one HTTP/WebSocket origin, never a global agent. */
export function routeTransport(route: Route) {
  const base = new URL(route.endpoint)
  const ca = base.protocol === 'https:' && route.ca_pem || undefined
  const origin = base.origin
  const prefix = base.pathname.replace(/\/+$/, '') + '/'
  const websocketOrigin = origin.replace(/^http/, 'ws')
  const webSocket: WebSocketFactory = value => {
    const url = new URL(value)
    if (url.origin !== websocketOrigin || !url.pathname.startsWith(prefix) || url.username || url.password || url.hash) {
      throw new Error('Unexpected Remote socket origin')
    }
    return new WebSocket(url, {
      ca, rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false, handshakeTimeout: 10000,
    }) as unknown as ReturnType<WebSocketFactory>
  }
  return { fetch: scopedFetch(origin, prefix, ca), webSocket }
}

export async function probeRoute(route: Route, signal: AbortSignal): Promise<boolean> {
  const { fetch } = routeTransport(route)
  const status = await fetch(route.endpoint + '/health', { signal })
  if (status.status !== 404) return status.ok
  // Old self-hosted versions can lack both health and gateway discovery.
  // Share the original deadline. Never send credentials during probing.
  let response = await fetch(route.endpoint + '/api/v1/routing/host', { signal })
  if (response.status === 404) response = await fetch(route.endpoint + '/api/v1/devices?limit=1', { signal })
  return response.ok || response.status === 401 || response.status === 403
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

function scopedFetch(origin: string, prefix: string, ca?: string): FetchImplementation {
  return async (input, init) => {
    if (typeof input !== 'string') throw new Error('Invalid Remote request URL.')
    const url = new URL(input)
    if (url.origin !== origin || url.username || url.password || url.hash || !url.pathname.startsWith(prefix)) {
      throw new Error('The Remote request origin does not match.')
    }
    if (init?.body != null && typeof init.body !== 'string') throw new Error('Invalid Remote request body.')
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value })
    const body = init?.body ?? undefined
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body))
    return new Promise<Response>((resolve, reject) => {
      // Node's HTTPS request does not follow redirects. Supplying ca here keeps
      // the route's trust out of the process-wide TLS settings.
      const outgoing = (url.protocol === 'https:' ? https : http)(url, { ca, rejectUnauthorized: true, agent: false, method: init?.method ?? 'GET', headers, signal: init?.signal ?? undefined }, incoming => {
        const status = incoming.statusCode
        if (status === undefined || status < 200 || status > 599 || (status >= 300 && status < 400)) {
          incoming.destroy()
          reject(new Error('Unexpected Remote HTTP status.'))
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        incoming.on('error', reject)
        incoming.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > MAX_RESPONSE_BYTES) {
            incoming.destroy(new Error('Remote HTTP response is too large.'))
            return
          }
          chunks.push(chunk)
        })
        incoming.on('end', () => {
          const responseHeaders = new Headers()
          try {
            for (const [key, value] of Object.entries(incoming.headers)) {
              if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value)
            }
            resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks).toString('utf8'), {
              status,
              headers: responseHeaders,
            }))
          } catch (error) {
            reject(error)
          }
        })
      })
      outgoing.on('error', reject)
      outgoing.end(body)
    })
  }
}
