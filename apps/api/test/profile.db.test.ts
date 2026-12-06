import { randomUUID } from 'node:crypto'
import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/**
 * The profile summary against a throwaway Postgres, seeded by hand like calls.db.test.ts (the same
 * trades), so each period's profit must equal that address's row on the leaderboard.
 */
const FACTORY = 1n
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const A = (c: string) => algosdk.encodeAddress(new Uint8Array(32).fill(c.charCodeAt(0)))
const CREATOR = A('C')
const ALICE = A('A') // Window share
const BOB = A('B') // bought and sold on the curve, two calls (one hidden), followed by Alice
const DAN = A('D') // never seen
const FAY = A('F') // an old trade, ten days ago
const POOL = A('P') // a pool account: not ranked
const PRICE = '0.00002'

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-profile-test' })
let db: QwoopDb
let app: FastifyInstance

type Json = Record<string, unknown>
async function get(url: string) {
  const r = await app.inject({ method: 'GET', url, headers: { origin: ORIGIN } })
  return { status: r.statusCode, body: r.json() as Json }
}
const summary = async (who: string) => (await get(`/v1/accounts/${who}/summary`)).body
const ago = (s: number) => new Date(Date.now() - s * 1000)

async function seed(): Promise<void> {
  await db.insertInto('launches').values([
    { factory_app_id: FACTORY, launch_id: 1n, asset_id: 1_001n, creator: CREATOR, name: 'Slow Neon Frog', unit_name: 'FROG', url: 'ipfs://bafyfrog', creator_deposit: 0n, launch_round: 100n, launch_txid: 'L1', launched_at: ago(3_600), status: 'curve' },
    { factory_app_id: FACTORY, launch_id: 2n, asset_id: 2_002n, creator: CREATOR, name: 'Lucky Amber Koi', unit_name: 'KOI', url: '', creator_deposit: 0n, launch_round: 900n, launch_txid: 'L2', launched_at: ago(10), status: 'graduated' },
  ]).execute()
  await db.insertInto('curves').values([
    { factory_app_id: FACTORY, launch_id: 1n, token_reserve: 900_000_000_000_000n, price: PRICE, last_round: 300n },
    { factory_app_id: FACTORY, launch_id: 2n, token_reserve: 1_000_000_000_000_000n, price: '0.0000028', last_round: 900n },
  ]).execute()
  await db.insertInto('window_settlements').values({ factory_app_id: FACTORY, launch_id: 1n, txid: 'S1', event_index: 0, deposits: 10_000_000n, algo_spent: 9_000_000n, tokens: 600_000_000_000n, refund: 1_000_000n, fee_creator: 90_000n, fee_platform: 0n, fee_liquidity: 0n, real_algo: 9_000_000n, token_reserve: 1n, round: 110n, block_time: ago(3_000) }).execute()
  await db.insertInto('window_claims').values({ txid: 'WC1', event_index: 0, factory_app_id: FACTORY, launch_id: 1n, holder: ALICE, deposit: 10_000_000n, tokens: 600_000_000_000n, refund: 1_000_000n, locked: false, round: 111n }).execute()
  await db.insertInto('window_deposits').values({ txid: 'WD1', event_index: 0, factory_app_id: FACTORY, launch_id: 1n, depositor: ALICE, amount: 10_000_000n, wallet_total: 10_000_000n, window_total: 10_000_000n, round: 101n, block_time: ago(3_500) }).execute()
  const trade = { factory_app_id: FACTORY, launch_id: 1n, intra_round_offset: 0, price_after: PRICE, via: 'qwoop' as const }
  await db.insertInto('trades').values([
    { ...trade, txid: 'T0', event_index: 0, round: 110n, trader: null, side: 'buy', algo_micro: 9_000_000n, tokens: 600_000_000_000n, fee_creator: 90_000n, phase: 'window', block_time: ago(3_000) },
    { ...trade, txid: 'TF', event_index: 0, round: 120n, trader: FAY, side: 'buy', algo_micro: 5_000_000n, tokens: 100_000_000_000n, fee_creator: 50_000n, phase: 'curve', block_time: ago(10 * 86_400) },
    { ...trade, txid: 'T1', event_index: 0, round: 200n, trader: BOB, side: 'buy', algo_micro: 20_000_000n, tokens: 1_000_000_000_000n, fee_creator: 200_000n, phase: 'curve', block_time: ago(1_200) },
    { ...trade, txid: 'T2', event_index: 0, round: 250n, trader: BOB, side: 'sell', algo_micro: 9_000_000n, tokens: 400_000_000_000n, fee_creator: 90_000n, phase: 'curve', block_time: ago(600) },
    { ...trade, txid: 'TP', event_index: 0, round: 260n, trader: POOL, side: 'buy', algo_micro: 1_000_000n, tokens: 50_000_000_000n, fee_creator: 10_000n, phase: 'pool', block_time: ago(500) },
  ]).execute()
  await db.insertInto('holders').values([
    { factory_app_id: FACTORY, launch_id: 1n, address: ALICE, balance: 600_000_000_000n, first_round: 111n, last_round: 111n },
    { factory_app_id: FACTORY, launch_id: 1n, address: BOB, balance: 600_000_000_000n, first_round: 200n, last_round: 250n },
    { factory_app_id: FACTORY, launch_id: 1n, address: FAY, balance: 100_000_000_000n, first_round: 120n, last_round: 120n },
    { factory_app_id: FACTORY, launch_id: 2n, address: POOL, balance: 1n, first_round: 900n, last_round: 900n, kind: 'pool' },
  ]).execute()
  await db.insertInto('accounts').values([{ address: ALICE }, { address: BOB }]).execute()
  await db.insertInto('follows').values({ follower: ALICE, followee: BOB }).execute()
  const shown = randomUUID()
  const hidden = randomUUID()
  await db.insertInto('posts').values([
    { id: shown, factory_app_id: FACTORY, launch_id: 1n, author: BOB, parent_id: null, body: 'held through the Window', created_at: ago(300) },
    { id: hidden, factory_app_id: FACTORY, launch_id: 1n, author: BOB, parent_id: null, body: 'spam', created_at: ago(200) },
  ]).execute()
  await db.insertInto('moderation').values({ target: 'post', target_id: hidden, action: 'hide', reason: 'spam', moderator: CREATOR }).execute()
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
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('the profile summary', () => {
  it('counts trades, volume, calls (not the hidden one) and follows', async () => {
    const bob = await summary(BOB)
    expect(bob).toMatchObject({ address: BOB, trades: 2, volume: '29000000', launches: 0, graduated: 0, calls: 1, followers: 1, following: 0 })
    const alice = await summary(ALICE)
    // the Window deposit counts as a trade; Window rows with no trader do not
    expect(alice).toMatchObject({ trades: 1, volume: '10000000', calls: 0, followers: 0, following: 1 })
    expect(alice.firstSeen).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) - 3_400)
  })

  it('counts a creator’s launches and the graduated ones', async () => {
    const c = await summary(CREATOR)
    expect(c).toMatchObject({ launches: 2, graduated: 1, trades: 0 })
    expect(Object.values(c.pnl as Json).every((p) => p === null)).toBe(true)
  })

  it('gives each period the same profit as the leaderboard', async () => {
    for (const period of ['24h', '1w', '1m', 'all'] as const) {
      const board = ((await get(`/v1/leaderboard?kind=traders&period=${period}`)).body.rows as Json[]).map((r) => [r.address, r.profit])
      for (const who of [ALICE, BOB, FAY]) {
        const p = ((await summary(who)).pnl as Record<string, Json | null>)[period]
        const row = board.find(([a]) => a === who)
        expect(p === null ? null : p.profit).toBe(row ? row[1] : null)
      }
    }
    // the known numbers: Alice +3, Bob +1 in the last day; Fay -3 over all time, nothing in the week
    expect(((await summary(BOB)).pnl as Record<string, Json>)['24h']).toEqual({ profit: '1000000', trades: 2 })
    expect(((await summary(FAY)).pnl as Record<string, Json | null>)['1w']).toBeNull()
    expect(((await summary(FAY)).pnl as Record<string, Json>).all!.profit).toBe('-3000000')
  })

  it('does not rank a pool, and answers an address never seen with zeros', async () => {
    const p = await summary(POOL)
    expect(p.trades).toBe(1)
    expect(Object.values(p.pnl as Json).every((x) => x === null)).toBe(true)
    expect(await summary(DAN)).toMatchObject({ trades: 0, launches: 0, calls: 0, followers: 0, firstSeen: null, pnl: { '24h': null, '1w': null, '1m': null, all: null } })
    expect((await get('/v1/accounts/NOTANADDRESS/summary')).status).toBe(400)
  })
})
