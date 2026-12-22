import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { cleanBody } from '../src/routes/calls.js'
import { createSession } from '../src/session.js'
import { valueMicro } from '../src/social.js'
import { buyOfTx } from '../src/profile.js'

/** The one factory these launches live on (also the configured one). */
const FACTORY = 1n

/**
 * Calls, likes, follows and the leaderboard against a throwaway Postgres, with the chain tables
 * seeded by hand (no LocalNet needed): every number on a call is checked against the seeded trades.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
/** A real (checksummed) address per letter: the API refuses addresses with a bad checksum. */
const A = (c: string) => algosdk.encodeAddress(new Uint8Array(32).fill(c.charCodeAt(0)))
const CREATOR = A('C')
const ALICE = A('A') // Window share
const BOB = A('B') // bought and sold on the curve
const DAN = A('D') // holds nothing
const EVE = A('E') // deposit in an open Window
const FAY = A('F') // an old trade, ten days ago
const PRICE = '0.00002'

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-calls-test' })
let db: QwoopDb
let app: FastifyInstance
const cookie: Record<string, string> = {}

type Json = Record<string, unknown>
async function req(method: 'GET' | 'POST' | 'DELETE', url: string, who?: string, payload?: Json) {
  const r = await app.inject({ method, url, ...(payload ? { payload } : {}), headers: { origin: ORIGIN, ...(who ? { cookie: cookie[who]! } : {}) } })
  return { status: r.statusCode, body: r.json() as Json, headers: r.headers }
}

const ago = (s: number) => new Date(Date.now() - s * 1000)

async function seed(): Promise<void> {
  await db.insertInto('launches').values([
    { factory_app_id: FACTORY, launch_id: 1n, asset_id: 1_001n, creator: CREATOR, name: 'Slow Neon Frog', unit_name: 'FROG', url: 'ipfs://bafyfrog', creator_deposit: 0n, launch_round: 100n, launch_txid: 'L1', launched_at: ago(3_600), status: 'curve' },
    { factory_app_id: FACTORY, launch_id: 2n, asset_id: 2_002n, creator: CREATOR, name: 'Lucky Amber Koi', unit_name: 'KOI', url: '', creator_deposit: 0n, launch_round: 900n, launch_txid: 'L2', launched_at: ago(10), status: 'window' },
  ]).execute()
  await db.insertInto('curves').values([
    { factory_app_id: FACTORY, launch_id: 1n, token_reserve: 900_000_000_000_000n, price: PRICE, last_round: 300n },
    { factory_app_id: FACTORY, launch_id: 2n, token_reserve: 1_000_000_000_000_000n, price: '0.0000028', last_round: 900n },
  ]).execute()
  await db.insertInto('window_settlements').values({ factory_app_id: FACTORY, launch_id: 1n, txid: 'S1', event_index: 0, deposits: 10_000_000n, algo_spent: 9_000_000n, tokens: 600_000_000_000n, refund: 1_000_000n, fee_creator: 90_000n, fee_platform: 0n, fee_liquidity: 0n, real_algo: 9_000_000n, token_reserve: 1n, round: 110n, block_time: ago(3_000) }).execute()
  await db.insertInto('window_claims').values({ txid: 'WC1', event_index: 0, factory_app_id: FACTORY, launch_id: 1n, holder: ALICE, deposit: 10_000_000n, tokens: 600_000_000_000n, refund: 1_000_000n, locked: false, round: 111n }).execute()
  await db.insertInto('window_deposits').values([
    { txid: 'WD1', event_index: 0, factory_app_id: FACTORY, launch_id: 1n, depositor: ALICE, amount: 10_000_000n, wallet_total: 10_000_000n, window_total: 10_000_000n, round: 101n, block_time: ago(3_500) },
    { txid: 'WD2', event_index: 0, factory_app_id: FACTORY, launch_id: 2n, depositor: EVE, amount: 50_000_000n, wallet_total: 50_000_000n, window_total: 50_000_000n, round: 901n, block_time: ago(5) },
  ]).execute()
  const trade = { factory_app_id: FACTORY, launch_id: 1n, intra_round_offset: 0, price_after: PRICE, via: 'qwoop' as const }
  await db.insertInto('trades').values([
    { ...trade, txid: 'T0', event_index: 0, round: 110n, trader: null, side: 'buy', algo_micro: 9_000_000n, tokens: 600_000_000_000n, fee_creator: 90_000n, phase: 'window', block_time: ago(3_000) },
    { ...trade, txid: 'TF', event_index: 0, round: 120n, trader: FAY, side: 'buy', algo_micro: 5_000_000n, tokens: 100_000_000_000n, fee_creator: 50_000n, phase: 'curve', block_time: ago(10 * 86_400) },
    { ...trade, txid: 'T1', event_index: 0, round: 200n, trader: BOB, side: 'buy', algo_micro: 20_000_000n, tokens: 1_000_000_000_000n, fee_creator: 200_000n, phase: 'curve', block_time: ago(1_200) },
    { ...trade, txid: 'T2', event_index: 0, round: 250n, trader: BOB, side: 'sell', algo_micro: 9_000_000n, tokens: 400_000_000_000n, fee_creator: 90_000n, phase: 'curve', block_time: ago(600) },
  ]).execute()
  await db.insertInto('holders').values([
    { factory_app_id: FACTORY, launch_id: 1n, address: ALICE, balance: 600_000_000_000n, first_round: 111n, last_round: 111n },
    { factory_app_id: FACTORY, launch_id: 1n, address: BOB, balance: 600_000_000_000n, first_round: 200n, last_round: 250n },
    { factory_app_id: FACTORY, launch_id: 1n, address: FAY, balance: 100_000_000_000n, first_round: 120n, last_round: 120n },
  ]).execute()
  for (const who of [ALICE, BOB, DAN, EVE]) {
    const s = await createSession(db, who, 'test', Buffer.alloc(32))
    cookie[who] = `qwoop_session=${s.token}`
  }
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
  await seed()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('calls', () => {
  let bobCall: string
  let aliceCall: string

  it('cleans the text: control characters and bidi overrides go, one blank line at most', () => {
    expect(cleanBody('  hello‮ world\u0007 \r\n\r\n\r\n\tok  ')).toBe('hello world \n\n ok')
  })

  it('needs a session, a position on the coin, and at most 280 characters', async () => {
    expect((await req('POST', '/v1/me/calls', undefined, { launchId: '1', body: 'hi' })).status).toBe(401)
    const dan = await req('POST', '/v1/me/calls', DAN, { launchId: '1', body: 'I like it' })
    expect(dan.status).toBe(403)
    expect(dan.body.message).toBe('Buy first, then post a call.')
    expect((await req('POST', '/v1/me/calls', BOB, { launchId: '1', body: 'x'.repeat(281) })).body.error).toBe('call_too_long')
    expect((await req('POST', '/v1/me/calls', BOB, { launchId: '1', body: ' ​\n ' })).body.error).toBe('call_empty')
    expect((await req('POST', '/v1/me/calls', BOB, { launchId: '99', body: 'hello' })).status).toBe(404)
  })

  it('posts with the position behind it, proven from the trades', async () => {
    const r = await req('POST', '/v1/me/calls', BOB, { launchId: '1', body: 'The Window was fair and the creator share is locked.' })
    expect(r.status).toBe(200)
    const call = r.body.call as Json
    bobCall = call.id as string
    expect(call.mine).toBe(true)
    expect((call.launch as Json).ticker).toBe('FROG')
    // 1B supply x 0.00002 ALGO
    expect(call.marketCap).toBe('20000')
    // held 600k tokens: worth 12 ALGO; spent 20, got 9 back: +1 ALGO, +5%
    expect(call.position).toMatchObject({ tokens: '600000000000', value: '12000000', spent: '20000000', received: '9000000', costBasis: '12000000', profit: '1000000', profitBps: 500, estimate: true, reason: null })
    expect(valueMicro(600_000_000_000n, PRICE)).toBe(12_000_000n)
  })

  it('counts what the wallet keeps in the Qwoop Locker: it can post, and its profit is on everything it bought', async () => {
    // Bob locks all 600k: his wallet is empty, the tokens are still his
    await db.updateTable('holders').set({ balance: 0n }).where('address', '=', BOB).execute()
    const lock = { locker_app_id: 9n, lock_id: 1n, owner: BOB, asset_id: 5n, amount: '600000000000', unlock_at: ago(-86_400), created_at: ago(60), lock_txid: 'L1', lock_round: 300n }
    const { asset_id } = await db.selectFrom('launches').select('asset_id').where('launch_id', '=', 1n).executeTakeFirstOrThrow()
    await db.insertInto('locks').values({ ...lock, asset_id }).execute()
    const post = (body: string) => app.inject({ method: 'POST', url: '/v1/me/calls', payload: { launchId: '1', body }, remoteAddress: '10.9.9.8', headers: { origin: ORIGIN, cookie: cookie[BOB]! } })
    const r = await post('Locked mine for a day.')
    expect(r.statusCode).toBe(200)
    const call = (r.json() as { call: Json }).call
    expect(call.position).toMatchObject({ tokens: '600000000000', profit: '1000000', profitBps: 500 })
    // withdrawn and gone: nothing held, no call
    await db.updateTable('locks').set({ withdrawn_at: new Date(), withdraw_txid: 'W1', withdraw_round: 301n }).execute()
    expect((await post('And now?')).statusCode).toBe(403)
    await db.deleteFrom('posts').where('id', '=', call.id as string).execute()
    await db.deleteFrom('locks').execute()
    await db.updateTable('holders').set({ balance: 600_000_000_000n }).where('address', '=', BOB).execute()
  })

  it('refuses insults, slurs, bare links and a repeat of the same call within a day, saving nothing', async () => {
    // from another address, so these four don't use up the hourly post limit the other tests share
    const post = async (body: string) => {
      const r = await app.inject({ method: 'POST', url: '/v1/me/calls', payload: { launchId: '1', body }, remoteAddress: '10.9.9.9', headers: { origin: ORIGIN, cookie: cookie[BOB]! } })
      return { status: r.statusCode, body: r.json() as Json }
    }
    const before = (await db.selectFrom('posts').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n
    const insult = await post('Eat shit you assholes')
    expect(insult.status).toBe(400)
    expect(insult.body.error).toBe('call_refused')
    expect((await post('n1gg3rs')).body.error).toBe('call_refused')
    expect((await post('ipfs://bafybeicthl47jv7sj6fjxfbsgzffmncxszxst4zxl7erwtrtklmox7uwea')).body.error).toBe('call_refused')
    // Bob already posted this one in the test above
    const again = await post('the window was fair and the creator share is locked.')
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('call_repeat')
    const after = (await db.selectFrom('posts').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n
    expect(Number(after)).toBe(Number(before))
  })

  it('gives each position on the profile its cost and profit: the average buy price is spent / bought', async () => {
    const r = await req('GET', `/v1/accounts/${BOB}/positions`)
    const frog = (r.body.positions as Json[]).find((p) => p.launchId === '1')!
    expect(frog.pnl).toMatchObject({ spent: '20000000', received: '9000000', value: '12000000', profit: '1000000', profitBps: 500 })
    expect(BigInt((frog.pnl as Json).bought as string)).toBeGreaterThan(0n)
  })

  it('finds the buy a transaction made, for the share card, and never a sell or the Window settlement', async () => {
    const b = await buyOfTx(db, 'T1')
    expect(b).toMatchObject({ trader: BOB, ticker: 'FROG', name: 'Slow Neon Frog', algo: 20_000_000n, tokens: 1_000_000_000_000n, phase: 'curve', assetId: 1_001n })
    expect(await buyOfTx(db, 'T2')).toBeNull()
    expect(await buyOfTx(db, 'T0')).toBeNull()
    expect((await req('GET', `/v1/trades/${'Q'.repeat(52)}`)).status).toBe(404)
    expect((await req('GET', '/v1/trades/not-a-txid')).status).toBe(400)
  })

  it('counts a Window share as a buy (deposit less refund), and lets a Window depositor post', async () => {
    const a = await req('POST', '/v1/me/calls', ALICE, { launchId: '1', body: 'Same price as everyone in the Window.' })
    aliceCall = (a.body.call as Json).id as string
    // 600k tokens worth 12 ALGO for 9 ALGO: +3 ALGO, +33.33%
    expect((a.body.call as Json).position).toMatchObject({ value: '12000000', spent: '9000000', profit: '3000000', profitBps: 3333 })
    const e = await req('POST', '/v1/me/calls', EVE, { launchId: '2', body: 'In the Window with everyone else.' })
    expect(e.status).toBe(200)
    expect((e.body.call as Json).position).toMatchObject({ profit: null, reason: 'window_open', pendingDeposit: '50000000' })
  })

  it('serves the public feed newest first, cached, with pages', async () => {
    const r = await req('GET', '/v1/calls')
    expect(r.status).toBe(200)
    expect(String(r.headers['cache-control'])).toContain('public')
    const calls = r.body.calls as Json[]
    expect(calls.map((c) => c.author)).toEqual([EVE, ALICE, BOB])
    expect(calls[0]!.liked).toBeNull()
    const p1 = await req('GET', '/v1/calls?limit=2')
    expect((p1.body.calls as Json[]).length).toBe(2)
    const p2 = await req('GET', `/v1/calls?limit=2&cursor=${p1.body.next as string}`)
    expect((p2.body.calls as Json[]).map((c) => c.author)).toEqual([BOB])
    expect(p2.body.next).toBeNull()
    const frog = await req('GET', '/v1/calls?launchId=1')
    expect((frog.body.calls as Json[]).map((c) => c.author)).toEqual([ALICE, BOB])
  })

  it('likes once per wallet, and ranks Top by likes', async () => {
    expect((await req('POST', `/v1/me/calls/${bobCall}/like`, ALICE)).body).toEqual({ liked: true, likes: 1 })
    expect((await req('POST', `/v1/me/calls/${bobCall}/like`, ALICE)).body).toEqual({ liked: true, likes: 1 })
    expect((await req('POST', `/v1/me/calls/${bobCall}/like`, EVE)).body.likes).toBe(2)
    expect((await req('DELETE', `/v1/me/calls/${bobCall}/like`, EVE)).body).toEqual({ liked: false, likes: 1 })
    const top = await req('GET', '/v1/calls?tab=top')
    expect((top.body.calls as Json[])[0]!.id).toBe(bobCall)
    const mine = await req('GET', '/v1/calls', ALICE)
    expect(String(mine.headers['cache-control'])).toContain('private')
    expect((mine.body.calls as Json[]).find((c) => c.id === bobCall)!.liked).toBe(true)
    expect((await req('POST', '/v1/me/calls/00000000-0000-4000-8000-000000000000/like', ALICE)).status).toBe(404)
    // nobody likes their own call: it would rank it on Top (A8)
    const own = await req('POST', `/v1/me/calls/${bobCall}/like`, BOB)
    expect([own.status, own.body.error]).toEqual([400, 'like_own_call'])
    expect((await req('GET', '/v1/calls?tab=top')).body.calls).toEqual(top.body.calls)
  })

  it('refuses a cursor it did not write, an offset past the top tab, and ids past bigint (A8)', async () => {
    const bad = ['1765000000000_zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz', `9999999999999999_${bobCall}`, `1765000000000_${bobCall.replace(/-/g, '0')}`, 'garbage']
    for (const cursor of bad) {
      const r = await req('GET', `/v1/calls?cursor=${encodeURIComponent(cursor)}`)
      expect([cursor, r.status, r.body.error]).toEqual([cursor, 400, 'invalid_cursor'])
    }
    expect((await req('GET', '/v1/calls?tab=top&cursor=o501')).status).toBe(400)
    expect((await req('GET', '/v1/calls?tab=top&cursor=o500')).status).toBe(200)
    expect((await req('GET', `/v1/calls?launchId=${2n ** 63n}`)).status).toBe(400)
    expect((await req('GET', `/v1/calls?launchId=${2n ** 63n - 1n}`)).body.calls).toEqual([])
    expect((await req('POST', '/v1/me/calls', BOB, { launchId: (2n ** 64n).toString(), body: 'big' })).status).toBe(400)
  })

  it('follows writers: the Following tab shows only them, and needs a session', async () => {
    expect((await req('GET', '/v1/calls?tab=following')).status).toBe(401)
    expect((await req('POST', `/v1/me/follows/${ALICE}`, ALICE)).status).toBe(400)
    expect((await req('POST', `/v1/me/follows/${BOB}`, ALICE)).body).toEqual({ following: true })
    const f = await req('GET', '/v1/calls?tab=following', ALICE)
    expect((f.body.calls as Json[]).map((c) => c.author)).toEqual([BOB])
    expect((f.body.calls as Json[])[0]!.following).toBe(true)
    expect((await req('GET', '/v1/me/calls/following', ALICE)).body.calls).toEqual(f.body.calls)
    expect((await req('GET', '/v1/me/follows', ALICE)).body.following).toEqual([BOB])
    await req('DELETE', `/v1/me/follows/${BOB}`, ALICE)
    expect(((await req('GET', '/v1/calls?tab=following', ALICE)).body.calls as Json[]).length).toBe(0)
  })

  it('drops a call hidden in the moderation log, and lets the writer delete their own', async () => {
    await db.insertInto('moderation').values({ target: 'post', target_id: aliceCall, action: 'hide', reason: 'test', moderator: CREATOR }).execute()
    expect(((await req('GET', '/v1/calls')).body.calls as Json[]).map((c) => c.id)).not.toContain(aliceCall)
    expect((await req('DELETE', `/v1/me/calls/${bobCall}`, ALICE)).status).toBe(404)
    expect((await req('DELETE', `/v1/me/calls/${bobCall}`, BOB)).status).toBe(200)
    expect(((await req('GET', '/v1/calls')).body.calls as Json[]).map((c) => c.author)).toEqual([EVE])
  })

  it('takes reports on calls through the existing endpoint', async () => {
    expect((await req('POST', '/v1/me/reports', DAN, { target: 'post', targetId: aliceCall, reason: 'spam' })).status).toBe(200)
  })
})

describe('the leaderboard', () => {
  it('ranks traders by profit marked to the last indexed price', async () => {
    const day = await req('GET', '/v1/leaderboard?kind=traders&period=24h')
    expect(day.status).toBe(200)
    expect(String(day.headers['cache-control'])).toContain('s-maxage')
    const rows = day.body.rows as Json[]
    // Alice +3, Bob +1; Fay traded ten days ago, outside the period
    expect(rows.map((r) => [r.address, r.profit])).toEqual([
      [ALICE, '3000000'],
      [BOB, '1000000'],
    ])
    expect((rows[0]!.top as Json[])[0]).toMatchObject({ ticker: 'FROG', assetId: '1001' })
    const all = await req('GET', '/v1/leaderboard?kind=traders&period=all')
    // Fay paid 5 for 100k tokens now worth 2: -3
    expect((all.body.rows as Json[]).map((r) => [r.address, r.profit])).toEqual([
      [ALICE, '3000000'],
      [BOB, '1000000'],
      [FAY, '-3000000'],
    ])
  })

  it('marks a holding from before the period at the price it had then', async () => {
    // Fay's tokens at 0.00002 before the week and now: no change, so no week profit and no row
    const week = await req('GET', '/v1/leaderboard?kind=traders&period=1w')
    expect((week.body.rows as Json[]).map((r) => r.address)).not.toContain(FAY)
  })

  it('ranks creators by the fees their launches earned', async () => {
    const day = await req('GET', '/v1/leaderboard?kind=creators&period=24h')
    expect((day.body.rows as Json[]).map((r) => [r.address, r.profit])).toEqual([[CREATOR, '380000']])
    const all = await req('GET', '/v1/leaderboard?kind=creators&period=all')
    expect((all.body.rows as Json[])[0]!.profit).toBe('430000')
    expect((await req('GET', '/v1/leaderboard?kind=whales')).status).toBe(400)
  })
})
