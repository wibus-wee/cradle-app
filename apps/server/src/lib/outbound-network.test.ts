import { gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { setNetworkPreferences } from '../modules/preferences/service'
import {
  normalizeProxyUrl,
  outboundFetch,
  parseMacScutilProxy,
  parseWindowsProxySettings,
  selectWindowsProxyUrl,
  shouldBypassProxy,
} from './outbound-network'

// Proxied requests go through undici's own fetch (see outboundFetch), so the
// module export is intercepted at the top level instead of spying on the ESM
// namespace inside a test.
vi.mock('undici', async (importOriginal) => {
  const original = await importOriginal<typeof import('undici')>()
  return {
    ...original,
    // Default to delegating through the global fetch so tests never hit the
    // real network even when a system proxy is configured on the machine.
    fetch: vi.fn((input: unknown, init?: unknown) => fetch(input as RequestInfo, init as RequestInit)),
  }
})

afterEach(async () => {
  await setNetworkPreferences({
    proxyEnabled: true,
    proxyMode: 'system',
    customProxyUrl: null,
  })
})

describe('outbound-network proxy parsing', () => {
  it('parses macOS HTTP, HTTPS, SOCKS, and bypass settings from scutil output', () => {
    const parsed = parseMacScutilProxy(`
<dictionary> {
  HTTPEnable : 1
  HTTPProxy : 127.0.0.1
  HTTPPort : 7890
  HTTPSEnable : 1
  HTTPSProxy : 127.0.0.1
  HTTPSPort : 7890
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
  SOCKSPort : 7891
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  ExcludeSimpleHostnames : 1
}
`)

    expect(parsed.httpProxyUrl).toBe('http://127.0.0.1:7890/')
    expect(parsed.httpsProxyUrl).toBe('http://127.0.0.1:7890/')
    expect(parsed.socksProxyUrl).toBe('socks5://127.0.0.1:7891')
    expect(parsed.exceptions).toEqual(['*.local', '169.254/16'])
    expect(parsed.excludeSimpleHostnames).toBe(true)
  })

  it('parses Windows WinINET proxy settings and selects per-protocol proxies', () => {
    const parsed = parseWindowsProxySettings(JSON.stringify({
      ProxyEnable: 1,
      ProxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891',
      ProxyOverride: 'localhost;*.local;<local>',
      AutoConfigURL: '',
    }))

    expect(parsed.proxyEnable).toBe(true)
    expect(selectWindowsProxyUrl(parsed.proxyServer, 'https:')).toBe('http://127.0.0.1:7890/')
    expect(selectWindowsProxyUrl('socks=127.0.0.1:7891', 'https:')).toBe('socks5://127.0.0.1:7891')
  })

  it('normalizes proxy URLs and applies bypass rules', () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890/')
    expect(normalizeProxyUrl('ftp://127.0.0.1:21')).toBeNull()
    expect(shouldBypassProxy('service.local', ['*.local'], false)).toBe(true)
    expect(shouldBypassProxy('localhost', ['<local>'], false)).toBe(true)
    expect(shouldBypassProxy('api.openai.com', ['*.local'], false)).toBe(false)
  })

  it('requests identity encoding so proxied responses can be parsed as JSON', async () => {
    await setNetworkPreferences({
      proxyEnabled: true,
      proxyMode: 'custom',
      customProxyUrl: 'http://127.0.0.1:7890',
    })

    const undici = await import('undici')
    const undiciFetchMock = vi.mocked(undici.fetch)
    const compressed = gzipSync(Buffer.from(JSON.stringify({ ok: true })))
    undiciFetchMock.mockImplementation(((_input: unknown, init?: { headers?: unknown }) => {
      const encoding = new Headers(init?.headers as HeadersInit).get('accept-encoding')
      const body = encoding === 'identity' ? JSON.stringify({ ok: true }) : compressed
      return Promise.resolve(new Response(body, {
        headers: {
          'content-type': 'application/json',
          ...(encoding === 'identity' ? {} : { 'content-encoding': 'gzip' }),
        },
      }))
    }) as never)

    try {
      const response = await outboundFetch('https://api.github.com/user')
      await expect(response.json()).resolves.toEqual({ ok: true })
      const init = undiciFetchMock.mock.calls[0]?.[1] as { headers?: unknown } | undefined
      expect(new Headers(init?.headers as HeadersInit).get('accept-encoding')).toBe('identity')
    }
    finally {
      undiciFetchMock.mockClear()
    }
  })
})
