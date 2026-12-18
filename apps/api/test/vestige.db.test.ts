import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type MarketTrade, type QwoopDb, createDb, createPool, loadMigrations, migrateUp, recordMarketTrade } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiConfig, buildApp } from '../src/app.js'
import { VESTIGE_HEAVY_RATE_PER_MINUTE, VESTIGE_RATE_PER_MINUTE } from '../src/routes/vestige.js'
import { SESSION_COOKIE, createSession } from '../src/session.js'
import { ASSET_NULLABLE, CANDLE_NULLABLE, DETAIL_NULLABLE, NETWORK_NULLABLE, PRICE_NULLABLE, schemaProblems } from './vestige-schema.js'

/**
 * The Vestige-compatible API (/vestige/v4), the supply route (/v1/supply) and the Terminal watchlist
 * (/v1/me/market-watchlist, /v1/market/tokens?ids=) against a throwaway Postgres. Trades go in
 * through recordMarketTrade, the market indexer's own path, at times relative to now.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const A = (c: string) => c.repeat(58)
const ME = 'W'.repeat(58)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
/** A distinct valid address per index (base32 letters only, as the qwoop.address domain asks). */
const b32 = (i: number) => `Q${B32[Math.floor(i / 32) % 32]}${B32[i % 32]}${'Y'.repeat(55)}`
const OCAT = 501n // 8 decimals, outside Qwoop, a reserve address and a clawback
const KOI = 502n // a graduated Qwoop launch: 6 decimals, burns in the BurnVault, locks
const PLAIN = 504n // outside Qwoop, no reserve, no clawback, one lock
const CURVE = 600n // a Qwoop launch still on its curve: no pool on the Terminal
const USDC = 31566704n
const LOCKER = 55n
const F = 7n
const ago = (h: number) => new Date(Date.now() - h * 3_600_000)

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-vestige-test' })
let db: QwoopDb
let app: FastifyInstance
let cookie: string

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let ipN = 0
/** Each request from its own address, so the per-client limit only bites in its own test. */
async function get(url: string, headers: Record<string, string> = {}, on: FastifyInstance = app, ip?: string) {
  const r = await on.inject({ method: 'GET', url, headers, remoteAddress: ip ?? `10.1.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}` })
  let body: Json | string
  try {
    body = r.json() as Json
  } catch {
    body = r.body
  }
  return { status: r.statusCode, body: body as Json, text: r.body, headers: r.headers }
}

let n = 0
const trade = (t: Partial<MarketTrade> & Pick<MarketTrade, 'asset_id' | 'pool' | 'trader' | 'side' | 'algo_micro' | 'tokens' | 'price_after' | 'block_time'>): MarketTrade => ({
  txid: `VX${n}`, event_index: 0, app_id: 9n, round: BigInt(1_000 + n), intra_round_offset: n++, reserve_asset: null, reserve_algo: null, via: 'extern', signer: 'sig', ...t,
})

const CONFIG: ApiConfig = { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [F], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0, lockerAppId: LOCKER, publicApiUrl: 'https://api.qwoop.test' }

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  // OCAT: 0.4 ALGO a whole token 30 h ago, 0.45 two hours ago, 0.5 half an hour ago (raw: microAlgo per base unit, 8 decimals)
  await recordMarketTrade(db, trade({ asset_id: OCAT, pool: A('O'), trader: A('A'), side: 'buy', algo_micro: 5_000_000n, tokens: 125n * 10n ** 7n, price_after: '0.004', block_time: ago(30), reserve_asset: 10n ** 13n, reserve_algo: 400_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: OCAT, pool: A('O'), trader: A('A'), side: 'buy', algo_micro: 10_000_000n, tokens: 25n * 10n ** 8n, price_after: '0.0045', block_time: ago(2), reserve_asset: 10n ** 13n, reserve_algo: 450_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: OCAT, pool: A('O'), trader: A('B'), side: 'buy', algo_micro: 20_000_000n, tokens: 40n * 10n ** 8n, price_after: '0.005', block_time: ago(0.5), reserve_asset: 10n ** 13n, reserve_algo: 500_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: KOI, pool: A('P'), trader: A('K'), side: 'buy', algo_micro: 100_000_000n, tokens: 500_000_000_000n, price_after: '0.0002', block_time: ago(3), reserve_asset: 25n * 10n ** 12n, reserve_algo: 5_000_000_000n }))
  await recordMarketTrade(db, trade({ asset_id: PLAIN, pool: A('L'), trader: A('K'), side: 'sell', algo_micro: 1_000_000n, tokens: 1_000_000n, price_after: '1', block_time: ago(5), reserve_asset: 10n ** 9n, reserve_algo: 1_000_000_000n }))
  // USDC: 5 ALGO a dollar in a deep pool (USD 0.2 an ALGO)
  await recordMarketTrade(db, trade({ asset_id: USDC, pool: A('U'), trader: A('A'), side: 'buy', algo_micro: 5_000_000n, tokens: 1_000_000n, price_after: '5', block_time: ago(4), reserve_asset: 10n ** 12n, reserve_algo: 5n * 10n ** 12n }))
  await db.insertInto('market_assets').values([
    { asset_id: USDC, name: 'USDC', unit_name: 'USDC', decimals: 6, total: '18446744073709551615', creator: A('U'), manager: A('U'), clawback: A('U'), freeze: A('U') },
    { asset_id: OCAT, name: 'Outside Cat', unit_name: 'OCAT', decimals: 8, total: (10n ** 17n).toString(), creator: A('C'), manager: A('C'), reserve: A('R'), reserve_balance: (4n * 10n ** 16n).toString(), clawback: A('C') },
    { asset_id: KOI, name: 'Lucky Amber Koi', unit_name: 'KOI', decimals: 6, total: '1000000000000000', creator: A('Q') },
    { asset_id: PLAIN, name: 'Plain Token', unit_name: 'PLN', decimals: 6, total: '1000000000000', creator: A('Q') },
  ]).execute()
  await db.insertInto('market_logos').values({ asset_id: OCAT, source: 'arc3', location: 'ipfs://QmQZyq4b89RfaUw8GESPd2re4hJqB8bnm4kVHNtyQrHnnK', verified: false, checked_at: new Date() }).execute()
  await db.insertInto('launches').values([
    { factory_app_id: F, launch_id: 3n, asset_id: KOI, creator: A('Q'), name: 'Lucky Amber Koi', unit_name: 'KOI', url: '', creator_deposit: 0n, launch_round: 1n, launch_txid: 'L3', launched_at: new Date('2026-12-06T10:00:00Z'), status: 'graduated', image_cid: 'QmKoiImage' },
    { factory_app_id: F, launch_id: 4n, asset_id: CURVE, creator: A('Q'), name: 'On The Curve', unit_name: 'CRV', url: '', creator_deposit: 0n, launch_round: 2n, launch_txid: 'L4', launched_at: ago(1), status: 'curve' },
  ]).execute()
  await db.insertInto('curves').values([
    { factory_app_id: F, launch_id: 3n, token_reserve: 0n, price: '0.0002', last_round: 5n },
    { factory_app_id: F, launch_id: 4n, token_reserve: 600_000_000_000_000n, price: '0.000002', last_round: 5n },
  ]).execute()
  await db.insertInto('holders').values([
    // KOI: 50M tokens in the BurnVault, a wallet, the pool
    { factory_app_id: F, launch_id: 3n, address: A('V'), balance_asa: 50_000_000_000_000n, first_round: 1n, last_round: 2n, kind: 'burn' },
    { factory_app_id: F, launch_id: 3n, address: A('H'), balance_asa: 10_000_000_000_000n, first_round: 1n, last_round: 2n, kind: 'wallet' },
    // CRV: the creator's first buy, locked in the curve until graduation
    { factory_app_id: F, launch_id: 4n, address: A('Q'), balance: 0n, locked: 20_000_000_000_000n, first_round: 2n, last_round: 2n, kind: 'wallet' },
  ]).execute()
  const lock = (id: bigint, asset: bigint, amount: string, unlock: Date, withdrawn: Date | null = null) => ({ locker_app_id: LOCKER, lock_id: id, owner: A('H'), asset_id: asset, amount, unlock_at: unlock, created_at: ago(10), lock_txid: `LK${id}`, lock_round: 3n, withdrawn_at: withdrawn })
  await db.insertInto('locks').values([
    lock(1n, KOI, '100000000000000', ago(-24 * 365)), // active: 100M KOI
    lock(2n, KOI, '7000000000000', ago(1)), // expired, not withdrawn: not locked
    lock(3n, KOI, '9000000000000', ago(-24), ago(2)), // withdrawn
    lock(4n, OCAT, '1000000000000000', ago(-24)), // a clawback token: never counted
    lock(5n, PLAIN, '250000000000', ago(-24)), // a quarter of PLAIN
  ]).execute()
  await db.updateTable('indexer_state').set({ last_round: 12_345n }).where('name', '=', 'market').execute()
  await db.insertInto('indexer_state').values({ name: 'market', last_round: 12_345n }).onConflict((oc) => oc.column('name').doNothing()).execute()
  app = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: CONFIG })
  cookie = `${SESSION_COOKIE}=${(await createSession(db, ME, 'test', Buffer.alloc(32))).token}`
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

const V = '/vestige/v4'

describe('GET /vestige/v4/assets', () => {
  it('gives the ASA parameters of the ids we know, in the order asked, as Vestige shapes them', async () => {
    const r = await get(`${V}/assets?asset_ids=${KOI},999,${OCAT}`)
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toMatch(/^public, .*s-maxage=10/)
    expect(r.body.map((a: Json) => a.id)).toEqual([502, 501])
    for (const a of r.body) expect(schemaProblems('AssetSerializer', a, ASSET_NULLABLE)).toEqual([])
    expect(r.body[0]).toMatchObject({ network_id: 0, ticker: 'KOI', decimals: 6, total_supply: 1_000_000_000_000_000, created_at: Date.parse('2026-12-06T10:00:00Z') / 1000, clawback: null })
    // the raw total is a JSON number, as Vestige sent it
    expect(r.text).toContain('"total_supply":100000000000000000')
    expect(r.body[1]).toMatchObject({ ticker: 'OCAT', created_at: null, reserve: A('R'), clawback: A('C') })
  })
})

describe('GET /vestige/v4/assets/price', () => {
  it('prices per whole token in ALGO, one row per id asked: ALGO at 1, an unknown id at 0', async () => {
    const r = await get(`${V}/assets/price?asset_ids=${OCAT},0,${KOI},999`)
    expect(r.status).toBe(200)
    for (const p of r.body) expect(schemaProblems('AssetPriceSerializer', p, PRICE_NULLABLE)).toEqual([])
    expect(r.body.map((p: Json) => [p.asset_id, p.denominating_asset_id, p.price])).toEqual([[501, 0, 0.5], [0, 0, 1], [502, 0, 0.0002], [999, 0, 0]])
    // confidence from the pool's depth (500 ALGO: 500/600); an unknown id has none
    expect(r.body[0].confidence).toBeCloseTo(500 / 600, 12)
    expect(r.body[3]).toMatchObject({ confidence: 0, total_lockup: 0 })
    // lockup: the pool's tokens (OCAT: 1e13 base units at 8 decimals); ALGO: the ALGO in every pool
    expect(r.body[0].total_lockup).toBe(100_000)
    expect(r.body[1]).toMatchObject({ confidence: 1, total_lockup: 500 + 5_000 + 1_000 + 5_000_000 })
  })

  it('answers more than 100 ids with Vestige’s 406, and an asset in itself is exactly 1', async () => {
    const many = await get(`${V}/assets/price?asset_ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`)
    expect(many.status).toBe(406)
    expect(many.body).toEqual({ detail: 'Too many assets' })
    const usd = await get(`${V}/assets/price?asset_ids=${USDC}&denominating_asset_id=31566704`)
    expect(usd.body[0]).toMatchObject({ asset_id: 31566704, price: 1, confidence: 1 })
  })

  it('prices in USDC from the deepest USDC pool, and refuses other denominations', async () => {
    const r = await get(`${V}/assets/price?asset_ids=${OCAT},0&denominating_asset_id=31566704`)
    expect(r.body.map((p: Json) => [p.asset_id, p.denominating_asset_id])).toEqual([[501, 31566704], [0, 31566704]])
    expect(r.body[0].price).toBeCloseTo(0.1, 12)
    expect(r.body[1].price).toBeCloseTo(0.2, 12)
    const bad = await get(`${V}/assets/price?asset_ids=${OCAT}&denominating_asset_id=386192725`)
    expect(bad.status).toBe(422)
    expect(bad.body.detail[0]).toMatchObject({ loc: ['query', 'denominating_asset_id'], type: 'unsupported_denominating_asset' })
  })

  it('answers a 503 no cache keeps when no USDC pool is deep enough to set the dollar price', async () => {
    await db.updateTable('market_pools').set({ reserve_algo: 1_000_000n }).where('asset_id', '=', USDC).execute()
    const r = await get(`${V}/assets/price?asset_ids=${OCAT}&denominating_asset_id=31566704`)
    expect(r.status).toBe(503)
    expect(r.body.error).toBe('price_unavailable')
    expect(r.headers['cache-control']).toBe('no-store')
    await db.updateTable('market_pools').set({ reserve_algo: 5n * 10n ** 12n }).where('asset_id', '=', USDC).execute()
  })
})

describe('GET /vestige/v4/assets/list and /assets/search', () => {
  it('pages every Terminal token in Vestige’s paginated shape: by id, newest first, unless asked', async () => {
    // Vestige's own default order: id, descending
    const def = await get(`${V}/assets/list`)
    expect(def.status).toBe(200)
    expect(schemaProblems('PaginatedResponse_AssetDetailSerializer_NoneType_', { ...def.body, results: [] })).toEqual([])
    expect(def.body).toMatchObject({ count: 6, limit: 50, offset: 0, order_by: 'id', order_dir: 'desc', extra: null })
    expect(def.body.results.map((a: Json) => a.ticker)).toEqual(['USDC', 'CRV', 'PLN', 'KOI', 'OCAT', 'ALGO'])
    expect((await get(`${V}/assets/search?query=o`)).body.order_by).toBe('id')
    const r = await get(`${V}/assets/list?order_by=tvl`)
    expect(r.body).toMatchObject({ order_by: 'tvl', order_dir: 'desc' })
    // ALGO itself first (its tvl: every pool here), then by depth; rank follows; the launch on its curve holds no ALGO yet
    expect(r.body.results.map((a: Json) => [a.ticker, a.rank])).toEqual([['ALGO', 1], ['USDC', 2], ['KOI', 3], ['PLN', 4], ['OCAT', 5], ['CRV', 6]])
    // ALGO's total supply is the protocol's fixed 10 billion; what circulates is not read here
    expect(r.body.results[0]).toMatchObject({ id: 0, price: 1, confidence: 1, labels: [9], created_at: 1560211200, price1h: 1, total_supply: 1e10, fully_diluted_market_cap: 1e10, circulating_supply: null, market_cap: null })
    expect(r.body.results[1].labels).toEqual([8])
    for (const a of r.body.results) expect(schemaProblems('AssetDetailSerializer', a, DETAIL_NULLABLE)).toEqual([])
  })

  it('fills the numbers we hold: prices then and now, volumes, swaps, supply, image', async () => {
    const r = await get(`${V}/assets/list?asset_ids=${OCAT},${KOI}`)
    const [koi, ocat] = r.body.results
    // OCAT: 0.5 now; 0.45 an hour ago (5-minute candles); 0.4 a day ago (hourly candles); nothing a week ago
    expect(ocat).toMatchObject({ id: 501, decimals: 8, price: 0.5, price1h: 0.45, price1d: 0.4, price7d: null, swaps1h: 1, swaps1d: 2, swaps7d: 3, volume1h: 20, volume1d: 30, volume7d: 35, tvl: 1000 })
    // a reserve address holding 40% of the supply; the clawback voids its lock: 600M of 1B circulate
    expect(ocat).toMatchObject({ total_supply: 1e9, circulating_supply: 6e8, burn_supply: null, market_cap: 3e8, fully_diluted_market_cap: 5e8, created_at: null })
    expect(ocat.image).toBe('https://api.qwoop.test/v1/market/logo/501')
    // KOI: 1B, 50M in the BurnVault, 100M locked (the expired and the withdrawn locks do not count)
    // KOI first traded 3 hours ago: a price from an hour ago is the last one, from a day ago there is none
    expect(koi).toMatchObject({ total_supply: 1e9, burn_supply: 5e7, circulating_supply: 8.5e8, price: 0.0002, price1h: 0.0002, price1d: null, image: 'https://api.qwoop.test/v1/img/QmKoiImage' })
    expect(koi.market_cap).toBeCloseTo(170_000, 6)
  })

  it('sorts, cuts and filters as asked, in ALGO or USDC', async () => {
    const order = async (q: string) => (await get(`${V}/assets/list?${q}`)).body.results.map((a: Json) => a.ticker)
    expect(await order('order_by=volume1d&order_dir=asc')).toEqual(['CRV', 'PLN', 'USDC', 'OCAT', 'KOI', 'ALGO'])
    expect(await order('order_by=id&order_dir=asc&limit=2&offset=2')).toEqual(['KOI', 'PLN'])
    expect(await order('tvl__gt=1500&tvl__lt=100000&order_by=tvl')).toEqual(['KOI', 'PLN'])
    // Vestige's rank order: deepest first; rank and market cap bounds; labels; a protocol
    expect(await order('order_by=rank&order_dir=asc&limit=3')).toEqual(['ALGO', 'USDC', 'KOI'])
    expect(await order('rank__gt=1&rank__lt=4&order_by=rank&order_dir=asc')).toEqual(['USDC', 'KOI'])
    expect(await order('market_cap__gt=200000000&market_cap__lt=1000000000')).toEqual(['OCAT'])
    expect(await order('protocol_id=2')).toEqual(['USDC', 'PLN', 'KOI', 'OCAT'])
    expect(await order('exclude_labels=8,9&order_by=rank&order_dir=asc')).toEqual(['KOI', 'PLN', 'OCAT', 'CRV'])
    expect(await order('include_labels=9')).toEqual(['ALGO'])
    expect(await order('order_by=total_supply&limit=1')).toEqual(['USDC'])
    expect(await order('protocol_id=2&order_by=rank&order_dir=asc')).toEqual(['USDC', 'KOI', 'PLN', 'OCAT'])
    expect(await order('protocol_id=100')).toEqual([])
    // in USDC the filter's number is dollars: 10,000 ALGO of liquidity is $2,000
    expect(await order('tvl__gt=1999&tvl__lt=2001&denominating_asset_id=31566704')).toEqual(['KOI'])
    const usd = (await get(`${V}/assets/list?asset_ids=${OCAT}&denominating_asset_id=31566704`)).body.results[0]
    expect(usd.price).toBeCloseTo(0.1, 12)
    expect(usd.tvl).toBeCloseTo(200, 9)
  })

  it('refuses what it cannot do honestly, the FastAPI way (422)', async () => {
    for (const [q, loc] of [['include_labels=1', 'include_labels'], ['exclude_labels=8,7', 'exclude_labels'], ['created_at__gt=5', 'created_at__gt'], ['protocol_id=3', 'protocol_id'], ['limit=251', 'limit'], ['order_by=views1d', 'order_by'], ['network_id=1', 'network_id'], ['asset_ids=1,x', 'asset_ids']]) {
      const r = await get(`${V}/assets/list?${q}`)
      expect(r.status, q).toBe(422)
      expect(r.body.detail[0].loc).toEqual(['query', loc])
    }
  })

  it('searches by name, ticker or id', async () => {
    const s = async (q: string) => (await get(`${V}/assets/search?query=${encodeURIComponent(q)}`)).body.results?.map((a: Json) => a.ticker)
    expect(await s('cat')).toEqual(['OCAT'])
    expect(await s('KOI')).toEqual(['KOI'])
    expect(await s('504')).toEqual(['PLN'])
    expect(await s('%')).toEqual([])
    expect((await get(`${V}/assets/search`)).status).toBe(422)
    expect((await get(`${V}/assets/search?query=${'x'.repeat(65)}`)).status).toBe(422)
    expect(await s('algo')).toEqual(['ALGO'])
    const r = await get(`${V}/assets/search?query=o&limit=1`)
    expect(r.body).toMatchObject({ count: 5, limit: 1 })
    expect((await get(`${V}/assets/search?query=a&query=b`)).status).toBe(422)
  })
})

describe('GET /vestige/v4/assets/:id/candles', () => {
  const now = () => Math.floor(Date.now() / 1000)
  it('maps the interval to our candles and answers Vestige’s candle shape, oldest first', async () => {
    const r = await get(`${V}/assets/${OCAT}/candles?interval=3600&start=${now() - 40 * 3600}`)
    expect(r.status).toBe(200)
    expect(r.body).toHaveLength(3)
    for (const c of r.body) expect(schemaProblems('AssetCandleSerializer', c, CANDLE_NULLABLE)).toEqual([])
    expect(r.body.map((c: Json) => c.close)).toEqual([0.4, 0.45, 0.5])
    // the token volume is not kept: null; the confidence is the asset's now (OCAT: 500 ALGO deep), on every candle
    expect(r.body[0]).toMatchObject({ network_id: 0, asset_id: 501, interval: 3600, denominating_asset_id: 0, volume: null })
    for (const c of r.body) expect(c.confidence).toBeCloseTo(500 / 600, 12)
    expect(r.body[1].timestamp % 3600).toBe(0)
    const vol = await get(`${V}/assets/${OCAT}/candles?interval=3600&start=${now() - 40 * 3600}&volume_in_denominating_asset=true`)
    expect(vol.body.map((c: Json) => c.volume)).toEqual([5, 10, 20])
  })

  it('in USDC divides by USDC’s own close in the same span (its last one by then)', async () => {
    const r = await get(`${V}/assets/${OCAT}/candles?interval=3600&start=${now() - 3 * 3600}&denominating_asset_id=31566704`)
    // the USDC candle is 4 hours old: the 2-hour and half-hour candles use it; the 30-hour one has none and is left out
    expect(r.body.map((c: Json) => c.close)).toEqual([0.45 / 5, 0.5 / 5].map((x) => expect.closeTo(x, 12)))
    const all = await get(`${V}/assets/${OCAT}/candles?interval=3600&start=${now() - 40 * 3600}&denominating_asset_id=31566704`)
    expect(all.body).toHaveLength(2)
  })

  it('sums an interval we do not keep from a finer span, aligned on the epoch', async () => {
    const r = await get(`${V}/assets/${OCAT}/candles?interval=86400&start=${now() - 3 * 86400}`)
    const two = await get(`${V}/assets/${OCAT}/candles?interval=172800&start=${now() - 4 * 86400}&volume_in_denominating_asset=true`)
    expect(two.status).toBe(200)
    for (const c of two.body) expect(c.timestamp % 172800).toBe(0)
    // the same trades, in fewer and wider buckets: the volume adds up the same
    const sum = (b: Json[]) => b.reduce((t: number, c: Json) => t + c.volume, 0)
    expect(sum(two.body)).toBeCloseTo(sum((await get(`${V}/assets/${OCAT}/candles?interval=3600&start=${now() - 4 * 86400}&volume_in_denominating_asset=true`)).body), 9)
    expect(two.body.at(-1).close).toBe(r.body.at(-1).close)
  })

  it('gives ALGO (id 0) in USDC as USDC’s candles turned over, and USDC in USDC flat at 1', async () => {
    const r = await get(`${V}/assets/0/candles?interval=3600&start=${now() - 10 * 3600}&denominating_asset_id=31566704`)
    expect(r.status).toBe(200)
    expect(r.body).toHaveLength(1)
    // USDC at 5 ALGO: an ALGO is $0.2; its volume in ALGO (the token), as Vestige gave it
    expect(r.body[0]).toMatchObject({ asset_id: 0, denominating_asset_id: 31566704, close: 0.2, volume: 5 })
    const flat = await get(`${V}/assets/${USDC}/candles?interval=3600&start=${now() - 10 * 3600}&denominating_asset_id=31566704`)
    expect(flat.body[0]).toMatchObject({ open: 1, high: 1, low: 1, close: 1, confidence: 1 })
    // ALGO in USDC is as sure as USDC's own price
    expect(r.body[0].confidence).toBe(0.99)
    const inAlgo = await get(`${V}/assets/0/candles?interval=3600&start=${now() - 10 * 3600}`)
    expect(inAlgo.body[0]).toMatchObject({ close: 1, volume: 5 })
  })

  it('refuses an interval we do not keep, a reversed or too long range, a bad id', async () => {
    expect((await get(`${V}/assets/${OCAT}/candles?interval=90&start=1`)).body.detail[0].type).toBe('unsupported_interval')
    expect((await get(`${V}/assets/${OCAT}/candles?interval=60&start=${now() - 3 * 86400}`)).body.detail[0].type).toBe('range_too_long')
    // summed from 1-minute candles: at most MAX_BASE_CANDLES of them
    expect((await get(`${V}/assets/${OCAT}/candles?interval=120&start=${now() - 5 * 86400}`)).body.detail[0].type).toBe('range_too_long')
    expect((await get(`${V}/assets/${OCAT}/candles?interval=60&start=${now()}&end=${now() - 60}`)).status).toBe(422)
    expect((await get(`${V}/assets/${OCAT}/candles?start=1`)).body.detail[0]).toMatchObject({ loc: ['query', 'interval'], type: 'missing' })
    expect((await get(`${V}/assets/abc/candles?interval=60&start=1`)).status).toBe(422)
    // an old range never changes: kept for a day at the CDN
    const old = await get(`${V}/assets/${OCAT}/candles?interval=86400&start=1600000000&end=1700000000`)
    expect(old.status).toBe(200)
    expect(old.body).toEqual([])
    expect(old.headers['cache-control']).toContain('s-maxage=86400')
  })
})

describe('networks, ping, and anything else', () => {
  it('describes Algorand as network 0 with the round the Terminal read', async () => {
    const r = await get(`${V}/networks`)
    expect(r.body).toHaveLength(1)
    expect(schemaProblems('NetworkSerializer', r.body[0], NETWORK_NULLABLE)).toEqual([])
    expect(r.body[0]).toMatchObject({ id: 0, name: 'Algorand', stage: 'Testnet', block: 12_345, network_block: null })
    // how fresh the data is, on every answer
    expect(r.headers['x-qwoop-last-round']).toBe('12345')
    expect(Number(r.headers['x-qwoop-data-age-seconds'])).toBeGreaterThanOrEqual(0)
    expect(r.headers['x-request-id']).toBeTruthy()
    expect((await get(`${V}/networks/0`)).body.id).toBe(0)
    expect((await get(`${V}/networks/1`)).status).toBe(404)
    expect((await get(`${V}/ping`)).body).toEqual({})
  })

  it('answers any other Vestige path with a 404 naming what is supported', async () => {
    for (const path of ['/swap/v4?from=0&to=1', '/wallets/X/value', '/pools', '/swaps', '/assets/1/history', '/protocols/volume?network_id=0', '/notes/first?asset_ids=1']) {
      const r = await get(`${V}${path}`)
      expect(r.status, path).toBe(404)
      expect(r.body).toMatchObject({ detail: 'Not Found', error: 'not_supported' })
      expect(r.headers['cache-control']).toContain('s-maxage=60')
      expect(r.body.supported).toContain('GET /assets/price?asset_ids=&denominating_asset_id=')
    }
    const post = await app.inject({ method: 'POST', url: `${V}/swap/v4/transactions`, payload: {}, remoteAddress: '10.9.9.9' })
    expect(post.statusCode).toBe(404)
    const root = await get(V)
    expect(root.body.supported).toHaveLength(10)
    expect(Object.keys(root.body.field_notes)).toContain('confidence')
    expect(root.body.docs).toBe('https://qwoop.fun/docs/vestige')
    // a trailing slash goes to the path without it, as on Vestige
    const slash = await get(`${V}/assets/list/?limit=1`)
    expect(slash.status).toBe(307)
    expect(slash.headers.location).toBe(`${V}/assets/list?limit=1`)
  })

  it('lists the DEXes indexed here, with Vestige’s and Nodely’s ids', async () => {
    const r = await get(`${V}/protocols`)
    expect(r.status).toBe(200)
    for (const p of r.body) expect(schemaProblems('ProtocolSerializer', p)).toEqual([])
    expect(r.body.map((p: Json) => [p.id, p.name])).toEqual([[2, 'Tinyman'], [100, 'Pact Weighted'], [200, 'Qwoop']])
    // both sides of every Tinyman pool, in ALGO
    expect(r.body[0].tvl).toBe(2 * (500 + 5_000 + 1_000 + 5_000_000))
    expect((await get(`${V}/protocols/100`)).body).toMatchObject({ id: 100, tvl: 0 })
    expect((await get(`${V}/protocols/3`)).status).toBe(404)
  })

  it('answers a preflight for a GET from any site, and nothing else from it', async () => {
    const pre = await app.inject({ method: 'OPTIONS', url: `${V}/assets/price?asset_ids=1`, headers: { origin: 'https://bot.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-api-key' }, remoteAddress: '10.8.8.8' })
    expect(pre.statusCode).toBe(204)
    expect(pre.headers['access-control-allow-origin']).toBe('*')
    expect(String(pre.headers['access-control-allow-headers'])).toContain('x-api-key')
    const post = await app.inject({ method: 'OPTIONS', url: '/v1/me/market-watchlist', headers: { origin: 'https://bot.example', 'access-control-request-method': 'POST' }, remoteAddress: '10.8.8.9' })
    expect(post.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('serves the same API at the root of a Vestige host, and nothing else there', async () => {
    const host = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: { ...CONFIG, vestigeHosts: ['vestige.qwoop.test'] } })
    try {
      const h = { host: 'vestige.qwoop.test' }
      const r = await get(`/assets/price?asset_ids=${OCAT}`, h, host)
      expect(r.status).toBe(200)
      expect(r.body[0]).toMatchObject({ asset_id: 501, price: 0.5 })
      expect((await get('/', h, host)).body.name).toMatch(/Vestige-compatible/)
      expect((await get(`${V}/ping`, h, host)).status).toBe(200)
      // the rest of the API is not reachable on that host
      expect((await get('/v1/market/algo-usd', h, host)).status).toBe(404)
      // and on any other host nothing changes
      expect((await get('/v1/market/algo-usd', {}, host)).status).toBe(200)
      expect((await get('/assets/list', {}, host)).status).toBe(404)
    } finally {
      await host.close()
    }
  })
})

describe('Qwoop launches on their curve (protocol 200)', () => {
  const now = () => Math.floor(Date.now() / 1000)
  beforeAll(async () => {
    // 3,000 ALGO in the curve; two hourly candles of the launch
    await db.updateTable('curves').set({ real_algo: 3_000_000_000n, token_reserve: 500_000_000_000_000n, price: '0.000004', last_trade_at: ago(0.2) }).where('launch_id', '=', 4n).execute()
    const candle = (h: number, o: string, c: string, v: bigint) => ({ factory_app_id: F, launch_id: 4n, span: '1h' as const, start_at: new Date(Math.floor((Date.now() - h * 3_600_000) / 3_600_000) * 3_600_000), open: o, high: c, low: o, close: c, volume_micro: v, buys: 2, sells: 1, last_round: 9n, last_offset: 0, last_event: 0, phase: 'curve' as const })
    await db.insertInto('candles').values([candle(2, '0.000002', '0.000003', 40_000_000n), candle(0.1, '0.000003', '0.000004', 60_000_000n)]).execute()
  })
  // the supply tests read this launch as it was
  afterAll(async () => {
    await db.updateTable('curves').set({ real_algo: 0n, token_reserve: 600_000_000_000_000n, price: '0.000002', last_trade_at: null }).where('launch_id', '=', 4n).execute()
    await db.deleteFrom('candles').where('launch_id', '=', 4n).execute()
  })

  it('lists them as protocol 200 with their bond progress, priced from the curve', async () => {
    const r = await get(`${V}/assets/list?protocol_id=200`)
    expect(r.status).toBe(200)
    expect(r.body.results.map((a: Json) => a.ticker)).toEqual(['CRV'])
    const crv = r.body.results[0]
    expect(schemaProblems('AssetDetailSerializer', crv, DETAIL_NULLABLE)).toEqual([])
    // the ALGO the curve holds, one side; its unsold tokens
    expect(crv).toMatchObject({ id: 600, price: 0.000004, tvl: 3_000, total_lockup: 500_000_000, volume1d: 100, swaps1d: 6, created_at: expect.any(Number) })
    expect(crv.bond_progress).toBeGreaterThan(0)
    expect(crv.bond_progress).toBeLessThan(1)
    // a graduated Qwoop launch in its pool is at 1; any other token has none
    const koi = (await get(`${V}/assets/list?asset_ids=${KOI},${OCAT}`)).body.results
    expect(koi.map((a: Json) => [a.ticker, a.bond_progress])).toEqual([['KOI', 1], ['OCAT', null]])
  })

  it('prices them, describes them, and charts them from the launch’s own candles', async () => {
    const p = await get(`${V}/assets/price?asset_ids=${CURVE},${KOI}`)
    expect(p.body[0]).toMatchObject({ asset_id: 600, price: 0.000004, total_lockup: 500_000_000 })
    expect(p.body[0].confidence).toBeCloseTo(3_000 / 3_100, 12)
    const a = await get(`${V}/assets?asset_ids=${CURVE}`)
    expect(a.body).toHaveLength(1)
    expect(schemaProblems('AssetSerializer', a.body[0], [...ASSET_NULLABLE, 'manager', 'url'])).toEqual([])
    expect(a.body[0]).toMatchObject({ id: 600, ticker: 'CRV', decimals: 6, total_supply: 1_000_000_000_000_000 })
    const c = await get(`${V}/assets/${CURVE}/candles?interval=3600&start=${now() - 5 * 3600}&volume_in_denominating_asset=true`)
    expect(c.body.map((x: Json) => [x.close, x.volume])).toEqual([[0.000003, 40], [0.000004, 60]])
    // the same confidence in the list, the price and the candles: the curve holds only ALGO, all of it counts
    const listed = (await get(`${V}/assets/list?asset_ids=${CURVE}`)).body.results[0]
    expect(listed.confidence).toBeCloseTo(3_000 / 3_100, 12)
    for (const x of c.body) expect(x.confidence).toBeCloseTo(3_000 / 3_100, 12)
    // summed from the hourly candles into 2-hour buckets: the same volume
    const wide = await get(`${V}/assets/${CURVE}/candles?interval=7200&start=${now() - 6 * 3600}&volume_in_denominating_asset=true`)
    expect(wide.body.reduce((t: number, x: Json) => t + x.volume, 0)).toBe(100)
    const search = await get(`${V}/assets/search?query=curve`)
    expect(search.body.results.map((x: Json) => x.id)).toEqual([600])
  })

  it('counts the ALGO in the curves under protocol 200, once', async () => {
    const r = await get(`${V}/protocols/200`)
    expect(r.body).toMatchObject({ id: 200, name: 'Qwoop', tvl: 3_000 })
  })

  it('leaves out a launch moderation hides', async () => {
    await db.insertInto('moderation').values({ target: 'launch', target_id: CURVE.toString(), action: 'hide', reason: 'test', moderator: A('M') } as never).execute()
    try {
      const other = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: CONFIG })
      try {
        expect((await get(`${V}/assets/list?protocol_id=200`, {}, other)).body.results).toEqual([])
        expect((await get(`${V}/assets/price?asset_ids=${CURVE}`, {}, other)).body[0]).toMatchObject({ price: 0, confidence: 0 })
      } finally {
        await other.close()
      }
    } finally {
      await db.deleteFrom('moderation').where('target_id', '=', CURVE.toString()).execute()
    }
  })
})

describe('the same answer for everyone', () => {
  it('never reads the session cookie, never sets one, and is open to every site', async () => {
    const url = `${V}/assets/list?asset_ids=${OCAT}`
    const anon = await get(url)
    const signedIn = await get(url, { cookie })
    expect(signedIn.status).toBe(200)
    expect(signedIn.text).toBe(anon.text)
    expect(signedIn.headers['set-cookie']).toBeUndefined()
    expect(signedIn.headers['cache-control']).toMatch(/^public/)
    expect(String(signedIn.headers.vary ?? '')).not.toMatch(/cookie/i)
    const cors = await get(url, { origin: 'https://some-bot.example' })
    expect(cors.headers['access-control-allow-origin']).toBe('*')
    expect(cors.headers['access-control-allow-credentials']).toBeUndefined()
  })

  it(`limits a client to ${VESTIGE_RATE_PER_MINUTE} requests a minute over all these routes together`, async () => {
    const other = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: CONFIG })
    try {
      const paths = [`${V}/ping`, `${V}/networks`, `${V}/assets/price?asset_ids=${OCAT}`]
      for (let i = 0; i < VESTIGE_RATE_PER_MINUTE; i++) {
        const r = await get(paths[i % 3]!, {}, other, '10.200.0.1')
        expect(r.status, `request ${i}`).toBe(200)
        // the headers say this API's own limit, not the wider one of the rest of the API
        if (i === 0) expect([r.headers['x-ratelimit-limit'], r.headers['x-ratelimit-remaining']]).toEqual([String(VESTIGE_RATE_PER_MINUTE), String(VESTIGE_RATE_PER_MINUTE - 1)])
      }
      const over = await get(`${V}/assets?asset_ids=${OCAT}`, {}, other, '10.200.0.1')
      expect(over.status).toBe(429)
      expect(over.headers['x-ratelimit-remaining']).toBe('0')
      expect(over.body.error).toBe('rate_limited')
      expect(Number(over.headers['retry-after'])).toBeGreaterThan(0)
      // another client is not held back, nor the rest of the API
      expect((await get(`${V}/ping`, {}, other, '10.200.0.2')).status).toBe(200)
      expect((await get('/v1/market/algo-usd', {}, other, '10.200.0.1')).status).toBe(200)
    } finally {
      await other.close()
    }
  })

  it(`limits candles and search to ${VESTIGE_HEAVY_RATE_PER_MINUTE} a minute per client`, async () => {
    const other = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: CONFIG })
    try {
      for (let i = 0; i < VESTIGE_HEAVY_RATE_PER_MINUTE; i++) {
        const r = await get(`${V}/assets/search?query=k${i}`, {}, other, '10.201.0.1')
        expect(r.status, `request ${i}`).toBe(200)
        // the tighter counter is the one shown
        if (i === 0) expect(r.headers['x-ratelimit-limit']).toBe(String(VESTIGE_HEAVY_RATE_PER_MINUTE))
      }
      expect((await get(`${V}/assets/${OCAT}/candles?interval=3600&start=1`, {}, other, '10.201.0.1')).status).toBe(429)
      // the cheap routes still answer
      expect((await get(`${V}/assets/price?asset_ids=${OCAT}`, {}, other, '10.201.0.1')).status).toBe(200)
    } finally {
      await other.close()
    }
  })
})

describe('GET /v1/supply/:assetId', () => {
  it('splits a graduated launch: BurnVault, active locks, circulating; base units and whole tokens', async () => {
    const r = await get(`/v1/supply/${KOI}`)
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toContain('s-maxage=60')
    expect(r.body).toMatchObject({ assetId: '502', decimals: 6, total: '1000000000000000', burned: '50000000000000', locked: '100000000000000', reserve: '0', unsold: '0', circulating: '850000000000000', lockedTrusted: true, qwoop: { factoryAppId: '7', launchId: '3', status: 'graduated' } })
    expect(r.body.whole).toEqual({ total: '1000000000', burned: '50000000', locked: '100000000', reserve: '0', unsold: '0', circulating: '850000000' })
    expect(typeof r.body.method.circulating).toBe('string')
  })

  it('gives one number as text/plain for listing sites', async () => {
    const c = await get(`/v1/supply/${KOI}?q=circulating`)
    expect(c.headers['content-type']).toMatch(/^text\/plain/)
    expect(c.text).toBe('850000000')
    expect((await get(`/v1/supply/${KOI}?q=total`)).text).toBe('1000000000')
    expect((await get(`/v1/supply/${OCAT}?q=circulating`)).text).toBe('600000000')
    expect((await get(`/v1/supply/${KOI}?q=price`)).status).toBe(400)
  })

  it('a launch on its curve: unsold tokens and the locked creator buy are out of circulation', async () => {
    const r = await get(`/v1/supply/${CURVE}`)
    expect(r.body).toMatchObject({ total: '1000000000000000', burned: '0', locked: '20000000000000', unsold: '600000000000000', circulating: '380000000000000' })
  })

  it('an outside token: reserve out, burns not tracked, a clawback voids its locks, a plain one counts them', async () => {
    expect((await get(`/v1/supply/${OCAT}`)).body).toMatchObject({ burned: null, reserve: '40000000000000000', locked: '0', lockedTrusted: false, circulating: '60000000000000000' })
    expect((await get(`/v1/supply/${PLAIN}`)).body).toMatchObject({ burned: null, reserve: '0', locked: '250000000000', circulating: '750000000000' })
    expect((await get(`/v1/supply/${OCAT}?q=burned`)).status).toBe(503)
  })

  it('says when it does not know: an unknown token, an unread reserve, a bad id', async () => {
    expect((await get('/v1/supply/999')).status).toBe(404)
    expect((await get('/v1/supply/0')).status).toBe(400)
    expect((await get('/v1/supply/abc')).status).toBe(400)
    await db.updateTable('market_assets').set({ reserve_balance: null }).where('asset_id', '=', OCAT).execute()
    expect((await get(`/v1/supply/${OCAT}`)).body.circulating).toBeNull()
    expect((await get(`/v1/supply/${OCAT}?q=circulating`)).status).toBe(503)
    expect((await get(`${V}/assets/list?asset_ids=${OCAT}`)).body.results[0]).toMatchObject({ circulating_supply: null, market_cap: null })
    await db.updateTable('market_assets').set({ reserve_balance: (4n * 10n ** 16n).toString() }).where('asset_id', '=', OCAT).execute()
  })
})

describe('the Terminal watchlist', () => {
  const put = (ids: (string | bigint)[], headers: Record<string, string> = { cookie, origin: 'http://localhost:3000' }) =>
    app.inject({ method: 'PUT', url: '/v1/me/market-watchlist', headers, payload: { assetIds: ids.map(String) }, remoteAddress: '10.7.0.1' })
  const list = async () => (await get('/v1/me/market-watchlist', { cookie })).body

  it('needs a session, and a write from our own site', async () => {
    expect((await get('/v1/me/market-watchlist')).status).toBe(401)
    expect((await put([OCAT], { origin: 'http://localhost:3000' })).statusCode).toBe(401)
    expect((await put([OCAT], { cookie })).statusCode).toBe(403)
    expect((await put([OCAT], { cookie, origin: 'https://evil.example' })).statusCode).toBe(403)
  })

  it('adds the tokens we know (a Terminal pool or a Qwoop launch), says which it did not, and lists them', async () => {
    await db.insertInto('accounts').values({ address: ME }).onConflict((oc) => oc.column('address').doNothing()).execute()
    const r = await put([OCAT, KOI, CURVE, 999n, OCAT])
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ added: ['501', '502', '600'], already: [], unknown: ['999'], full: [], total: 3, max: 200 })
    expect((await put([OCAT, PLAIN])).json()).toMatchObject({ added: ['504'], already: ['501'], total: 4 })
    const l = await list()
    expect([...l.assetIds].sort()).toEqual(['501', '502', '504', '600'])
    const del = await app.inject({ method: 'DELETE', url: `/v1/me/market-watchlist/${PLAIN}`, headers: { cookie, origin: 'http://localhost:3000' }, remoteAddress: '10.7.0.1' })
    expect(del.statusCode).toBe(200)
    expect((await list()).assetIds).not.toContain('504')
    expect((await put(['0'])).statusCode).toBe(400)
    expect((await put(Array.from({ length: 101 }, (_, i) => String(i + 1)))).statusCode).toBe(400)
  })

  it('stops at 200 tokens a wallet', async () => {
    const have = (await list()).assetIds.length
    // 200 - have pools more
    const extra = Array.from({ length: 200 - have + 2 }, (_, i) => 10_000n + BigInt(i))
    await db.insertInto('market_pools').values(extra.map((a, i) => ({ pool: b32(i), asset_id: a, app_id: 9n, first_round: 1n, first_trade_at: new Date(), last_round: 1n, last_offset: 0, last_event: 0, last_trade_at: new Date() }))).execute()
    const r1 = await put(extra.slice(0, 100))
    const r2 = await put(extra.slice(100))
    expect(r1.json().added).toHaveLength(100)
    expect(r2.json().added).toHaveLength(200 - have - 100)
    expect(r2.json().full).toHaveLength(2)
    expect((await list()).assetIds).toHaveLength(200)
    const r3 = await put([extra[extra.length - 1]!])
    expect(r3.statusCode).toBe(409)
    expect(r3.json().error).toBe('watchlist_full')
  })

  it('reads the watched tokens from the public list by id, any pool size', async () => {
    const r = await get(`/v1/market/tokens?ids=${OCAT},${KOI},${PLAIN},999&sort=liquidity`)
    expect(r.status).toBe(200)
    expect(r.body.tokens.map((t: Json) => t.unitName)).toEqual(['KOI', 'PLN', 'OCAT'])
    expect((await get('/v1/market/tokens?ids=1,a')).status).toBe(400)
    expect((await get('/v1/market/tokens?limit=150')).status).toBe(400)
  })
})
