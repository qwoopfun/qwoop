import { describe, expect, it } from 'vitest'
import { fetchGateway } from '../src/gateway.js'

/** A fake fetch: each URL answers with the redirect given, or 200 when none. */
function fake(redirects: Record<string, string>) {
  const asked: string[] = []
  const fn = (async (url: string | URL | Request) => {
    const u = url.toString()
    asked.push(u)
    const to = redirects[u]
    return to === undefined ? new Response('ok', { status: 200 }) : new Response(null, { status: 302, headers: { location: to } })
  }) as typeof fetch
  return { fn, asked }
}

describe('fetchGateway', () => {
  const signal = AbortSignal.timeout(1_000)

  it('follows a redirect to the CID subdomain of the same gateway', async () => {
    const { fn, asked } = fake({ 'https://dweb.link/ipfs/bafyx': 'https://bafyx.ipfs.dweb.link/' })
    const r = await fetchGateway(fn, 'https://dweb.link/ipfs/bafyx', signal)
    expect(r.status).toBe(200)
    expect(asked).toEqual(['https://dweb.link/ipfs/bafyx', 'https://bafyx.ipfs.dweb.link/'])
  })

  it('does not follow a redirect to another host, an internal one above all', async () => {
    for (const to of ['http://api.railway.internal:8080/v1', 'https://169.254.169.254/latest', 'https://dweb.link.evil.example/x', 'http://dweb.link/ipfs/y', 'https://u:p@dweb.link/ipfs/y', 'https://dweb.link:8443/ipfs/y', 'https://bafyx.ipfs.dweb.link:6379/']) {
      const { fn, asked } = fake({ 'https://dweb.link/ipfs/bafyx': to })
      const r = await fetchGateway(fn, 'https://dweb.link/ipfs/bafyx', signal)
      expect(r.ok).toBe(false)
      expect(asked).toHaveLength(1)
    }
  })

  it('keeps the port of a gateway that names one', async () => {
    const { fn, asked } = fake({ 'https://gw.test:8443/ipfs/bafyx': 'https://bafyx.ipfs.gw.test:8443/' })
    expect((await fetchGateway(fn, 'https://gw.test:8443/ipfs/bafyx', signal)).status).toBe(200)
    expect(asked).toHaveLength(2)
    const other = fake({ 'https://gw.test:8443/ipfs/bafyx': 'https://gw.test/ipfs/bafyx' })
    expect((await fetchGateway(other.fn, 'https://gw.test:8443/ipfs/bafyx', signal)).ok).toBe(false)
    expect(other.asked).toHaveLength(1)
  })

  it('stops after three hops', async () => {
    const { fn, asked } = fake({ 'https://g.io/1': 'https://g.io/2', 'https://g.io/2': 'https://g.io/3', 'https://g.io/3': 'https://g.io/4', 'https://g.io/4': 'https://g.io/5' })
    const r = await fetchGateway(fn, 'https://g.io/1', signal)
    expect(r.ok).toBe(false)
    expect(asked).toHaveLength(4)
  })
})
