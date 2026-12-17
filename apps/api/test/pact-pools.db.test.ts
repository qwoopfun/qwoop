import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { PactPool } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_PACT_POOLS, bestVenue, pactPoolIds } from '../src/routes/tx.js'

/**
 * The Terminal's Pact pools (Neon review 17 Dec, #3): a trade must see every Pact pool of the token,
 * not only the deepest three by reserves in market_pools, or pools anyone can open on other fee tiers
 * and fill with ALGO push the real pool out of the venue choice (and the trade into a bad price).
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-pact-pools-test' })
let db: QwoopDb
const TOKEN = 777n
const REAL = 4_000_000_001n
const FAKES = [4_000_000_002n, 4_000_000_003n, 4_000_000_004n]

const row = (asset: bigint, app: bigint, reserveAlgo: bigint) => ({
  pool: algosdk.getApplicationAddress(app).toString(),
  asset_id: asset,
  app_id: app,
  amm: 'pact' as const,
  reserve_asset: '1',
  reserve_algo: reserveAlgo,
  price: '1',
  first_round: 1n,
  first_trade_at: new Date(),
  last_round: 1n,
  last_offset: 0,
  last_event: 0,
  last_trade_at: new Date(),
})

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  // the real pool: 200 ALGO; three pools opened on other fee tiers with 1,000 ALGO each and a few tokens
  await db.insertInto('market_pools').values([row(TOKEN, REAL, 200_000_000n), ...FAKES.map((a) => row(TOKEN, a, 1_000_000_000n))]).execute()
}, 60_000)

afterAll(async () => {
  await pool.end()
})

describe("a token's Pact pools", () => {
  it('are all read, the real pool too when three richer pools exist', async () => {
    const ids = await pactPoolIds(db, TOKEN)
    expect(ids).toHaveLength(4)
    expect(ids).toContain(REAL)
  })

  it('then the trade goes to the real pool: the one that pays the most', () => {
    const pact = (app: bigint, reserveAlgo: bigint, reserveAsset: bigint): PactPool => ({ app, asset: TOKEN, swapFeeBps: 30n, managerFeeBps: 0n, reserveAlgo, reserveAsset })
    // the real pool: 200 ALGO and 2,000,000,000 token units; the others: 1,000 ALGO and a price 100x worse
    const pools = [...FAKES.map((a) => pact(a, 1_000_000_000n, 100_000_000n)), pact(REAL, 200_000_000n, 2_000_000_000n)]
    expect(bestVenue(null, pools, 'VAULT', true, 10_000_000n).pact?.app).toBe(REAL)
    // what the old cut by reserves left: only the rigged pools, and the trade went into one of them
    expect(bestVenue(null, pools.slice(0, 3), 'VAULT', true, 10_000_000n).pact?.app).not.toBe(REAL)
  })

  it('past MAX_PACT_POOLS, none is picked (the caller leaves Pact out) rather than some', async () => {
    const other = 778n
    await db.insertInto('market_pools').values(Array.from({ length: MAX_PACT_POOLS + 1 }, (_, i) => row(other, 5_000_000_000n + BigInt(i), 1_000_000_000n))).execute()
    expect(await pactPoolIds(db, other)).toBeNull()
    // exactly MAX_PACT_POOLS is still read whole
    await db.deleteFrom('market_pools').where('app_id', '=', 5_000_000_000n).execute()
    expect(await pactPoolIds(db, other)).toHaveLength(MAX_PACT_POOLS)
    expect(await pactPoolIds(db, 779n)).toEqual([])
  })
})
