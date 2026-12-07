import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'

/** The profile's Followers and Following lists (7 Dec): /v1/accounts/:address/follows, against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

// valid Algorand addresses (the route checks the checksum)
const ME = '5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA'
const A = 'RIVA7IW4GABEUIL67JV6HUOZGE72GGUJVNBVFQ2DXRKDLFVLXFZ5ZA5TYQ'
const B = 'HYX7ULEEYW3L47CZOLXD6T3Y5MFDVVELNON7ROTNCSISAFCVFJMAW43AYI'
const C = 'U4PFZ2CNCNWP2ZGEMPMO35MAUV6SQFMAWEPH3XGTOENK4NAWMWGHOVZT4Y'
const D = 'MIDHAOQWHIX4DB3N2CQQAQBZSJ242EZLURQVMGOO2JQAPOZW4GKIA5CSHE'

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-follows-test' })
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
  const now = new Date()
  await db
    .insertInto('accounts')
    .values([ME, A, B, C, D].map((address) => ({ address, created_at: now, last_seen_at: now, nfd: null, banned_at: address === C ? now : null })))
    .execute()
  // A, B, C (banned) and D follow ME, one minute apart; ME follows A
  const at = (m: number) => new Date(Date.UTC(2026, 11, 7, 12, m))
  await db
    .insertInto('follows')
    .values([
      { follower: A, followee: ME, created_at: at(1) },
      { follower: B, followee: ME, created_at: at(2) },
      { follower: C, followee: ME, created_at: at(3) },
      { follower: D, followee: ME, created_at: at(4) },
      { follower: ME, followee: A, created_at: at(5) },
    ])
    .execute()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/accounts/:address/follows', () => {
  it('lists the followers latest first, without banned wallets, and pages on', async () => {
    const r = await get(`/v1/accounts/${ME}/follows?kind=followers&limit=2`)
    expect(r.status).toBe(200)
    expect(r.body.accounts.map((x: Json) => x.address)).toEqual([D, B])
    expect(r.body.accounts[0].at).toBe(Date.UTC(2026, 11, 7, 12, 4) / 1000)
    expect(r.body.next).toMatch(/^\d+\.[A-Z2-7]{58}$/)
    const p2 = await get(`/v1/accounts/${ME}/follows?kind=followers&limit=2&before=${r.body.next}`)
    expect(p2.body.accounts.map((x: Json) => x.address)).toEqual([A])
    expect(p2.body.next).toBeNull()
  })

  it('lists whom the wallet follows, and refuses a bad cursor or address', async () => {
    expect((await get(`/v1/accounts/${ME}/follows?kind=following`)).body.accounts.map((x: Json) => x.address)).toEqual([A])
    expect((await get(`/v1/accounts/${B}/follows?kind=following`)).body.accounts.map((x: Json) => x.address)).toEqual([ME])
    // a banned wallet's follows are its own to see; it never shows up in anyone else's list
    expect((await get(`/v1/accounts/${A}/follows?kind=followers`)).body.accounts.map((x: Json) => x.address)).toEqual([ME])
    expect((await get(`/v1/accounts/${ME}/follows?before=nope`)).status).toBe(400)
    expect((await get('/v1/accounts/NOTANADDRESS/follows')).status).toBe(400)
  })
})
