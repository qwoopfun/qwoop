import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp, priceDecimal } from '@qwoop/db'
import { POOL_BOOTSTRAP_FUNDING, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Signer, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import { MarketIndexer } from '../src/market.js'
import { PoolSweep, tinymanPoolRead } from '../src/poolsweep.js'

/**
 * Every pool's own state, read through the indexer's account search from real Tinyman v2 pools (the mainnet
 * bytecode on LocalNet): a token nobody traded gets its price, liquidity moved without a swap is seen, and
 * the first swap then turns it into a traded one.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const { algod, indexer } = algorand.client
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-poolsweep-test' })
const utf8 = (v: string) => new TextEncoder().encode(v)

let db: QwoopDb
let creator: Signer
let tinyman: bigint
let startRound: bigint
let sweep: PoolSweep
const made: { asset: bigint; addr: string; lp: bigint }[] = []

async function bootstrap(withAlgo: bigint | null): Promise<void> {
  const asset = (await algorand.send.assetCreate({ sender: creator, total: 10n ** 12n, decimals: 3, assetName: `Quiet ${made.length}`, unitName: `Q${made.length}` })).assetId
  const pl = algorand.account.logicsig(poolProgram(tinyman, asset))
  await algorand.newGroup()
    .addPayment({ sender: creator, receiver: pl, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), staticFee: microAlgo(10_000) })
    .addAppCall({ sender: pl, appId: tinyman, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [asset, 0n], rekeyTo: algosdk.getApplicationAddress(tinyman), staticFee: microAlgo(0) })
    .send()
  const lp = ((await algorand.app.getLocalState(tinyman, pl.addr)).pool_token_asset_id as { value: bigint }).value
  if (withAlgo !== null) {
    await algorand.send.assetOptIn({ sender: creator, assetId: lp })
    await algorand.newGroup()
      .addAssetTransfer({ sender: creator, receiver: pl.addr, assetId: asset, amount: 10n ** 11n })
      .addPayment({ sender: creator, receiver: pl.addr, amount: microAlgo(withAlgo) })
      .addAppCall({ sender: creator, appId: tinyman, args: [utf8('add_initial_liquidity')], accountReferences: [pl.addr], assetReferences: [lp], extraFee: microAlgo(1_000) })
      .send()
  }
  made.push({ asset, addr: pl.addr.toString(), lp })
}

async function caughtUp(): Promise<void> {
  const target = BigInt((await algod.status().do()).lastRound)
  for (let i = 0; i < 150; i++) {
    if (BigInt((await indexer.makeHealthCheck().do()).round) >= target) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('the LocalNet indexer is behind')
}

const row = (i: number) => db.selectFrom('market_pools').selectAll().where('pool', '=', made[i]!.addr).executeTakeFirst()
async function chain(i: number): Promise<[bigint, bigint]> {
  const ls = await algorand.app.getLocalState(tinyman, made[i]!.addr)
  return [(ls.asset_1_reserves as { value: bigint }).value, (ls.asset_2_reserves as { value: bigint }).value]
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
  const dispenser = await algorand.account.localNetDispenser()
  creator = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: creator, amount: algo(2_000) })
  tinyman = (await deployTinymanLocal(algorand, creator)).appId
  startRound = BigInt((await algod.status().do()).lastRound)
  await bootstrap(500_000_000n)
  await bootstrap(80_000_000n)
  await bootstrap(null) // made, never funded
  // two pages for three pools
  sweep = new PoolSweep({ db, indexer, tinyman, pact: null, page: 2, pauseMs: 0 })
}, 180_000)

afterAll(async () => {
  await pool.end()
})

describe('reading every pool from the chain', () => {
  it('lists the funded pools with the reserves of the contract, page after page, and no trade', async () => {
    await caughtUp()
    // ALGO sent straight to the pool is not in its reserves
    await algorand.send.payment({ sender: creator, receiver: made[1]!.addr, amount: algo(7) })
    await caughtUp()
    expect(await sweep.lastAt()).toBeNull()
    const s = await sweep.run()
    expect([s.pools, s.added]).toEqual([3, 2])
    expect(s.requests).toBeGreaterThan(1)
    for (const i of [0, 1]) {
      const [token, micro] = await chain(i)
      expect(await row(i)).toMatchObject({ asset_id: made[i]!.asset, amm: 'tinyman', app_id: tinyman, reserve_asset: token.toString(), reserve_algo: micro, price: priceDecimal(micro, token), trades: 0n, last_trade_at: null, known_before_trade: true })
    }
    expect((await row(1))!.reserve_algo).toBe(80_000_000n)
    expect(await row(2)).toBeUndefined()
    expect(await sweep.lastAt()).not.toBeNull()
  }, 60_000)

  it('sees liquidity taken out without a swap, and a pool funded later (that one can be a new pair)', async () => {
    const { asset, addr, lp } = made[0]!
    const mine = (await algorand.asset.getAccountInformation(creator, lp)).balance
    await algorand.newGroup()
      .addAssetTransfer({ sender: creator, receiver: addr, assetId: lp, amount: mine / 2n })
      .addAppCall({ sender: creator, appId: tinyman, args: [utf8('remove_liquidity'), algosdk.encodeUint64(0n), algosdk.encodeUint64(0n)], accountReferences: [addr], assetReferences: [asset, 0n], extraFee: microAlgo(2_000) })
      .send()
    await bootstrap(60_000_000n)
    await caughtUp()
    expect((await sweep.run()).added).toBe(1)
    const [token, micro] = await chain(0)
    expect(micro).toBeLessThan(260_000_000n)
    expect(await row(0)).toMatchObject({ reserve_asset: token.toString(), reserve_algo: micro, last_trade_at: null })
    expect(await row(3)).toMatchObject({ known_before_trade: false })
  }, 60_000)

  it('the first swap makes it a traded pool; a later reading keeps its trades', async () => {
    const { asset, addr } = made[0]!
    await algorand.newGroup()
      .addPayment({ sender: creator, receiver: addr, amount: algo(5) })
      .addAppCall({ sender: creator, appId: tinyman, args: [utf8('swap'), utf8('fixed-input'), algosdk.encodeUint64(1n)], accountReferences: [addr], assetReferences: [asset, 0n], extraFee: microAlgo(1_000) })
      .send()
    await caughtUp()
    const mi = new MarketIndexer({ db, algod, indexer, tinyman, startRound, maxIndexerRoundsToSync: 1_000 })
    const target = BigInt((await algod.status().do()).lastRound)
    for (let i = 0; i < 100 && (await mi.watermark()) < target; i++) await mi.syncOnce()
    const [token, micro] = await chain(0)
    expect(await row(0)).toMatchObject({ trades: 1n, reserve_asset: token.toString(), reserve_algo: micro, price: priceDecimal(micro, token), known_before_trade: true })
    // the parameters of every listed token, traded or not
    expect(await mi.enrich()).toBe(3)
    await sweep.run()
    const after = (await row(0))!
    expect(after).toMatchObject({ trades: 1n, reserve_algo: micro })
    expect(after.last_trade_at).not.toBeNull()
  }, 60_000)

  it('takes nothing from an account whose address is not the pool of the pair it names', () => {
    const kv = (k: string, uint: bigint) => ({ key: utf8(k), value: { type: 2, uint, bytes: '' } }) as never
    const state = [kv('asset_1_id', made[0]!.asset), kv('asset_2_id', 0n), kv('asset_1_reserves', 5n), kv('asset_2_reserves', 7n)]
    expect(tinymanPoolRead(made[0]!.addr, state, tinyman, 9n)).toMatchObject({ asset_id: made[0]!.asset, reserve_algo: 7n, round: 9n })
    expect(tinymanPoolRead(made[1]!.addr, state, tinyman, 9n)).toBeNull()
    // an ASA/ASA pool
    expect(tinymanPoolRead(made[0]!.addr, [kv('asset_1_id', made[0]!.asset), kv('asset_2_id', 5n)], tinyman, 9n)).toBeNull()
  })
})
