import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, assetsToFetch, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { REAL_ASSETS } from '@qwoop/market'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/** GET /v1/real-assets against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const A = (c: string) => c.repeat(58)
const pool = createPool({ connectionString: DB_URL, max: 3, applicationName: 'qwoop-real-test' })
let db: QwoopDb
let app: FastifyInstance
const USDC = 31_566_704n
const EURQ = 2_768_422_954n
const GOLD = 246_516_580n

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('market_assets').values([
    { asset_id: USDC, name: 'USDC', unit_name: 'USDC', decimals: 6, total: '18446744073709551615', creator: A('C'), manager: A('M'), reserve: A('R'), freeze: A('F'), clawback: null, reserve_balance: '18446743973709551615', reserve_balance_at: new Date(), history_at: new Date() },
    // its reserve was not read yet
    { asset_id: EURQ, name: 'EURQ', unit_name: 'EURQ', decimals: 6, total: '10000000', creator: A('C'), manager: A('M'), reserve: A('R'), freeze: A('F'), clawback: A('K') },
  ]).execute()
  await db.insertInto('market_pools').values({ pool: A('P'), asset_id: USDC, app_id: 9n, reserve_asset: '1000000', reserve_algo: 10_000_000n, price: '10', trades: 1n, volume_micro: '1', first_round: 1n, first_trade_at: new Date(), last_round: 1n, last_offset: 0, last_event: 0, last_trade_at: new Date() }).execute()
  await db.insertInto('market_asset_use').values({ asset_id: USDC, read_to: 9n, read_at: new Date(), complete: true, freezes: 3n, unfreezes: 1n, first_at: new Date(1), last_at: new Date(2) }).execute()
  app = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 } })
})
afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/real-assets', () => {
  it('gives every listed asset with its sources, and the chain beside it once it was read', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/real-assets' })
    expect(r.statusCode).toBe(200)
    const by = new Map((r.json() as { assets: { assetId: string; chain: Record<string, unknown> | null; status: string }[] }).assets.map((a) => [a.assetId, a]))
    expect(by.size).toBe(REAL_ASSETS.length)
    expect(by.get(USDC.toString())!.chain).toMatchObject({ circulating: '100000', now: { manager: true, freeze: true, clawback: false }, historyRead: true, lastChange: null, pool: { price: '10', reserveAlgo: '10000000' }, used: { freezes: 3, unfreezes: 1 } })
    // no reserve read: no supply, rather than the whole total; no pool
    expect(by.get(EURQ.toString())!.chain).toMatchObject({ circulating: null, pool: null, used: { complete: false } })
    expect(by.get(GOLD.toString())).toMatchObject({ status: 'ending', chain: null })
  })
  it('the indexer reads the listed assets that no pool brought in', async () => {
    const ids = REAL_ASSETS.map((a) => a.id)
    const due = await assetsToFetch(db, 50, ids)
    expect(due).toHaveLength(ids.length - 2)
    expect(due).toContain(GOLD)
    expect(await assetsToFetch(db, 50)).toEqual([])
  })
})
