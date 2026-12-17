import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/**
 * GET /v1/locks/assets/:assetId must not spend Nodely's quota on ids nobody locked (review 16 Dec,
 * package 2): the database is asked first, algod only for an ASA with locks the database knows
 * nothing else about, and the route has its own per-client limit. algod is a counting fake here.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const FACTORY = 7n
const LOCKER = 77n
const LAUNCH_ASSET = 1_001n
const MARKET_ASSET = 2_002n
const LOCKED_ASSET = 3_003n
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-locks-quota-test' })
let db: QwoopDb
let app: FastifyInstance
const assetReads: bigint[] = []

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 1n, asset_id: LAUNCH_ASSET, creator: 'C'.repeat(58), name: 'Outside Cat', unit_name: 'OCAT', url: '', creator_deposit: 0n, launch_round: 10n, launch_txid: 'L1', launched_at: new Date(), status: 'curve' }).execute()
  await db.insertInto('market_assets').values({ asset_id: MARKET_ASSET, name: 'Market Coin', unit_name: 'MKT', decimals: 2, total: '1000000', creator: null, manager: null, reserve: null, freeze: null, clawback: null }).execute()
  await db
    .insertInto('locks')
    .values({ locker_app_id: LOCKER, lock_id: 0n, owner: 'O'.repeat(58), asset_id: LOCKED_ASSET, amount: '500', unlock_at: new Date(Date.now() + 86_400_000), created_at: new Date(), lock_txid: 'TX0', lock_round: 20n, extended_txid: null, extended_round: null })
    .execute()
  const algorand = AlgorandClient.defaultLocalNet()
  // the node, faked: every asset read is counted; the locker's holding answers at once
  const algod = algorand.client.algod as unknown as Record<string, unknown>
  algod.getAssetByID = (id: number | bigint) => ({
    do: async () => {
      assetReads.push(BigInt(id))
      return { params: { name: 'Locked Coin', unitName: 'LCK', decimals: 0, total: 10_000n, clawback: undefined, freeze: undefined, defaultFrozen: false } }
    },
  })
  algod.accountAssetInformation = () => ({ do: async () => ({ assetHolding: { amount: 500n } }) })
  app = await buildApp({
    db,
    algorand,
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, lockerAppId: LOCKER, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

const get = (url: string, ip = '10.0.0.1') => app.inject({ method: 'GET', url, remoteAddress: ip })

describe('GET /v1/locks/assets/:assetId and the node quota', () => {
  it('asks algod nothing for an id nobody locked, a Qwoop launch or a Terminal asset', async () => {
    assetReads.length = 0
    const random = await get('/v1/locks/assets/987654321')
    expect(random.statusCode).toBe(200)
    expect(random.json()).toMatchObject({ enabled: true, openLocks: 0, totalLocked: '0', locks: [], asset: { known: false } })
    const launch = await get(`/v1/locks/assets/${LAUNCH_ASSET}`)
    expect(launch.json().asset).toMatchObject({ known: true, decimals: 6, qwoop: { factoryAppId: FACTORY.toString(), launchId: '1' } })
    const market = await get(`/v1/locks/assets/${MARKET_ASSET}`)
    expect(market.json().asset).toMatchObject({ known: true, name: 'Market Coin', decimals: 2, clawback: false })
    expect(assetReads).toEqual([])
  })

  it('reads an ASA with locks from algod once, then from its cache', async () => {
    assetReads.length = 0
    const r = await get(`/v1/locks/assets/${LOCKED_ASSET}`, '10.0.0.2')
    expect(r.json()).toMatchObject({ openLocks: 1, totalLocked: '500', asset: { known: true, name: 'Locked Coin' } })
    // another URL (no read-cache hit): the facts come from the 5-minute cache
    await get(`/v1/locks/assets/${LOCKED_ASSET}?state=all`, '10.0.0.2')
    expect(assetReads).toEqual([LOCKED_ASSET])
  })

  it('limits one client to 30 reads a minute', async () => {
    const codes: number[] = []
    for (let i = 0; i < 31; i++) codes.push((await get(`/v1/locks/assets/${5_000 + i}`, '10.9.9.9')).statusCode)
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true)
    expect(codes[30]).toBe(429)
    // another client is not affected
    expect((await get('/v1/locks/assets/6000', '10.8.8.8')).statusCode).toBe(200)
  })
})
