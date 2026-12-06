import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { QwoopFactoryClient } from '../../../contracts/clients/QwoopFactoryClient'
import type { QwoopFactoryV2Client } from '../../../contracts/clients/QwoopFactoryV2Client'
import { type Deployment, type Signer, deployFactoryV2, deployQwoop, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import type { FactoryVersion } from '../src/factories.js'
import { QwoopIndexer } from '../src/indexer.js'
import { QwoopKeeper } from '../src/keeper.js'
import { factoryVersions, readStartupFacts, startupProblems } from '../src/startup.js'

/**
 * Two factory versions side by side on LocalNet, as after the qwoop-factory/2 deploy: 1.1 keeps
 * trading, 2 takes the new launches, and both number their launches from 0. The indexer reads both in one pass and
 * one watermark, every row carries its factory, and the keeper calls the factory that holds the launch.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-factories-test' })
let db: QwoopDb
let dispenser: Signer
let d: Deployment
let v1: QwoopFactoryClient
let v2: QwoopFactoryV2Client
/** The two versions' methods used here have the same ABI on both. */
type AnyFactory = QwoopFactoryClient | QwoopFactoryV2Client
let versions: Map<bigint, FactoryVersion>
let tinyman: bigint
let qi: QwoopIndexer
let startRound: bigint

let tick = 0
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `factories tick ${tick++}` })
}
async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}
const pay = (f: AnyFactory, from: Signer, amount: bigint) => algorand.createTransaction.payment({ sender: from, receiver: f.appAddress, amount: microAlgo(amount) })

async function syncToChain(): Promise<void> {
  const target = BigInt((await algod.status().do()).lastRound)
  for (let i = 0; i < 100; i++) {
    await qi.syncOnce()
    if ((await qi.watermark()) >= target) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`indexer did not reach round ${target}`)
}

async function launch(f: AnyFactory, creator: Signer, name: string): Promise<{ launchId: bigint; asset: bigint }> {
  const launchId = (await f.state.global.launches()) ?? 0n
  const cost = (await f.send.launchCost({ args: { creatorBuy: 0n } })).return!
  const asset = (
    await f.send.launch({
      sender: creator,
      args: { pay: pay(f, creator, cost), name, unitName: name.slice(0, 4).toUpperCase(), url: `ipfs://bafy-${name}`, metadataHash: new Uint8Array(32), creatorBuy: 0n },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
  ).return!
  return { launchId, asset }
}

const buy = async (f: AnyFactory, who: Signer, launchId: bigint, algoIn: bigint, boxMbr: bigint) =>
  f.send.buy({ sender: who, args: { pay: pay(f, who, algoIn + boxMbr), launchId, minTokensOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })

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
  startRound = BigInt((await algod.status().do()).lastRound)
  tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  const treasury = (await funded(algo(1).microAlgo)).toString()
  d = await deployQwoop(algorand, { deployer, treasury, treasuryBps: 2_000n, tinyman, nfdRegistry: 0n })
  v1 = d.factory
  v2 = await deployFactoryV2(algorand, { deployer, tinyman, nfdRegistry: 0n, nodeOperator: treasury }, d)
  // what main() does at startup: each factory's version from its code on chain
  const facts = await readStartupFacts(algod, { factoryAppIds: [v1.appId, v2.appId], tinymanAppId: tinyman })
  expect(startupProblems(facts)).toEqual([])
  versions = factoryVersions(facts)
  qi = new QwoopIndexer({ db, algod, indexer: algorand.client.indexer, apps: { factories: [v1.appId, v2.appId], buyback: d.buyback.appId, tinyman }, startRound, maxIndexerRoundsToSync: 1_000 })
}, 300_000)

afterAll(async () => {
  await pool.end()
})

describe('two factories on LocalNet', () => {
  let a1: bigint
  let a2: bigint
  let trader1: Signer
  let trader2: Signer
  let depositor: Signer
  let boxMbr: bigint

  it('finds each factory version from its code on chain', () => {
    expect(versions).toEqual(new Map([[v1.appId, '1.1'], [v2.appId, '2']]))
  })

  it('both have a launch 0, indexed under its own factory', async () => {
    boxMbr = (await v1.send.holderBoxMbr()).return!
    // qwoop-factory/2 keeps each Window share in its own, bigger box
    const depositMbr = (await v2.send.depositBoxMbr()).return!
    expect(depositMbr).toBe(25_700n)
    const creator = await funded(algo(50).microAlgo)
    depositor = await funded(2n * CAP + algo(50).microAlgo)
    trader1 = await funded(algo(200).microAlgo)
    trader2 = await funded(algo(200).microAlgo)

    const l1 = await launch(v1, creator, 'oldone')
    const l2 = await launch(v2, creator, 'newone')
    expect([l1.launchId, l2.launchId]).toEqual([0n, 0n])
    a1 = l1.asset
    a2 = l2.asset
    // the same depositor in both Windows
    await v1.send.deposit({ sender: depositor, args: { pay: pay(v1, depositor, algo(20).microAlgo + boxMbr), launchId: 0n } })
    await v2.send.deposit({ sender: depositor, args: { pay: pay(v2, depositor, algo(30).microAlgo + depositMbr), launchId: 0n } })
    await syncToChain()

    const rows = await db.selectFrom('launches').select(['factory_app_id', 'launch_id', 'asset_id', 'name', 'status']).orderBy('factory_app_id').execute()
    expect(rows).toEqual([
      { factory_app_id: v1.appId, launch_id: 0n, asset_id: a1, name: 'oldone', status: 'window' },
      { factory_app_id: v2.appId, launch_id: 0n, asset_id: a2, name: 'newone', status: 'window' },
    ])
    const deposits = await db.selectFrom('window_deposits').select(['factory_app_id', 'launch_id', 'amount']).orderBy('factory_app_id').execute()
    expect(deposits).toEqual([
      { factory_app_id: v1.appId, launch_id: 0n, amount: algo(20).microAlgo },
      { factory_app_id: v2.appId, launch_id: 0n, amount: algo(30).microAlgo },
    ])
    const curves = await db.selectFrom('curves').select(['factory_app_id', 'window_total']).orderBy('factory_app_id').execute()
    expect(curves.map((c) => c.window_total)).toEqual([algo(20).microAlgo, algo(30).microAlgo])
    // the outbox names the factory, so a live page never mixes the two launch 0s
    const launched = await db.selectFrom('outbox').select('payload').where('topic', '=', 'chain.Launched').execute()
    const payloads = launched.map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as { factoryAppId: string; launchId: string })
    expect(payloads.map((p) => [p.factoryAppId, p.launchId]).sort()).toEqual([[v1.appId.toString(), '0'], [v2.appId.toString(), '0']].sort())
  })

  it('trades on v1 land on v1, and the keeper settles the v2 Window on v2', async () => {
    while ((await v1.send.windowOpen({ args: { launchId: 0n } })).return || (await v2.send.windowOpen({ args: { launchId: 0n } })).return) await nextRound()
    // v1's Window settles with the first trade after it; v2's has no trade, so it waits for the keeper
    await buy(v1, trader1, 0n, algo(40).microAlgo, boxMbr)
    await syncToChain()
    const status = async () => (await db.selectFrom('launches').select(['factory_app_id', 'status']).orderBy('factory_app_id').execute()).map((r) => r.status)
    expect(await status()).toEqual(['curve', 'window'])

    const signer = await funded(algo(10).microAlgo)
    const keeper = new QwoopKeeper({ db, algorand, factoryAppIds: [v1.appId, v2.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, signer, harvestEveryRounds: 1_000_000n, factoryVersions: versions })
    const jobs = await keeper.tick()
    expect(jobs.map((j) => [j.kind, j.factoryAppId, j.launchId, j.state])).toEqual([['settle', v2.appId, 0n, 'done']])
    expect((await v2.send.getCurve({ args: { launchId: 0n } })).return!.settled).toBe(true)
    const row = await db.selectFrom('keeper_jobs').select(['kind', 'factory_app_id', 'launch_id', 'state']).execute()
    expect(row).toEqual([{ kind: 'settle', factory_app_id: v2.appId, launch_id: 0n, state: 'done' }])

    await buy(v2, trader2, 0n, algo(60).microAlgo, boxMbr)
    await syncToChain()
    expect(await status()).toEqual(['curve', 'curve'])
    // nothing left to do on either factory
    expect((await keeper.tick()).filter((j) => j.state === 'done')).toEqual([])

    const trades = await db.selectFrom('trades').select(['factory_app_id', 'launch_id', 'phase', 'trader']).orderBy('factory_app_id').orderBy('round').orderBy('intra_round_offset').execute()
    expect(trades).toEqual([
      { factory_app_id: v1.appId, launch_id: 0n, phase: 'window', trader: null },
      { factory_app_id: v1.appId, launch_id: 0n, phase: 'curve', trader: trader1.toString() },
      { factory_app_id: v2.appId, launch_id: 0n, phase: 'window', trader: null },
      { factory_app_id: v2.appId, launch_id: 0n, phase: 'curve', trader: trader2.toString() },
    ])
    // each curve row equals its own factory's state on chain
    for (const f of [v1, v2]) {
      const onChain = (await f.send.getCurve({ args: { launchId: 0n } })).return!
      const c = await db.selectFrom('curves').selectAll().where('factory_app_id', '=', f.appId).where('launch_id', '=', 0n).executeTakeFirstOrThrow()
      expect([c.real_algo, c.token_reserve, c.creator_fees, c.liquidity_fund]).toEqual([onChain.realAlgo, onChain.tokenReserve, onChain.creatorFees, onChain.liquidityFund])
      const v = await db.selectFrom('candles').select(sql<bigint>`sum(volume_micro)::bigint`.as('v')).where('factory_app_id', '=', f.appId).where('span', '=', '1d').executeTakeFirstOrThrow()
      expect(v.v).toBe(c.volume_micro)
    }
    // holders per (factory, launch): each trader holds only the token they bought
    const held = await db.selectFrom('holders').select(['factory_app_id', 'address', 'balance']).where('address', 'in', [trader1.toString(), trader2.toString()]).orderBy('factory_app_id').execute()
    expect(held.map((h) => [h.factory_app_id, h.address])).toEqual([[v1.appId, trader1.toString()], [v2.appId, trader2.toString()]])
    expect(held[0]!.balance).toBe((await v1.send.balanceOf({ args: { launchId: 0n, holder: trader1.toString() } })).return!)
    expect(held[1]!.balance).toBe((await v2.send.balanceOf({ args: { launchId: 0n, holder: trader2.toString() } })).return!)
  })

  it('a replayed range over both factories counts nothing twice', async () => {
    const snapshot = async () => ({
      trades: await db.selectFrom('trades').select(['factory_app_id', 'txid']).orderBy('txid').execute(),
      curves: await db.selectFrom('curves').selectAll().orderBy('factory_app_id').execute(),
      holders: await db.selectFrom('holders').selectAll().orderBy('factory_app_id').orderBy('address').execute(),
      outbox: (await db.selectFrom('outbox').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow()).n,
    })
    const before = await snapshot()
    await db.updateTable('indexer_state').set({ last_round: startRound - 1n }).where('name', '=', 'main').execute()
    await syncToChain()
    expect(await snapshot()).toEqual(before)
  })
})
