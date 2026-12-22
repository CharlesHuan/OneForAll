import { describe, expect, it } from 'vitest'
import { generateKeyPair } from '@dsh-remote/crypto'
import { normalizeServerUrl, parsePairLink, websocketUrl } from '../src/lib/server-url'

describe('server URL handling', () => {
  it('validates host identity, scheme and lifetime in a console pairing link', () => {
    const until = Math.floor(Date.now() / 1000) + 290
    const prefix = 'evaclean://pair?v=1&server=https%3A%2F%2Fremote.example.org&host=ad85c872-95d5-7b80-84cf-916fe63bd722&key=' + generateKeyPair().publicKey
    const url = prefix + '&until=' + until
    expect(parsePairLink(url).server).toBe('https://remote.example.org')
    expect(parsePairLink(url.replace('https', 'http'))).toEqual({})
    expect(parsePairLink(url + '&key=unknown')).toEqual({})
    expect(parsePairLink(prefix + '&until=1')).toEqual({})
    expect(parsePairLink(url + '&trust=1')).toEqual({})
    expect(parsePairLink(url + '&%73erver=https%3A%2F%2Fother.example')).toEqual({})
    expect(parsePairLink(url.replace(/key=[^&]+/, 'key=' + 'a'.repeat(43)))).toEqual({})
    expect(parsePairLink(url.replace('example.org', 'example.org%2Fsub%2F..'))).toEqual({})
    expect(parsePairLink(url.replace('until=', 'until=0'))).toEqual({})
    expect(parsePairLink('evaclean://pair?v=1&server=http%3A%2F%2F127.1')).toEqual({})
  })
  it('normalizes secure server and websocket URLs', () => {
    expect(normalizeServerUrl('remote.example.com/')).toBe('https://remote.example.com')
    expect(websocketUrl('https://remote.example.com')).toBe('wss://remote.example.com/ws/v1/connect')
  })

  it('rejects an incomplete scheme or authority without probing an unintended hostname', () => {
    for (const input of ['https://', 'http://', 'https:', 'https:/remote', '///', 'file:/tmp', 'example.invalid:']) {
      expect(() => normalizeServerUrl(input)).toThrow()
    }
    expect(websocketUrl('https://primary.example.invalid/api-prefix///')).toBe('wss://primary.example.invalid/api-prefix/ws/v1/connect')
  })

  it('allows cleartext only for local development', () => {
    expect(normalizeServerUrl('http://10.0.2.2:8080')).toBe('http://10.0.2.2:8080')
    expect(() => normalizeServerUrl('http://remote.example.com')).toThrow(/HTTPS/)
    expect(() => normalizeServerUrl('http://8.8.8.8')).toThrow(/HTTPS/)
  })

  it('allows cleartext for private LAN and VPN addresses', () => {
    expect(normalizeServerUrl('http://172.22.31.9:8090')).toBe('http://172.22.31.9:8090')
    expect(normalizeServerUrl('http://10.1.2.3:8080')).toBe('http://10.1.2.3:8080')
    expect(normalizeServerUrl('http://172.20.0.2:8090')).toBe('http://172.20.0.2:8090')
    expect(normalizeServerUrl('http://100.64.0.3:8090')).toBe('http://100.64.0.3:8090')
    expect(normalizeServerUrl('http://169.254.1.1:8090')).toBe('http://169.254.1.1:8090')
    expect(normalizeServerUrl('http://[::1]:8080')).toBe('http://[::1]:8080')
    expect(normalizeServerUrl('http://[fd00:1234::1]:8080')).toBe('http://[fd00:1234::1]:8080')
    expect(normalizeServerUrl('http://[fe80::1]:8080')).toBe('http://[fe80::1]:8080')
    expect(() => normalizeServerUrl('http://[2001:4860:4860::8888]:8080')).toThrow(/HTTPS/)
  })

  it('parses server deep links without pairing codes', () => {
    expect(parsePairLink('evaclean://pair?v=1&server=https%3A%2F%2Fremote.example.com')).toEqual({
      server: 'https://remote.example.com',
    })
    expect(parsePairLink('evaclean://pair?v=2&server=https%3A%2F%2Fremote.example.com')).toEqual({})
    expect(parsePairLink('https://example.com/not-a-pair-link')).toEqual({})
  })
})
