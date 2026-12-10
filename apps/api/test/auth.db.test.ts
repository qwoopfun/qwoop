import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { newNonce, signInNote } from '../src/session.js'

/** Sign-in refusals (10 Dec): each one has its own code, and none of them needs a node. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const DOMAIN = 'qwoop.test'
const GENESIS = new Uint8Array(32).fill(7)
const me = algosdk.generateAccount()
const ME = me.addr.toString()

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-auth-test' })
let db: QwoopDb
let app: FastifyInstance

const verify = (body: unknown) =>
  app.inject({ method: 'POST', url: '/v1/auth/verify', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })

async function nonce(): Promise<string> {
  const n = newNonce()
  await db.insertInto('auth_nonces').values({ nonce: n, address: ME, domain: DOMAIN, expires_at: new Date(Date.now() + 600_000) }).execute()
  return n
}
const signInTxn = (n: string, fee = 0) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: ME,
    receiver: ME,
    amount: 0,
    note: new TextEncoder().encode(signInNote(DOMAIN, ME, n)),
    suggestedParams: { fee, flatFee: true, firstValid: 1, lastValid: 1000, genesisHash: GENESIS, genesisID: 'test', minFee: 0 },
  })
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')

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
    config: { origins: [ORIGIN], domain: DOMAIN, genesisHash: b64(GENESIS), factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/auth/verify refusals', () => {
  it('names a request without the signed transaction', async () => {
    const r = await verify({ nonce: await nonce() })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe('invalid_request')
  })
  it('names an unknown nonce', async () => {
    const r = await verify({ nonce: newNonce(), signedTxn: b64(signInTxn(newNonce()).signTxn(me.sk)) })
    expect(r.statusCode).toBe(401)
    expect(r.json().error).toBe('nonce_invalid')
  })
  it('names bytes that are not a signed transaction (an unsigned one sent back)', async () => {
    const n = await nonce()
    const r = await verify({ nonce: n, signedTxn: b64(algosdk.encodeUnsignedTransaction(signInTxn(n))) })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toBe('signed_txn_invalid')
  })
  it('names a sign-in the wallet changed (a fee added)', async () => {
    const n = await nonce()
    const r = await verify({ nonce: n, signedTxn: b64(signInTxn(n, 1000).signTxn(me.sk)) })
    expect(r.statusCode).toBe(401)
    expect(r.json().error).toBe('sign_in_txn_mismatch')
  })
})
