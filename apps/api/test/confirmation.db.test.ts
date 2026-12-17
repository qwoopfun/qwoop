import { randomUUID } from 'node:crypto'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { FACTORY_EVENT_SPECS, eventSelector } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LateConfirmations, recordConfirmation } from '../src/confirmation.js'

/**
 * A group the submit route sent but did not see confirmed (its wait timed out, or the node answered
 * 502): the route answers 202, and the API's own rows (referral binding and payouts, call payouts,
 * the launch form's links) are written when the confirmation comes, the same rows as on time.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-confirmation-test' })
let db: QwoopDb

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
}, 60_000)

afterAll(async () => {
  await pool.end()
})

const sp: algosdk.SuggestedParams = { fee: 1_000n, minFee: 1_000n, flatFee: true, firstValid: 10n, lastValid: 30n, genesisHash: new Uint8Array(32), genesisID: 'test' }
const pay = (from: string, to: string, amount: bigint, note: string) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: from, receiver: to, amount, note: new TextEncoder().encode(note), suggestedParams: sp })
const wallet = () => algosdk.generateAccount().addr.toString()

/** A Launched log: the factory's ARC-28 event for a new token. */
function launchedLog(launchId: bigint, asset: bigint, creator: string, creatorBuy: bigint, round: bigint): Uint8Array {
  const types = FACTORY_EVENT_SPECS.Launched.map(([, t]) => t)
  const u64 = (v: bigint) => {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setBigUint64(0, v)
    return b
  }
  return Uint8Array.from([...eventSelector('Launched', types), ...u64(launchId), ...u64(asset), ...algosdk.decodeAddress(creator).publicKey, ...u64(creatorBuy), ...u64(round)])
}

/** A group as the API builds it: a swap with three referral levels and a call author, and a launch with links. */
function group() {
  const trader = wallet()
  const [r1, r2, r3, author] = [wallet(), wallet(), wallet(), wallet()]
  const post = randomUUID()
  const txns = [pay(trader, wallet(), 5_000_000n, 'swap'), pay(trader, r1, 2_000n, 'qwoop/ref/1'), pay(trader, r2, 300n, 'qwoop/ref/2'), pay(trader, r3, 200n, 'qwoop/ref/3'), pay(trader, author, 1_500n, `qwoop/call/${post}`)]
  algosdk.assignGroupID(txns)
  return { trader, r1, txns }
}

const rowsOf = async (txid: string) => ({
  payouts: (await db.selectFrom('referral_payouts').select(['level', 'referrer', 'trader', 'amount', 'round']).where('txid', '=', txid).orderBy('level').execute()),
  calls: await db.selectFrom('call_payouts').select(['post_id', 'author', 'trader', 'asset_id', 'amount', 'round']).where('txid', '=', txid).execute(),
})

describe('recordConfirmation', () => {
  const log = () => {
    throw new Error('nothing should fail here')
  }

  it('writes the same rows late as on time, once', async () => {
    const onTime = group()
    const late = group()
    for (const [g, isLate] of [
      [onTime, false],
      [late, true],
    ] as const) {
      const txid = g.txns[0]!.txID()
      await recordConfirmation(db, { address: g.trader, refPending: g.r1, txns: g.txns, links: null, asset: 77n }, txid, { confirmedRound: 1234n, logs: [] }, { late: isLate, log })
      // a second confirmation of the same group (the route and a late follow-up, or two follow-ups) adds nothing
      await recordConfirmation(db, { address: g.trader, refPending: g.r1, txns: g.txns, links: null, asset: 77n }, txid, { confirmedRound: 1234n, logs: [] }, { late: true, log })
    }
    const a = await rowsOf(onTime.txns[0]!.txID())
    const b = await rowsOf(late.txns[0]!.txID())
    expect(a.payouts.map((p) => p.level)).toEqual([1, 2, 3])
    expect(a.calls).toHaveLength(1)
    // the same rows but for the wallets (each group has its own)
    const shape = (x: typeof a) => ({ payouts: x.payouts.map((p) => ({ level: p.level, amount: p.amount, round: p.round })), calls: x.calls.map((c) => ({ asset_id: c.asset_id, amount: c.amount, round: c.round })) })
    expect(shape(b)).toEqual(shape(a))
    // both traders are bound to their link's referrer
    for (const g of [onTime, late]) expect((await db.selectFrom('referrals').select('referrer').where('trader', '=', g.trader).executeTakeFirst())?.referrer).toBe(g.r1)
  })

  it("puts a launch's links on the new token; late, they never replace links saved meanwhile", async () => {
    const creator = wallet()
    const launch = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: creator, receiver: creator, amount: 0n, suggestedParams: sp })
    const links = { website: 'https://frog.example', x: 'slowfrog', telegram: null, discord: null }
    const base = { address: creator, refPending: null, txns: [launch], links, asset: null }
    // late, on a token nobody set links for: written
    const events = await recordConfirmation(db, base, 'TX1', { confirmedRound: 9n, logs: [launchedLog(1n, 7001n, creator, 0n, 9n)] }, { late: true, log: () => {} })
    expect(events.map((e) => e.name)).toEqual(['Launched'])
    expect(await db.selectFrom('token_links').select(['website', 'x', 'updated_by']).where('asset_id', '=', 7001n).executeTakeFirst()).toEqual({ website: 'https://frog.example', x: 'slowfrog', updated_by: creator })
    // the creator changes them; a late write of the launch form's links leaves them
    await db.updateTable('token_links').set({ website: 'https://new.example' }).where('asset_id', '=', 7001n).execute()
    await recordConfirmation(db, base, 'TX1', { confirmedRound: 9n, logs: [launchedLog(1n, 7001n, creator, 0n, 9n)] }, { late: true, log: () => {} })
    expect((await db.selectFrom('token_links').select('website').where('asset_id', '=', 7001n).executeTakeFirstOrThrow()).website).toBe('https://new.example')
    // on time it is the route's upsert, as before
    await recordConfirmation(db, base, 'TX1', { confirmedRound: 9n, logs: [launchedLog(1n, 7001n, creator, 0n, 9n)] }, { late: false, log: () => {} })
    expect((await db.selectFrom('token_links').select('website').where('asset_id', '=', 7001n).executeTakeFirstOrThrow()).website).toBe('https://frog.example')
    // a launch by someone else than the group's wallet sets nothing
    await recordConfirmation(db, base, 'TX2', { confirmedRound: 9n, logs: [launchedLog(2n, 7002n, wallet(), 0n, 9n)] }, { late: true, log: () => {} })
    expect(await db.selectFrom('token_links').select('website').where('asset_id', '=', 7002n).executeTakeFirst()).toBeUndefined()
  })
})

describe('LateConfirmations', () => {
  const confirmed = { confirmedRound: 5n, logs: [] } as unknown as algosdk.modelsv2.PendingTransactionResponse
  const settle = async (late: LateConfirmations) => {
    for (let i = 0; i < 200 && late.size > 0; i++) await new Promise((r) => setTimeout(r, 5))
  }

  it('retries a node error, then settles once on the confirmation', async () => {
    let calls = 0
    const got: unknown[] = []
    const late = new LateConfirmations({
      wait: async () => {
        if (++calls < 3) throw Object.assign(new Error('502 Bad Gateway'), { status: 502 })
        return confirmed
      },
      log: () => {},
      retryMs: 1,
    })
    late.follow('TX', async (c) => got.push(c))
    await settle(late)
    expect(calls).toBe(3)
    expect(got).toEqual([confirmed])
  })

  it('stops on a rejection or once the validity window is over, and at the deadline', async () => {
    for (const message of ['Transaction Rejected: overspend', 'Transaction not confirmed after 25 rounds']) {
      let calls = 0
      const late = new LateConfirmations({ wait: async () => (calls++, Promise.reject(new Error(message))), log: () => {}, retryMs: 1 })
      let settled = false
      late.follow('TX', async () => (settled = true))
      await settle(late)
      expect(calls).toBe(1)
      expect(settled).toBe(false)
    }
    let t = 0
    let calls = 0
    const late = new LateConfirmations({ wait: async () => (calls++, (t += 60_000), Promise.reject(new Error('timeout'))), log: () => {}, retryMs: 1, followMs: 300_000, now: () => t })
    late.follow('TX', async () => {})
    await settle(late)
    expect(calls).toBe(5)
  })

  it('a failing record is logged, not thrown; close stops the waiting ones', async () => {
    const logged: string[] = []
    const late = new LateConfirmations({ wait: async () => confirmed, log: (_e, what) => logged.push(what) })
    late.follow('TX', async () => Promise.reject(new Error('db down')))
    await settle(late)
    expect(logged).toEqual(['late confirmation failed'])

    const slow = new LateConfirmations({ wait: async () => Promise.reject(new Error('timeout')), log: () => {}, retryMs: 60_000 })
    let settled = false
    slow.follow('TX', async () => (settled = true))
    expect(slow.size).toBe(1)
    const t0 = Date.now()
    await slow.close()
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(slow.size).toBe(0)
    expect(settled).toBe(false)
    // after close nothing new is followed
    slow.follow('TX2', async () => (settled = true))
    expect(slow.size).toBe(0)
  })
})
