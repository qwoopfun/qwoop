import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type Alert, watchOps } from '../src/ops.js'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/**
 * The public read cache (routes/public.ts): the launch reads every token page repeats are answered
 * from memory while the hub's data version has not moved. Its routes are matched with the plugin's
 * /v1 prefix (it never hit before: req.routeOptions.url carries the prefix).
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const FACTORY = 7n
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-read-cache-test' })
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
  await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 1n, asset_id: 1_001n, creator: 'C'.repeat(58), name: 'Outside Cat', unit_name: 'OCAT', url: '', creator_deposit: 0n, launch_round: 10n, launch_txid: 'L1', launched_at: new Date(), status: 'curve' }).execute()
  await db.insertInto('curves').values({ factory_app_id: FACTORY, launch_id: 1n, token_reserve: 900_000_000_000_000n, price: '0.000002', last_round: 10n }).execute()
  // the default read cache (no readCacheMs): what production runs
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

const get = (url: string) => app.inject({ method: 'GET', url })

describe('the public read cache', () => {
  it('answers a second identical read from memory, and reads again once the data version moves', async () => {
    const first = await get('/v1/launches/1')
    expect(first.statusCode).toBe(200)
    expect(first.headers['x-qwoop-cache']).toBeUndefined()
    expect(first.json().launch.name).toBe('Outside Cat')

    // the indexer writes, but the hub has not seen it yet: the same answer, from the cache
    await db.updateTable('launches').set({ name: 'Inside Cat' }).where('launch_id', '=', 1n).execute()
    const second = await get('/v1/launches/1')
    expect(second.headers['x-qwoop-cache']).toBe('hit')
    expect(second.body).toBe(first.body)
    expect(second.headers['content-type']).toContain('application/json')
    expect(second.headers['cache-control']).toBe(first.headers['cache-control'])

    // the hub sees the commit: the version moves and the next read comes from the database
    app.hub.version++
    const third = await get('/v1/launches/1')
    expect(third.headers['x-qwoop-cache']).toBeUndefined()
    expect(third.json().launch.name).toBe('Inside Cat')
    expect((await get('/v1/launches/1')).headers['x-qwoop-cache']).toBe('hit')
  })

  it('keys on the whole URL and covers the list, never a route outside its set', async () => {
    expect((await get('/v1/launches?sort=new')).headers['x-qwoop-cache']).toBeUndefined()
    expect((await get('/v1/launches?sort=new')).headers['x-qwoop-cache']).toBe('hit')
    expect((await get('/v1/launches?sort=trending')).headers['x-qwoop-cache']).toBeUndefined()
    // a 404 is not kept
    expect((await get('/v1/launches/99')).statusCode).toBe(404)
    expect((await get('/v1/launches/99')).headers['x-qwoop-cache']).toBeUndefined()
    await get('/v1/status')
    expect((await get('/v1/status')).headers['x-qwoop-cache']).toBeUndefined()
  })
})

describe('the healthcheck', () => {
  it('answers ok after one database round trip, never cached, and 503 once the database is gone', async () => {
    const ok = await get('/v1/health')
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true })
    expect(ok.headers['cache-control']).toBe('no-store')
    // a pool that cannot reach its database: the healthcheck fails fast instead of hanging the deploy
    const deadPool = createPool({ connectionString: 'postgres://postgres:x@127.0.0.1:1/none', max: 1, applicationName: 'qwoop-health-dead' })
    const dead = await buildApp({
      db: createDb(deadPool),
      algorand: AlgorandClient.defaultLocalNet(),
      config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt' },
    })
    // the API watch on the real app (as main.ts adds it, after buildApp and before ready): it must see the
    // answers of the /v1 routes' plugin
    const alerts: Alert[] = []
    const watch = watchOps(dead, (a) => void alerts.push(a), [])
    try {
      // ten checks at once, as a flood on the open origin would send them: one connection attempt in all
      let connects = 0
      const connect = deadPool.connect.bind(deadPool)
      ;(deadPool as { connect: unknown }).connect = (...a: unknown[]) => {
        connects++
        return (connect as (...x: unknown[]) => unknown)(...a)
      }
      const rs = await Promise.all(Array.from({ length: 10 }, () => dead.inject({ method: 'GET', url: '/v1/health' })))
      for (const r of rs) {
        expect(r.statusCode).toBe(503)
        expect(r.json()).toEqual({ ok: false })
        expect(r.headers['cache-control']).toBe('no-store')
      }
      expect(connects).toBe(1)
      watch.check(Date.now())
      expect(alerts.map((a) => a.kind)).toEqual(['api_5xx_burst'])
      expect(alerts[0]?.top).toEqual(['/v1/health 10'])
    } finally {
      await dead.close()
      await deadPool.end()
    }
  })
})
