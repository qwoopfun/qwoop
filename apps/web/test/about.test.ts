import { describe, expect, it } from 'vitest'
import { aboutLaunch, aboutToken, inSitemap, indexable, searchDescription, searchTitle, tokenPath } from '../lib/about'
import { capWhy, thinPool } from '../lib/market'
import type { AssetControl, MarketToken } from '../lib/api'

const t = (o: Partial<MarketToken> = {}): MarketToken => ({ assetId: '2000002', pool: 'P', name: 'Some Token', unitName: 'SOME', decimals: 6, total: '1', url: null, creator: null, price: '0.5', change24hBps: null, liquidityAlgo: '900000000', reserveAlgo: '1', reserveAsset: '1', volume24hAlgo: '1200', trades24h: 3, traders24h: 1, firstTradeAt: 0, lastTradeAt: 1_000_000, flags: { clawback: false, freeze: false, manager: false, known: true }, qwoop: null, amm: 'tinyman', verified: false, ...o })
const ctl = (o: Partial<AssetControl> = {}): AssetControl => ({ assetId: '2000002', now: { creator: null, manager: null, reserve: null, freeze: null, clawback: null, defaultFrozen: false, destroyed: false }, complete: true, changes: [], ...o })
const A = 'A'.repeat(58)
const text = (x: MarketToken, c: AssetControl | null = null) => aboutToken(x, 0.1, c).paragraphs.join('\n')

describe('what search engines are offered', () => {
  it('never a copy of a known name, an unnamed token or a drained pool', () => {
    expect(indexable(t())).toBe(true)
    expect(indexable(t({ unitName: 'USDC', name: 'USDC' }))).toBe(false)
    expect(indexable(t({ assetId: '31566704', unitName: 'USDC', name: 'USDC', verified: true }))).toBe(true)
    expect(indexable(t({ name: null, unitName: ' ' }))).toBe(false)
    expect(indexable(t({ liquidityAlgo: '5000000' }))).toBe(false)
  })
  it('the sitemap wants some depth and a trade this week', () => {
    expect(inSitemap(t(), 1_000_100)).toBe(true)
    expect(inSitemap(t({ liquidityAlgo: '400000000' }), 1_000_100)).toBe(false)
    expect(inSitemap(t(), 1_000_000 + 8 * 86_400)).toBe(false)
  })
  it('a Qwoop launch is found on its own page', () => {
    expect(tokenPath(t())).toBe('/m/2000002')
    expect(tokenPath(t({ qwoop: { launchId: '1', factoryAppId: '2' } }))).toBe('/t/2000002')
  })
  it('titles say the name once and carry no hidden characters', () => {
    expect(searchTitle(t())).toBe('Some Token (SOME) price and chart on Algorand')
    expect(searchTitle(t({ name: 'USDC', unitName: 'USDC' }))).toBe('USDC price and chart on Algorand')
    expect(searchTitle(t({ name: 'Moon\u202e Frog\u200b', unitName: 'FROG' }))).toBe('Moon Frog (FROG) price and chart on Algorand')
    expect(searchDescription(t({ amm: 'pact' }))).toContain('Swap it directly from your own wallet.')
  })
})

describe('the words about a token', () => {
  it('nobody can touch it: says so', () => {
    expect(text(t())).toContain('It has no manager, no freeze and no clawback address. Those stay empty permanently')
  })
  it('names each power that exists and what it can do', () => {
    const s = text(t({ flags: { clawback: true, freeze: true, manager: true, known: true } }), ctl({ now: { creator: A, manager: A, reserve: A, freeze: A, clawback: A, defaultFrozen: false, destroyed: false } }))
    expect(s).toContain('It has a manager, a freeze address and a clawback address.')
    expect(s).toContain('take it out of any wallet')
    expect(s).not.toContain('empty permanently')
    expect(text(t({ flags: { clawback: false, freeze: false, manager: true, known: true } }))).not.toContain('hand those roles')
  })
  it('an asset that starts frozen with no freeze address is not given one', () => {
    const s = text(t({ flags: { clawback: false, freeze: true, manager: false, known: true } }), ctl())
    expect(s).toContain('Every wallet starts frozen for this token')
    expect(s).not.toContain('a freeze address.')
    expect(s).not.toContain('empty permanently')
  })
  it('counts the changes only when the whole history was read', () => {
    const change = { field: 'freeze', from: A, to: null, final: true, round: 1, time: '2026-12-03T00:00:00Z', txid: 'T', sender: A } as const
    expect(text(t(), ctl({ changes: [change] }))).toContain('Control changed once since creation, last on 3 Dec 2026: freeze permanently removed.')
    expect(text(t(), ctl())).toContain('Control has not changed since creation')
    expect(text(t(), ctl({ complete: false }))).not.toContain('since it was made')
    expect(text(t(), null)).not.toContain('since it was made')
  })
  it('a copy of a known name is called one', () => {
    expect(text(t({ unitName: 'USDC', name: 'USDC' }))).toContain('It is not the official USDC')
  })
  it('settings not read yet are not guessed', () => {
    const s = text(t({ flags: { clawback: false, freeze: false, manager: false, known: false } }))
    expect(s).toContain('being read from the chain')
    expect(s).not.toContain('empty permanently')
  })
})

describe('the words about a Qwoop launch', () => {
  const l = { name: 'Moon Frog', ticker: 'FROG', assetId: '1000001', status: 'curve' as const, progressBps: 9_999, holders: 37, creator: A, factoryAppId: '1', launchedAt: 1_797_889_900, price: '0.00002', trades: 16 }
  it('says its stage and never a full curve that is not', () => {
    expect(aboutLaunch(l).paragraphs[0]).toBe('Moon Frog (FROG) is a token on Algorand with asset ID 1000001, launched on Qwoop on 21 Dec 2026.')
    expect(aboutLaunch(l).paragraphs[1]).toContain('99% of the way')
    expect(aboutLaunch({ ...l, progressBps: 40 }).paragraphs[1]).toContain('less than 1% of the way')
    expect(aboutLaunch({ ...l, status: 'graduated' }).paragraphs[1]).toContain('It graduated')
    expect(aboutLaunch({ ...l, ticker: 'USDC', name: 'USDC' }).fake).toBe('USDC')
  })
})

describe('a pool nobody has traded', () => {
  it('is said as such, with no numbers about trading, and stays out of the sitemap', () => {
    const quiet = t({ lastTradeAt: null, firstTradeAt: null, trades24h: 0, traders24h: 0, volume24hAlgo: '0' })
    expect(inSitemap(quiet, 1_000_100)).toBe(false)
    const facts = Object.fromEntries(aboutToken(quiet, 0.2, null).facts)
    expect(facts['Last trade']).toBe('None since 5 Dec 2026')
    expect(facts['Traded in 24 h']).toBeUndefined()
  })

  it('a thin pool is named, and a hidden market cap says why', () => {
    expect(thinPool({ reserveAlgo: '49999999' })).toBeCloseTo(50, 2)
    expect(thinPool({ reserveAlgo: '50000000' })).toBeNull()
    expect(thinPool({ reserveAlgo: '0' })).toBeNull()
    expect(thinPool({ reserveAlgo: null })).toBeNull()
    expect(capWhy({ price: null })).toBe('No price yet')
    expect(capWhy({ price: '1', marketCapHidden: 'thin_pool' })).toMatch(/^Less than 50 ALGO/)
    expect(capWhy({ price: '1', marketCapHidden: 'beyond_pool' })).toMatch(/1\/10,000/)
    // an older API says no reason: the one there was
    expect(capWhy({ price: '1' })).toMatch(/being read/)
  })
})
