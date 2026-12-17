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

describe('/v1/auth/verify, hardened (A7, 16 Dec)', () => {
  const txnWith = (n: string, o: { lease?: Uint8Array; note?: Uint8Array }) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: ME,
      receiver: ME,
      amount: 0,
      note: o.note ?? new TextEncoder().encode(signInNote(DOMAIN, ME, n)),
      ...(o.lease ? { lease: o.lease } : {}),
      suggestedParams: { fee: 0, flatFee: true, firstValid: 1, lastValid: 1000, genesisHash: GENESIS, genesisID: 'test', minFee: 0 },
    })
  const failed = async (n: string, t: algosdk.Transaction) => {
    const r = await verify({ nonce: n, signedTxn: b64(t.signTxn(me.sk)) })
    expect([r.statusCode, r.json().error]).toEqual([401, 'sign_in_txn_mismatch'])
  }

  it('refuses a sign-in in a group', async () => {
    const n = await nonce()
    const t = txnWith(n, {})
    t.group = new Uint8Array(32).fill(1)
    await failed(n, t)
  })

  it('refuses a sign-in with a lease', async () => {
    const n = await nonce()
    await failed(n, txnWith(n, { lease: new Uint8Array(32).fill(2) }))
  })

  it('compares the note byte for byte: a BOM in front is not the same note', async () => {
    const n = await nonce()
    const note = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(signInNote(DOMAIN, ME, n), 'utf8')])
    expect(new TextDecoder().decode(note)).toBe(signInNote(DOMAIN, ME, n)) // what the old check saw
    await failed(n, txnWith(n, { note }))
  })

  it('makes no session for a banned account (needs LocalNet for the auth address)', async () => {
    await db.insertInto('accounts').values({ address: ME, banned_at: new Date() }).onConflict((c) => c.column('address').doUpdateSet({ banned_at: new Date() })).execute()
    try {
      const n = await nonce()
      const r = await verify({ nonce: n, signedTxn: b64(txnWith(n, {}).signTxn(me.sk)) })
      expect([r.statusCode, r.json().error]).toEqual([403, 'account_banned'])
      expect((await db.selectFrom('sessions').select('id').where('address', '=', ME).execute()).length).toBe(0)
      // and the nonce was not spent: the refusal comes first
      expect((await db.selectFrom('auth_nonces').select('used_at').where('nonce', '=', n).executeTakeFirstOrThrow()).used_at).toBeNull()
    } finally {
      await db.updateTable('accounts').set({ banned_at: null }).where('address', '=', ME).execute()
    }
    // the same account, unbanned, signs in
    const n = await nonce()
    const ok = await verify({ nonce: n, signedTxn: b64(txnWith(n, {}).signTxn(me.sk)) })
    expect([ok.statusCode, ok.json().address]).toEqual([200, ME])
  })

  it('asks the node for suggested params once for many nonces', async () => {
    const real = AlgorandClient.defaultLocalNet().client.algod
    let calls = 0
    const algod = new Proxy(real, {
      get(t, p) {
        if (p === 'getTransactionParams') calls++
        const v = Reflect.get(t, p, t) as unknown
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
      },
    })
    const cached = await buildApp({
      db,
      algorand: AlgorandClient.fromClients({ algod }),
      config: { origins: [ORIGIN], domain: DOMAIN, genesisHash: b64(GENESIS), factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
    })
    try {
      const ask = () => cached.inject({ method: 'POST', url: '/v1/auth/nonce', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify({ address: ME }) })
      const rs = await Promise.all([ask(), ask(), ask()])
      expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200])
      expect((await ask()).statusCode).toBe(200)
      expect(calls).toBe(1)
    } finally {
      await cached.close()
    }
  })
})
