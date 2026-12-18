import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MARKET_QUERY, bpsText, estimateBuy, estimateSell, explorer, fromBase, marketApiQuery, marketHref, parseMarketQuery, poolBuyInput, poolSellNet, priceImpactBps, readTinymanFeeBps, tinymanOut, toBase, tokenLabel, tokenWarnings, usdChangeBps, watchlistApiQuery } from '../lib/market'
import { activeEntry } from '../lib/nav'

const from = (o: Record<string, string>) => (k: string) => o[k] ?? null

describe('the market list state in the URL', () => {
  it('reads the defaults from a bare URL and leaves them out of the link', () => {
    expect(parseMarketQuery(from({}))).toEqual(DEFAULT_MARKET_QUERY)
    expect(marketHref(DEFAULT_MARKET_QUERY)).toBe('/market')
  })

  it('round-trips a full state and ignores what it does not know', () => {
    const q = parseMarketQuery(from({ sort: 'gainers', kind: 'memes', q: ' frog ', min: '1000', in: 'algo' }))
    expect(q).toEqual({ sort: 'gainers', kind: 'memes', q: 'frog', min: 1000, cur: 'algo' })
    expect(parseMarketQuery(from({ ...Object.fromEntries(new URL(`https://x${marketHref(q)}`).searchParams) }))).toEqual(q)
    expect(parseMarketQuery(from({ sort: 'pump', kind: 'x', min: '7', in: 'eur' }))).toEqual(DEFAULT_MARKET_QUERY)
    // "any size" is a real choice, not a missing one
    expect(parseMarketQuery(from({ min: '0' })).min).toBe(0)
  })

  it('asks the API for the same list', () => {
    expect(marketApiQuery({ sort: 'new', kind: 'memes', q: 'cat', min: 0, cur: 'usd' })).toBe('sort=new&kind=memes&minLiquidity=0&limit=100&q=cat')
  })

  it('keeps the watchlist in the URL and asks for the saved IDs at any pool size', () => {
    const q = parseMarketQuery(from({ kind: 'watchlist', sort: 'volume' }))
    expect(q.kind).toBe('watchlist')
    expect(marketHref(q)).toBe('/market?sort=volume&kind=watchlist')
    expect(watchlistApiQuery({ ...q, q: 'koi', min: 1000 }, ['31566704', '502'])).toBe('sort=volume&kind=all&minLiquidity=0&limit=200&ids=31566704%2C502&q=koi')
  })
})

describe('amounts of any token, whatever its decimals', () => {
  it('turns a typed amount into base units exactly and back', () => {
    expect(toBase('1.5', 8)).toBe(150_000_000n)
    expect(toBase('12', 0)).toBe(12n)
    expect(toBase('0.123456789', 6)).toBe(123_456n)
    expect(toBase('', 6)).toBe(0n)
    expect(toBase('1.2.3', 6)).toBe(0n)
    expect(toBase('18446744073.709551615', 9)).toBe(18_446_744_073_709_551_615n)
    expect(fromBase(150_000_000n, 8)).toBe('1.5')
    expect(fromBase(12n, 0)).toBe('12')
    expect(fromBase(100n, 2)).toBe('1')
  })
})

describe('the trade box estimate', () => {
  it('follows the constant product with Tinyman taking its fee from the input', () => {
    // 1,000 ALGO against 1,000,000 tokens: 10 ALGO in, 0.3% off, then x*y=k
    const out = tinymanOut(10_000_000n, 1_000_000_000n, 1_000_000_000_000n)
    expect(out).toBe((1_000_000_000_000n * 9_970_000n) / (1_000_000_000n + 9_970_000n))
    expect(tinymanOut(0n, 1n, 1n)).toBe(0n)
    expect(tinymanOut(1n, 0n, 1n)).toBe(0n)
  })

  it('takes the Qwoop fee out of a buy before the pool, and out of what a sell pays', () => {
    const t = { reserveAlgo: '1000000000', reserveAsset: '1000000000000' }
    const b = estimateBuy(10_000_000n, t)
    expect(b.fee).toBe(100_000n)
    expect(b.out).toBe(tinymanOut(9_900_000n, 1_000_000_000n, 1_000_000_000_000n))
    const s = estimateSell(10_000_000_000n, t)
    const gross = tinymanOut(10_000_000_000n, 1_000_000_000_000n, 1_000_000_000n)
    expect(s.fee).toBe((gross * 100n) / 10_000n)
    expect(s.out).toBe(gross - s.fee)
    expect(priceImpactBps(10_000_000n, 1_000_000_000n)).toBe(99)
  })

  it("a graduated launch's pool trade on its page: the 1% fee off the ALGO given, or off the ALGO paid out", () => {
    // a buy of 10 ALGO: 0.1 ALGO fee, the pool swaps 9.9, the same as the Terminal's own estimate
    const b = poolBuyInput(10_000_000n)
    expect(b).toEqual({ fee: 100_000n, swapIn: 9_900_000n })
    const t = { reserveAlgo: '1000000000', reserveAsset: '1000000000000' }
    expect(tinymanOut(b.swapIn, 1_000_000_000n, 1_000_000_000_000n)).toBe(estimateBuy(10_000_000n, t).out)
    // a sell the pool pays 4 ALGO for: 0.04 ALGO fee, 3.96 received (the API's estimate is the gross)
    expect(poolSellNet(4_000_000n)).toEqual({ fee: 40_000n, out: 3_960_000n })
    const gross = tinymanOut(10_000_000_000n, 1_000_000_000_000n, 1_000_000_000n)
    expect(poolSellNet(gross)).toEqual(estimateSell(10_000_000_000n, t))
    expect(poolBuyInput(0n)).toEqual({ fee: 0n, swapIn: 0n })
    expect(poolSellNet(0n)).toEqual({ fee: 0n, out: 0n })
  })
})

describe('what a token page shows', () => {
  it('names a token by ticker, then name, then asset id', () => {
    expect(tokenLabel({ unitName: 'FROG', name: 'Frog', assetId: '1' })).toBe('FROG')
    expect(tokenLabel({ unitName: ' ', name: 'Frog', assetId: '1' })).toBe('Frog')
    expect(tokenLabel({ unitName: null, name: null, assetId: '77' })).toBe('#77')
  })

  it('lists the on-chain facts worst first, and none for a token without admin keys', () => {
    expect(tokenWarnings({ clawback: false, freeze: false, manager: false, known: true })).toEqual([])
    expect(tokenWarnings({ clawback: true, freeze: true, manager: true, known: true }).map((w) => w.code)).toEqual(['clawback', 'freeze', 'manager'])
    expect(tokenWarnings({ clawback: false, freeze: false, manager: false, known: false }).map((w) => w.code)).toEqual(['unknown'])
  })

  it('links to the explorer of its network', () => {
    expect(explorer('mainnet', 'asset', '31566704')).toBe('https://lora.algokit.io/mainnet/asset/31566704')
  })

  it('lights the Market entry of the menu on both market pages', () => {
    expect(activeEntry('/market', '')).toBe('market')
    expect(activeEntry('/m/31566704', '')).toBe('market')
    expect(activeEntry('/vestige', '')).toBe('market')
    expect(activeEntry('/me', '')).toBe('me')
  })
})

describe('usdChangeBps', () => {
  it('turns a change in ALGO into a change in dollars', () => {
    // ALGO fell ~5.4%, so a dollar costs 5.7% more ALGO: USDC is flat in dollars
    expect(usdChangeBps(570, 570)).toBe(0)
    // a token flat in ALGO is down in dollars by as much as ALGO fell
    expect(usdChangeBps(0, 570)).toBe(-539)
    // up 10% in ALGO while ALGO is flat stays +10%
    expect(usdChangeBps(1_000, 0)).toBe(1_000)
  })
  it('is unknown without both changes', () => {
    expect(usdChangeBps(null, 100)).toBeNull()
    expect(usdChangeBps(100, null)).toBeNull()
    expect(usdChangeBps(100, -10_000)).toBeNull()
  })
})

describe("the Tinyman pool's own fee for the trade panel", () => {
  afterEach(() => vi.unstubAllGlobals())
  const kv = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => ({ key: btoa(k), value: { type: 2, uint: v } }))
  const answer = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })))

  it('reads total_fee_share from the pool of this token and ALGO', async () => {
    answer(200, { 'app-local-state': { 'key-value': kv({ asset_1_id: 77, asset_2_id: 0, total_fee_share: 36, asset_1_reserves: 5 }) } })
    expect(await readTinymanFeeBps('mainnet', 1002541853n, 'POOL', 77n)).toBe(36n)
    expect(bpsText(36n)).toBe('0.36%')
    expect(bpsText(30n)).toBe('0.3%')
    expect(bpsText(25n)).toBe('0.25%')
  })

  it('says nothing for another pair, a missing fee, an error or an unknown network', async () => {
    answer(200, { 'app-local-state': { 'key-value': kv({ asset_1_id: 78, asset_2_id: 0, total_fee_share: 36 }) } })
    expect(await readTinymanFeeBps('mainnet', 1n, 'POOL', 77n)).toBeNull()
    answer(200, { 'app-local-state': { 'key-value': kv({ asset_1_id: 77, asset_2_id: 0 }) } })
    expect(await readTinymanFeeBps('mainnet', 1n, 'POOL', 77n)).toBeNull()
    answer(404, {})
    expect(await readTinymanFeeBps('mainnet', 1n, 'POOL', 77n)).toBeNull()
    expect(await readTinymanFeeBps('localnet', 1n, 'POOL', 77n)).toBeNull()
  })
})
