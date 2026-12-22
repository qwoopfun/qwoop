import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/** Who controls an asset, over the API, against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const A = (c: string) => c.repeat(58)
const pool = createPool({ connectionString: DB_URL, max: 3, applicationName: 'qwoop-control-test' })
let db: QwoopDb
let app: FastifyInstance
const get = async (url: string) => {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.json() as Record<string, any>, headers: r.headers } // eslint-disable-line @typescript-eslint/no-explicit-any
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
  const asset = (asset_id: bigint, o = {}) => ({ asset_id, name: `T${asset_id}`, unit_name: 'T', decimals: 6, total: '1000', creator: A('C'), manager: A('M'), reserve: null, freeze: null, clawback: null, ...o })
  await db.insertInto('market_assets').values([asset(1n, { history_at: new Date() }), asset(2n), asset(3n, { history_at: new Date() })]).execute()
  const row = (asset_id: bigint, round: bigint, field: 'freeze' | 'manager' | 'reserve', o: string, n: string | null) => ({ asset_id, round, intra: 0, step: 0, field, old: A(o), new: n === null ? null : A(n), txid: `TX${round}`, sender: A('M'), block_time: new Date(Number(round) * 1000) })
  await db.insertInto('market_asset_changes').values([row(1n, 10n, 'freeze', 'F', 'G'), row(1n, 20n, 'freeze', 'G', null), row(2n, 15n, 'manager', 'M', 'N'), row(3n, 30n, 'reserve', 'R', 'S')]).execute()
  // 1: a wallet frozen by hand and one by a contract, one of them opened again, and one clawback; 3 (hidden) used too; 4 can, never read
  await db.insertInto('market_assets').values([asset(4n, { freeze: A('F'), history_at: new Date() }), asset(5n, { history_at: new Date() })]).execute()
  await db.insertInto('market_asset_use').values([
    { asset_id: 1n, read_to: 99n, read_at: new Date(), complete: true, freezes: 2n, freezes_contract: 1n, unfreezes: 1n, clawbacks: 1n, clawed_back: '40', first_at: new Date(10_000), last_at: new Date(20_000) },
    { asset_id: 3n, read_to: 99n, read_at: new Date(), complete: true, freezes: 1n, first_at: new Date(30_000), last_at: new Date(30_000) },
  ]).execute()
  await db.insertInto('market_asset_wallets').values([{ asset_id: 1n, wallet: A('X'), frozen: false, ever_frozen: true, round: 12n }, { asset_id: 1n, wallet: A('Y'), frozen: true, ever_frozen: true, round: 11n }]).execute()
  await db.insertInto('market_asset_use_log').values([{ asset_id: 1n, round: 13n, intra: 0, step: 0, kind: 'clawback', wallet: A('Y'), receiver: A('T'), amount: '40', contract: false, sender: A('K'), txid: 'TXC', block_time: new Date(13_000) }]).execute()
  await db.insertInto('moderation').values({ target: 'launch', target_id: '3', action: 'hide', label: null, reason: 'test', moderator: A('M') }).execute()
  app = await buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 } })
})
afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/assets/:assetId/control', () => {
  it('gives the addresses now and every change, newest first, the dropped ones marked final', async () => {
    const r = await get('/v1/assets/1/control')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ assetId: '1', complete: true, now: { creator: A('C'), manager: A('M'), freeze: null, destroyed: false } })
    expect(r.body.changes).toMatchObject([{ field: 'freeze', from: A('G'), to: null, final: true, round: 20, txid: 'TX20' }, { from: A('F'), to: A('G'), final: false, round: 10 }])
    expect(r.headers['cache-control']).toContain('public')
  })
  it('says when the history is not read yet, and 404 or 400 for what it does not know', async () => {
    expect((await get('/v1/assets/2/control')).body.complete).toBe(false)
    expect((await get('/v1/assets/99/control')).status).toBe(404)
    expect((await get('/v1/assets/1;drop/control')).status).toBe(400)
  })
})

describe('/v1/control/changes', () => {
  it('lists the latest over every asset, a hidden one left out, and pages back by round', async () => {
    const r = await get('/v1/control/changes?limit=2')
    expect(r.body.changes.map((c: { assetId: string; round: number }) => [c.assetId, c.round])).toEqual([['1', 20], ['2', 15]])
    expect((await get('/v1/control/changes?beforeRound=15')).body.changes).toHaveLength(1)
    expect((await get('/v1/control/changes?limit=1000')).status).toBe(400)
  })
})

describe('what was done with the freeze and the clawback', () => {
  it('counts per asset, wallets by their last state, the latest use with its transaction', async () => {
    const u = (await get('/v1/assets/1/control')).body.used
    expect(u).toMatchObject({ complete: true, freezes: 2, unfreezes: 1, clawbacks: 1, byContract: { freezes: 1, unfreezes: 0, clawbacks: 0 }, clawedBack: '40', walletsFrozen: 2, walletsFrozenNow: 1 })
    expect(u.latest).toMatchObject([{ kind: 'clawback', wallet: A('Y'), to: A('T'), amount: '40', byContract: false, txid: 'TXC' }])
  })
  it('null when it never had either address; not complete while it was not read', async () => {
    expect((await get('/v1/assets/5/control')).body.used).toBeNull()
    expect((await get('/v1/assets/4/control')).body.used).toMatchObject({ complete: false, readAt: null, latest: [] })
  })
  it('/v1/control/uses lists the assets where it was used, a hidden one left out', async () => {
    const r = await get('/v1/control/uses')
    expect(r.body.assets.map((x: { assetId: string }) => x.assetId)).toEqual(['1'])
    expect(r.body.assets[0].used).toMatchObject({ freezes: 2, walletsFrozenNow: 1 })
    expect((await get('/v1/control/uses?limit=0')).status).toBe(400)
  })
})
