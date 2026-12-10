import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { NameService } from '../src/names.js'

/** The buyback's burns (GET /v1/burns) against a throwaway Postgres; the chain facts are left out (no node). */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const C = algosdk.generateAccount().addr.toString()
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-burns-test' })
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
  const at = (m: number) => new Date(Date.now() - m * 60_000)
  await db.insertInto('pokes').values([
    { txid: 'T1', event_index: 0, caller: C, treasury_cut: 100n, spent: 400n, on_curve: false, burned: 1_000n, reward: 0n, round: 10n, block_time: at(90) },
    { txid: 'T2', event_index: 0, caller: C, treasury_cut: 50n, spent: 200n, on_curve: false, burned: 0n, reward: 0n, round: 20n, block_time: at(60) },
    { txid: 'T3', event_index: 0, caller: C, treasury_cut: 100n, spent: 400n, on_curve: false, burned: 900n, reward: 0n, round: 30n, block_time: at(5) },
  ]).execute()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    names: new NameService(undefined),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [1n], buybackAppId: 999_999_999n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('GET /v1/burns', () => {
  it('lists the burns newest first with their totals and hours, and pages with before', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/burns?limit=1' })
    expect(r.statusCode).toBe(200)
    const b = r.json()
    expect(b.totals).toEqual({ burns: 2, spent: '1000', burned: '1900', treasuryCut: '250', lpSpend: '0' })
    expect(b.liquidity).toBeNull() // no second buyback configured
    expect(b.burns.map((x: { txid: string }) => x.txid)).toEqual(['T3'])
    expect(b.next).toBe('30')
    expect(b.hourly.length).toBeGreaterThan(0)
    const older = (await app.inject({ method: 'GET', url: `/v1/burns?limit=5&before=${b.next}` })).json()
    expect(older.burns.map((x: { txid: string }) => x.txid)).toEqual(['T1'])
    expect(older.next).toBeNull()
  })

  it('serves the dollar price route (null without a deep USDC pool)', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/market/algo-usd' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ algoUsd: null })
  })

  it("adds the second buyback's pokes and its locked liquidity (chain figures null without a node)", async () => {
    const V2 = 777n
    const at = new Date(Date.now() - 2 * 60_000)
    await db.insertInto('pokes').values({
      txid: 'V1', event_index: 0, caller: C, treasury_cut: 40n, spent: 300n, on_curve: false, burned: 500n, reward: 30n, round: 40n, block_time: at,
      buyback_app_id: V2, burn_spend: 150n, lp_spend: 150n, lp_added: 12n,
    }).execute()
    await db.insertInto('buyback_harvests').values([
      { txid: 'H1', event_index: 0, buyback_app_id: V2, caller: C, lp_removed: 2n, algo: 60n, burned: 80n, round: 41n, block_time: at },
      // another app's harvest is not this buyback's
      { txid: 'H2', event_index: 0, buyback_app_id: 888n, caller: C, lp_removed: 9n, algo: 999n, burned: 999n, round: 42n, block_time: at },
    ]).execute()
    const app2 = await buildApp({
      db,
      algorand: AlgorandClient.defaultLocalNet(),
      names: new NameService(undefined),
      config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [1n], buybackAppId: 999_999_999n, buybackV2AppId: V2, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
    })
    try {
      const b = (await app2.inject({ method: 'GET', url: '/v1/burns?limit=1' })).json()
      expect(b.totals).toEqual({ burns: 3, spent: '1300', burned: '2400', treasuryCut: '290', lpSpend: '150' })
      expect(b.burns[0]).toMatchObject({ txid: 'V1', buybackAppId: '777', burnSpend: '150', lpSpend: '150' })
      expect(b.liquidity).toMatchObject({
        buybackAppId: '777',
        added: { algo: '150', lp: '12' },
        harvested: { count: 1, algo: '60', burned: '80' },
        // the node is not there: the pool share is unknown, never a made-up zero
        algo: null,
        tokens: null,
      })
      // the first buyback's rows say so
      const older = (await app2.inject({ method: 'GET', url: '/v1/burns?limit=5&before=40' })).json()
      expect(older.burns.map((x: { buybackAppId: string | null }) => x.buybackAppId)).toEqual([null, null])
    } finally {
      await app2.close()
    }
  })
})
