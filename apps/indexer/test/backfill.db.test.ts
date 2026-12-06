import { type MarketTrade, type QwoopDb, createDb, createPool, loadMigrations, migrateUp, recordMarketTrade } from '@qwoop/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BACKFILL_STATE, CandleBuilder, backfillCandles, cmpDec, keptAt, liveStartRound, listedAssets, writeBackfill } from '../src/backfill.js'

/**
 * The Terminal's history backfill: the candle math alone, then a write under live rows against a
 * throwaway Postgres (the live writer's own rows, then the older ones merged under them).
 */
const POOL1 = 'UDFWT5DW3X5RZQYXKQEMZ6MRWAEYHWYP7YUAPZKPW6WJK3JH3OZPL7PO2Y'
const POOL9 = 'EEQYWGGBHRDAMTEVDPVOSDVX3HJQIG6K6IVNR3RXHYOHV64ZWAEISS4CTI'
const TRADER = '5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA'
/** A transaction id of the right shape: 52 base32 characters. */
const txid = (i: number) => `TX${[...i.toString(32)].map((d) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(d, 32)]).join('')}`.padEnd(52, 'Q')
const T0 = Date.UTC(2026, 11, 6, 8, 0, 0) / 1000 // 08:00 UTC
let n = 0
const trade = (o: Partial<MarketTrade> & { round: bigint; at: number; price: string }): MarketTrade => ({
  txid: txid(n++),
  event_index: 0,
  pool: POOL1,
  app_id: 1002541853n,
  asset_id: 7n,
  intra_round_offset: 0,
  trader: TRADER,
  side: 'buy',
  algo_micro: 1_000_000n,
  tokens: 10n,
  price_after: o.price,
  reserve_asset: null,
  reserve_algo: null,
  via: 'extern',
  signer: null,
  block_time: new Date(o.at * 1000),
  ...o,
})
const all = () => true

describe('decimal comparison', () => {
  it('orders decimal strings by value', () => {
    expect(cmpDec('1', '1.0')).toBe(0)
    expect(cmpDec('0.0001', '0.001')).toBe(-1)
    expect(cmpDec('10', '9.99')).toBe(1)
    expect(cmpDec('0.5', '0.49999')).toBe(1)
    expect(cmpDec('012', '12')).toBe(0)
  })
})

describe('the candle builder', () => {
  it('opens each candle at the previous price and tracks high, low, close and volume', () => {
    const cs = backfillCandles(
      [
        trade({ round: 3n, at: T0 + 70, price: '1.5', side: 'sell' }),
        trade({ round: 1n, at: T0 + 10, price: '1' }),
        trade({ round: 2n, at: T0 + 20, price: '2' }),
      ],
      new Set([7n]),
      all,
    )
    const m = cs.filter((c) => c.span === '1m').sort((a, b) => a.start_at.getTime() - b.start_at.getTime())
    expect(m).toHaveLength(2)
    expect(m[0]).toMatchObject({ open: '1', high: '2', low: '1', close: '2', volume_micro: 2_000_000n, buys: 2, sells: 0, last_round: 2n })
    // the second minute opens where the first closed
    expect(m[1]).toMatchObject({ open: '2', high: '2', low: '1.5', close: '1.5', buys: 0, sells: 1, last_round: 3n })
    const h = cs.find((c) => c.span === '1h')!
    expect(h).toMatchObject({ open: '1', high: '2', low: '1', close: '1.5', volume_micro: 3_000_000n })
  })

  it('skips unlisted tokens, candles past the retention, and a trade seen twice in a chunk', () => {
    const t = trade({ round: 5n, at: T0, price: '3' })
    const b = new CandleBuilder(new Set([7n]), keptAt(new Date((T0 + 3 * 86_400) * 1000)))
    b.add([t, t, trade({ round: 6n, at: T0 + 1, price: '4', asset_id: 9n, pool: POOL9 })])
    expect(b.trades).toBe(1)
    // three days later the 1m candles (2 days) are gone, the 5m ones (7 days) are kept
    expect(b.candles().map((c) => c.span).sort()).toEqual(['15m', '1d', '1h', '4h', '5m'])
    expect(b.firsts().get(POOL1)).toEqual({ round: 5n, at: new Date(T0 * 1000) })
  })

  it('carries the price across chunks', () => {
    const b = new CandleBuilder(new Set([7n]), all)
    b.add([trade({ round: 1n, at: T0, price: '1' })])
    b.add([trade({ round: 2n, at: T0 + 3600, price: '5' })])
    const h = b.candles().filter((c) => c.span === '1h').sort((a, x) => a.start_at.getTime() - x.start_at.getTime())
    expect(h[1]).toMatchObject({ open: '1', high: '5', low: '1', close: '5' })
  })
})

const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-backfill-test' })
let db: QwoopDb

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
})
afterAll(async () => {
  await pool.end()
})

describe('the write under the live rows', () => {
  it('merges into the bucket the live indexer opened, keeps its close, and refuses a second run', async () => {
    // live: the indexer started at round 100, 08:40, at price 2.2 then 2.4
    await recordMarketTrade(db, trade({ round: 100n, at: T0 + 2400, price: '2.2' }))
    await recordMarketTrade(db, trade({ round: 101n, at: T0 + 2410, price: '2.4', side: 'sell' }))
    expect(await liveStartRound(db)).toBe(100n)
    expect(await listedAssets(db)).toEqual(new Set([7n]))

    // history: 07:50 and 08:10, before the live start
    const b = new CandleBuilder(await listedAssets(db), all)
    b.add([trade({ round: 10n, at: T0 - 600, price: '1' }), trade({ round: 20n, at: T0 + 600, price: '3' })])
    await expect(writeBackfill(db, b.candles(), b.firsts(), { from: 1n, to: 100n, liveStart: 100n })).rejects.toThrow(/before the live start/)
    const w = await writeBackfill(db, b.candles(), b.firsts(), { from: 1n, to: 99n, liveStart: 100n })
    expect(w.pools).toBe(1)

    const h = await db.selectFrom('market_candles').selectAll().where('span', '=', '1h').orderBy('start_at').execute()
    expect(h.map((r) => r.start_at.toISOString())).toEqual(['2026-12-06T07:00:00.000Z', '2026-12-06T08:00:00.000Z'])
    // 08:00: the older open (the 07:50 close), the history's high, the live close and last trade, both volumes
    expect(h[1]).toMatchObject({ open: '1', high: '3', low: '1', close: '2.4', buys: 2, sells: 1, last_round: 101n })
    expect(BigInt(h[1]!.volume_micro)).toBe(3_000_000n)
    const p = await db.selectFrom('market_pools').select(['first_round', 'first_trade_at', 'trades']).executeTakeFirstOrThrow()
    expect(BigInt(p.first_round)).toBe(10n)
    expect(p.first_trade_at.toISOString()).toBe('2026-12-06T07:50:00.000Z')
    // the live trade list is untouched
    expect((await db.selectFrom('market_trades').select('txid').execute()).length).toBe(2)

    await expect(writeBackfill(db, b.candles(), b.firsts(), { from: 1n, to: 99n, liveStart: 100n })).rejects.toThrow(/already ran/)
    const s = await db.selectFrom('indexer_state').select('last_round').where('name', '=', BACKFILL_STATE).executeTakeFirstOrThrow()
    expect(BigInt(s.last_round)).toBe(99n)
  })
})
