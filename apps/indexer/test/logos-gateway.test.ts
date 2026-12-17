import type { QwoopDb } from '@qwoop/db'
import type algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { LogoFinder } from '../src/logos.js'

/**
 * The logo finder reads IPFS gateways with the API's rules (fetchGateway in @qwoop/market): a
 * redirect is followed only inside the gateway. The indexer holds the keeper's key: a CID whose
 * _redirects points elsewhere must not make it call an internal address.
 */
function gateway(routes: Record<string, () => Response>) {
  const asked: { url: string; redirect: RequestRedirect | undefined }[] = []
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = url.toString()
    asked.push({ url: u, redirect: init?.redirect })
    // what a real fetch with redirect: 'follow' would do: go wherever the gateway says
    if (init?.redirect !== 'manual') {
      let at = u
      for (let hop = 0; hop < 5; hop++) {
        const r = (routes[at] ?? (() => new Response('nope', { status: 404 })))()
        const loc = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null
        if (loc === null) return r
        at = new URL(loc, at).toString()
        asked.push({ url: at, redirect: init?.redirect })
      }
    }
    return (routes[u] ?? (() => new Response('nope', { status: 404 })))()
  }) as typeof fetch
  return { fetchFn, asked }
}
const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } })
const image = () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } })
const finder = (fetchFn: typeof fetch) => {
  const f = new LogoFinder({ db: {} as QwoopDb, algod: {} as algosdk.Algodv2, indexer: {} as algosdk.Indexer, fetchFn, gateways: ['https://gw.test'] })
  return f as unknown as { pictureAt: (loc: string) => Promise<string | null> }
}

describe("the logo finder's gateway reads", () => {
  it('does not follow a redirect off the gateway, to an internal address above all', async () => {
    for (const to of ['http://169.254.169.254/latest/meta-data', 'http://127.0.0.1:5432/', 'https://gw.test.evil.example/x.png']) {
      const { fetchFn, asked } = gateway({ 'https://gw.test/ipfs/bafyx': redirect(to), [to]: image })
      expect(await finder(fetchFn).pictureAt('ipfs://bafyx')).toBeNull()
      expect(asked.map((a) => a.url)).toEqual(['https://gw.test/ipfs/bafyx'])
    }
  })

  it("follows one to the CID's subdomain on the same gateway", async () => {
    const { fetchFn, asked } = gateway({ 'https://gw.test/ipfs/bafyx': redirect('https://bafyx.ipfs.gw.test/'), 'https://bafyx.ipfs.gw.test/': image })
    expect(await finder(fetchFn).pictureAt('ipfs://bafyx')).toBe('ipfs://bafyx')
    expect(asked.map((a) => [a.url, a.redirect])).toEqual([
      ['https://gw.test/ipfs/bafyx', 'manual'],
      ['https://bafyx.ipfs.gw.test/', 'manual'],
    ])
  })
})

describe("the logo finder's default gateways", () => {
  it('tries Pinata first, as the API does (ipfs.io and dweb.link answer 429 to Railway)', async () => {
    const { fetchFn, asked } = gateway({ 'https://gateway.pinata.cloud/ipfs/bafyx': image })
    const f = new LogoFinder({ db: {} as QwoopDb, algod: {} as algosdk.Algodv2, indexer: {} as algosdk.Indexer, fetchFn }) as unknown as { pictureAt: (loc: string) => Promise<string | null> }
    expect(await f.pictureAt('ipfs://bafyx')).toBe('ipfs://bafyx')
    expect(asked.map((a) => a.url)).toEqual(['https://gateway.pinata.cloud/ipfs/bafyx'])
  })
})
