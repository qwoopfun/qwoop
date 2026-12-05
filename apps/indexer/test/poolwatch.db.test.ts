import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ALARM_POOLS, ALERT_DROP_BPS, FAILED_BACKOFF_MS, PoolWatch, SHARE_SCALE, WATCH_MIN_ALGO, dropBps, isqrt, judge, poolStateOf, recentAlerts, shareValue } from '../src/poolwatch.js'

/**
 * The reserve watch: the math alone, then passes against a throwaway Postgres with algod replaced by
 * a fake whose pool states the test moves: swaps, liquidity in and out, a drain, an emptied pool.
 */
describe('the share value', () => {
  it('takes exact integer square roots, also past 2^53', () => {
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 10n ** 30n, 10n ** 30n - 1n, 2n ** 127n]) {
      const r = isqrt(n)
      expect(r * r <= n && (r + 1n) * (r + 1n) > n).toBe(true)
    }
    expect(() => isqrt(-1n)).toThrow()
  })

  it('rises with a swap, holds with liquidity in or out, falls with a drain', () => {
    const base = shareValue(1_000_000_000n, 4_000_000_000n, 2_000_000_000n)
    expect(base).toBe(SHARE_SCALE) // sqrt(4e18) = 2e9 = issued
    // a swap: 10 ALGO in, the 0.3% fee stays, k grows
    const inA = 10_000_000n
    const out = (4_000_000_000n * ((inA * 997n) / 1000n)) / (1_000_000_000n + (inA * 997n) / 1000n)
    expect(shareValue(1_000_000_000n + inA, 4_000_000_000n - out, 2_000_000_000n) > base).toBe(true)
    // liquidity: half the pool out, half the pool tokens burned
    expect(shareValue(500_000_000n, 2_000_000_000n, 1_000_000_000n)).toBe(base)
    // a drain: half the ALGO gone, no pool token burned
    expect(dropBps(base, shareValue(500_000_000n, 4_000_000_000n, 2_000_000_000n))).toBe(2928)
    expect(shareValue(1n, 1n, 0n)).toBe(0n)
  })

  it('judges a look against the peak', () => {
    const s = (a: bigint, t: bigint, i: bigint) => ({ reserveAlgo: a, reserveAsset: t, issued: i })
    const first = judge(null, s(100n, 100n, 100n))
    expect(first).toEqual({ share: SHARE_SCALE, peak: SHARE_SCALE, alert: null })
    // under the threshold: no alert, the peak stays
    expect(judge(SHARE_SCALE, s(99n, 99n, 100n)).alert).toBeNull()
    expect(judge(SHARE_SCALE, s(99n, 99n, 100n)).peak).toBe(SHARE_SCALE)
    const drained = judge(SHARE_SCALE, s(50n, 50n, 100n))
    expect(drained.alert).toEqual({ dropBps: 5000, from: SHARE_SCALE, to: SHARE_SCALE / 2n })
    expect(drained.peak).toBe(SHARE_SCALE / 2n)
    // an emptied pool starts again from zero, without an alert
    expect(judge(SHARE_SCALE, s(0n, 0n, 0n))).toEqual({ share: 0n, peak: 0n, alert: null })
    expect(ALERT_DROP_BPS).toBe(200)
  })

  it('reads a pool state from algod and from the indexer form', () => {
    const enc = (k: string) => new TextEncoder().encode(k)
    expect(poolStateOf([{ key: enc('asset_1_reserves'), value: { uint: 5n } }, { key: enc('asset_2_reserves'), value: { uint: 7n } }, { key: enc('issued_pool_tokens'), value: { uint: 9n } }])).toEqual({ reserveAsset: 5n, reserveAlgo: 7n, issued: 9n })
    const b64 = (k: string) => Buffer.from(k).toString('base64')
    expect(poolStateOf([{ key: b64('asset_1_reserves'), value: { uint: 1 } }, { key: b64('asset_2_reserves'), value: { uint: 2 } }, { key: b64('issued_pool_tokens'), value: { uint: 3 } }])).toEqual({ reserveAsset: 1n, reserveAlgo: 2n, issued: 3n })
    expect(poolStateOf([{ key: enc('asset_1_reserves'), value: { uint: 5n } }])).toBeNull()
    expect(poolStateOf(undefined)).toBeNull()
  })
})

const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-poolwatch-test' })
let db: QwoopDb

const TINYMAN = 1002541853n
const ADDR = (n: number) => `${'A'.repeat(57)}${'ABCDEFGHIJKLMNOP'[n]}`.slice(0, 58)
// the pools' states as the fake algod gives them: [ALGO, token, issued]; null = not opted in
const states = new Map<string, [bigint, bigint, bigint] | null>()
let reads = 0
const readLog: string[] = []
const fakeAlgod = {
  accountApplicationInformation: (addr: string) => ({
    do: async () => {
      reads++
      readLog.push(addr)
      const s = states.get(addr)
      if (!s) throw new Error('account not opted in')
      const kv = (k: string, v: bigint) => ({ key: new TextEncoder().encode(k), value: { type: 2, uint: v } })
      return { appLocalState: { keyValue: [kv('asset_2_reserves', s[0]), kv('asset_1_reserves', s[1]), kv('issued_pool_tokens', s[2])] } }
    },
  }),
} as unknown as algosdk.Algodv2

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  const at = new Date(Date.now() - 600_000)
  const row = (n: number, asset: bigint, algo: bigint) => ({
    pool: ADDR(n), asset_id: asset, app_id: TINYMAN, reserve_asset: '1', reserve_algo: algo, price: '1',
    first_round: 1n, first_trade_at: at, last_round: 1n, last_offset: 0, last_event: 0, last_trade_at: at,
  })
  await db.insertInto('market_pools').values([
    row(0, 10n, WATCH_MIN_ALGO * 5n),
    row(1, 11n, WATCH_MIN_ALGO * 2n),
    row(2, 12n, WATCH_MIN_ALGO),
    // too small to watch
    row(3, 13n, WATCH_MIN_ALGO - 1n),
  ]).execute()
  for (let i = 0; i < 3; i++) states.set(ADDR(i), [1_000_000_000n, 4_000_000_000n, 2_000_000_000n])
  states.set(ADDR(3), [1n, 1n, 1n])
})

afterAll(async () => {
  await pool.end()
})

describe('the reserve watch', () => {
  it('looks at the watched pools only, then starts again with the oldest look', async () => {
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 2 })
    expect(await w.pass()).toEqual([])
    expect(await w.pass()).toEqual([])
    const rows = await db.selectFrom('market_pool_watch').select(['pool', 'share_value', 'peak_value', 'alert_at']).orderBy('pool').execute()
    expect(rows.map((r) => r.pool)).toEqual([ADDR(0), ADDR(1), ADDR(2)])
    expect(rows.every((r) => r.share_value === SHARE_SCALE.toString() && r.peak_value === r.share_value && r.alert_at === null)).toBe(true)
    // the second pass: the pool never looked at, then the oldest look
    expect(reads).toBe(4)
  })

  it('stays quiet through swaps and liquidity, alerts on a drain, and the peak starts again', async () => {
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 3 })
    states.set(ADDR(0), [1_010_000_000n, 3_960_000_000n, 2_000_000_000n]) // a swap
    states.set(ADDR(1), [500_000_000n, 2_000_000_000n, 1_000_000_000n]) // half the liquidity out
    states.set(ADDR(2), [400_000_000n, 4_000_000_000n, 2_000_000_000n]) // 60% of the ALGO gone
    const alerts = await w.pass()
    expect(alerts).toEqual([{ pool: ADDR(2), assetId: 12n, dropBps: 3675 }])
    const drained = await db.selectFrom('market_pool_watch').selectAll().where('pool', '=', ADDR(2)).executeTakeFirstOrThrow()
    expect(drained.alert_drop_bps).toBe(3675)
    expect(drained.alert_from).toBe(SHARE_SCALE.toString())
    expect(drained.peak_value).toBe(drained.share_value)
    // the same state again: no second alert
    expect(await w.pass()).toEqual([])
    expect(await recentAlerts(db)).toBe(1)
  })

  it('counts a Tinyman-wide alarm when several pools fall in the same hour', async () => {
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 3 })
    states.set(ADDR(0), [100_000_000n, 3_960_000_000n, 2_000_000_000n])
    states.set(ADDR(1), [50_000_000n, 2_000_000_000n, 1_000_000_000n])
    expect((await w.pass()).map((a) => a.pool).sort()).toEqual([ADDR(0), ADDR(1)])
    expect(await recentAlerts(db)).toBe(ALARM_POOLS)
    expect(await recentAlerts(db, new Date(Date.now() + 3_700_000))).toBe(0)
  })

  it('keeps going when a pool cannot be read', async () => {
    states.set(ADDR(1), null)
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 3 })
    await expect(w.pass()).resolves.toEqual([])
  })

  const poolRow = (n: number, asset: bigint, algo: bigint, at = new Date(Date.now() - 600_000)) => ({
    pool: ADDR(n), asset_id: asset, app_id: TINYMAN, reserve_asset: '1', reserve_algo: algo, price: '1',
    first_round: 1n, first_trade_at: at, last_round: 1n, last_offset: 0, last_event: 0, last_trade_at: at,
  })

  it('still looks at a pool a swap drained below the watch threshold, and alerts', async () => {
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 10 })
    await db.insertInto('market_pools').values(poolRow(4, 14n, WATCH_MIN_ALGO * 10n)).execute()
    states.set(ADDR(4), [10_000_000_000n, 40_000_000_000n, 20_000_000_000n])
    await w.pass()
    // the exploit swap: the market sync writes the drained reserve before the watch looks again
    states.set(ADDR(4), [10_000_000n, 40_000_000_000n, 20_000_000_000n])
    await db.updateTable('market_pools').set({ reserve_algo: 10_000_000n }).where('pool', '=', ADDR(4)).execute()
    expect((await w.pass()).map((a) => a.pool)).toContain(ADDR(4))
    // its last look found it small: from now on it is no longer watched
    readLog.length = 0
    await w.pass()
    expect(readLog).not.toContain(ADDR(4))
  })

  it('a pool that cannot be read does not hold the queue', async () => {
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 1 })
    await db.insertInto('market_pools').values(poolRow(5, 15n, WATCH_MIN_ALGO * 3n)).execute()
    states.set(ADDR(5), null)
    readLog.length = 0
    await w.pass()
    await w.pass()
    expect(readLog[0]).toBe(ADDR(5))
    expect(readLog[1]).not.toBe(ADDR(5))
    expect(FAILED_BACKOFF_MS).toBe(600_000)
  })

  it('looks at a quiet pool even when the others trade every pass', async () => {
    states.set(ADDR(1), [500_000_000n, 2_000_000_000n, 1_000_000_000n])
    states.set(ADDR(5), [10_000_000_000n, 1n, 1n])
    const w = new PoolWatch({ db, algod: fakeAlgod, tinyman: TINYMAN, perPass: 2 })
    await w.pass()
    await w.pass()
    await w.pass()
    // every pool but ADDR(2) traded since its last look; ADDR(2) has the oldest look
    await db.updateTable('market_pools').set({ last_trade_at: new Date(Date.now() + 60_000) }).where('pool', '!=', ADDR(2)).execute()
    await db.updateTable('market_pool_watch').set({ checked_at: new Date(Date.now() - 86_400_000) }).where('pool', '=', ADDR(2)).execute()
    readLog.length = 0
    await w.pass()
    expect(readLog).toContain(ADDR(2))
  })
})
