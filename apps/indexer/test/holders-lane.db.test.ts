import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { HolderSync } from '../src/holders.js'
import { Mutex } from '../src/loops.js'

/**
 * The holder snapshot reads the indexer's balance pages outside the lock the launchpad's batch
 * writes take (review 16 Dec, package 2), and still never clears a holders_dirty set by a trade
 * applied while it read. A fake indexer whose pages answer when the test says so.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 3, applicationName: 'qwoop-holders-lane-test' })
let db: QwoopDb

const FACTORY = 1_001n
const ASSET = 7_000n
const WALLET = 'W'.repeat(58)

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

beforeEach(async () => {
  await db.deleteFrom('holders').execute()
  await db.deleteFrom('trades').execute()
  await db.deleteFrom('launches').execute()
  await db.deleteFrom('indexer_state').execute()
  for (const [launchId, asset] of [[0n, ASSET], [1n, ASSET + 1n]] as const) await db
    .insertInto('launches')
    .values({
      launch_id: launchId, factory_app_id: FACTORY, asset_id: asset, creator: 'C'.repeat(58), metadata_hash: null, image_cid: null, creator_deposit: 0n, launch_round: 10n, launch_txid: 'T',
      launched_at: new Date(), status: 'graduated', settled_round: 20n, completed_round: 30n, graduated_round: 40n, pool_address: null, lp_asset_id: null, holders_dirty: true, holders_round: null, holders_at: null,
    })
    .execute()
})

/** A balance page that answers when `release(round)` is called; `requested` resolves once the snapshot asked for it. */
function pendingIndexer() {
  let release: (round: bigint) => void = () => {}
  let asked: () => void = () => {}
  const answered = new Promise<bigint>((r) => (release = r))
  const requested = new Promise<void>((r) => (asked = r))
  const query = {
    currencyGreaterThan: () => query,
    limit: () => query,
    nextToken: () => query,
    do: async () => {
      asked()
      return { currentRound: await answered, balances: [{ address: { toString: () => WALLET }, amount: 123n }], nextToken: undefined }
    },
  }
  return { indexer: { lookupAssetBalances: () => query }, release, requested }
}

const within = <T>(p: Promise<T>, ms = 1_000) => Promise.race([p, new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), ms))])

const algod = { getApplicationByID: () => ({ do: async () => ({ params: { globalState: [] } }) }) }
const launch = () => db.selectFrom('launches').select(['holders_dirty', 'holders_round', 'holders_at']).where('launch_id', '=', 0n).executeTakeFirstOrThrow()
const setWatermark = (round: bigint) =>
  db
    .insertInto('indexer_state')
    .values({ name: 'main', last_round: round, updated_at: new Date() })
    .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: round }))
    .execute()
/** A pool trade the launchpad applied (the applier's dirty() marks the launch due with it). */
const poolTrade = (launchId: bigint, round: bigint) =>
  db
    .insertInto('trades')
    .values({
      txid: `T${launchId}-${round}`, event_index: 0, factory_app_id: FACTORY, launch_id: launchId, round, intra_round_offset: 0, trader: WALLET, side: 'buy', algo_micro: 1_000_000n, tokens: 1_000n,
      real_algo_after: null, token_reserve_after: null, price_after: '0.001', phase: 'pool', via: 'extern', signer: null, block_time: new Date(),
    })
    .execute()

describe('holder snapshot and the launchpad lock', () => {
  it('does not hold the lock while the balance pages are read', async () => {
    const lane = new Mutex()
    const fake = pendingIndexer()
    const hs = new HolderSync({ db, algod: algod as never, indexer: fake.indexer as never, factoryAppIds: [FACTORY], buybackAppId: 2n, lock: lane.run })
    const snap = hs.snapshot({ factory: FACTORY, launchId: 0n }, ASSET, null)
    await fake.requested
    // the launchpad's batch write: it must get the lock while the snapshot still waits for the node
    const batch = lane.run(async () => 'written')
    expect(await within(batch)).toBe('written')
    fake.release(100n)
    await snap
    expect((await db.selectFrom('holders').select('balance_asa').where('address', '=', WALLET).executeTakeFirstOrThrow()).balance_asa).toBe(123n)
  })

  it('keeps holders_dirty when the launchpad applied rounds past the snapshot while it read', async () => {
    await setWatermark(95n)
    const lane = new Mutex()
    const fake = pendingIndexer()
    const hs = new HolderSync({ db, algod: algod as never, indexer: fake.indexer as never, factoryAppIds: [FACTORY], buybackAppId: 2n, lock: lane.run })
    const snap = hs.snapshot({ factory: FACTORY, launchId: 0n }, ASSET, null)
    await fake.requested
    // while the pages are read: a batch with a pool trade of this launch at round 105 (the applier's dirty())
    const batch = lane.run(async () => {
      await poolTrade(0n, 105n)
      await db.updateTable('launches').set({ holders_dirty: true }).where('launch_id', '=', 0n).execute()
      await setWatermark(105n)
      return 'written'
    })
    expect(await within(batch)).toBe('written')
    fake.release(100n)
    await snap
    await batch
    const l = await launch()
    expect(l.holders_dirty).toBe(true)
    expect(l.holders_round).toBe(100n)
    expect(l.holders_at).not.toBeNull()
  })

  it('clears holders_dirty when every applied round is in the snapshot', async () => {
    await setWatermark(98n)
    const fake = pendingIndexer()
    const hs = new HolderSync({ db, algod: algod as never, indexer: fake.indexer as never, factoryAppIds: [FACTORY], buybackAppId: 2n, lock: new Mutex().run })
    const snap = hs.snapshot({ factory: FACTORY, launchId: 0n }, ASSET, null)
    fake.release(100n)
    await snap
    expect((await launch()).holders_dirty).toBe(false)
  })

  it('a later trade in another launch does not keep this one dirty', async () => {
    await setWatermark(95n)
    await poolTrade(0n, 90n)
    const lane = new Mutex()
    const fake = pendingIndexer()
    const hs = new HolderSync({ db, algod: algod as never, indexer: fake.indexer as never, factoryAppIds: [FACTORY], buybackAppId: 2n, lock: lane.run })
    const snap = hs.snapshot({ factory: FACTORY, launchId: 0n }, ASSET, null)
    await fake.requested
    // while the pages are read: the launchpad applies a pool trade of launch 1 at round 105
    const batch = lane.run(async () => {
      await poolTrade(1n, 105n)
      await db.updateTable('launches').set({ holders_dirty: true }).where('launch_id', '=', 1n).execute()
      await setWatermark(105n)
      return 'written'
    })
    expect(await within(batch)).toBe('written')
    fake.release(100n)
    await snap
    // launch 0's own events are all in the snapshot: it is done, while launch 1 stays due
    expect((await launch()).holders_dirty).toBe(false)
    expect((await db.selectFrom('launches').select('holders_dirty').where('launch_id', '=', 1n).executeTakeFirstOrThrow()).holders_dirty).toBe(true)
  })
})
