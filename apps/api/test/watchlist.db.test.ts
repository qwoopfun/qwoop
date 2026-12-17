import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { SESSION_COOKIE, createSession } from '../src/session.js'

/**
 * /v1/me/watchlist against a throwaway Postgres: exactly the watched launches, however many newer
 * launches there are (it used to read the newest 100 and filter them, so an older watched launch
 * went missing).
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const OLD = 5n // a factory of before
const F = 7n
const ME = 'W'.repeat(58)
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-watchlist-test' })
let db: QwoopDb
let app: FastifyInstance
let cookie: string

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  // 130 launches on the current factory, #1 the oldest; and #1 of the old factory, older still
  const launches = [{ factory_app_id: OLD, launch_id: 1n, round: 1n }, ...Array.from({ length: 130 }, (_, i) => ({ factory_app_id: F, launch_id: BigInt(i + 1), round: BigInt(10 + i) }))]
  await db
    .insertInto('launches')
    .values(launches.map((l) => ({ factory_app_id: l.factory_app_id, launch_id: l.launch_id, asset_id: l.factory_app_id * 1_000n + l.launch_id, creator: 'C'.repeat(58), name: `Token ${l.factory_app_id}/${l.launch_id}`, unit_name: 'TOK', url: '', creator_deposit: 0n, launch_round: l.round, launch_txid: `L${l.factory_app_id}-${l.launch_id}`, launched_at: new Date(), status: 'curve' as const })))
    .execute()
  await db
    .insertInto('curves')
    .values(launches.map((l) => ({ factory_app_id: l.factory_app_id, launch_id: l.launch_id, token_reserve: 900_000_000_000_000n, price: '0.000002', last_round: l.round })))
    .execute()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [OLD, F], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
  cookie = `${SESSION_COOKIE}=${(await createSession(db, ME, 'test', Buffer.alloc(32))).token}`
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

const watchlist = async () => {
  const r = await app.inject({ method: 'GET', url: '/v1/me/watchlist', headers: { cookie } })
  expect(r.statusCode).toBe(200)
  return (r.json().launches as { factoryAppId: string; launchId: string }[]).map((l) => `${l.factoryAppId}/${l.launchId}`)
}

describe('/v1/me/watchlist', () => {
  it('is empty with nothing watched', async () => {
    expect(await watchlist()).toEqual([])
  })

  it('gives every watched launch, the oldest too, newest first, and nothing else', async () => {
    await db
      .insertInto('watchlists')
      .values([
        { address: ME, factory_app_id: F, launch_id: 1n },
        { address: ME, factory_app_id: F, launch_id: 130n },
        { address: ME, factory_app_id: F, launch_id: 20n },
        { address: ME, factory_app_id: OLD, launch_id: 1n },
      ])
      .execute()
    // another wallet's watchlist is not mine
    await db.insertInto('accounts').values({ address: 'O'.repeat(58) }).execute()
    await db.insertInto('watchlists').values({ address: 'O'.repeat(58), factory_app_id: F, launch_id: 50n }).execute()
    expect(await watchlist()).toEqual(['7/130', '7/20', '7/1', '5/1'])
  })

  it('a launch id watched on one factory is not the same id on the other', async () => {
    await db.deleteFrom('watchlists').where('address', '=', ME).where('factory_app_id', '=', F).where('launch_id', '=', 1n).execute()
    expect(await watchlist()).toEqual(['7/130', '7/20', '5/1'])
  })
})
