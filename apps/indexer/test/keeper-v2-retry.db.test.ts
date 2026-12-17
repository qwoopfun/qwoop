import type { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type JobOutcome, QwoopKeeper } from '../src/keeper.js'

/**
 * The second buyback's poke and harvest retry a transient failure within their slot: a tick that
 * finds the row still waiting out its retry delay must look again, not close the slot (before,
 * that tick took "still waiting" for "handled" and the retry was lost until the next slot).
 * Against a throwaway Postgres (keeper_jobs); the buyback app is a fake, the chain is not needed.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-keeper-v2-retry-test' })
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
}, 60_000)

afterAll(async () => {
  await pool.end()
})

const RETRY_MS = 300
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the keeper and the second buyback, after a node that did not answer', () => {
  it('retries the poke and the harvest in the same slot once the retry delay is over', async () => {
    // a buyback holding its token, never poked: a poke is due at once
    const buyback = { state: { global: { getAll: async () => ({ tokenSet: 1n, lastPoke: 0n }) } } }
    const algorand = { setSigner: () => {}, client: { getAppClientById: () => buyback } } as unknown as AlgorandClient
    const acct = algosdk.generateAccount()
    const k = new QwoopKeeper({
      db,
      algorand,
      factoryAppIds: [1n],
      buybackAppId: 2n,
      buybackV2AppId: 3n,
      tinymanAppId: 4n,
      signer: Object.assign(acct.addr, { signer: algosdk.makeBasicAccountTransactionSigner(acct) }),
      harvestEveryRounds: 5_000n,
      transientRetryMs: RETRY_MS,
      alert: () => {},
    })
    const calls = { poke: 0, harvest: 0 }
    const once = (what: 'poke' | 'harvest') => async () => {
      // the first try meets a node that did not answer, the next goes through
      if (calls[what]++ === 0) throw new Error('fetch failed')
      return `TX-${what}`
    }
    const keeper = k as unknown as { pokeV2: () => Promise<string>; harvestV2: () => Promise<string>; buybackV2Jobs: (now: bigint, b: unknown, out: JobOutcome[]) => Promise<void> }
    keeper.pokeV2 = once('poke')
    keeper.harvestV2 = once('harvest')
    const pass = async (now: bigint) => {
      const out: JobOutcome[] = []
      await keeper.buybackV2Jobs(now, buyback, out)
      return out.map((o) => `${o.kind}:${o.state}`)
    }

    expect(await pass(10_000n)).toEqual(['poke:pending', 'harvest:pending'])
    // the next round, inside the retry delay: nothing is sent, and the slot stays open
    expect(await pass(10_001n)).toEqual([])
    expect(calls).toEqual({ poke: 1, harvest: 1 })
    await sleep(RETRY_MS + 200)
    // still the same poke slot (9 900) and harvest slot (10 000): both are tried again and go through
    expect(await pass(10_002n)).toEqual(['poke:done', 'harvest:done'])
    expect(calls).toEqual({ poke: 2, harvest: 2 })
    const rows = await db.selectFrom('keeper_jobs').select(['kind', 'due_round', 'state', 'txid']).orderBy('kind').execute()
    expect(rows).toEqual([
      { kind: 'harvest', due_round: 10_000n, state: 'done', txid: 'TX-harvest' },
      { kind: 'poke', due_round: 9_900n, state: 'done', txid: 'TX-poke' },
    ])
    // the slots are closed now: no third try
    expect(await pass(10_003n)).toEqual([])
    expect(calls).toEqual({ poke: 2, harvest: 2 })
  })
})
