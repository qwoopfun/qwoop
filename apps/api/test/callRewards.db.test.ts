import { randomUUID } from 'node:crypto'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { authorShareOf, boundCall, callNote, callPayments, recordCallPayouts, splitTerminalFee } from '../src/callRewards.js'
import { tradedAsset } from '../src/routes/tx.js'

/**
 * Call rewards (7 Dec) against a throwaway Postgres: which call a trader's like binds them to, how a
 * Terminal fee is split, and how the payouts are read back from a confirmed group.
 */
const FACTORY = 1n
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const A = (c: string) => algosdk.encodeAddress(new Uint8Array(32).fill(c.charCodeAt(0)))
const CREATOR = A('C')
const ALICE = A('A') // writes calls
const BOB = A('B') // writes calls
const TOM = A('T') // the trader who likes them
const FROG = 1_001n
const KOI = 2_002n

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-call-rewards-test' })
let db: QwoopDb
const ago = (s: number) => new Date(Date.now() - s * 1000)
const DAY = 86_400

const post = async (author: string, launchId: bigint, o: { parent?: string } = {}) => {
  const id = randomUUID()
  await db.insertInto('posts').values({ id, factory_app_id: FACTORY, launch_id: launchId, author, parent_id: o.parent ?? null, body: 'call', created_at: ago(40 * DAY) }).execute()
  return id
}
const like = (postId: string, who: string, secondsAgo: number) => db.insertInto('reactions').values({ post_id: postId, address: who, kind: 'like', created_at: ago(secondsAgo) }).execute()

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('launches').values([
    { factory_app_id: FACTORY, launch_id: 1n, asset_id: FROG, creator: CREATOR, name: 'Slow Neon Frog', unit_name: 'FROG', url: '', creator_deposit: 0n, launch_round: 100n, launch_txid: 'L1', launched_at: ago(50 * DAY), status: 'curve' },
    { factory_app_id: FACTORY, launch_id: 2n, asset_id: KOI, creator: CREATOR, name: 'Lucky Amber Koi', unit_name: 'KOI', url: '', creator_deposit: 0n, launch_round: 200n, launch_txid: 'L2', launched_at: ago(50 * DAY), status: 'curve' },
  ]).execute()
  await db.insertInto('accounts').values([{ address: ALICE }, { address: BOB }, { address: TOM }]).execute()
}, 60_000)

afterAll(async () => {
  await pool.end()
})

describe('the call a like binds', () => {
  it('is the earliest like in the last 30 days on a call about this token, by someone else', async () => {
    expect(await boundCall(db, TOM, FROG)).toBeNull()
    const old = await post(ALICE, 1n)
    await like(old, TOM, 31 * DAY) // too old to bind
    expect(await boundCall(db, TOM, FROG)).toBeNull()
    const bobs = await post(BOB, 1n)
    const alices = await post(ALICE, 1n)
    await like(alices, TOM, 2 * DAY)
    await like(bobs, TOM, 5 * DAY)
    expect(await boundCall(db, TOM, FROG)).toEqual({ postId: bobs, author: BOB })
    // another token's calls never bind this one
    expect(await boundCall(db, TOM, KOI)).toBeNull()
    // the like taken back: the next one binds
    await db.deleteFrom('reactions').where('post_id', '=', bobs).where('address', '=', TOM).execute()
    expect(await boundCall(db, TOM, FROG)).toEqual({ postId: alices, author: ALICE })
  })

  it('never binds to a reply, to the trader own call, or to a call the moderation log hides', async () => {
    const top = await post(BOB, 2n)
    const reply = await post(ALICE, 2n, { parent: top })
    const own = await post(TOM, 2n)
    await like(reply, TOM, 9 * DAY)
    await like(own, TOM, 8 * DAY)
    expect(await boundCall(db, TOM, KOI)).toBeNull()
    await like(top, TOM, 3 * DAY)
    expect(await boundCall(db, TOM, KOI)).toEqual({ postId: top, author: BOB })
    // hidden: no longer pays; unhidden: pays again
    await db.insertInto('moderation').values({ target: 'post', target_id: top, action: 'hide', reason: 'spam', moderator: CREATOR, created_at: ago(60) }).execute()
    expect(await boundCall(db, TOM, KOI)).toBeNull()
    await db.insertInto('moderation').values({ target: 'post', target_id: top, action: 'unhide', reason: 'ok', moderator: CREATOR, created_at: ago(30) }).execute()
    expect(await boundCall(db, TOM, KOI)).toEqual({ postId: top, author: BOB })
    // a hidden writer earns nothing either
    await db.insertInto('moderation').values({ target: 'account', target_id: BOB, action: 'hide', reason: 'spam', moderator: CREATOR }).execute()
    expect(await boundCall(db, TOM, KOI)).toBeNull()
  })
})

describe('the split of a Terminal fee', () => {
  it('25% to the referrers, 15% to the author, 35% to the treasury, the rest to QwoopBuyback', () => {
    // a 1 ALGO fee (a 100 ALGO trade at 1%)
    expect(splitTerminalFee(1_000_000n, { refLevels: [1, 2, 3], author: true, treasury: true })).toEqual({ refs: [200_000n, 30_000n, 20_000n], author: 150_000n, treasury: 350_000n, buyback: 250_000n })
    // no author paid: the author's share goes to the treasury
    expect(splitTerminalFee(1_000_000n, { refLevels: [1, 2, 3], author: false, treasury: true })).toEqual({ refs: [200_000n, 30_000n, 20_000n], author: 0n, treasury: 500_000n, buyback: 250_000n })
    // no referrers: their share stays with QwoopBuyback
    expect(splitTerminalFee(1_000_000n, { refLevels: [], author: true, treasury: true })).toEqual({ refs: [], author: 150_000n, treasury: 350_000n, buyback: 500_000n })
    // no treasury known (its read failed): what is not paid out goes to QwoopBuyback
    expect(splitTerminalFee(1_000_000n, { refLevels: [1], author: false, treasury: false })).toEqual({ refs: [200_000n], author: 0n, treasury: 0n, buyback: 800_000n })
    expect(splitTerminalFee(0n, { refLevels: [1], author: true, treasury: true })).toEqual({ refs: [0n], author: 0n, treasury: 0n, buyback: 0n })
  })

  it('always adds up to the fee, rounding down every share', () => {
    for (const fee of [1n, 7n, 13_337n, 99_999n, 1_234_567n, 10n ** 12n + 3n]) {
      for (const author of [true, false])
        for (const treasury of [true, false])
          for (const refLevels of [[], [1], [1, 2], [1, 2, 3]]) {
            const s = splitTerminalFee(fee, { refLevels, author, treasury })
            expect(s.refs.reduce((t, x) => t + x, 0n) + s.author + s.treasury + s.buyback).toBe(fee)
            expect(s.buyback).toBeGreaterThanOrEqual(0n)
            expect(s.author).toBe(author ? authorShareOf(fee) : 0n)
          }
    }
  })
})

describe('the payouts of a confirmed group', () => {
  const params: algosdk.SuggestedParams = { fee: 0n, minFee: 1000n, firstValid: 1n, lastValid: 100n, genesisHash: new Uint8Array(32), genesisID: 'test' }
  const pay = (receiver: string, amount: bigint, note?: string) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TOM, receiver, amount, suggestedParams: params, ...(note ? { note: new TextEncoder().encode(note) } : {}) })

  it('reads the call payments from their notes, the traded token from the group, and keeps them once', async () => {
    const postId = randomUUID()
    expect(new TextEncoder().encode(callNote(postId)).length).toBe(47)
    const optIn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: TOM, receiver: TOM, assetIndex: FROG, amount: 0n, suggestedParams: params })
    const group = [optIn, pay(A('P'), 9_900_000n), pay(A('Q'), 85_000n, 'qwoop/terminal-fee'), pay(ALICE, 15_000n, callNote(postId)), pay(BOB, 1n, 'qwoop/call/nope'), pay(BOB, 1n, 'qwoop/ref/1')]
    const payments = callPayments(group)
    expect(payments).toEqual([{ postId, author: ALICE, trader: TOM, amount: 15_000n }])
    expect(tradedAsset(group)).toBe(FROG)
    await recordCallPayouts(db, { txid: 'TX1', round: 500n, asset: tradedAsset(group), payments })
    await recordCallPayouts(db, { txid: 'TX1', round: 500n, asset: tradedAsset(group), payments })
    const rows = await db.selectFrom('call_payouts').selectAll().execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ txid: 'TX1', post_id: postId, author: ALICE, trader: TOM, asset_id: FROG, amount: 15_000n, round: 500n })
    // nothing to keep, or no token found: no row, no throw
    await recordCallPayouts(db, { txid: 'TX2', round: 501n, asset: null, payments })
    await recordCallPayouts(db, { txid: 'TX3', round: 501n, asset: FROG, payments: [] })
    expect(await db.selectFrom('call_payouts').selectAll().execute()).toHaveLength(1)
  })
})
