import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'

/**
 * The indexer's round sent with the lists (routes/public.ts indexedRound): the same value /status
 * gives, read from qwoop.indexer_state alone. A list never costs an algod call (Nodely's quota);
 * only /status asks the node for the chain's round.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const FACTORY = 7n
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-indexed-round-test' })
const algorand = AlgorandClient.defaultLocalNet()
let db: QwoopDb
let app: FastifyInstance

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 1n, asset_id: 1_001n, creator: 'C'.repeat(58), name: 'Round Cat', unit_name: 'RCAT', url: '', creator_deposit: 0n, launch_round: 10n, launch_txid: 'L1', launched_at: new Date(), status: 'curve' }).execute()
  await db.insertInto('curves').values({ factory_app_id: FACTORY, launch_id: 1n, token_reserve: 900_000_000_000_000n, price: '0.000002', last_round: 10n }).execute()
  await db.insertInto('indexer_state').values({ name: 'main', last_round: 123n, updated_at: new Date(), heartbeat_at: new Date() }).execute()
  app = await buildApp({
    db,
    algorand,
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', releaseCommit: 'a'.repeat(40) },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

const get = (url: string) => app.inject({ method: 'GET', url })

describe('the indexed round of the lists', () => {
  it('comes from the database, with no algod call, and matches /status', async () => {
    const status = vi.spyOn(algorand.client.algod, 'status')
    const list = await get('/v1/launches?sort=new')
    expect(list.statusCode).toBe(200)
    expect(String(list.json().indexedRound)).toBe('123')
    const one = await get('/v1/launches/1')
    expect(String(one.json().indexedRound)).toBe('123')
    expect(status).not.toHaveBeenCalled()

    // the indexer moves: within STATUS_TTL_MS the last read is reused, then the database is read again
    await db.updateTable('indexer_state').set({ last_round: 130n }).where('name', '=', 'main').execute()
    app.hub.version++
    expect(String((await get('/v1/launches?sort=trending')).json().indexedRound)).toBe('123')
    await new Promise((r) => setTimeout(r, 2_100))
    app.hub.version++
    expect(String((await get('/v1/launches?sort=trending')).json().indexedRound)).toBe('130')
    expect(status).not.toHaveBeenCalled()

    // /status still asks the node for the chain's round, and gives the same indexed round
    const s = await get('/v1/status')
    expect(String(s.json().indexedRound)).toBe('130')
    // the public commit the API runs, for anyone tying it to reviewed code
    expect(s.json().release).toEqual({ api: 'a'.repeat(40) })
    expect(status).toHaveBeenCalled()
    status.mockRestore()
  })

  it('leaves the release out when the build is not a public one', async () => {
    const plain = await buildApp({
      db,
      algorand,
      config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt' },
    })
    try {
      const s = await plain.inject({ method: 'GET', url: '/v1/status' })
      expect(s.statusCode).toBe(200)
      expect('release' in s.json()).toBe(false)
    } finally {
      await plain.close()
    }
  })
})
