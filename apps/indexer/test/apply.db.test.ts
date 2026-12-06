import * as C from '@qwoop/curve'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { type FactoryEvent, thesisNote } from '@qwoop/market'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Applier, curvePrice } from '../src/apply.js'
import type { ChainEvent } from '../src/events.js'

/**
 * The applier against a throwaway Postgres, with events written by hand from the curve's own math:
 * the creator's first buy at launch (CreatorBought, factories from 1.1) and the older flow where the
 * creator's buy was a window deposit, locked at claim. Both must keep reading the same tables.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-apply-test' })
let db: QwoopDb

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const ALGO = 1_000_000n
const NEW_FACTORY = 2_002n
const OLD_FACTORY = 1_001n
const CREATOR = 'C'.repeat(58)
const DEPOSITOR = 'D'.repeat(58)
const STRANGER = 'S'.repeat(58)
const T0 = Date.UTC(2026, 11, 6, 10, 0, 0)

/** One factory event as the decoder hands it over; a Launched carries the inner acfg of its ASA. */
function at(factory: bigint, txid: string, round: bigint, events: FactoryEvent[], o: { sender?: string; note?: Uint8Array } = {}): ChainEvent[] {
  return events.map((event, eventIndex) => ({
    txid,
    eventIndex,
    round,
    offset: 0,
    time: new Date(T0 + Number(round) * 3_000),
    sender: o.sender ?? CREATOR,
    note: o.note ?? new Uint8Array(),
    appId: factory,
    event,
    tx: { innerTxns: events.flatMap((e) => (e.name === 'Launched' ? [{ createdAssetIndex: e.asset, assetConfigTransaction: { params: { name: `Token ${e.asset}`, unitName: `T${e.asset}`, url: '' } } }] : [])) } as never,
    signer: 'sig',
  }))
}

async function apply(applier: Applier, events: ChainEvent[]): Promise<void> {
  await db.transaction().execute((trx) => applier.apply(trx, events))
}

const fees = (q: C.BuyQuote) => ({ feeCreator: q.fee.creator, feePlatform: q.fee.platform, feeLiquidity: q.fee.liquidity })
const launchOf = (factory: bigint, launchId: bigint) => db.selectFrom('launches').selectAll().where('factory_app_id', '=', factory).where('launch_id', '=', launchId).executeTakeFirstOrThrow()
const curveOf = (factory: bigint, launchId: bigint) => db.selectFrom('curves').selectAll().where('factory_app_id', '=', factory).where('launch_id', '=', launchId).executeTakeFirstOrThrow()
const tradesOf = (factory: bigint, launchId: bigint) =>
  db.selectFrom('trades').selectAll().where('factory_app_id', '=', factory).where('launch_id', '=', launchId).orderBy('round').orderBy('intra_round_offset').orderBy('event_index').execute()
const holderOf = (factory: bigint, launchId: bigint, address: string) =>
  db.selectFrom('holders').select(['balance', 'locked', 'balance_asa']).where('factory_app_id', '=', factory).where('launch_id', '=', launchId).where('address', '=', address).executeTakeFirst()

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
})

afterAll(async () => {
  await pool.end()
})

describe('the creator first buy at launch (factories from 1.1)', () => {
  const applier = new Applier()
  const ASSET = 5_000n
  const BUY = 50n * ALGO
  const q = C.quoteCreatorBuy(P, F, BUY)
  const launchEvents = at(NEW_FACTORY, 'LAUNCH', 100n, [
    { name: 'Launched', launchId: 0n, asset: ASSET, creator: CREATOR, creatorBuy: BUY, round: 100n },
    { name: 'CreatorBought', asset: ASSET, creator: CREATOR, algo: q.algoSpent, tokens: q.tokensOut, ...fees(q), realAlgo: q.next.realAlgo, tokenReserve: q.next.tokenReserve },
  ], { note: thesisNote('launch', 'The creator buys first, at the start price.') })

  it('records it as the creator curve buy at launch, with its tokens locked and its fees counted', async () => {
    await apply(applier, launchEvents)

    const l = await launchOf(NEW_FACTORY, 0n)
    expect(l).toMatchObject({ asset_id: ASSET, creator: CREATOR, creator_deposit: BUY, status: 'window' })
    const start = C.initialState(P)
    const c = await curveOf(NEW_FACTORY, 0n)
    expect(c).toMatchObject({
      real_algo: q.next.realAlgo, token_reserve: q.next.tokenReserve, price: curvePrice(q.next.realAlgo, q.next.tokenReserve),
      creator_fees: q.fee.creator, liquidity_fund: q.fee.liquidity, volume_micro: q.algoSpent, trades: 1, window_total: 0n, window_depositors: 0,
    })
    expect(c.last_trade_at).not.toBeNull()
    // the first buy moves the curve before the window: its price is above the start price
    expect(Number(c.price)).toBeGreaterThan(Number(curvePrice(start.realAlgo, start.tokenReserve)))

    const trades = await tradesOf(NEW_FACTORY, 0n)
    expect(trades.map((t) => [t.txid, t.phase, t.side, t.trader, t.algo_micro, t.tokens, t.fee_platform, t.signer])).toEqual([
      ['LAUNCH', 'curve', 'buy', CREATOR, q.algoSpent, q.tokensOut, q.fee.platform, 'sig'],
    ])
    // the print at launch opens at the start price and closes at the price after the buy
    const candle = await db.selectFrom('candles').selectAll().where('factory_app_id', '=', NEW_FACTORY).where('span', '=', '1m').executeTakeFirstOrThrow()
    expect([candle.open, candle.close, candle.volume_micro, candle.buys, candle.phase]).toEqual([curvePrice(start.realAlgo, start.tokenReserve), c.price, q.algoSpent, 1, 'curve'])

    // locked in the curve until graduation, never a free balance
    expect(await holderOf(NEW_FACTORY, 0n, CREATOR)).toEqual({ balance: 0n, locked: q.tokensOut, balance_asa: 0n })
    expect(q.tokensOut * 10_000n).toBeLessThanOrEqual(P.supply * C.WINDOW_WALLET_SHARE_BPS)

    const theses = await db.selectFrom('theses').select(['kind', 'author', 'algo_micro', 'tokens']).where('factory_app_id', '=', NEW_FACTORY).execute()
    expect(theses).toEqual([{ kind: 'launch', author: CREATOR, algo_micro: BUY, tokens: q.tokensOut }])

    const outbox = await db.selectFrom('outbox').select(['topic', 'payload']).orderBy('id').execute()
    expect(outbox.map((r) => r.topic)).toEqual(['chain.Launched', 'chain.CreatorBought'])
    const payload = (i: number) => (typeof outbox[i]!.payload === 'string' ? JSON.parse(outbox[i]!.payload as string) : outbox[i]!.payload) as Record<string, unknown>
    expect(payload(0)).toMatchObject({ creatorBuy: BUY.toString(), factoryAppId: NEW_FACTORY.toString(), launchId: '0' })
    expect(payload(1)).toMatchObject({ creator: CREATOR, algo: q.algoSpent.toString(), tokens: q.tokensOut.toString(), factoryAppId: NEW_FACTORY.toString(), launchId: '0' })
  })

  it('applies the launch again without counting anything twice', async () => {
    const snapshot = async () => ({
      curve: await curveOf(NEW_FACTORY, 0n),
      trades: await tradesOf(NEW_FACTORY, 0n),
      candles: await db.selectFrom('candles').selectAll().where('factory_app_id', '=', NEW_FACTORY).orderBy('span').execute(),
      holders: await holderOf(NEW_FACTORY, 0n, CREATOR),
      theses: await db.selectFrom('theses').selectAll().execute(),
      outbox: (await db.selectFrom('outbox').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow()).n,
    })
    const before = await snapshot()
    await apply(new Applier(), launchEvents)
    expect(await snapshot()).toEqual(before)
  })

  it('settles the window on the curve the first buy left, at a price no lower than the creator paid', async () => {
    const deposit = 200n * ALGO
    await apply(applier, at(NEW_FACTORY, 'DEP', 101n, [{ name: 'Deposited', asset: ASSET, depositor: DEPOSITOR, amount: deposit, walletTotal: deposit, windowTotal: deposit }], { sender: DEPOSITOR }))
    const s = C.settleWindow(P, F, q.next, deposit)
    await apply(applier, at(NEW_FACTORY, 'SETTLE', 111n, [
      { name: 'WindowSettled', asset: ASSET, deposits: deposit, algoSpent: s.algoSpent, tokens: s.tokensOut, refund: s.refund, ...fees(s), realAlgo: s.next.realAlgo, tokenReserve: s.next.tokenReserve },
    ], { sender: STRANGER }))
    await apply(applier, at(NEW_FACTORY, 'CLAIM', 112n, [{ name: 'WindowClaimed', asset: ASSET, holder: DEPOSITOR, deposit, tokens: s.tokensOut, refund: s.refund, locked: false }], { sender: DEPOSITOR }))

    const c = await curveOf(NEW_FACTORY, 0n)
    expect([c.real_algo, c.token_reserve, c.trades, c.volume_micro, c.creator_fees]).toEqual([s.next.realAlgo, s.next.tokenReserve, 2, q.algoSpent + s.algoSpent, q.fee.creator + s.fee.creator])
    expect((await launchOf(NEW_FACTORY, 0n)).status).toBe('curve')
    const trades = await tradesOf(NEW_FACTORY, 0n)
    expect(trades.map((t) => [t.phase, t.trader])).toEqual([['curve', CREATOR], ['window', null]])
    // everyone in the window pays one price, at least the creator's (who bought lower on the curve)
    expect(s.algoSpent * q.tokensOut).toBeGreaterThanOrEqual(q.algoSpent * s.tokensOut)
    // the window's candle opens where the first buy closed
    const candles = await db.selectFrom('candles').select(['open', 'close']).where('factory_app_id', '=', NEW_FACTORY).where('span', '=', '1d').execute()
    expect(candles).toHaveLength(1)
    expect(candles[0]!.close).toBe(c.price)
    expect(await holderOf(NEW_FACTORY, 0n, DEPOSITOR)).toEqual({ balance: s.tokensOut, locked: 0n, balance_asa: 0n })
    expect(await holderOf(NEW_FACTORY, 0n, CREATOR)).toEqual({ balance: 0n, locked: q.tokensOut, balance_asa: 0n })
  })

  it('lets the exit sell the locked tokens first, and the claim release the rest to the wallet', async () => {
    const c = await curveOf(NEW_FACTORY, 0n)
    await apply(applier, at(NEW_FACTORY, 'DONE', 200n, [{ name: 'CurveCompleted', asset: ASSET, realAlgo: c.real_algo, tokenReserve: c.token_reserve, liquidityFund: c.liquidity_fund }], { sender: STRANGER }))
    const sold = q.tokensOut / 4n
    const out = C.quoteSell(P, F, { realAlgo: c.real_algo, tokenReserve: c.token_reserve }, sold, { exitOpen: true })
    await apply(applier, at(NEW_FACTORY, 'EXIT', 300n, [
      { name: 'Traded', asset: ASSET, trader: CREATOR, isBuy: false, algo: out.algoOut, tokens: sold, feeCreator: out.fee.creator, feePlatform: out.fee.platform, feeLiquidity: out.fee.liquidity, realAlgo: out.next.realAlgo, tokenReserve: out.next.tokenReserve },
    ]))
    expect(await holderOf(NEW_FACTORY, 0n, CREATOR)).toEqual({ balance: 0n, locked: q.tokensOut - sold, balance_asa: 0n })
    await apply(applier, at(NEW_FACTORY, 'TAKE', 301n, [{ name: 'TokensClaimed', asset: ASSET, holder: CREATOR, amount: q.tokensOut - sold }]))
    expect(await holderOf(NEW_FACTORY, 0n, CREATOR)).toEqual({ balance: 0n, locked: 0n, balance_asa: q.tokensOut - sold })
  })

  it('stops the batch on a first buy by anyone but the creator', async () => {
    const asset = 5_001n
    const r = C.quoteCreatorBuy(P, F, C.MIN_WINDOW_DEPOSIT)
    const bad = at(NEW_FACTORY, 'BAD', 400n, [
      { name: 'Launched', launchId: 1n, asset, creator: CREATOR, creatorBuy: C.MIN_WINDOW_DEPOSIT, round: 400n },
      { name: 'CreatorBought', asset, creator: STRANGER, algo: r.algoSpent, tokens: r.tokensOut, ...fees(r), realAlgo: r.next.realAlgo, tokenReserve: r.next.tokenReserve },
    ])
    await expect(apply(new Applier(), bad)).rejects.toThrow(/not its creator/)
    // the whole transaction rolled back, the launch row included
    expect(await db.selectFrom('launches').select('launch_id').where('asset_id', '=', asset).executeTakeFirst()).toBeUndefined()
  })
})

describe('vested window shares (qwoop-factory/2)', () => {
  const applier = new Applier()
  const V2_FACTORY = 3_003n
  const ASSET = 7_000n
  const deposit = C.windowWalletCap(P, F)

  it('counts the whole share once, takes sells and partial claims off it, and keeps what still vests', async () => {
    await apply(applier, at(V2_FACTORY, 'V2LAUNCH', 600n, [{ name: 'Launched', launchId: 0n, asset: ASSET, creator: CREATOR, creatorBuy: 0n, round: 600n }]))
    await apply(applier, at(V2_FACTORY, 'V2DEP', 601n, [{ name: 'Deposited', asset: ASSET, depositor: DEPOSITOR, amount: deposit, walletTotal: deposit, windowTotal: deposit }], { sender: DEPOSITOR }))
    const s = C.settleWindow(P, F, C.initialState(P), deposit)
    await apply(applier, at(V2_FACTORY, 'V2SETTLE', 611n, [
      { name: 'WindowSettled', asset: ASSET, deposits: deposit, algoSpent: s.algoSpent, tokens: s.tokensOut, refund: s.refund, ...fees(s), realAlgo: s.next.realAlgo, tokenReserve: s.next.tokenReserve },
    ], { sender: STRANGER }))
    const share = s.tokensOut
    const instant = C.windowVested(share, 0n, 0n)
    // the first sell opens the share (WindowClaimed: the whole share, owned) and sells its unlocked 25%
    const out = C.quoteSell(P, F, s.next, instant)
    await apply(applier, at(V2_FACTORY, 'V2SELL', 612n, [
      { name: 'WindowClaimed', asset: ASSET, holder: DEPOSITOR, deposit, tokens: share, refund: 0n, locked: false },
      { name: 'WindowUnlocked', asset: ASSET, holder: DEPOSITOR, amount: instant, released: instant, share },
      { name: 'Traded', asset: ASSET, trader: DEPOSITOR, isBuy: false, algo: out.algoOut, tokens: instant, feeCreator: out.fee.creator, feePlatform: out.fee.platform, feeLiquidity: out.fee.liquidity, realAlgo: out.next.realAlgo, tokenReserve: out.next.tokenReserve },
    ], { sender: DEPOSITOR }))
    expect(await holderOf(V2_FACTORY, 0n, DEPOSITOR)).toEqual({ balance: share - instant, locked: 0n, balance_asa: 0n })
    expect(await db.selectFrom('window_claims').select('tokens').where('factory_app_id', '=', V2_FACTORY).execute()).toEqual([{ tokens: share }])

    // after graduation: a claim at 24 h sends what unlocked since, the rest keeps vesting in the factory
    const day = C.windowVested(share, 0n, C.WINDOW_VEST_SECONDS / 2n) - instant
    const vesting1 = share - instant - day
    await apply(applier, at(V2_FACTORY, 'V2CLAIM1', 900n, [
      { name: 'WindowUnlocked', asset: ASSET, holder: DEPOSITOR, amount: day, released: instant + day, share },
      { name: 'TokensClaimedVested', asset: ASSET, holder: DEPOSITOR, amount: day, vesting: vesting1 },
    ], { sender: DEPOSITOR }))
    expect(await holderOf(V2_FACTORY, 0n, DEPOSITOR)).toEqual({ balance: vesting1, locked: 0n, balance_asa: day })
    // replaying the round changes nothing
    await apply(new Applier(), at(V2_FACTORY, 'V2CLAIM1', 900n, [
      { name: 'WindowUnlocked', asset: ASSET, holder: DEPOSITOR, amount: day, released: instant + day, share },
      { name: 'TokensClaimedVested', asset: ASSET, holder: DEPOSITOR, amount: day, vesting: vesting1 },
    ], { sender: DEPOSITOR }))
    expect(await holderOf(V2_FACTORY, 0n, DEPOSITOR)).toEqual({ balance: vesting1, locked: 0n, balance_asa: day })

    // at 48 h the last claim empties the position
    await apply(applier, at(V2_FACTORY, 'V2CLAIM2', 1_000n, [
      { name: 'WindowUnlocked', asset: ASSET, holder: DEPOSITOR, amount: vesting1, released: share, share },
      { name: 'TokensClaimedVested', asset: ASSET, holder: DEPOSITOR, amount: vesting1, vesting: 0n },
    ], { sender: DEPOSITOR }))
    expect(await holderOf(V2_FACTORY, 0n, DEPOSITOR)).toEqual({ balance: 0n, locked: 0n, balance_asa: share - instant })
    const claims = await db.selectFrom('token_claims').select('amount').where('factory_app_id', '=', V2_FACTORY).orderBy('round').execute()
    expect(claims).toEqual([{ amount: day }, { amount: vesting1 }])
    const topics = await db.selectFrom('outbox').select('topic').where(sql<boolean>`payload::jsonb->>'factoryAppId' = ${V2_FACTORY.toString()}`).orderBy('id').execute()
    // published once each, never on a replay; WindowUnlocked has no row of its own and is not published
    expect(topics.map((t) => t.topic).filter((t) => t === 'chain.TokensClaimedVested')).toHaveLength(2)
    expect(topics.map((t) => t.topic).filter((t) => t === 'chain.WindowUnlocked')).toHaveLength(0)
  })
})

describe('the creator window deposit on a factory before 1.1', () => {
  const applier = new Applier()
  const ASSET = 6_000n
  const DEPOSIT = C.windowWalletCap(P, F)

  it('reads it from the window, locks the creator share at claim, and moves no curve at launch', async () => {
    // the old factory logged the creator's deposit before Launched, in the launch transaction
    await apply(applier, at(OLD_FACTORY, 'OLDLAUNCH', 500n, [
      { name: 'Deposited', asset: ASSET, depositor: CREATOR, amount: DEPOSIT, walletTotal: DEPOSIT, windowTotal: DEPOSIT },
      { name: 'Launched', launchId: 0n, asset: ASSET, creator: CREATOR, creatorBuy: DEPOSIT, round: 500n },
    ]))
    const start = C.initialState(P)
    expect((await launchOf(OLD_FACTORY, 0n)).creator_deposit).toBe(DEPOSIT)
    expect(await curveOf(OLD_FACTORY, 0n)).toMatchObject({ real_algo: start.realAlgo, token_reserve: start.tokenReserve, trades: 0, window_total: DEPOSIT, window_depositors: 1 })
    expect(await tradesOf(OLD_FACTORY, 0n)).toEqual([])
    expect(await holderOf(OLD_FACTORY, 0n, CREATOR)).toBeUndefined()

    const s = C.settleWindow(P, F, start, DEPOSIT)
    await apply(applier, at(OLD_FACTORY, 'OLDSETTLE', 511n, [
      { name: 'WindowSettled', asset: ASSET, deposits: DEPOSIT, algoSpent: s.algoSpent, tokens: s.tokensOut, refund: s.refund, ...fees(s), realAlgo: s.next.realAlgo, tokenReserve: s.next.tokenReserve },
      { name: 'WindowClaimed', asset: ASSET, holder: CREATOR, deposit: DEPOSIT, tokens: s.tokensOut, refund: s.refund, locked: true },
    ]))
    expect((await tradesOf(OLD_FACTORY, 0n)).map((t) => [t.phase, t.trader])).toEqual([['window', null]])
    expect(await holderOf(OLD_FACTORY, 0n, CREATOR)).toEqual({ balance: 0n, locked: s.tokensOut, balance_asa: 0n })
    // the new factory's launch 0 is a different launch: nothing of it moved
    expect((await launchOf(NEW_FACTORY, 0n)).asset_id).toBe(5_000n)
  })
})
