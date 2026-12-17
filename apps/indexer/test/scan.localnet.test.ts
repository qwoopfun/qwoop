import { getSubscribedTransactions } from '@algorandfoundation/algokit-subscriber'
import type { SubscribedTransaction } from '@algorandfoundation/algokit-subscriber/types/subscription'
import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal, graduate, poke, setToken } from '../../../contracts/deploy/deploy'
import { type AppIds, type ChainEvent, decodeEvents, isTinymanSwap } from '../src/events.js'
import { QwoopIndexer } from '../src/indexer.js'
import { MarketIndexer, SwapFeed, decodeMarketTrades } from '../src/market.js'
import { type AppFilter, type ChainTxn, capWatermark, merge, scanApps } from '../src/scan.js'

/**
 * The shared scanner (src/scan.ts) against real chain data on AlgoKit LocalNet: a launch, its
 * window and curve trades, graduation, pool swaps and a buyback poke (a root whose inner calls
 * swap on Tinyman). It must return what algokit-subscriber returned for the same searches, and a
 * search answered by a node behind the others must never make an indexer skip or count a trade twice.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const indexerClient = algorand.client.indexer
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-scan-test' })
const utf8 = (v: string) => new TextEncoder().encode(v)
let db: QwoopDb
let dispenser: Signer
let deployer: Signer
let d: Deployment
let tinyman: bigint
let apps: AppIds
let startRound: bigint
let endRound: bigint
let launchId: bigint
let asset: bigint

let tick = 0
const nextRound = () => algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `scan tick ${tick++}` })
async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}
const pay = (from: Signer, amount: bigint) => algorand.createTransaction.payment({ sender: from, receiver: d.factory.appAddress, amount: microAlgo(amount) })

/** Waits until the LocalNet indexer has ingested `round`. */
async function indexerAt(round: bigint): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (BigInt((await indexerClient.makeHealthCheck().do()).round) >= round) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`the indexer did not reach round ${round}`)
}

/** The launchpad's searches, as the old indexer gave them to the subscriber and as scan.ts takes them. */
function filtersOf(a: AppIds) {
  const ids = [...a.factories, a.buyback]
  const swap = (t: { applicationTransaction?: { applicationArgs?: Uint8Array[] } }) => isTinymanSwap(t.applicationTransaction?.applicationArgs)
  const appFilters: AppFilter[] = [...ids.map((appId) => ({ appId })), { appId: a.tinyman!, test: swap }]
  const named = [...ids.map((appId) => ({ name: `app:${appId}`, filter: { appId } })), { name: 'pools', filter: { appId: a.tinyman!, customFilter: swap } }]
  return { appFilters, named }
}

/** The old path: the subscriber over [from, to], no algod block read (maxRoundsToSync 0). */
async function subscriberRead(filters: ReturnType<typeof filtersOf>['named'], from: bigint, to: bigint): Promise<SubscribedTransaction[]> {
  const r = await getSubscribedTransactions(
    { filters, watermark: from - 1n, currentRound: to, syncBehaviour: 'catchup-with-indexer', maxRoundsToSync: 0, maxIndexerRoundsToSync: 1_000_000 },
    algod,
    indexerClient,
  )
  return r.subscribedTransactions
}

/** What a transaction list says, field by field, the inner tree included (ids, offsets, parents). */
function shape(t: ChainTxn | SubscribedTransaction): unknown {
  return {
    id: t.id,
    round: t.confirmedRound,
    offset: t.intraRoundOffset,
    time: t.roundTime,
    parent: t.parentTransactionId ?? null,
    sender: t.sender.toString(),
    app: t.applicationTransaction?.applicationId ?? null,
    args: (t.applicationTransaction?.applicationArgs ?? []).map((a) => Buffer.from(a).toString('hex')),
    logs: (t.logs ?? []).map((l) => Buffer.from(l).toString('hex')),
    note: Buffer.from(t.note ?? new Uint8Array()).toString('hex'),
    created: t.createdAssetIndex ?? null,
    signed: t.signature?.sig !== undefined,
    inner: (t.innerTxns ?? []).map((i) => shape(i as ChainTxn)),
  }
}

/** An event as the database receives it (the logging transaction by id and shape). */
const eventShape = (e: ChainEvent) => ({ ...e, tx: shape(e.tx), note: Buffer.from(e.note).toString('hex') })

/**
 * The LocalNet indexer, except that the next `pages` answers of the searches of an app come from a
 * node stuck at `round`: what it returns stops there and its current-round says so.
 */
function laggy(real: algosdk.Indexer) {
  const plan = new Map<bigint, { round: bigint; pages: number }>()
  const client = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'searchForTransactions') {
        return () => {
          const b = target.searchForTransactions()
          let app: bigint | undefined
          const wrapped: typeof b = new Proxy(b, {
            get(bt, bp, br) {
              const v = Reflect.get(bt, bp, br) as unknown
              if (bp === 'do') {
                return async () => {
                  const res = await bt.do()
                  const lag = app !== undefined ? plan.get(app) : undefined
                  if (lag === undefined || lag.pages <= 0) return res
                  lag.pages--
                  const kept = res.transactions.filter((t) => (t.confirmedRound ?? 0n) <= lag.round)
                  return Object.assign(Object.create(Object.getPrototypeOf(res) as object) as typeof res, res, {
                    currentRound: lag.round,
                    transactions: kept,
                    nextToken: kept.length < res.transactions.length ? undefined : res.nextToken,
                  })
                }
              }
              if (typeof v !== 'function') return v
              return (...args: unknown[]) => {
                if (bp === 'applicationID') app = BigInt(args[0] as bigint)
                const out = (v as (...a: unknown[]) => unknown).apply(bt, args)
                return out === bt ? wrapped : out
              }
            },
          })
          return wrapped
        }
      }
      const v = Reflect.get(target, prop, receiver) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
  return { client, lag: (app: bigint, round: bigint, pages = 1) => plan.set(app, { round, pages }) }
}

/** The indexer client, counting the requests made through it (a search page or a health check is one each). */
function counting(real: algosdk.Indexer) {
  const c = { client: real, requests: 0 }
  c.client = new Proxy(real, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown
      if (typeof v !== 'function') return v
      return (...args: unknown[]) => {
        const b = (v as (...a: unknown[]) => unknown).apply(target, args)
        if (b === null || typeof b !== 'object' || !('do' in b)) return b
        const builder = b as { do: () => Promise<unknown>; doRaw?: () => Promise<unknown> }
        return new Proxy(builder, {
          get(bt, bp, br) {
            const f = Reflect.get(bt, bp, br) as unknown
            if (typeof f !== 'function') return f
            return (...a: unknown[]) => {
              if (bp === 'do' || bp === 'doRaw') c.requests++
              const out = (f as (...x: unknown[]) => unknown).apply(bt, a)
              return out === bt ? br : out
            }
          },
        })
      }
    },
  })
  return c
}

/** The Terminal's tables and the watermarks of a scenario, emptied. */
async function freshMarket(...names: string[]): Promise<void> {
  for (const t of ['market_trades', 'market_candles', 'market_pools'] as const) await db.deleteFrom(t).execute()
  await db.deleteFrom('indexer_state').where('name', 'in', names).execute()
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
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(100).microAlgo)
  startRound = BigInt((await algod.status().do()).lastRound)
  tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  d = await deployQwoop(algorand, { deployer, treasury: (await funded(algo(1).microAlgo)).toString(), treasuryBps: 2_000n, tinyman, nfdRegistry: 0n })
  apps = { factories: [d.factory.appId], buyback: d.buyback.appId, tinyman }

  // a launch with the creator's first buy (an inner acfg), a window, curve trades both ways
  const boxMbr = (await d.factory.send.holderBoxMbr()).return!
  const creator = await funded(CAP + algo(50).microAlgo)
  const d1 = await funded(CAP + algo(50).microAlgo)
  const trader = await funded(algo(2_000).microAlgo)
  launchId = (await d.factory.state.global.launches()) ?? 0n
  const cost = (await d.factory.send.launchCost({ args: { creatorBuy: CAP } })).return!
  asset = (await d.factory.send.launch({
    sender: creator,
    args: { pay: pay(creator, cost), name: 'Scanned', unitName: 'SCN', url: 'ipfs://bafy-scanned', metadataHash: new Uint8Array(32), creatorBuy: CAP },
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(10_000),
  })).return!
  await d.factory.send.deposit({ sender: d1, args: { pay: pay(d1, CAP + boxMbr), launchId } })
  while ((await d.factory.send.windowOpen({ args: { launchId } })).return) await nextRound()
  for (let i = 0; i < 3; i++) {
    await d.factory.send.buy({ sender: trader, args: { pay: pay(trader, algo(20).microAlgo + boxMbr), launchId, minTokensOut: 0 }, note: `scan buy ${i}`, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
    await nextRound()
  }
  const held = (await d.factory.send.balanceOf({ args: { launchId, holder: trader.toString() } })).return!
  await d.factory.send.sell({ sender: trader, args: { launchId, tokensIn: held / 3n, minAlgoOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })

  // completion, graduation (Tinyman's bootstrap inside), swaps on the pool both ways
  const s = (await d.factory.send.getCurve({ args: { launchId } })).return!
  const toComplete = C.grossForNet(P.targetAlgo - s.realAlgo, F.feeBps) + algo(10).microAlgo
  const whale = await funded(toComplete + algo(100).microAlgo)
  await d.factory.send.buy({ sender: whale, args: { pay: pay(whale, toComplete + boxMbr), launchId, minTokensOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
  const keeper = await funded(algo(20).microAlgo)
  await graduate(algorand, d.factory, keeper, launchId, tinyman)
  const poolAddr = algorand.account.logicsig(poolProgram(tinyman, asset)).addr
  const swapper = await funded(algo(200).microAlgo)
  await algorand.send.assetOptIn({ sender: swapper, assetId: asset })
  const swapCall = (i: number) => ({ note: utf8(`scan swap ${i}`), sender: swapper, appId: tinyman, args: [utf8('swap'), utf8('fixed-input'), algosdk.encodeUint64(1n)], accountReferences: [poolAddr], assetReferences: [asset, 0n], extraFee: microAlgo(1_000) })
  for (let i = 0; i < 3; i++) {
    await algorand.newGroup().addPayment({ sender: swapper, receiver: poolAddr, amount: algo(5 + i) }).addAppCall(swapCall(i)).send()
    await nextRound()
  }
  const bought = (await algorand.asset.getAccountInformation(swapper, asset)).balance
  await algorand.newGroup().addAssetTransfer({ sender: swapper, receiver: poolAddr, assetId: asset, amount: bought / 2n }).addAppCall(swapCall(9)).send()

  // the buyback: the platform fees swept into it, then a poke that buys the token on its pool (inner swaps)
  await d.factory.send.sweepPlatformFees({ sender: keeper, args: [], coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) })
  await setToken(d.buyback, deployer, launchId)
  await poke(d.buyback, keeper)
  endRound = BigInt((await algod.status().do()).lastRound)
  await indexerAt(endRound)
}, 600_000)

afterAll(async () => {
  await pool.end()
})

describe('the shared scanner (scan.ts) against algokit-subscriber on the same LocalNet data', () => {
  it('returns the same transactions, in the same order, with the same inner trees and ids', async () => {
    const { appFilters, named } = filtersOf(apps)
    const old = await subscriberRead(named, startRound, endRound)
    const now = await scanApps(indexerClient, appFilters, startRound, endRound)
    expect(old.length).toBeGreaterThan(10)
    // the poke's swap is an inner match under a root another search matched
    expect(now.txns.some((t) => t.parentTransactionId !== undefined && t.applicationTransaction?.applicationId === tinyman)).toBe(true)
    expect(now.txns.map(shape)).toEqual(old.map(shape))
    // and so are the events the launchpad applies from them, signers included
    expect(decodeEvents(now.txns, apps).map(eventShape)).toEqual(decodeEvents(old as unknown as ChainTxn[], apps).map(eventShape))
    // each search on its own (the Terminal reads the Tinyman one alone)
    for (let i = 0; i < named.length; i++) {
      const o = await subscriberRead([named[i]!], startRound, endRound)
      const n = await scanApps(indexerClient, [appFilters[i]!], startRound, endRound)
      expect(n.txns.map(shape)).toEqual(o.map(shape))
    }
  })

  it('gives the Terminal the same trades as the subscriber did', async () => {
    const { appFilters, named } = filtersOf(apps)
    const old = await subscriberRead([named.at(-1)!], startRound, endRound)
    const now = await scanApps(indexerClient, [appFilters.at(-1)!], startRound, endRound)
    const trades = decodeMarketTrades(now.txns, tinyman)
    // four swaps by the swapper and the poke's buy
    expect(trades.length).toBe(5)
    expect(trades).toEqual(decodeMarketTrades(old as unknown as ChainTxn[], tinyman))
  })
})

describe('a search answered by a node behind the others', () => {
  /** The trades the launchpad must hold for the launch, from one clean read of every round. */
  async function expectedTrades(): Promise<string[]> {
    const { appFilters } = filtersOf(apps)
    const all = decodeEvents((await scanApps(indexerClient, appFilters, startRound, endRound)).txns, apps)
    const keys: string[] = []
    for (const e of all) {
      const ev = e.event
      if (ev.name === 'Traded' || ev.name === 'CreatorBought' || (ev.name === 'WindowSettled' && ev.tokens > 0n)) keys.push(`${e.txid}:${e.eventIndex}`)
      if (ev.name === 'PoolSwap' && (ev.inputAsset === asset || ev.outputAsset === asset)) keys.push(`${e.txid}:${e.eventIndex}`)
    }
    return keys.sort()
  }

  it('the launchpad: the watermark stops at the lagging node, and every trade lands once', async () => {
    const expected = await expectedTrades()
    const rounds = (await db.selectFrom('trades').select('round').execute()).length
    expect(rounds).toBe(0)
    // the factory's search lands on a node stuck just before the second curve trade
    const { appFilters } = filtersOf(apps)
    const factoryTrades = decodeEvents((await scanApps(indexerClient, [appFilters[0]!], startRound, endRound)).txns, apps).filter((e) => e.event.name === 'Traded')
    const lagAt = factoryTrades[1]!.round - 1n
    const l = laggy(indexerClient)
    const qi = new QwoopIndexer({ db, algod, indexer: l.client, apps, startRound, maxIndexerRoundsToSync: 1_000 })
    l.lag(d.factory.appId, lagAt)
    const first = await qi.syncOnce()
    expect(first.to).toBe(lagAt)
    expect(await qi.watermark()).toBe(lagAt)
    const seen = await db.selectFrom('trades').select(['txid', 'round']).where('phase', '<>', 'pool').execute()
    expect(seen.every((t) => t.round <= lagAt)).toBe(true)
    // the next pass, from a node further behind still: the watermark never goes back
    l.lag(d.factory.appId, lagAt - 3n)
    expect((await qi.syncOnce()).to).toBe(lagAt)
    // then healthy nodes: everything up to the tip, each trade once
    for (let i = 0; i < 50 && (await qi.watermark()) < endRound; i++) await qi.syncOnce()
    expect(await qi.watermark()).toBeGreaterThanOrEqual(endRound)
    const rows = await db.selectFrom('trades').select(['txid', 'event_index', 'algo_micro']).execute()
    expect(rows.map((r) => `${r.txid}:${r.event_index}`).sort()).toEqual(expected)
    // the curve's counters saw each trade once, and the curve is the contract's
    const curve = await db.selectFrom('curves').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect(curve.trades).toBe(rows.length)
    expect(curve.volume_micro).toBe(rows.reduce((s, r) => s + r.algo_micro, 0n))
    expect(curve.creator_fees).toBe((await d.factory.send.getCurve({ args: { launchId } })).return!.creatorFees)
    const v = await db.selectFrom('candles').select(sql<bigint>`sum(volume_micro)::bigint`.as('v')).where('launch_id', '=', launchId).where('span', '=', '1m').executeTakeFirstOrThrow()
    expect(v.v).toBe(curve.volume_micro)
    // and the tables are what one clean pass over the same rounds writes
    const snapshot = async () => ({
      curves: await db.selectFrom('curves').selectAll().execute(),
      holders: await db.selectFrom('holders').selectAll().orderBy('address').execute(),
      trades: await db.selectFrom('trades').selectAll().orderBy('txid').orderBy('event_index').execute(),
      candles: await db.selectFrom('candles').selectAll().orderBy('span').orderBy('start_at').execute(),
      launches: await db.selectFrom('launches').select(['launch_id', 'status', 'pool_address', 'holders_dirty']).execute(),
    })
    const lagged = await snapshot()
    await qi.rebuild()
    const clean = new QwoopIndexer({ db, algod, indexer: indexerClient, apps, startRound, maxIndexerRoundsToSync: 1_000 })
    for (let i = 0; i < 50 && (await clean.watermark()) < endRound; i++) await clean.syncOnce()
    expect(await snapshot()).toEqual(lagged)
  })

  it('the Terminal: the watermark stops at the lagging node, and every trade lands once', async () => {
    const { appFilters } = filtersOf(apps)
    const expected = decodeMarketTrades((await scanApps(indexerClient, [appFilters.at(-1)!], startRound, endRound)).txns, tinyman)
    // stuck between the first and the second swap
    const lagAt = expected[1]!.round - 1n
    const l = laggy(indexerClient)
    const mi = new MarketIndexer({ db, algod, indexer: l.client, tinyman, startRound, maxIndexerRoundsToSync: 1_000 })
    l.lag(tinyman, lagAt)
    expect((await mi.syncOnce()).to).toBe(lagAt)
    expect((await db.selectFrom('market_trades').select('txid').execute()).length).toBe(1)
    l.lag(tinyman, lagAt - 2n)
    expect((await mi.syncOnce()).to).toBe(lagAt)
    for (let i = 0; i < 50 && (await mi.watermark()) < endRound; i++) await mi.syncOnce()
    const rows = await db.selectFrom('market_trades').select(['txid', 'algo_micro']).orderBy('round').orderBy('intra_round_offset').execute()
    expect(rows.map((r) => r.txid)).toEqual(expected.map((t) => t.txid))
    const v = await db.selectFrom('market_candles').select(sql<bigint>`sum(volume_micro)::bigint`.as('v')).where('span', '=', '1m').executeTakeFirstOrThrow()
    expect(BigInt(v.v)).toBe(rows.reduce((s, r) => s + r.algo_micro, 0n))
  })
})

describe('the Terminal fed by the launchpad pass (SwapFeed): the Tinyman swaps are downloaded once', () => {
  const expectedTerminal = async () => {
    const { appFilters } = filtersOf(apps)
    return decodeMarketTrades((await scanApps(indexerClient, [appFilters.at(-1)!], startRound, endRound)).txns, tinyman)
  }
  const terminalRows = () => db.selectFrom('market_trades').select(['txid', 'algo_micro']).orderBy('round').orderBy('intra_round_offset').execute()

  it('takes every swap from the launchpad pass, with no request of its own, never past a lagging Tinyman page', async () => {
    await freshMarket('market-fed', 'lp-fed')
    const expected = await expectedTerminal()
    const lagAt = expected[1]!.round - 1n
    const l = laggy(indexerClient)
    const feed = new SwapFeed()
    const qi = new QwoopIndexer({ db, algod, indexer: l.client, apps, startRound, maxIndexerRoundsToSync: 1_000, name: 'lp-fed', swapFeed: feed })
    const c = counting(indexerClient)
    const mi = new MarketIndexer({ db, algod, indexer: c.client, tinyman, startRound, maxIndexerRoundsToSync: 1_000, name: 'market-fed', feed })
    // the launchpad's Tinyman search lands on a node stuck between the first and the second swap
    l.lag(tinyman, lagAt)
    await qi.syncOnce()
    expect(feed.held.to).toBe(lagAt)
    const first = await mi.syncOnce()
    expect(first).toMatchObject({ to: lagAt, requests: 0 })
    expect((await terminalRows()).length).toBe(1)
    // a second Terminal pass before the launchpad read further: nothing to do, still no request
    expect(await mi.syncOnce()).toMatchObject({ to: lagAt, trades: 0, requests: 0 })
    for (let i = 0; i < 50 && (await mi.watermark()) < endRound; i++) {
      await qi.syncOnce()
      await mi.syncOnce()
    }
    expect(await mi.watermark()).toBeGreaterThanOrEqual(endRound)
    expect(c.requests).toBe(0)
    const rows = await terminalRows()
    expect(rows.map((r) => r.txid)).toEqual(expected.map((t) => t.txid))
    const v = await db.selectFrom('market_candles').select(sql<bigint>`sum(volume_micro)::bigint`.as('v')).where('span', '=', '1m').executeTakeFirstOrThrow()
    expect(BigInt(v.v)).toBe(rows.reduce((s, r) => s + r.algo_micro, 0n))
  })

  it('a launchpad pass that fails at its write still feeds the Terminal; a feed gone quiet makes it search alone', async () => {
    await freshMarket('market-fed', 'lp-broken')
    const expected = await expectedTerminal()
    const feed = new SwapFeed()
    // every batch with events fails to write (a database error in the launchpad's apply)
    const broken = new QwoopIndexer({
      db, algod, indexer: indexerClient, apps, startRound, maxIndexerRoundsToSync: 1_000, name: 'lp-broken', swapFeed: feed,
      applyLock: async () => { throw new Error('launchpad write failed') },
    })
    await expect(broken.syncOnce()).rejects.toThrow('launchpad write failed')
    expect(await broken.watermark()).toBe(startRound - 1n)
    const c = counting(indexerClient)
    const mi = new MarketIndexer({ db, algod, indexer: c.client, tinyman, startRound, maxIndexerRoundsToSync: 1_000, name: 'market-fed', feed })
    for (let i = 0; i < 10 && (await mi.watermark()) < endRound; i++) await mi.syncOnce()
    expect(c.requests).toBe(0)
    expect((await terminalRows()).map((r) => r.txid)).toEqual(expected.map((t) => t.txid))
    // a feed nobody feeds (the launchpad down before its search): the Terminal reads the chain itself
    await freshMarket('market-alone')
    const alone = new MarketIndexer({ db, algod, indexer: c.client, tinyman, startRound, maxIndexerRoundsToSync: 1_000, name: 'market-alone', feed: new SwapFeed() })
    const r = await alone.syncOnce()
    expect(r.requests).toBeGreaterThan(0)
    expect(c.requests).toBe(r.requests)
    for (let i = 0; i < 10 && (await alone.watermark()) < endRound; i++) await alone.syncOnce()
    expect((await terminalRows()).map((t) => t.txid)).toEqual(expected.map((t) => t.txid))
  })
})

describe('two lanes (indexer.ts): the launchpad on every pass, the buybacks and the rewards apps slower', () => {
  const snapshot = async () => ({
    curves: await db.selectFrom('curves').selectAll().execute(),
    holders: await db.selectFrom('holders').selectAll().orderBy('address').execute(),
    trades: await db.selectFrom('trades').selectAll().orderBy('txid').orderBy('event_index').execute(),
    candles: await db.selectFrom('candles').selectAll().orderBy('span').orderBy('start_at').execute(),
    launches: await db.selectFrom('launches').select(['launch_id', 'status', 'pool_address', 'holders_dirty']).execute(),
    graduations: await db.selectFrom('graduations').selectAll().execute(),
    pokes: await db.selectFrom('pokes').selectAll().orderBy('txid').execute(),
    sweeps: await db.selectFrom('platform_sweeps').selectAll().orderBy('txid').execute(),
  })
  const until = async (qi: QwoopIndexer, round: bigint) => {
    for (let i = 0; i < 100 && (await qi.watermark()) < round; i++) await qi.syncOnce()
  }

  it('write what one pass over every app wrote, from the round the single pass had reached; the quiet lane never runs ahead', async () => {
    const all = new QwoopIndexer({ db, algod, indexer: indexerClient, apps, startRound, maxIndexerRoundsToSync: 1_000 })
    await all.rebuild()
    await until(all, endRound)
    const want = await snapshot()
    // the poke (a buyback app call, with Tinyman swaps inside) and the sweep are both there
    expect(want.pokes.length).toBe(1)
    expect(want.sweeps.length).toBe(1)
    await all.rebuild()

    // the upgrade: the single pass had reached a round halfway, before the poke
    const mid = startRound + (endRound - startRound) / 2n
    expect(want.pokes[0]!.round).toBeGreaterThan(mid)
    const half = new QwoopIndexer({ db, algod, indexer: indexerClient, apps, startRound, maxIndexerRoundsToSync: Number(mid - startRound + 1n) })
    await half.syncOnce()
    expect(await half.watermark()).toBe(mid)

    const c = counting(indexerClient)
    const lp = new QwoopIndexer({ db, algod, indexer: c.client, apps, startRound, maxIndexerRoundsToSync: 20, lane: 'launchpad' })
    const quiet = new QwoopIndexer({ db, algod, indexer: c.client, apps, startRound, maxIndexerRoundsToSync: 1_000, lane: 'quiet' })
    // before the launchpad lane's first write the quiet lane has no round to start from: it waits, with no request
    expect(await quiet.syncOnce()).toMatchObject({ events: 0 })
    expect(c.requests).toBe(0)
    const quietRow = () => db.selectFrom('indexer_state').select('last_round').where('name', '=', 'main-quiet').executeTakeFirst()
    expect(await quietRow()).toBeUndefined()
    // the launchpad lane: one health check and one search per app of its own (two factories' worth: factory, Tinyman)
    await lp.syncOnce()
    // the quiet lane takes over at the round the single pass had reached
    expect((await quietRow())?.last_round).toBe(mid)
    const lead = await lp.watermark()
    expect(lead).toBeLessThan(endRound)
    // and reads no further than the launchpad lane, with no health check of its own
    const before = c.requests
    await quiet.syncOnce()
    expect(await quiet.watermark()).toBe(lead)
    // one search of the only quiet app here (the buyback), and its empty end page when it has rows
    expect(c.requests - before).toBeLessThanOrEqual(2)
    await until(lp, endRound)
    await until(quiet, endRound)
    expect(await quiet.watermark()).toBe(await lp.watermark())
    expect(await snapshot()).toEqual(want)
  })

  it('a launchpad pass makes one health check and no second one', async () => {
    const c = counting(indexerClient)
    const health: string[] = []
    const client = new Proxy(c.client, {
      get(target, prop, receiver) {
        if (prop === 'makeHealthCheck') health.push('h')
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    const lp = new QwoopIndexer({ db, algod, indexer: client, apps, startRound, name: 'health-count', lane: 'launchpad', maxIndexerRoundsToSync: 1_000 })
    await lp.syncOnce()
    expect(health.length).toBe(1)
  })
})

describe('Nodely requests per minute, before and after (review 16 Dec, package 3)', () => {
  /** Requests of one launchpad pass and one Terminal sync over [first, last], the old way and the new. */
  async function measure(first: bigint, last: bigint) {
    const { appFilters, named } = filtersOf(apps)
    const quietIds = new Set([apps.buyback, apps.buybackV2, apps.rewards, apps.rewardsV2].filter((a) => a !== undefined))
    const c = counting(indexerClient)
    const count = async (fn: () => Promise<unknown>) => {
      const before = c.requests
      await fn()
      return c.requests - before
    }
    // before: a health check, the subscriber's search of every app, a second health check; the
    // Terminal: its own health check and its own search of every Tinyman swap
    const oldPass = await count(async () => {
      await c.client.makeHealthCheck().do()
      await getSubscribedTransactions({ filters: named, watermark: first - 1n, currentRound: last, syncBehaviour: 'catchup-with-indexer', maxRoundsToSync: 0, maxIndexerRoundsToSync: 1_000_000 }, algod, c.client)
      await c.client.makeHealthCheck().do()
    })
    const oldMarket = await count(async () => {
      await c.client.makeHealthCheck().do()
      await getSubscribedTransactions({ filters: [named.at(-1)!], watermark: first - 1n, currentRound: last, syncBehaviour: 'catchup-with-indexer', maxRoundsToSync: 0, maxIndexerRoundsToSync: 1_000_000 }, algod, c.client)
    })
    // after: one health check and the launchpad lane's apps; the quiet lane's apps (no health
    // check, its tip is the launchpad's watermark); the Terminal fed by the pass: nothing
    const feed = new SwapFeed()
    const lane = appFilters.filter((f) => !quietIds.has(f.appId))
    const newPass = await count(async () => {
      await c.client.makeHealthCheck().do()
      const r = await scanApps(c.client, lane, first, last)
      // what QwoopIndexer.syncOnce hands the Terminal (its Tinyman search is the lane's last)
      feed.publish(first, capWatermark(first - 1n, last, r.upTo), merge([r.byFilter.at(-1)!]))
    })
    const quietPass = await count(() => scanApps(c.client, appFilters.filter((f) => quietIds.has(f.appId)), first, last))
    // the Terminal's watermark: the window's start, as after the previous pass (its rescan reads the 8 rounds before again)
    await db.deleteFrom('indexer_state').where('name', '=', `market-measure-${first}`).execute()
    await db.insertInto('indexer_state').values({ name: `market-measure-${first}`, last_round: first - 1n + 8n, updated_at: new Date() }).execute()
    const mi = new MarketIndexer({ db, algod, indexer: c.client, tinyman, startRound, name: `market-measure-${first}`, feed, maxIndexerRoundsToSync: 1_000 })
    const newMarket = await count(() => mi.syncOnce())
    // per minute at the production cadences: a launchpad pass every 8 s, the Terminal every 16 s
    // (every second pass), the quiet lane every 45 s
    const perMin = { before: oldPass * 7.5 + oldMarket * 3.75, after: newPass * 7.5 + quietPass * (60 / 45) + newMarket * 3.75 }
    return { oldPass, oldMarket, newPass, quietPass, newMarket, perMin }
  }

  it('fewer requests on busy rounds and on idle ones', async () => {
    // busy: the last rounds of the scenario (a sweep, a poke with swaps inside, the token set)
    const busy = await measure(endRound - 10n, endRound)
    // idle: eleven rounds with no call to any of our apps nor to Tinyman
    for (let i = 0; i < 11; i++) await nextRound()
    const last = BigInt((await algod.status().do()).lastRound)
    await indexerAt(last)
    const idle = await measure(last - 10n, last)
    console.info('requests (LocalNet apps: 1 factory, buyback, Tinyman):', JSON.stringify({ busy, idle }))
    for (const m of [busy, idle]) {
      expect(m.newMarket).toBe(0)
      expect(m.newPass).toBeLessThan(m.oldPass)
      expect(m.perMin.after).toBeLessThan(m.perMin.before)
    }
  })
})
