import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { SESSION_COOKIE, createSession } from '../src/session.js'

/**
 * GET /v1/referrals/:address is public and must never write (review 16 Dec, package 2): a scraper
 * walking addresses used to fill referral_codes, one row per GET. A code is created only for the
 * wallet signed in, by POST /v1/referrals/code.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-referrals-test' })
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
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

const codes = async () => Number((await db.selectFrom('referral_codes').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n)

describe('referral codes', () => {
  it('GET never creates a code: an address without one reads code null', async () => {
    const stranger = algosdk.generateAccount().addr.toString()
    const r = await app.inject({ method: 'GET', url: `/v1/referrals/${stranger}` })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ address: stranger, code: null, earnedMicro: '0' })
    expect(await codes()).toBe(0)
  })

  it("POST creates the signed-in wallet's code once; GET then shows it", async () => {
    expect((await app.inject({ method: 'POST', url: '/v1/referrals/code', headers: { origin: ORIGIN } })).statusCode).toBe(401)
    const me = algosdk.generateAccount().addr.toString()
    const { token } = await createSession(db, me, 'test', Buffer.alloc(32))
    const post = () => app.inject({ method: 'POST', url: '/v1/referrals/code', headers: { origin: ORIGIN }, cookies: { [SESSION_COOKIE]: token } })
    const first = await post()
    expect(first.statusCode).toBe(200)
    const code = first.json().code as string
    expect(code).toMatch(/^[a-z2-7]{8}$/)
    expect(first.json().address).toBe(me)
    // the same code on every call, one row
    expect((await post()).json().code).toBe(code)
    expect(await codes()).toBe(1)
    expect((await app.inject({ method: 'GET', url: `/v1/referrals/${me}` })).json().code).toBe(code)
    expect((await app.inject({ method: 'GET', url: `/v1/referrals/code/${code}` })).json()).toEqual({ code, address: me })
  })
})
