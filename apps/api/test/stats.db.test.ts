import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { type ChainFacts, type Run, STATS_QUERIES_AT_ONCE, atMost, bucketLists, buildStats, firstActivity, lastSigned, networkUse } from '../src/stats.js'
import { resolvePeriod } from '../src/stats-period.js'
import { userActivity } from '../src/kpi.js'

/**
 * /v1/stats and /v1/stats/bucket against a throwaway Postgres, the chain tables seeded by hand:
 * every total is checked against the seeded rows. A custom week (2-8 November 2026) keeps the
 * numbers fixed whatever the clock says; the week before is the comparison.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const F1 = 1n
const F2 = 5n // a second factory: the numbers cover every factory
const A = (c: string) => c.repeat(58)
const CREATOR = A('C')
const ALICE = A('A') // deposits in a Window
const BOB = A('B') // buys and sells on the curve
const CARL = A('K') // trades on the pool
const FAY = A('F') // the week before
const DAN = A('D') // swaps through the Terminal with a Falcon-1024 account
const TREASURY = A('Y')
const T = (s: string) => new Date(`2026-11-${s}Z`)

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-stats-test' })
let db: QwoopDb
let app: FastifyInstance

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
async function get(url: string) {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.json() as Json, headers: r.headers }
}

async function seed(): Promise<void> {
  const launch = { creator: CREATOR, url: '', creator_deposit: 0n }
  await db.insertInto('launches').values([
    { ...launch, factory_app_id: F1, launch_id: 1n, asset_id: 1_001n, name: 'Slow Neon Frog', unit_name: 'FROG', launch_round: 100n, launch_txid: 'L1', launched_at: T('03T09:00:00'), status: 'graduated' },
    { ...launch, factory_app_id: F2, launch_id: 1n, asset_id: 2_002n, name: 'Lucky Amber Koi', unit_name: 'KOI', launch_round: 200n, launch_txid: 'L2', launched_at: T('05T12:00:00'), status: 'curve' },
    { ...launch, factory_app_id: F1, launch_id: 2n, asset_id: 3_003n, name: 'Quiet Blue Owl', unit_name: 'OWL', launch_round: 50n, launch_txid: 'L3', launched_at: new Date('2026-10-28T10:00:00Z'), status: 'curve' },
  ]).execute()
  const trade = { intra_round_offset: 0, price_after: '0.00002', via: 'qwoop' as const, tokens: 1n }
  await db.insertInto('trades').values([
    // the Window's settlement: one buy, no trader
    { ...trade, factory_app_id: F1, launch_id: 1n, txid: 'S1', event_index: 0, round: 110n, trader: null, side: 'buy', algo_micro: 9_000_000n, fee_creator: 90_000n, phase: 'window', block_time: T('03T21:00:00') },
    { ...trade, factory_app_id: F1, launch_id: 1n, txid: 'T1', event_index: 0, round: 120n, trader: BOB, side: 'buy', algo_micro: 20_000_000n, fee_creator: 200_000n, fee_platform: 100_000n, phase: 'curve', block_time: T('04T10:00:00') },
    { ...trade, factory_app_id: F1, launch_id: 1n, txid: 'T2', event_index: 0, round: 130n, trader: BOB, side: 'sell', algo_micro: 9_000_000n, fee_creator: 90_000n, fee_platform: 45_000n, phase: 'curve', block_time: T('04T18:00:00') },
    { ...trade, factory_app_id: F1, launch_id: 1n, txid: 'T3', event_index: 0, round: 140n, trader: CARL, side: 'buy', algo_micro: 3_000_000n, phase: 'pool', via: 'extern', signer: 'pqsig', block_time: T('07T08:00:00') },
    { ...trade, factory_app_id: F2, launch_id: 1n, txid: 'T4', event_index: 0, round: 210n, trader: BOB, side: 'buy', algo_micro: 1_000_000n, fee_creator: 10_000n, fee_platform: 5_000n, phase: 'curve', real_algo_after: 24_000_000_000n, block_time: T('08T23:59:59') },
    // the week before
    { ...trade, factory_app_id: F1, launch_id: 2n, txid: 'T0', event_index: 0, round: 60n, trader: FAY, side: 'buy', algo_micro: 5_000_000n, fee_creator: 50_000n, fee_platform: 25_000n, phase: 'curve', block_time: new Date('2026-10-29T10:00:00Z') },
    // the week after: in no range
    { ...trade, factory_app_id: F2, launch_id: 1n, txid: 'T9', event_index: 0, round: 300n, trader: FAY, side: 'buy', algo_micro: 77_000_000n, phase: 'curve', block_time: T('09T00:00:00') },
  ]).execute()
  await db.insertInto('window_deposits').values([
    { txid: 'WD1', event_index: 0, factory_app_id: F1, launch_id: 1n, depositor: ALICE, amount: 10_000_000n, wallet_total: 10_000_000n, window_total: 10_000_000n, round: 101n, signer: 'pqsig', block_time: T('03T10:00:00') },
    { txid: 'WD2', event_index: 0, factory_app_id: F1, launch_id: 1n, depositor: BOB, amount: 2_000_000n, wallet_total: 2_000_000n, window_total: 12_000_000n, round: 102n, signer: 'sig', block_time: T('03T11:00:00') },
  ]).execute()
  // the Terminal's swaps (any token): only those built by Qwoop (note qwoop/) count in the post-quantum split
  const swap = { event_index: 0, pool: A('P'), asset_id: 4_004n, intra_round_offset: 0, side: 'buy' as const, tokens: '1', price_after: '1' }
  await db.insertInto('market_trades').values([
    { ...swap, txid: 'M1', round: 170n, trader: DAN, algo_micro: 4_000_000n, via: 'qwoop', signer: 'pqsig', block_time: T('05T10:00:00') },
    { ...swap, txid: 'M2', round: 171n, trader: BOB, algo_micro: 6_000_000n, via: 'qwoop', signer: 'sig', block_time: T('05T11:00:00') },
    { ...swap, txid: 'M3', round: 172n, trader: DAN, algo_micro: 50_000_000n, via: 'extern', signer: 'pqsig', block_time: T('05T12:00:00') },
    { ...swap, txid: 'M4/inner/2', round: 173n, trader: A('R'), algo_micro: 70_000_000n, via: 'qwoop', signer: null, block_time: T('06T12:00:00') },
    // the treasury's swaps: its latest says how it signs
    { ...swap, txid: 'M5', round: 174n, trader: TREASURY, algo_micro: 1_000_000n, via: 'extern', signer: 'sig', block_time: T('01T12:00:00') },
    { ...swap, txid: 'M6/inner/1', round: 175n, trader: TREASURY, algo_micro: 1_000_000n, via: 'extern', signer: 'pqsig', block_time: T('07T12:00:00') },
  ]).execute()
  await db.insertInto('graduations').values({ factory_app_id: F1, launch_id: 1n, txid: 'G1', event_index: 0, caller: CARL, pool_address: A('P'), lp_asset_id: 9n, lp_locked: 1n, pool_algo: 1n, pool_tokens: 1n, locked_tokens: 1n, reward: 0n, round: 135n, block_time: T('06T12:00:00') }).execute()
  await db.insertInto('harvests').values({ txid: 'H1', event_index: 0, factory_app_id: F1, launch_id: 1n, caller: CARL, lp_removed: 1n, algo: 3_000n, creator: 1_000n, platform: 500n, burned: 1n, round: 150n, block_time: T('07T12:00:00') }).execute()
  await db.insertInto('platform_sweeps').values([
    { txid: 'P1', event_index: 0, factory_app_id: F1, platform: A('Q'), amount: 2_000_000n, round: 151n, block_time: T('07T13:00:00') },
    { txid: 'P0', event_index: 0, factory_app_id: F1, platform: A('Q'), amount: 7n, round: 61n, block_time: new Date('2026-10-30T13:00:00Z') },
  ]).execute()
  await db.insertInto('pokes').values({ txid: 'K1', event_index: 0, caller: CARL, treasury_cut: 100_000n, spent: 1_000_000n, on_curve: false, burned: 1_234_000n, reward: 0n, round: 160n, block_time: T('08T10:00:00') }).execute()
  // the fee sponsor's ledger: per wallet and UTC day, beside the day's totals (ALL, IP:, NT:) that must not be added again
  await db.insertInto('sponsor_ledger').values([
    { address: BOB, day: '2026-11-04', txns: 2, fee_micro: 6_000n },
    { address: BOB, day: '2026-11-05', txns: 1, fee_micro: 3_000n },
    { address: DAN, day: '2026-11-05', txns: 1, fee_micro: 4_000n },
    { address: TREASURY, day: '2026-11-05', txns: 5, fee_micro: 15_000n },
    { address: 'ALL', day: '2026-11-05', txns: 7, fee_micro: 22_000n },
    { address: `IP:${'a'.repeat(64)}`, day: '2026-11-05', txns: 7, fee_micro: 22_000n },
    { address: `NT:${BOB}`, day: '2026-11-05', txns: 1, fee_micro: 3_000n },
    { address: 'NT:ALL', day: '2026-11-05', txns: 1, fee_micro: 3_000n },
  ]).execute()
  await db.insertInto('reward_claims').values({ txid: 'C1', event_index: 0, rewards_app_id: 7n, account: ALICE, amount: 300_000n, total: 300_000n, round: 161n, block_time: T('08T11:00:00') }).execute()
  const epoch = { rewards_app_id: 7n, budget: 1n, to_buyback: 0n, total: 1n, list_json: '[]' }
  await db.insertInto('reward_epochs').values([
    { ...epoch, week_start: T('02'), window_start: new Date('2026-10-26T00:00:00Z'), week_end: T('02T00:00:01'), state: 'posted', allocated: 400_000n },
    { ...epoch, week_start: T('03'), window_start: T('02'), week_end: T('05'), state: 'cancelled', allocated: 999n },
    { ...epoch, week_start: new Date('2026-10-26T00:00:00Z'), window_start: new Date('2026-10-19T00:00:00Z'), week_end: new Date('2026-10-27T00:00:00Z'), state: 'live', allocated: 250_000n },
  ]).execute()
}

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await seed()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [F1, F2], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/stats', () => {
  it('adds up a custom week across factories, and the week before as the comparison', async () => {
    const r = await get('/v1/stats?from=2026-11-02&to=2026-11-08')
    expect(r.status).toBe(200)
    expect(r.headers['cache-control']).toContain('s-maxage=60')
    const { period, compare, totals } = r.body
    expect(period).toMatchObject({ kind: 'custom', from: '2026-11-02T00:00:00.000Z', to: '2026-11-09T00:00:00.000Z', until: '2026-11-09T00:00:00.000Z', label: 'Nov 2 – Nov 8, 2026', unit: 'day' })
    expect(compare).toMatchObject({ kind: 'previous', from: '2026-10-26T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z', label: 'Oct 26 – Nov 1, 2026' })
    expect(totals.current).toEqual({
      launches: 2,
      graduations: 1,
      graduatedOfLaunchedBps: 5_000,
      // FROG graduated (100%); KOI's curve held 24,000 of 40,000 ALGO after its buy (60%)
      bonded: 1,
      bondedOfLaunchedBps: 5_000,
      peakProgressAvgBps: 8_000,
      reachedHalf: 2,
      trades: 5,
      traders: 3, // Bob, Carl, and Alice by her deposit
      falconTraders: 2, // Carl (a pool buy) and Alice (her deposit) signed with Falcon-1024 accounts
      volume: '42000000',
      volumeWindow: '9000000',
      volumeCurve: '30000000',
      volumePool: '3000000',
      feesToCreators: '391000', // 90k + 200k + 90k + 10k from trades, 1k from the harvest
      feesToPlatform: '150500',
      sweptToBuyback: '2000000',
      buybackPokes: 1,
      buybackSpent: '1000000',
      qwoopBurned: '1234000',
      cashbackPaid: '300000',
      cashbackClaims: 1,
      cashbackPosted: '400000', // the cancelled week is not counted
      windowDeposits: '12000000',
      windowDepositors: 2,
      // curve buys and sells (T1, T2, T4), the deposits (WD1, WD2) and the Terminal's own swaps (M1, M2, M4);
      // the pool buy T3 and the swap from another app (M3) are left out. T1, T2, T4 have no signer seen: other.
      postQuantum: {
        falcon: { actions: 2, volume: '14000000', wallets: 2, terminalActions: 1, terminalVolume: '4000000' }, // Alice's deposit, Dan's swap
        ed25519: { actions: 2, volume: '8000000', wallets: 1, terminalActions: 1, terminalVolume: '6000000' }, // Bob's deposit and swap
        other: { actions: 4, volume: '100000000', wallets: 2, terminalActions: 1, terminalVolume: '70000000' }, // Bob's curve trades, a router's swap
        wallets: 4, // Alice, Bob, Dan and the router
      },
    })
    expect(totals.compare).toMatchObject({ launches: 1, graduations: 0, graduatedOfLaunchedBps: 0, bonded: 0, bondedOfLaunchedBps: 0, peakProgressAvgBps: 0, reachedHalf: 0, trades: 1, traders: 1, volume: '5000000', feesToCreators: '50000', sweptToBuyback: '7', cashbackPosted: '250000', cashbackClaims: 0 })
  })

  it('gives the series by day, old to new, with the comparison aligned by index', async () => {
    const { series } = (await get('/v1/stats?from=2026-11-02&to=2026-11-08')).body
    expect(series.buckets).toHaveLength(7)
    expect(series.buckets[0]).toEqual({ start: '2026-11-02T00:00:00.000Z', end: '2026-11-03T00:00:00.000Z' })
    expect(series.current.volume).toEqual(['0', '9000000', '29000000', '0', '0', '3000000', '1000000'])
    expect(series.current.trades).toEqual([0, 1, 2, 0, 0, 1, 1])
    expect(series.current.launches).toEqual([0, 1, 0, 1, 0, 0, 0])
    expect(series.current.graduations).toEqual([0, 0, 0, 0, 1, 0, 0])
    expect(series.compareBuckets[0].start).toBe('2026-10-26T00:00:00.000Z')
    expect(series.compare.volume).toEqual(['0', '0', '0', '5000000', '0', '0', '0'])
    expect(series.compare.launches).toEqual([0, 0, 1, 0, 0, 0, 0])
  })

  it('leaves the days still to come empty, not zero', async () => {
    const { series, period } = (await get('/v1/stats?period=month&compare=none')).body
    const today = new Date().getUTCDate()
    expect(period.kind).toBe('month')
    expect(series.compare).toBeNull()
    expect(series.current.trades.slice(0, today).every((v: unknown) => typeof v === 'number')).toBe(true)
    expect(series.current.trades.slice(today).every((v: unknown) => v === null)).toBe(true)
  })

  it('starts "all time" at the first activity, with nothing to compare', async () => {
    const r = (await get('/v1/stats?period=all')).body
    expect(r.period.from).toBe('2026-10-01T00:00:00.000Z')
    expect([r.compare, r.totals.compare, r.series.compare]).toEqual([null, null, null])
    expect(r.totals.current.volume).toBe('124000000')
    expect(r.series.buckets[0].start).toBe('2026-10-01T00:00:00.000Z')
  })

  it('names the apps, and the live balances or why they are missing', async () => {
    const r = (await get('/v1/stats?from=2026-11-02&to=2026-11-08')).body
    expect(r.apps).toEqual({ factories: ['1', '5'], buyback: '2', rewards: null, tinyman: '3' })
    // app 2 is not a QwoopBuyback on a fresh LocalNet (or the node is not running): no facts, a reason
    if (r.chain === null) expect(r.chainUnavailable).toMatch(/node/)
    else expect(r.chain.factories.map((f: Json) => f.appId)).toEqual(['1', '5'])
  })

  it('has a network section only when the balances were read (the treasury must be known to leave it out)', async () => {
    const r = (await get('/v1/stats?from=2026-11-02&to=2026-11-08')).body
    expect(r).toHaveProperty('network')
    if (r.chain === null) expect(r.network).toBeNull()
    else expect(r.network.held.parts[0]).toMatchObject({ kind: 'curves', appId: '1' })
  })

  it('finds how an address signs from its latest indexed swap', async () => {
    expect(await lastSigned(db, TREASURY)).toEqual({ signer: 'pqsig', txid: 'M6', at: T('07T12:00:00') })
    expect(await lastSigned(db, CREATOR)).toBeNull()
  })

  it('refuses a bad query', async () => {
    for (const q of ['period=decade', 'compare=last', 'from=2026-11-01', 'from=2026-11-10&to=2026-11-01', 'from=2026-02-30&to=2026-03-01', 'period=month&from=2026-11-01&to=2026-11-02', 'x=1']) {
      const r = await get(`/v1/stats?${q}`)
      expect(r.status, q).toBe(400)
      expect(r.body.error).toBe('invalid_request')
    }
  })
})

describe('what Qwoop brings to Algorand (the network section)', () => {
  it('counts every action made through Qwoop of all time, the wallets that signed them and the Falcon-1024 ones', async () => {
    // curve trades T0, T1, T2, T4, T9 (the Window settlement and the pool buy T3 are not users' own actions),
    // deposits WD1, WD2, the Terminal's swaps M1, M2, M4 (M3 and the treasury's M5, M6 come from other apps)
    expect(await networkUse(db, [])).toEqual({
      since: new Date('2026-10-29T10:00:00Z'),
      wallets: 5, // Fay, Bob, Alice, Dan and the router (A('R')); Bob counted once
      falconWallets: 2, // Alice (her deposit) and Dan (his swap)
      actions: 10,
      falconActions: 2,
      sponsored: { groups: 9, fees: 28_000n }, // the wallets' rows only, not ALL, IP: or NT:
      excludedWallets: 0,
    })
  })

  it('leaves the team and the treasury out of every count, including the fees sponsored for them', async () => {
    const r = await networkUse(db, [DAN, TREASURY, BOB, DAN])
    // left: Fay's two curve buys, Alice's Falcon deposit and the router's swap
    expect(r).toMatchObject({ wallets: 3, falconWallets: 1, actions: 4, falconActions: 1, sponsored: { groups: 0, fees: 0n }, excludedWallets: 3 })
    // the list is a bound parameter, never SQL text: a quote in it changes nothing
    expect(await networkUse(db, ["x') or true or ('"])).toMatchObject({ wallets: 5, actions: 10 })
  })

  it('counts a split swap (one leg per pool, in the one group the user signed) as one action', async () => {
    const before = await networkUse(db, [])
    // the second leg of Dan's M1, through another pool in the same group
    const leg = { event_index: 0, pool: A('Q'), asset_id: 4_004n, intra_round_offset: 1, side: 'buy' as const, tokens: '1', price_after: '1' }
    await db.insertInto('market_trades').values({ ...leg, txid: 'M1b', round: 170n, trader: DAN, algo_micro: 1_000_000n, via: 'qwoop', signer: 'pqsig', block_time: T('05T10:00:00') }).execute()
    try {
      expect(await networkUse(db, [])).toEqual(before)
    } finally {
      await db.deleteFrom('market_trades').where('txid', '=', 'M1b').execute()
    }
  })

  it('makes two reads, through the limiter it is given, with the same answer as all at once', async () => {
    let reads = 0
    const limit = atMost(1)
    const run: Run = (fn) => {
      reads++
      return limit(fn)
    }
    expect(await networkUse(db, [BOB], run)).toEqual(await networkUse(db, [BOB], (fn) => fn()))
    expect(reads).toBe(2)
  })
})

describe('/v1/stats/bucket', () => {
  it('lists what is behind one day: its launches and its largest trades first', async () => {
    const r = await get('/v1/stats/bucket?from=2026-11-04T00:00:00Z&to=2026-11-05T00:00:00Z')
    expect(r.status).toBe(200)
    expect(r.body.launches).toEqual({ total: 0, items: [] })
    expect(r.body.trades.total).toBe(2)
    expect(r.body.trades.items.map((t: Json) => [t.txid, t.algo, t.side, t.ticker, t.factoryAppId])).toEqual([
      ['T1', '20000000', 'buy', 'FROG', '1'],
      ['T2', '9000000', 'sell', 'FROG', '1'],
    ])
  })

  it('pages, one list at a time, and counts past the last page', async () => {
    const week = 'from=2026-11-02T00:00:00Z&to=2026-11-09T00:00:00Z'
    const first = (await get(`/v1/stats/bucket?${week}&list=trades&limit=2`)).body
    expect(Object.keys(first).sort()).toEqual(['from', 'to', 'trades'])
    expect(first.trades.total).toBe(5)
    // S1 and T2 are both 9 ALGO: the later one first
    expect(first.trades.items.map((t: Json) => t.txid)).toEqual(['T1', 'T2'])
    const next = (await get(`/v1/stats/bucket?${week}&list=trades&limit=2&offset=2`)).body
    expect(next.trades.items.map((t: Json) => t.txid)).toEqual(['S1', 'T3'])
    expect(next.trades.items[0]).toMatchObject({ side: 'window', phase: 'window', trader: null })
    expect((await get(`/v1/stats/bucket?${week}&list=trades&limit=2&offset=10`)).body.trades).toEqual({ total: 5, items: [] })
    const grads = (await get(`/v1/stats/bucket?${week}&list=graduations`)).body
    expect(grads.graduations.items).toEqual([{ factoryAppId: '1', launchId: '1', assetId: '1001', name: 'Slow Neon Frog', ticker: 'FROG', status: 'graduated', time: Date.UTC(2026, 10, 6, 12) / 1000 }])
  })

  it('refuses a bad range', async () => {
    for (const q of ['from=2026-11-04&to=2026-11-05', 'from=2026-11-05T00:00:00Z&to=2026-11-04T00:00:00Z', 'from=2025-01-01T00:00:00Z&to=2026-11-04T00:00:00Z', 'from=2026-11-04T00:00:00Z&to=2026-11-05T00:00:00Z&limit=51', 'from=2026-11-04T00:00:00Z&to=2026-11-05T00:00:00Z&list=pokes']) {
      expect((await get(`/v1/stats/bucket?${q}`)).status, q).toBe(400)
    }
  })
})

describe('the stats queries and the pool (review 16 Dec, package 4)', () => {
  /** A limiter that counts: how many reads ran, and the most at once. */
  const counted = (inner: Run) => {
    const seen = { reads: 0, active: 0, most: 0 }
    const run: Run = (fn) =>
      inner(async () => {
        seen.reads++
        seen.most = Math.max(seen.most, ++seen.active)
        try {
          return await fn()
        } finally {
          seen.active--
        }
      })
    return { run, seen }
  }
  const together: Run = (fn) => fn()

  it('one answer holds at most 2 connections, and is the same answer as with every query at once', async () => {
    const now = new Date(Date.UTC(2026, 10, 20, 12))
    const first = await firstActivity(db)
    for (const q of [
      { period: 'custom' as const, compare: 'previous' as const, from: new Date(Date.UTC(2026, 10, 2)), to: new Date(Date.UTC(2026, 10, 8)) },
      { period: 'month' as const, compare: 'yoy' as const },
      { period: 'all' as const, compare: 'none' as const },
    ]) {
      const p = resolvePeriod(q, now, first)
      const limited = counted(atMost(STATS_QUERIES_AT_ONCE))
      const all = counted(together)
      const [a, b] = [await buildStats(db, p, now, limited.run), await buildStats(db, p, now, all.run)]
      expect(a).toEqual(b)
      expect(limited.seen.most).toBeLessThanOrEqual(2)
      expect(limited.seen.reads).toBe(p.compare ? 17 : 14)
      // with no limiter they all start together, as before
      expect(all.seen.most).toBe(all.seen.reads)
    }
    const q = { from: new Date(Date.UTC(2026, 10, 2)), to: new Date(Date.UTC(2026, 10, 9)), limit: 10, offset: 0 }
    const limited = counted(atMost(STATS_QUERIES_AT_ONCE))
    expect(await bucketLists(db, q, limited.run)).toEqual(await bucketLists(db, q, together))
    expect(limited.seen.most).toBeLessThanOrEqual(2)
  })

  it('the route builds one answer at a time: a second range waits, a sixth is answered busy', async () => {
    const ranges = Array.from({ length: 6 }, (_, i) => `/v1/stats?from=2026-10-${String(i + 10).padStart(2, '0')}&to=2026-10-${String(i + 16).padStart(2, '0')}`)
    const codes = (await Promise.all(ranges.map((u) => app.inject({ method: 'GET', url: u })))).map((r) => r.statusCode).sort()
    // one building, four waiting, the sixth over the queue
    expect(codes).toEqual([200, 200, 200, 200, 200, 503])
  })
})

describe('userActivity (/v1/stats/users)', () => {
  // Monday 9 November, noon: the seeded week (2-8 Nov) is the week before
  const NOW = T('09T12:00:00')
  it('counts the wallets that act through Qwoop: rolling windows, days, cohorts', async () => {
    const u = await userActivity(db, [], NOW, { days: 10, cohortWeeks: 3 })
    // active: Fay (29 Oct, 9 Nov), Alice and Bob (3 Nov), Dan (5 Nov), the Terminal's R (6 Nov); Carl's pool
    // trade and the treasury's swaps were not made through Qwoop
    expect(u).toMatchObject({ asOf: NOW.toISOString(), dau: 2, wau: 5, mau: 5, allTime: 5 })
    // 8 wallet-days over the 11 complete days since the first action (Fay, 29 Oct), 5 wallets: 8 / 11 / 5
    expect(u).toMatchObject({ stickinessBps: 1455, stickinessDays: 11 })
    expect(u.days.map((d) => d.day)).toEqual(['2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09'])
    expect(u.days.map((d) => [d.active, d.new, d.returning])).toEqual([
      [0, 0, 0], [0, 0, 0], [0, 0, 0],
      [2, 2, 0], // Alice and Bob, both new
      [1, 0, 1], // Bob again
      [2, 1, 1], // Dan new, Bob
      [1, 1, 0], // R new
      [0, 0, 0],
      [1, 0, 1], // Bob, 23:59:59
      [1, 0, 1], // Fay, back after 11 days
    ])
    expect(u.cohorts).toEqual([
      { week: '2026-10-26', size: 1, active: [1, 0, 1] }, // Fay: gone the next week, back this week
      { week: '2026-11-02', size: 4, active: [4, 0] }, // Bob's Sunday is still last week
      { week: '2026-11-09', size: 0, active: [0] },
    ])
  })
  it('leaves out the wallets it is told to, and nothing after now', async () => {
    const u = await userActivity(db, [BOB, FAY], T('05T10:30:00'), { days: 3, cohortWeeks: 1 })
    // Alice (3 Nov) and Dan (5 Nov 10:00); Bob and Fay are left out, R comes later
    expect(u).toMatchObject({ dau: 1, wau: 2, mau: 2, allTime: 2 })
    expect(u.days.map((d) => [d.day, d.active, d.new])).toEqual([['2026-11-03', 1, 1], ['2026-11-04', 0, 0], ['2026-11-05', 1, 1]])
    expect(u.cohorts).toEqual([{ week: '2026-11-02', size: 2, active: [2] }])
  })
  it('agrees with itself whatever the session time zone', async () => {
    const plain = await userActivity(db, [], NOW, { days: 10, cohortWeeks: 3 })
    const shifted = await db.transaction().execute(async (trx) => {
      await sql`set local time zone 'America/Havana'`.execute(trx)
      return userActivity(trx, [], NOW, { days: 10, cohortWeeks: 3 })
    })
    expect(shifted).toEqual(plain)
  })
  it('is all zeros before anything happened, with no stickiness', async () => {
    const u = await userActivity(db, [], new Date('2026-10-01T00:00:00Z'), { days: 3, cohortWeeks: 2 })
    expect(u).toMatchObject({ dau: 0, wau: 0, mau: 0, allTime: 0, stickinessBps: null, stickinessDays: 0 })
    expect(u.days.map((d) => [d.day, d.active])).toEqual([['2026-09-29', 0], ['2026-09-30', 0], ['2026-10-01', 0]])
    expect(u.cohorts).toEqual([{ week: '2026-09-21', size: 0, active: [0, 0] }, { week: '2026-09-28', size: 0, active: [0] }])
  })
  it('has no stickiness after 30 full days without activity, though older days exist', async () => {
    // the last action was on 9 Nov; on 20 Jan the 30 full days before are empty
    const u = await userActivity(db, [], new Date('2027-01-20T12:00:00Z'), { days: 1, cohortWeeks: 1 })
    expect(u).toMatchObject({ mau: 0, allTime: 5, stickinessBps: null, stickinessDays: 30 })
  })
  it('has no stickiness while the only activity is today', async () => {
    // Alice and Bob on 3 Nov, their first actions; Fay left out
    const u = await userActivity(db, [FAY], T('03T12:00:00'), { days: 1, cohortWeeks: 1 })
    expect(u).toMatchObject({ dau: 2, mau: 2, allTime: 2, stickinessBps: null, stickinessDays: 0 })
  })
  it('counts an action at now, and not one exactly 24 hours before it', async () => {
    // Alice deposited at 3 Nov 10:00, Bob bought at 4 Nov 10:00
    expect(await userActivity(db, [FAY, BOB], T('04T10:00:00'))).toMatchObject({ dau: 0, wau: 1 })
    expect(await userActivity(db, [FAY, ALICE], T('04T10:00:00'))).toMatchObject({ dau: 1, wau: 1 })
  })
  it('starts the week on Monday when now is a Sunday, and keeps older wallets out of the cohorts', async () => {
    const u = await userActivity(db, [], T('08T23:59:59'), { days: 1, cohortWeeks: 2 })
    expect(u.cohorts).toEqual([
      { week: '2026-10-26', size: 1, active: [1, 0] },
      { week: '2026-11-02', size: 4, active: [4] },
    ])
    // Fay (first seen 29 Oct) is back on 9 Nov: active, but in no cohort of the last two weeks
    const later = await userActivity(db, [], NOW, { days: 1, cohortWeeks: 2 })
    expect(later.dau).toBe(2)
    expect(later.cohorts).toEqual([{ week: '2026-11-02', size: 4, active: [4, 0] }, { week: '2026-11-09', size: 0, active: [0] }])
  })
})

describe('/v1/stats/users', () => {
  const build = (facts: () => Promise<ChainFacts>) =>
    buildApp({
      db,
      algorand: AlgorandClient.defaultLocalNet(),
      chainFacts: facts,
      config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [F1, F2], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt', statsExclude: [ALICE] },
    })
  it('leaves out the team (from the configuration) and the treasury (from the chain), and is cached', async () => {
    let up = true
    let calls = 0
    const a = await build(async () => {
      calls++
      if (!up) throw new Error('node down')
      return { treasury: { address: DAN } } as unknown as ChainFacts
    })
    try {
      const r = await a.inject({ method: 'GET', url: '/v1/stats/users' })
      expect(r.statusCode).toBe(200)
      // Bob, Fay and the Terminal's R; Alice is the team's, Dan the treasury
      expect(r.json()).toMatchObject({ allTime: 3 })
      expect(r.headers['cache-control']).toMatch(/s-maxage=300/)
      // six minutes on, past the facts' and the counts' 5 minutes, the node stops answering: it is asked
      // again, fails, and the last facts read still say who the treasury is
      up = false
      const later = Date.now() + 6 * 60_000
      vi.spyOn(Date, 'now').mockReturnValue(later)
      const again = await a.inject({ method: 'GET', url: '/v1/stats/users' })
      expect(calls).toBe(2)
      expect(again.statusCode).toBe(200)
      expect(again.json()).toMatchObject({ allTime: 3 })
    } finally {
      vi.restoreAllMocks()
      await a.close()
    }
  })
  it('says busy, uncached, before the node ever answered (the treasury would count as a user)', async () => {
    const a = await build(async () => {
      throw new Error('node down')
    })
    try {
      const r = await a.inject({ method: 'GET', url: '/v1/stats/users' })
      expect(r.statusCode).toBe(503)
      expect(r.headers['cache-control']).toBe('no-store')
    } finally {
      await a.close()
    }
  })
})
