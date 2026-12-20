import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp, priceDecimal } from '@qwoop/db'
import { POOL_BOOTSTRAP_FUNDING, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Signer, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import { MarketIndexer, RESERVE_REFRESH_MS, pruneMarket, roundsAgo } from '../src/market.js'

/**
 * The Terminal's indexer against real chain data: a token nobody launched on Qwoop, its own
 * Tinyman v2 pool (the mainnet bytecode on AlgoKit LocalNet), swaps both ways, and a throwaway
 * Postgres 17. Every number is compared with Tinyman's own state.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const indexerClient = algorand.client.indexer
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-market-test' })
const utf8 = (v: string) => new TextEncoder().encode(v)

let db: QwoopDb
let dispenser: Signer
let tinyman: bigint
let mi: MarketIndexer
let asset: bigint
let poolAddr: algosdk.Address
let trader: Signer

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}

async function syncToChain(): Promise<void> {
  const target = BigInt((await algod.status().do()).lastRound)
  for (let i = 0; i < 100; i++) {
    await mi.syncOnce()
    if ((await mi.watermark()) >= target) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`market indexer did not reach round ${target}`)
}

async function reserves(): Promise<[bigint, bigint]> {
  const ls = await algorand.app.getLocalState(tinyman, poolAddr)
  return [(ls.asset_1_reserves as { value: bigint }).value, (ls.asset_2_reserves as { value: bigint }).value]
}

const swapCall = (note?: Uint8Array) => ({
  sender: trader, appId: tinyman, args: [utf8('swap'), utf8('fixed-input'), algosdk.encodeUint64(1n)],
  accountReferences: [poolAddr], assetReferences: [asset, 0n], extraFee: microAlgo(1_000), ...(note ? { note } : {}),
})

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
  const deployer = await funded(algo(100).microAlgo)
  const startRound = BigInt((await algod.status().do()).lastRound)
  tinyman = (await deployTinymanLocal(algorand, deployer)).appId

  // a token launched anywhere but Qwoop: 8 decimals, a clawback and a freeze address still set
  const creator = await funded(algo(1_000).microAlgo)
  asset = (await algorand.send.assetCreate({
    sender: creator, total: 10n ** 17n, decimals: 8, assetName: 'Outside Cat', unitName: 'OCAT', url: 'https://example.com/ocat',
    clawback: creator.toString(), freeze: creator.toString(), manager: creator.toString(),
  })).assetId

  // its Tinyman v2 pool: bootstrap, then the first liquidity from the creator
  const pl = algorand.account.logicsig(poolProgram(tinyman, asset))
  poolAddr = pl.addr
  await algorand.newGroup()
    // the funding payment pays the whole group's fees (the pool's call and Tinyman's inner ones)
    .addPayment({ sender: creator, receiver: pl, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), staticFee: microAlgo(10_000) })
    .addAppCall({
      sender: pl, appId: tinyman, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')],
      assetReferences: [asset, 0n], rekeyTo: algosdk.getApplicationAddress(tinyman), staticFee: microAlgo(0),
    })
    .send()
  const lp = (await algorand.app.getLocalState(tinyman, poolAddr)).pool_token_asset_id as { value: bigint }
  await algorand.send.assetOptIn({ sender: creator, assetId: lp.value })
  await algorand.newGroup()
    .addAssetTransfer({ sender: creator, receiver: poolAddr, assetId: asset, amount: 10n ** 16n })
    .addPayment({ sender: creator, receiver: poolAddr, amount: algo(500) })
    .addAppCall({ sender: creator, appId: tinyman, args: [utf8('add_initial_liquidity')], accountReferences: [poolAddr], assetReferences: [lp.value], extraFee: microAlgo(1_000) })
    .send()

  trader = await funded(algo(300).microAlgo)
  await algorand.send.assetOptIn({ sender: trader, assetId: asset })
  mi = new MarketIndexer({ db, algod, indexer: indexerClient, tinyman, startRound, maxIndexerRoundsToSync: 1_000 })
}, 300_000)

afterAll(async () => {
  await pool.end()
})

describe('the Terminal indexer on LocalNet: every Tinyman v2 pool, not only Qwoop launches', () => {
  it('indexes a buy and a sell on an outside token, with the price from the reserves', async () => {
    await algorand.newGroup()
      .addPayment({ sender: trader, receiver: poolAddr, amount: algo(20) })
      .addAppCall(swapCall(utf8('qwoop/terminal')))
      .send()
    const bought = (await algorand.asset.getAccountInformation(trader, asset)).balance
    const [r1buy, r2buy] = await reserves()
    await algorand.newGroup()
      .addAssetTransfer({ sender: trader, receiver: poolAddr, assetId: asset, amount: bought / 4n })
      .addAppCall(swapCall())
      .send()

    await syncToChain()

    const t = await db.selectFrom('market_trades').selectAll().where('asset_id', '=', asset).orderBy('round').orderBy('intra_round_offset').execute()
    expect(t.map((x) => [x.side, x.trader, x.via, x.pool])).toEqual([
      ['buy', trader.toString(), 'qwoop', poolAddr.toString()],
      ['sell', trader.toString(), 'extern', poolAddr.toString()],
    ])
    expect(t[0]!.algo_micro).toBe(algo(20).microAlgo)
    expect(t[0]!.tokens).toBe(bought.toString())
    expect(t[0]!.price_after).toBe(priceDecimal(r2buy, r1buy))
    expect(t[1]!.tokens).toBe((bought / 4n).toString())
    const [r1, r2] = await reserves()
    expect(t[1]!.price_after).toBe(priceDecimal(r2, r1))
    expect(t[0]!.signer).toBe('sig')

    const p = await db.selectFrom('market_pools').selectAll().where('pool', '=', poolAddr.toString()).executeTakeFirstOrThrow()
    expect(p.asset_id).toBe(asset)
    expect(p.app_id).toBe(tinyman)
    expect(p.trades).toBe(2n)
    expect([p.reserve_asset, p.reserve_algo]).toEqual([r1.toString(), r2])
    expect(p.price).toBe(priceDecimal(r2, r1))
    expect(BigInt(p.volume_micro)).toBe(t[0]!.algo_micro + t[1]!.algo_micro)

    // six candle spans, each holding both trades: volume, buys and sells, close = the last price
    const c = await db.selectFrom('market_candles').selectAll().where('asset_id', '=', asset).execute()
    expect(new Set(c.map((x) => x.span))).toEqual(new Set(['1m', '5m', '15m', '1h', '4h', '1d']))
    const day = c.find((x) => x.span === '1d')!
    expect([day.buys, day.sells, BigInt(day.volume_micro)]).toEqual([1, 1, t[0]!.algo_micro + t[1]!.algo_micro])
    expect(day.close).toBe(priceDecimal(r2, r1))
  }, 120_000)

  it('counts nothing twice when the same rounds are read again', async () => {
    const before = await db.selectFrom('market_pools').select(['trades', 'volume_micro']).where('pool', '=', poolAddr.toString()).executeTakeFirstOrThrow()
    // a second indexer from the very first round, as after a crash before the watermark moved
    await db.updateTable('indexer_state').set({ last_round: (await mi.watermark()) - 50n }).where('name', '=', 'market').execute()
    await syncToChain()
    const after = await db.selectFrom('market_pools').select(['trades', 'volume_micro']).where('pool', '=', poolAddr.toString()).executeTakeFirstOrThrow()
    expect(after).toEqual(before)
    expect((await db.selectFrom('market_trades').select('txid').where('asset_id', '=', asset).execute()).length).toBe(2)
    const day = await db.selectFrom('market_candles').select(['buys', 'sells']).where('asset_id', '=', asset).where('span', '=', '1d').executeTakeFirstOrThrow()
    expect(day).toEqual({ buys: 1, sells: 1 })
  }, 120_000)

  it('reads the parameters of every asset it saw: decimals, clawback and freeze for the safety signals', async () => {
    expect(await mi.enrich()).toBe(1)
    const a = await db.selectFrom('market_assets').selectAll().where('asset_id', '=', asset).executeTakeFirstOrThrow()
    expect([a.name, a.unit_name, a.decimals, a.total, a.url, a.deleted]).toEqual(['Outside Cat', 'OCAT', 8, (10n ** 17n).toString(), 'https://example.com/ocat', false])
    expect(a.clawback).not.toBeNull()
    expect(a.freeze).not.toBeNull()
    // already fetched: nothing left to read
    expect(await mi.enrich()).toBe(0)
  })

  it("reads what the reserve address holds (the market cap's supply in circulation), and again only once it is stale", async () => {
    // no reserve address: nothing to read
    expect(await mi.refreshReserves()).toBe(0)
    // the creator as the reserve (it still holds what it did not put in the pool)
    const creator = (await db.selectFrom('market_assets').select('creator').where('asset_id', '=', asset).executeTakeFirstOrThrow()).creator!
    await db.updateTable('market_assets').set({ reserve: creator }).where('asset_id', '=', asset).execute()
    expect(await mi.refreshReserves()).toBe(1)
    const held = (await algorand.asset.getAccountInformation(creator, asset)).balance
    const a = await db.selectFrom('market_assets').select(['reserve_balance', 'reserve_balance_at']).where('asset_id', '=', asset).executeTakeFirstOrThrow()
    expect(a.reserve_balance).toBe(held.toString())
    expect(await mi.refreshReserves()).toBe(0)
    // six hours on, it is read again; a reserve address that never opted in holds none
    await db.updateTable('market_assets').set({ reserve: algosdk.generateAccount().addr.toString() }).where('asset_id', '=', asset).execute()
    expect(await mi.refreshReserves(25, new Date(a.reserve_balance_at!.getTime() + RESERVE_REFRESH_MS + 1_000))).toBe(1)
    expect((await db.selectFrom('market_assets').select('reserve_balance').where('asset_id', '=', asset).executeTakeFirstOrThrow()).reserve_balance).toBe('0')
  })

  it('prunes old trades and short candles, keeps the hourly and daily ones', async () => {
    // LocalNet's block clock runs ahead of the wall clock (other suites move it): count from the trades' own time
    const t = (await db.selectFrom('market_trades').select('block_time').where('asset_id', '=', asset).orderBy('block_time', 'desc').executeTakeFirstOrThrow()).block_time
    // nothing is old a day later
    expect(await pruneMarket(db, new Date(t.getTime() + 86_400_000))).toEqual({ trades: 0n, candles: 0n })
    // forty days on: the trades and the 1m/5m/15m candles go; 4h stays a year, 1h and 1d forever
    const later = new Date(t.getTime() + 40 * 86_400_000)
    // one of the two made through Qwoop's Terminal, the other through another app: only the other one goes
    const first = await db.selectFrom('market_trades').select(['txid', 'event_index']).where('asset_id', '=', asset).orderBy('block_time').executeTakeFirstOrThrow()
    await db.updateTable('market_trades').set({ via: 'extern' }).where('asset_id', '=', asset).execute()
    await db.updateTable('market_trades').set({ via: 'qwoop' }).where('txid', '=', first.txid).where('event_index', '=', first.event_index).execute()
    expect(await pruneMarket(db, later)).toEqual({ trades: 1n, candles: 3n })
    const left = await db.selectFrom('market_trades').select(['txid', 'via']).where('asset_id', '=', asset).execute()
    expect(left).toEqual([{ txid: first.txid, via: 'qwoop' }])
    const spans = (await db.selectFrom('market_candles').select('span').where('asset_id', '=', asset).execute()).map((c) => c.span).sort()
    expect(spans).toEqual(['1d', '1h', '4h'])
    // the pool's totals are history, not rows: they stay
    expect((await db.selectFrom('market_pools').select('trades').where('pool', '=', poolAddr.toString()).executeTakeFirstOrThrow()).trades).toBe(2n)
  })

  it('starts a fresh Terminal a few days back from the tip', () => {
    expect(roundsAgo(1_000_000n, 7)).toBe(1_000_000n - 216_000n)
    expect(roundsAgo(100n, 7)).toBe(1n)
  })
})
