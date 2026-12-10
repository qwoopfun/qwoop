import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { eventSelector } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Applier } from '../src/apply.js'
import { decodeEvents } from '../src/events.js'

/**
 * Both rewards apps' Claimed events into qwoop.reward_claims (migration 0028): each row names the
 * app that paid, and the same bytes from an app that is not configured are no claim.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-rewards-claims-test' })
let db: QwoopDb

const REWARDS = 3_003n
const REWARDS_V2 = 3_004n
const WHO = algosdk.generateAccount().addr.toString()
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)
const claimed = (amount: bigint, total: bigint) => Uint8Array.from([...eventSelector('Claimed', ['address', 'uint64', 'uint64']), ...algosdk.decodeAddress(WHO).publicKey, ...u64(amount), ...u64(total)])
const tx = (id: string, appId: bigint, log: Uint8Array) => ({ id, confirmedRound: 10n, intraRoundOffset: 0, roundTime: 1_800_000_000, sender: WHO, applicationTransaction: { applicationId: appId }, logs: [log] })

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

describe('cashback claims from both rewards apps', () => {
  it('are read from each configured rewards app and stored with the app that paid', async () => {
    const apps = { factories: [1n], buyback: 2n, rewards: REWARDS }
    const txns = [tx('A', REWARDS, claimed(100n, 100n)), tx('B', REWARDS_V2, claimed(40n, 40n))]
    // without the second app configured, its claim is not read
    expect(decodeEvents(txns as never, apps).map((e) => e.txid)).toEqual(['A'])
    const events = decodeEvents(txns as never, { ...apps, rewardsV2: REWARDS_V2 })
    expect(events.map((e) => [e.txid, e.appId, e.event.name])).toEqual([
      ['A', REWARDS, 'RewardsClaimed'],
      ['B', REWARDS_V2, 'RewardsClaimed'],
    ])
    const applier = new Applier()
    await db.transaction().execute((trx) => applier.apply(trx, events))
    await db.transaction().execute((trx) => applier.apply(trx, events))
    const rows = await db.selectFrom('reward_claims').select(['txid', 'rewards_app_id', 'amount']).orderBy('txid').execute()
    expect(rows).toEqual([
      { txid: 'A', rewards_app_id: REWARDS, amount: 100n },
      { txid: 'B', rewards_app_id: REWARDS_V2, amount: 40n },
    ])
  })
})
