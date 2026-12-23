import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type MarketTrade, type PoolRead, type QwoopDb, createDb, createPool, loadMigrations, migrateUp, recordMarketTrade, recordPoolReads } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'

/**
 * /v1/market: the Terminal for every Algorand token, against a throwaway Postgres. Trades go in
 * through recordMarketTrade, the same path the market indexer takes, at times relative to now so
 * the 24-hour numbers are fixed.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const A = (c: string) => c.repeat(58)
const ALICE = A('A')
const BOB = A('B')
const CARL = A('K')
const OCAT = 501n // 8 decimals, launched elsewhere, clawback still set
const KOI = 502n // a Qwoop launch that graduated: 6 decimals
const DUST = 503n // 10 ALGO in its pool: dust
const USDC = 31566704n // a major: in "all", not in "memes"
const ago = (h: number) => new Date(Date.now() - h * 3_600_000)

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-market-api-test' })
let db: QwoopDb
let app: FastifyInstance

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
async function get(url: string) {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.json() as Json, headers: r.headers }
}

let n = 0
const trade = (t: Partial<MarketTrade> & Pick<MarketTrade, 'asset_id' | 'pool' | 'trader' | 'side' | 'algo_micro' | 'tokens' | 'price_after' | 'block_time'>): MarketTrade => ({
  txid: `TX${n}`, event_index: 0, app_id: 9n, round: BigInt(1_000 + n), intra_round_offset: n++, reserve_asset: null, reserve_algo: null, via: 'extern', signer: 'sig', ...t,
})

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  // OCAT: 1 whole token = 0.4 ALGO, then 0.5 ALGO (raw: microAlgo per base unit, 8 decimals)
  await recordMarketTrade(db, trade({ asset_id: OCAT, pool: A('O'), trader: ALICE, side: 'buy', algo_micro: 10_000_000n, tokens: 25n * 10n ** 8n, price_after: '0.004', block_time: ago(3), reserve_asset: 10n ** 13n, reserve_algo: 400_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: OCAT, pool: A('O'), trader: BOB, side: 'buy', algo_micro: 20_000_000n, tokens: 40n * 10n ** 8n, price_after: '0.005', block_time: ago(1), reserve_asset: 10n ** 13n, reserve_algo: 500_000_000n, via: 'qwoop' }))
  // a trade two days ago: in the pool's totals, not in the last 24 hours
  await recordMarketTrade(db, trade({ asset_id: KOI, pool: A('P'), trader: ALICE, side: 'sell', algo_micro: 1_000_000n, tokens: 10n, price_after: '0.0001', block_time: ago(48), round: 10n }))
  await recordMarketTrade(db, trade({ asset_id: KOI, pool: A('P'), trader: CARL, side: 'buy', algo_micro: 100_000_000n, tokens: 500_000_000_000n, price_after: '0.0002', block_time: ago(2), reserve_asset: 25n * 10n ** 12n, reserve_algo: 5_000_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: DUST, pool: A('D'), trader: CARL, side: 'buy', algo_micro: 1_000_000n, tokens: 1n, price_after: '1', block_time: ago(1), reserve_asset: 10n, reserve_algo: 10_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: USDC, pool: A('U'), trader: ALICE, side: 'buy', algo_micro: 1_000_000n, tokens: 100_000n, price_after: '10', block_time: ago(5), reserve_asset: 10n ** 12n, reserve_algo: 10n ** 13n }))
  await db.insertInto('market_assets').values([
    { asset_id: USDC, name: 'USDC', unit_name: 'USDC', decimals: 6, total: '18446744073709551615', creator: A('U'), manager: A('U'), clawback: A('U'), freeze: A('U') },
    { asset_id: OCAT, name: 'Outside Cat', unit_name: 'OCAT', decimals: 8, total: (10n ** 17n).toString(), creator: A('C'), manager: A('C'), clawback: A('C'), freeze: null },
    { asset_id: KOI, name: 'Lucky Amber Koi', unit_name: 'KOI', decimals: 6, total: '1000000000000000', creator: A('Q'), manager: null, clawback: null, freeze: null },
    { asset_id: DUST, name: 'Dust', unit_name: 'DUST', decimals: 0, total: '100', creator: A('Q'), manager: null, clawback: null, freeze: null },
  ]).execute()
  await db.insertInto('launches').values({ factory_app_id: 7n, launch_id: 3n, asset_id: KOI, creator: A('Q'), name: 'Lucky Amber Koi', unit_name: 'KOI', url: '', creator_deposit: 0n, launch_round: 1n, launch_txid: 'L', launched_at: ago(72), status: 'graduated' }).execute()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/market/tokens', () => {
  it('lists every token with a real pool, the crowd of the last day first, dust left out', async () => {
    const r = await get('/v1/market/tokens')
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toContain('s-maxage=5')
    expect(r.body.tokens.map((t: Json) => t.unitName)).toEqual(['OCAT', 'KOI', 'USDC'])
    // the meme lists leave the stablecoins and wrapped coins out
    expect((await get('/v1/market/tokens?kind=memes')).body.tokens.map((t: Json) => t.unitName)).toEqual(['OCAT', 'KOI'])
    const [ocat, koi] = r.body.tokens
    // ALGO per whole token, whatever the decimals
    expect(ocat).toMatchObject({ assetId: '501', decimals: 8, price: '0.5', change24hBps: 2_500, volume24hAlgo: '30', trades24h: 2, traders24h: 2, liquidityAlgo: '1000000000', qwoop: null })
    expect(ocat.flags).toEqual({ clawback: true, freeze: false, manager: true, known: true })
    // the trade two days ago counts in no 24-hour number
    expect(koi).toMatchObject({ price: '0.0002', volume24hAlgo: '100', trades24h: 1, traders24h: 1, qwoop: { launchId: '3', factoryAppId: '7' } })
    expect(koi.flags).toEqual({ clawback: false, freeze: false, manager: false, known: true })
  })

  it('sorts by volume, newest, gainers and liquidity', async () => {
    const order = async (sort: string) => (await get(`/v1/market/tokens?sort=${sort}`)).body.tokens.map((t: Json) => t.unitName)
    expect(await order('volume&kind=memes')).toEqual(['KOI', 'OCAT'])
    expect(await order('new&kind=memes')).toEqual(['OCAT', 'KOI'])
    expect(await order('liquidity')).toEqual(['USDC', 'KOI', 'OCAT'])
    // KOI opened the day at its price from two days ago (0.0001) and is at 0.0002: +100%, ahead of OCAT +25%
    const g = (await get('/v1/market/tokens?sort=gainers&kind=memes')).body.tokens
    expect(g.map((t: Json) => [t.unitName, t.change24hBps])).toEqual([['KOI', 10_000], ['OCAT', 2_500]])
  })

  it('gives the market cap: price x the supply in circulation, unknown while the reserve balance is unread', async () => {
    await db.updateTable('market_assets').set({ reserve: A('U') }).where('asset_id', '=', USDC).execute()
    const caps = async () => Object.fromEntries(((await get('/v1/market/tokens')).body.tokens as Json[]).map((t) => [t.unitName, t.marketCapAlgo]))
    // OCAT: 1e9 whole tokens x 0.5 ALGO would read 500 million ALGO over a pool of 500: not shown, and it says why;
    // KOI is a Qwoop launch: its whole supply x 0.0002;
    // USDC's reserve address holds an unread balance: no cap rather than one that overstates
    expect(await caps()).toEqual({ OCAT: null, KOI: '200000', USDC: null })
    expect((await get(`/v1/market/tokens/${OCAT}`)).body.token).toMatchObject({ marketCapAlgo: null, marketCapHidden: 'beyond_pool', price: '0.5' })
    expect((await get(`/v1/market/tokens/${USDC}`)).body.token).toMatchObject({ marketCapAlgo: null, marketCapHidden: null })
    // 10 ALGO in the pool: the price stays, the cap does not
    expect((await get(`/v1/market/tokens/${DUST}`)).body.token).toMatchObject({ marketCapAlgo: null, marketCapHidden: 'thin_pool', price: '0.000001' })
    expect((await get('/v1/market/tokens?sort=mcap')).body.tokens.map((t: Json) => t.unitName)).toEqual(['KOI', 'OCAT', 'USDC'])
    // the same token with a supply its pool can answer for: 5 million whole tokens, 2.5 million ALGO, 5,000 times the pool
    await db.updateTable('market_assets').set({ total: (5n * 10n ** 14n).toString() }).where('asset_id', '=', OCAT).execute()
    expect((await get(`/v1/market/tokens/${OCAT}`)).body.token).toMatchObject({ marketCapAlgo: '2500000', marketCapHidden: null })
    await db.updateTable('market_assets').set({ total: (10n ** 17n).toString() }).where('asset_id', '=', OCAT).execute()
    // the reserve holds all but one whole USDC: 1 x 10 ALGO
    await db.updateTable('market_assets').set({ reserve_balance: (2n ** 64n - 1n - 1_000_000n).toString(), reserve_balance_at: new Date() }).where('asset_id', '=', USDC).execute()
    expect((await caps()).USDC).toBe('10')
    await db.updateTable('market_assets').set({ reserve: null, reserve_balance: null, reserve_balance_at: null }).where('asset_id', '=', USDC).execute()
  })

  it('shows dust when asked, and finds a token by name, ticker or asset id', async () => {
    expect((await get('/v1/market/tokens?minLiquidity=0')).body.tokens.map((t: Json) => t.unitName)).toContain('DUST')
    expect((await get('/v1/market/tokens?q=cat')).body.tokens.map((t: Json) => t.unitName)).toEqual(['OCAT'])
    expect((await get('/v1/market/tokens?q=502')).body.tokens.map((t: Json) => t.unitName)).toEqual(['KOI'])
    // LIKE wildcards are literal
    expect((await get('/v1/market/tokens?q=%25')).body.tokens).toEqual([])
  })
})

describe('a pool nobody has traded (read from its own state)', () => {
  const QUIET = 601n
  const UNREAD = 602n
  const read = (o: Partial<PoolRead>): PoolRead => ({ pool: A('V'), app_id: 9n, amm: 'tinyman', asset_id: QUIET, reserve_asset: 10n ** 12n, reserve_algo: 46_000_000_000n, round: 9_000n, ...o })
  const one = async (id: bigint) => (await get(`/v1/market/tokens/${id}`)).body.token as Json
  const names = async (qs: string) => ((await get(`/v1/market/tokens?${qs}`)).body.tokens as Json[]).map((t) => t.unitName)

  it('has a price, its reserves and no invented trade; it is found, listed by liquidity, and never a new pair', async () => {
    expect(await recordPoolReads(db, [read({}), read({ pool: A('W'), asset_id: UNREAD })], { first: true })).toBe(2)
    await db.insertInto('market_assets').values({ asset_id: QUIET, name: 'Quiet Whale', unit_name: 'QUIET', decimals: 6, total: (10n ** 13n).toString(), creator: A('Q'), manager: null, clawback: null, freeze: null }).execute()
    const t = await one(QUIET)
    expect(t).toMatchObject({ price: '0.046', reserveAlgo: '46000000000', firstTradeAt: null, lastTradeAt: null, trades24h: 0, traders24h: 0, volume24hAlgo: '0', change24hBps: null, marketCapAlgo: '460000' })
    expect(Math.abs(t.reservesReadAt - Date.now() / 1000)).toBeLessThan(60)
    expect(await names('q=whale')).toEqual(['QUIET'])
    expect((await names('sort=liquidity')).slice(0, 2)).toEqual(['USDC', 'QUIET'])
    expect(await names('sort=new')).not.toContain('QUIET')
    expect((await names('sort=trending')).at(-1)).toBe('QUIET')
    // a watchlist sorted by newest still shows it
    expect(await names(`sort=new&ids=${QUIET},${OCAT}`)).toEqual(['OCAT', 'QUIET'])
  })

  it('is not shown before its decimals are read', async () => {
    expect((await get(`/v1/market/tokens/${UNREAD}`)).status).toBe(404)
    expect((await get('/v1/market/tokens?minLiquidity=0')).body.tokens.map((t: Json) => t.assetId)).not.toContain(UNREAD.toString())
  })

  it('after its first trade seen it has one, and is still not a new pair', async () => {
    await recordMarketTrade(db, trade({ asset_id: QUIET, pool: A('V'), trader: CARL, side: 'buy', algo_micro: 2_000_000n, tokens: 43n, price_after: '0.047', block_time: ago(0.1), round: 9_500n, reserve_asset: 10n ** 12n, reserve_algo: 47_000_000_000n }))
    const t = await one(QUIET)
    expect(t).toMatchObject({ price: '0.047', trades24h: 1, firstTradeAt: null })
    expect(t.lastTradeAt).toBeGreaterThan(0)
    expect(await names('sort=new')).not.toContain('QUIET')
    await db.deleteFrom('market_trades').where('asset_id', '=', QUIET).execute()
    await db.deleteFrom('market_candles').where('asset_id', '=', QUIET).execute()
    await db.deleteFrom('market_pools').where('asset_id', 'in', [QUIET, UNREAD]).execute()
  })
})

describe('/v1/market/tokens/:id/holders', () => {
  it('lists holders only for a pool worth reading, and says so for dust', async () => {
    const dust = await get(`/v1/market/tokens/${DUST}/holders`)
    expect(dust.status).toBe(422)
    expect(dust.body.error).toBe('pool_too_small')
    expect((await get('/v1/market/tokens/999/holders')).status).toBe(404)
  })
})

describe('token logos', () => {
  const CID = 'QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK'
  it('links the logo the indexer found, says which tokens Tinyman lists, and serves the kept copy', async () => {
    const webp = await (await import('sharp')).default({ create: { width: 4, height: 4, channels: 3, background: '#3d5afe' } }).webp().toBuffer()
    await db.insertInto('market_logos').values([
      { asset_id: USDC, source: 'tinyman', location: 'https://asa-list.tinyman.org/assets/31566704/icon.png', verified: true, checked_at: new Date() },
      { asset_id: OCAT, source: 'arc3', location: `ipfs://${CID}`, verified: false, checked_at: new Date(), thumb: webp, thumb_of: `ipfs://${CID}`, thumb_at: new Date() },
      { asset_id: DUST, source: null, location: null, verified: false, checked_at: new Date() },
    ]).execute()
    const list = (await get('/v1/market/tokens?minLiquidity=0')).body.tokens as Json[]
    const by = (u: string) => list.find((t) => t.unitName === u)!
    expect([by('USDC').logo, by('USDC').verified]).toEqual(['/v1/market/logo/31566704', true])
    expect([by('OCAT').logo, by('OCAT').verified]).toEqual(['/v1/market/logo/501', false])
    expect([by('DUST').logo, by('KOI').logo]).toEqual([null, null])
    const r = await app.inject({ method: 'GET', url: '/v1/market/logo/501' })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toBe('image/webp')
    expect(r.rawPayload.equals(webp)).toBe(true)
    // the share cards ask for PNG: same picture, PNG bytes
    const png = await app.inject({ method: 'GET', url: '/v1/market/logo/501?format=png' })
    expect(png.statusCode).toBe(200)
    expect(png.headers['content-type']).toBe('image/png')
    expect([...png.rawPayload.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect((await app.inject({ method: 'GET', url: '/v1/market/logo/501?format=gif' })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: '/v1/market/logo/503' })).statusCode).toBe(404)
    // the list of tokens with a picture: not the one without a location, nor one whose picture failed
    expect((await get('/v1/market/logos')).body).toEqual({ assetIds: ['501', USDC.toString()] })
    await db.updateTable('market_logos').set({ thumb_of: 'https://asa-list.tinyman.org/assets/31566704/icon.png', thumb_at: new Date() }).where('asset_id', '=', USDC).execute()
    expect((await get('/v1/market/logos')).body).toEqual({ assetIds: ['501'] })
    await db.updateTable('market_logos').set({ thumb_of: null, thumb_at: null }).where('asset_id', '=', USDC).execute()
    expect((await app.inject({ method: 'GET', url: '/v1/market/logo/999' })).statusCode).toBe(404)
  })

  it('hides the logo of a token the moderators hid, and shows it again after an unhide', async () => {
    const mod = { target: 'launch', target_id: OCAT.toString(), reason: 'test', moderator: A('M') }
    await db.insertInto('moderation').values({ ...mod, action: 'hide', created_at: new Date(Date.now() - 2_000) }).execute()
    expect(((await get('/v1/market/tokens?q=OCAT')).body.tokens as Json[])[0]!.logo).toBeNull()
    expect((await app.inject({ method: 'GET', url: '/v1/market/logo/501' })).statusCode).toBe(404)
    expect((await get('/v1/market/logos')).body).toEqual({ assetIds: [USDC.toString()] })
    await db.insertInto('moderation').values({ ...mod, action: 'unhide', created_at: new Date() }).execute()
    expect(((await get('/v1/market/tokens?q=OCAT')).body.tokens as Json[])[0]!.logo).toBe('/v1/market/logo/501')
  })

  it('reads an ipfs logo through Pinata first when no gateway is configured (ipfs.io and dweb.link answer 429 to Railway)', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      asked.push(url.toString())
      return new Response('nope', { status: 404 })
    })
    try {
      await db.insertInto('market_logos').values({ asset_id: 777n, source: 'arc3', location: 'ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku', verified: false, checked_at: new Date() }).execute()
      expect((await app.inject({ method: 'GET', url: '/v1/market/logo/777' })).statusCode).toBe(404)
      expect(asked).toEqual(['https://gateway.pinata.cloud/ipfs/bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku', 'https://ipfs.io/ipfs/bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku', 'https://dweb.link/ipfs/bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'])
    } finally {
      vi.unstubAllGlobals()
      await db.deleteFrom('market_logos').where('asset_id', '=', 777n).execute()
    }
  })
})

describe('/v1/market/tokens/:assetId', () => {
  it('returns one token, and 404 for a token with no pool', async () => {
    const r = await get(`/v1/market/tokens/${OCAT}`)
    expect(r.status).toBe(200)
    expect(r.body.token).toMatchObject({ unitName: 'OCAT', pool: A('O'), reserveAlgo: '500000000', reserveAsset: '10000000000000' })
    expect((await get('/v1/market/tokens/999')).status).toBe(404)
  })

  it('lists the trades newest first, prices per whole token', async () => {
    const r = await get(`/v1/market/tokens/${OCAT}/trades`)
    expect(r.body.trades.map((t: Json) => [t.trader, t.side, t.price, t.tokens, t.via])).toEqual([
      [BOB, 'buy', '0.5', (40n * 10n ** 8n).toString(), 'qwoop'],
      [ALICE, 'buy', '0.4', (25n * 10n ** 8n).toString(), 'extern'],
    ])
    expect((await get(`/v1/market/tokens/${OCAT}/trades?trader=${ALICE}`)).body.trades).toHaveLength(1)
  })

  it('returns candles old to new, prices per whole token', async () => {
    const r = await get(`/v1/market/tokens/${OCAT}/candles?span=1d`)
    const c = r.body.candles as Json[]
    expect(c.length).toBeGreaterThanOrEqual(1)
    expect(c.at(-1)!.c).toBe('0.5')
    expect(c[0]!.o).toBe('0.4')
    const ts = c.map((x) => x.t)
    expect([...ts].sort((a, b) => a - b)).toEqual(ts)
  })
})

describe('the reserve watch and the dollar price', () => {
  const watchRow = (pool: string, asset: bigint, alertAt: Date | null) => ({
    pool, asset_id: asset, app_id: 9n, reserve_algo: '1', reserve_asset: '1', issued: '1', share_value: '1', peak_value: '1',
    alert_at: alertAt, alert_drop_bps: alertAt ? 3_675 : null, alert_from: alertAt ? '2' : null, alert_to: alertAt ? '1' : null,
  })

  it('gives USD per ALGO from the deep USDC pool', async () => {
    // the USDC pool trades at 10 ALGO per USDC: one ALGO is 0.1 dollars
    expect((await get('/v1/market/tokens')).body.algoUsd).toBe(0.1)
    expect((await get(`/v1/market/tokens/${OCAT}`)).body.algoUsd).toBe(0.1)
  })

  it('shows an alert on the pool that lost value, for a week', async () => {
    await db.insertInto('market_pool_watch').values([watchRow(A('O'), OCAT, ago(2)), watchRow(A('P'), KOI, ago(24 * 8))]).execute()
    const r = await get(`/v1/market/tokens/${OCAT}`)
    expect(r.body.token.poolAlert).toEqual({ at: expect.any(Number), dropBps: 3_675 })
    expect(r.body.alarm).toBe(false)
    // eight days old: no longer shown
    expect((await get(`/v1/market/tokens/${KOI}`)).body.token.poolAlert).toBeNull()
  })

  it('calls a Tinyman-wide alarm when three pools fell in the last hour', async () => {
    await db.updateTable('market_pool_watch').set({ alert_at: new Date(), alert_drop_bps: 500 }).where('pool', 'in', [A('O'), A('P')]).execute()
    expect((await get('/v1/market/tokens')).body.alarm).toBe(false)
    await db.insertInto('market_pool_watch').values(watchRow(A('U'), USDC, new Date())).execute()
    expect((await get('/v1/market/tokens')).body.alarm).toBe(true)
    expect((await get(`/v1/market/tokens/${KOI}`)).body.alarm).toBe(true)
    await db.deleteFrom('market_pool_watch').execute()
  })
})

describe('/v1/creator-trades', () => {
  it("lists the creator wallet's trades on Qwoop launches and on other Terminal tokens, newest first, once each", async () => {
    const RUG = 504n
    await db.insertInto('market_assets').values({ asset_id: RUG, name: 'Rug Cat', unit_name: 'RUG', decimals: 0, total: '1000', creator: A('R'), manager: null, clawback: null, freeze: null }).execute()
    // the creator's sell on another token's pool, and someone else's buy (not listed)
    await recordMarketTrade(db, trade({ asset_id: RUG, pool: A('G'), trader: A('R'), side: 'sell', algo_micro: 30_000_000n, tokens: 250n, price_after: '0.1', block_time: ago(0.5), round: 5_000n, reserve_algo: 500_000_000n, reserve_asset: 5_000n }))
    // not listed: a token whose pool holds under 100 ALGO (anyone can make one for a few ALGO), and one moderation hides
    const THIN = 505n
    const HID = 506n
    for (const [id, unit] of [[THIN, 'THIN'], [HID, 'HID']] as const)
      await db.insertInto('market_assets').values({ asset_id: id, name: unit, unit_name: unit, decimals: 0, total: '1000', creator: A('R'), manager: null, clawback: null, freeze: null }).execute()
    await recordMarketTrade(db, trade({ asset_id: THIN, pool: A('H'), trader: A('R'), side: 'buy', algo_micro: 1_000_000n, tokens: 5n, price_after: '0.2', block_time: ago(0.45), round: 5_000n, reserve_algo: 5_000_000n, reserve_asset: 25n }))
    await recordMarketTrade(db, trade({ asset_id: HID, pool: A('J'), trader: A('R'), side: 'buy', algo_micro: 1_000_000n, tokens: 5n, price_after: '0.2', block_time: ago(0.45), round: 5_000n, reserve_algo: 900_000_000n, reserve_asset: 4_500n }))
    await db.insertInto('moderation').values({ target: 'launch', target_id: HID.toString(), action: 'hide', label: null, reason: 'test', moderator: A('M') }).execute()
    await recordMarketTrade(db, trade({ asset_id: RUG, pool: A('G'), trader: BOB, side: 'buy', algo_micro: 1_000_000n, tokens: 5n, price_after: '0.1', block_time: ago(0.4), round: 5_001n }))
    // KOI is a Qwoop launch: its creator's Tinyman trade comes from our own trades, not twice
    await recordMarketTrade(db, trade({ asset_id: KOI, pool: A('P'), trader: A('Q'), side: 'sell', algo_micro: 1_000_000n, tokens: 10n, price_after: '0.0002', block_time: ago(0.3), round: 5_002n }))
    const t = { factory_app_id: 7n, launch_id: 3n, intra_round_offset: 0, price_after: '1', via: 'qwoop' as const, fee_creator: 0n }
    await db.insertInto('trades').values([
      { ...t, txid: 'K1', event_index: 0, round: 4_000n, trader: A('Q'), side: 'buy', algo_micro: 100_000_000n, tokens: 40_000_000_000n, phase: 'curve', block_time: ago(2) },
      { ...t, txid: 'K2', event_index: 0, round: 4_100n, trader: CARL, side: 'buy', algo_micro: 5_000_000n, tokens: 1_000_000_000n, phase: 'curve', block_time: ago(1.5) },
      { ...t, txid: 'K3', event_index: 0, round: 5_002n, trader: A('Q'), side: 'sell', algo_micro: 30_000_000n, tokens: 10_000_000_000n, phase: 'pool', block_time: ago(0.3) },
    ]).execute()

    const r = await get('/v1/creator-trades')
    expect(r.status).toBe(200)
    expect(r.body.trades.map((x: Json) => [x.source, x.txid, x.side])).toEqual([['qwoop', 'K3', 'sell'], ['terminal', expect.any(String), 'sell'], ['qwoop', 'K1', 'buy']])
    const [sell, rug, buy] = r.body.trades
    // what the creator wallet bought minus what it sold on this launch, after each trade
    expect(buy).toMatchObject({ assetId: '502', ticker: 'KOI', heldAfter: '40000000000', supply: '1000000000000000', creator: A('Q') })
    expect(sell).toMatchObject({ heldAfter: '30000000000', phase: 'pool', algo: '30000000' })
    expect(rug).toMatchObject({ assetId: '504', ticker: 'RUG', supply: '1000', tokens: '250', heldAfter: null, launchId: null })
    // only what came after a round
    expect((await get('/v1/creator-trades?sinceRound=5000')).body.trades.map((x: Json) => x.txid)).toEqual(['K3'])
    expect((await get('/v1/creator-trades?limit=0')).status).toBe(400)
  })
})

describe('/v1/trades/recent', () => {
  it("lists the newest trades made on Qwoop: launch trades, Window deposits and Terminal swaps through Qwoop, newest first", async () => {
    const RUG = 504n // from the creator-trades test above: a Terminal token
    const HID = 506n // hidden by the moderators above
    const t = { factory_app_id: 7n, launch_id: 3n, intra_round_offset: 0, price_after: '1', via: 'qwoop' as const, fee_creator: 0n }
    await db.insertInto('trades').values([
      { ...t, txid: 'R1', event_index: 0, round: 6_000n, trader: BOB, side: 'buy', algo_micro: 7_000_000n, tokens: 1_000_000n, phase: 'curve', block_time: ago(0.1) },
      // the Window's settlement row has no trader: not a trade of anyone, never on the tape
      { ...t, txid: 'R2', event_index: 0, round: 6_001n, trader: null, side: 'buy', algo_micro: 9_000_000n, tokens: 1_000_000n, phase: 'window', block_time: ago(0.09) },
    ]).execute()
    await db.insertInto('window_deposits').values({ txid: 'RW', event_index: 0, factory_app_id: 7n, launch_id: 3n, depositor: CARL, amount: 3_000_000n, wallet_total: 3_000_000n, window_total: 3_000_000n, round: 6_002n, block_time: ago(0.08) }).execute()
    // a swap through Qwoop's Terminal is on the tape; the same token traded elsewhere, a hidden token and a Qwoop launch's pool (already above) are not
    await recordMarketTrade(db, trade({ asset_id: RUG, pool: A('G'), trader: ALICE, side: 'sell', algo_micro: 4_000_000n, tokens: 2n, price_after: '0.1', block_time: ago(0.07), round: 6_003n, via: 'qwoop' }))
    await recordMarketTrade(db, trade({ asset_id: RUG, pool: A('G'), trader: ALICE, side: 'buy', algo_micro: 1_000_000n, tokens: 1n, price_after: '0.1', block_time: ago(0.06), round: 6_004n }))
    await recordMarketTrade(db, trade({ asset_id: HID, pool: A('J'), trader: ALICE, side: 'buy', algo_micro: 1_000_000n, tokens: 1n, price_after: '0.2', block_time: ago(0.05), round: 6_005n, via: 'qwoop' }))
    await recordMarketTrade(db, trade({ asset_id: KOI, pool: A('P'), trader: ALICE, side: 'buy', algo_micro: 1_000_000n, tokens: 1n, price_after: '0.0002', block_time: ago(0.04), round: 6_006n, via: 'qwoop' }))

    const r = await get('/v1/trades/recent?limit=3')
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toContain('s-maxage=3')
    expect(r.body.trades.map((x: Json) => [x.source, x.side, x.assetId, x.algo])).toEqual([
      ['terminal', 'sell', '504', '4000000'],
      ['qwoop', 'window', '502', '3000000'],
      ['qwoop', 'buy', '502', '7000000'],
    ])
    const [swap, deposit, buy] = r.body.trades
    expect(swap).toMatchObject({ ticker: 'RUG', name: 'Rug Cat', trader: ALICE, launchId: null, imageCid: null })
    expect(deposit).toMatchObject({ ticker: 'KOI', trader: CARL, launchId: '3', factoryAppId: '7', txid: 'RW' })
    expect(buy).toMatchObject({ txid: 'R1', trader: BOB, logo: null })
    // the default page goes on with older trades (the OCAT swap through Qwoop an hour ago), newest first
    const all = (await get('/v1/trades/recent')).body.trades as Json[]
    expect(all.length).toBeLessThanOrEqual(12)
    expect(all.some((x) => x.ticker === 'OCAT' && x.source === 'terminal')).toBe(true)
    expect(all.some((x) => x.assetId === HID.toString() || x.txid === 'R2')).toBe(false)
    const times = all.map((x) => x.time as number)
    expect([...times].sort((a, b) => b - a)).toEqual(times)
    expect((await get('/v1/trades/recent?limit=0')).status).toBe(400)
    expect((await get('/v1/trades/recent?limit=31')).status).toBe(400)
  })
})
