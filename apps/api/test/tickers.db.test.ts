import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/** Shared tickers (A5, 7 Dec): /v1/tickers/:ticker and the search's order, against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const F = 7n
const A = (c: string) => c.repeat(58)
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-tickers-test' })
let db: QwoopDb
let app: FastifyInstance
type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const get = async (url: string) => {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.json() as Json }
}

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  // three FROGs (the second furthest along its curve), one graduated SILVIO and a FROGGY the search also finds
  const rows: [bigint, string, string, string, 'curve' | 'graduated', bigint][] = [
    [1n, 'Frog One', 'FROG', '2026-12-01T10:00:00Z', 'curve', 4_000_000_000n],
    [2n, 'Frog Two', 'frog', '2026-12-02T10:00:00Z', 'curve', 20_000_000_000n],
    [3n, 'Frog Three', 'FROG', '2026-12-03T10:00:00Z', 'curve', 1_000_000_000n],
    [4n, 'Froggy', 'FROGGY', '2026-12-04T10:00:00Z', 'curve', 30_000_000_000n],
    [5n, 'Silvio', 'SILVIO', '2026-12-05T10:00:00Z', 'graduated', 0n],
  ]
  for (const [id, name, unit, at, status, real] of rows) {
    await db
      .insertInto('launches')
      .values({ factory_app_id: F, launch_id: id, asset_id: 100n + id, creator: A(String.fromCharCode(64 + Number(id))), name, unit_name: unit, url: '', creator_deposit: 0n, launch_round: id * 10n, launch_txid: `L${id}`, launched_at: new Date(at), status })
      .execute()
    await db.insertInto('curves').values({ factory_app_id: F, launch_id: id, real_algo: real, token_reserve: 700_000_000_000_000n, price: '0.00002', last_round: id * 10n }).execute()
  }
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [F], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/tickers/:ticker', () => {
  it('lists every launch with the ticker in any case, oldest first, with its progress', async () => {
    const r = await get('/v1/tickers/frog')
    expect(r.status).toBe(200)
    expect(r.body.ticker).toBe('FROG')
    expect(r.body.launches.map((x: Json) => [x.assetId, x.progressBps])).toEqual([
      ['101', 1_000],
      ['102', 5_000],
      ['103', 250],
    ])
    expect((await get('/v1/tickers/SILVIO')).body.launches[0]).toMatchObject({ assetId: '105', status: 'graduated', progressBps: 10_000 })
    expect((await get('/v1/tickers/NONE')).body.launches).toEqual([])
    expect((await get('/v1/tickers/bad%20one')).status).toBe(400)
  })
})

describe('links on the lists', () => {
  it('sends each row its links, and socials=1 keeps only tokens with some (not set by a banned wallet)', async () => {
    const now = new Date()
    await db.insertInto('accounts').values([
      { address: A('B'), created_at: now, last_seen_at: now, nfd: null, banned_at: null },
      { address: A('C'), created_at: now, last_seen_at: now, nfd: null, banned_at: now },
    ]).execute()
    await db.insertInto('token_links').values([
      { asset_id: 102n, website: null, x: 'frogtwo', telegram: 'frogtwo_chat', discord: null, updated_by: A('B'), updated_at: now },
      { asset_id: 103n, website: 'https://frog3.example', x: null, telegram: null, discord: null, updated_by: A('C'), updated_at: now },
      { asset_id: 105n, website: 'https://silvio.example', x: null, telegram: null, discord: null, updated_by: null, updated_at: now },
    ]).execute()
    const all = (await get('/v1/launches?sort=new&limit=10')).body.launches as Json[]
    const links = Object.fromEntries(all.map((x) => [x.assetId, x.links]))
    expect(links['102']).toEqual({ website: null, x: 'frogtwo', telegram: 'frogtwo_chat', discord: null })
    expect(links['103']).toBeNull()
    expect(links['101']).toBeNull()
    expect(links['105']).toMatchObject({ website: 'https://silvio.example' })
    const only = (await get('/v1/launches?sort=new&limit=10&socials=1')).body.launches as Json[]
    expect(only.map((x) => x.assetId)).toEqual(['105', '102'])
  })
})

describe('the search', () => {
  it('puts the exact ticker first, the furthest along first among those, then the rest', async () => {
    const r = await get('/v1/launches?q=frog&sort=new')
    expect(r.body.launches.map((x: Json) => x.assetId)).toEqual(['102', '101', '103', '104'])
  })
})
