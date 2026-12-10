import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { poolProgram } from '@qwoop/market'
import type algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { QwoopBuybackV2Client } from '../../../contracts/clients/QwoopBuybackV2Client'
import { type Deployment, type Signer, deployBuybackV2, deployQwoop, deployTinymanLocal, graduate, setTokenV2 } from '../../../contracts/deploy/deploy'
import type { Alert } from '../src/alert.js'
import { QwoopIndexer } from '../src/indexer.js'
import { type JobOutcome, QwoopKeeper, buybackV2Problem } from '../src/keeper.js'

/**
 * The keeper and the second buyback (qwoop-buyback/2) on AlgoKit LocalNet, with Tinyman v2 from
 * the mainnet bytecode and a throwaway Postgres (packages/db/README.md). $QWOOP is launched and
 * graduated on a v1 deployment, as on mainnet; the v2 buyback takes it and the keeper runs it:
 * pokes on its pacing, waits out a price pushed off its average (and restarts the average once it
 * is an hour old), and harvests the locked LP's fees.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const POKE_INTERVAL = 300n
const MIN_TWAP = 600
const OBSERVE_EVERY = 3_600
const WHALE_BUY = algo(45_000).microAlgo

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pgPool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-keeper-v2-test' })
let db: QwoopDb
let dispenser: Signer
let deployer: Signer
let treasury: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let v1: Deployment
let bb: QwoopBuybackV2Client
let asset: bigint
let pool: algosdk.Address
let keeper: QwoopKeeper
let signer: Signer
const alerts: Alert[] = []
let startRound: bigint

let n = 0
const note = (tag: string) => `${tag} ${n++}`
const utf8 = (v: string) => new TextEncoder().encode(v)
const u64 = (v: bigint) => {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, v)
  return b
}

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}
const nextRound = () => algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
const round = async () => BigInt((await algod.status().do()).lastRound)
async function untilRound(r: bigint): Promise<void> {
  while ((await round()) < r) await nextRound()
}
/** Moves the block clock forward (dev mode adds the offset to the next block only). */
async function jump(seconds: number): Promise<void> {
  await algod.setBlockOffsetTimestamp(seconds).do()
  try {
    await nextRound()
  } finally {
    await algod.setBlockOffsetTimestamp(0).do()
  }
}
/** The next poke slot of the keeper's pacing, past the buyback's own interval. */
async function nextPokeSlot(): Promise<void> {
  const last = (await bb.state.global.lastPoke()) ?? 0n
  const now = await round()
  const slotAfter = now - (now % POKE_INTERVAL) + POKE_INTERVAL
  await untilRound(slotAfter > last + POKE_INTERVAL ? slotAfter : last + POKE_INTERVAL)
}

const balance = async (a: string | algosdk.Address) => (await algorand.account.getInformation(a)).balance.microAlgo
const tokens = async (a: string | algosdk.Address, id: bigint) => (await algorand.asset.getAccountInformation(a, id)).balance
async function algoReserve(): Promise<bigint> {
  const local = await algorand.app.getLocalState(tinyman.appId, pool)
  return (local.asset_2_reserves as { value: bigint }).value
}
async function swapIn(who: Signer, amount: bigint): Promise<void> {
  await algorand
    .newGroup()
    .addPayment({ sender: who, receiver: pool, amount: microAlgo(amount), note: note('buy') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('buy') })
    .send()
}
async function swapOut(who: Signer, amount: bigint): Promise<void> {
  await algorand
    .newGroup()
    .addAssetTransfer({ sender: who, receiver: pool, assetId: asset, amount, note: note('sell') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('sell') })
    .send()
}

const v2Poke = (jobs: JobOutcome[]) => jobs.find((j) => j.kind === 'poke' && j.factoryAppId === 0n && j.launchId === -2n)
const v2Harvest = (jobs: JobOutcome[]) => jobs.find((j) => j.kind === 'harvest' && j.factoryAppId === bb.appId && j.launchId === -1n)
const newKeeper = (harvestEveryRounds: bigint) =>
  new QwoopKeeper({
    db, algorand, signer, alert: (a) => alerts.push(a),
    factoryAppIds: [v1.factory.appId], buybackAppId: v1.buyback.appId, buybackV2AppId: bb.appId, tinymanAppId: tinyman.appId,
    harvestEveryRounds, harvestMinAlgo: 1n,
  })

beforeAll(async () => {
  await pgPool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pgPool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pgPool)

  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(200).microAlgo)
  treasury = await funded(algo(1).microAlgo)
  signer = await funded(algo(20).microAlgo)
  startRound = await round()
  tinyman = await deployTinymanLocal(algorand, deployer)
  v1 = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman: tinyman.appId, nfdRegistry: 0n })

  // $QWOOP, as on mainnet: launched on the v1 factory, completed by a whale, graduated to Tinyman
  const creator = await funded(algo(20).microAlgo)
  const launchId = (await v1.factory.state.global.launches()) ?? 0n
  const cost = (await v1.factory.send.launchCost({ args: { creatorBuy: 0 } })).return!
  asset = (
    await v1.factory.send.launch({
      sender: creator,
      args: {
        pay: algorand.createTransaction.payment({ sender: creator, receiver: v1.factory.appAddress, amount: microAlgo(cost) }),
        name: 'Qwoop', unitName: 'QWOOP', url: 'https://qwoop.fun/t/qwoop.json', metadataHash: new Uint8Array(32), creatorBuy: 0,
      },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
  ).return!
  while ((await v1.factory.send.windowOpen({ args: { launchId } })).return) await nextRound()
  const whale = await funded(WHALE_BUY + algo(100).microAlgo)
  const boxMbr = (await v1.factory.send.holderBoxMbr()).return!
  await v1.factory.send.buy({
    sender: whale,
    args: { pay: algorand.createTransaction.payment({ sender: whale, receiver: v1.factory.appAddress, amount: microAlgo(WHALE_BUY + boxMbr) }), launchId, minTokensOut: 0 },
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(20_000),
  })
  await graduate(algorand, v1.factory, await funded(algo(10).microAlgo), launchId, tinyman.appId)
  pool = algorand.account.logicsig(poolProgram(tinyman.appId, asset)).addr

  bb = await deployBuybackV2(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, lpBps: 5_000n, burnVault: v1.burnVault.appId, tinyman: tinyman.appId })
}, 300_000)

afterAll(async () => {
  await pgPool.end()
})

describe('the keeper and the second buyback', () => {
  it('starts only for the real QwoopBuybackV2 code', async () => {
    expect(await buybackV2Problem(algod, bb.appId)).toBeNull()
    expect(await buybackV2Problem(algod, v1.buyback.appId)).toMatch(/runs other code than this build's QwoopBuybackV2 artifact/)
    expect(await buybackV2Problem(algod, 999_999_999n)).toMatch(/does not exist/)
  })

  it('leaves it alone until it holds its token, then waits for a 10-minute price average', async () => {
    const early = await newKeeper(1_000_000n).tick()
    expect(v2Poke(early)).toBeUndefined()
    expect(v2Harvest(early)).toBeUndefined()

    await algorand.send.payment({ sender: dispenser, receiver: bb.appAddress, amount: algo(5_000), note: note('budget') })
    await setTokenV2(bb, deployer, asset)
    keeper = newKeeper(1_000_000n)
    const first = await keeper.tick()
    expect(v2Poke(first)).toMatchObject({ state: 'skipped', note: 'price average too short' })
    expect(v2Harvest(first)).toMatchObject({ state: 'skipped', note: 'price average too short' })
    // each slot once
    const again = await keeper.tick()
    expect(v2Poke(again)).toBeUndefined()
    expect(v2Harvest(again)).toBeUndefined()
  }, 300_000)

  it('pokes on its pacing: the treasury share, then the burn and the locked liquidity', async () => {
    await jump(MIN_TWAP + 10)
    await nextPokeSlot()
    const treasuryBefore = await balance(treasury)
    const out = await keeper.tick()
    const poke = v2Poke(out)
    expect(poke?.state).toBe('done')
    expect(poke?.txid).toBeTruthy()
    expect((await balance(treasury)) - treasuryBefore).toBe(algo(1_000).microAlgo)
    expect((await bb.state.global.totalSpent())!).toBeGreaterThan(0n)
    expect((await bb.state.global.lockedLiquidity())!).toBeGreaterThan(0n)
    expect(await tokens(bb.appAddress, asset)).toBe(0n)
    // the buyback paces itself: nothing until its interval is over
    expect(v2Poke(await keeper.tick())).toBeUndefined()
    const row = await db.selectFrom('keeper_jobs').selectAll().where('kind', '=', 'poke').where('launch_id', '=', -2n).where('state', '=', 'done').execute()
    expect(row.map((r) => [r.factory_app_id, r.txid])).toEqual([[0n, poke!.txid]])
  }, 300_000)

  it('waits out a price pushed off its average, restarts the average after an hour, then pokes', async () => {
    // the average runs at the old price for 10 minutes, then someone doubles the price
    await jump(MIN_TWAP + 10)
    const pump = (await algoReserve()) / 2n
    const pumper = await funded(pump + algo(10).microAlgo)
    await algorand.send.assetOptIn({ sender: pumper, assetId: asset, note: note('optin') })
    await swapIn(pumper, pump)
    await nextPokeSlot()
    const spentBefore = (await bb.state.global.totalSpent())!

    const held = v2Poke(await keeper.tick())
    expect(held?.state).toBe('skipped')
    expect(held?.note).toMatch(/more than 5% off its average; last observation under an hour old/)
    expect((await bb.state.global.totalSpent())!).toBe(spentBefore)

    // an hour later the contract lets anyone restart the average: the keeper does
    await jump(OBSERVE_EVERY + 10)
    await nextPokeSlot()
    const obsBefore = (await bb.state.global.obsAt())!
    const observed = v2Poke(await keeper.tick())
    expect(observed?.state).toBe('skipped')
    expect(observed?.note).toMatch(/observed \(\w+\), the average starts again/)
    expect((await bb.state.global.obsAt())!).toBeGreaterThan(obsBefore)
    expect((await bb.state.global.totalSpent())!).toBe(spentBefore)

    // 10 minutes of the new average: the poke goes through
    await jump(MIN_TWAP + 10)
    await nextPokeSlot()
    expect(v2Poke(await keeper.tick())?.state).toBe('done')
    expect((await bb.state.global.totalSpent())!).toBeGreaterThan(spentBefore)
  }, 600_000)

  it("harvests the locked LP's fees when they are worth it, once per slot", async () => {
    const trader = await funded(algo(100_000).microAlgo)
    await algorand.send.assetOptIn({ sender: trader, assetId: asset, note: note('optin') })
    for (let i = 0; i < 12; i++) {
      await swapIn(trader, algo(3_000).microAlgo)
      await swapOut(trader, await tokens(trader, asset))
    }
    await jump(MIN_TWAP + 10)
    const treasuryBefore = await balance(treasury)
    const burnedBefore = (await bb.state.global.totalBurned())!
    const lockedBefore = (await bb.state.global.lockedLiquidity())!

    const harvester = newKeeper(7n)
    const out = await harvester.tick()
    expect(v2Harvest(out)?.state).toBe('done')
    expect(await balance(treasury)).toBeGreaterThan(treasuryBefore)
    expect((await bb.state.global.totalBurned())!).toBeGreaterThan(burnedBefore)
    expect((await bb.state.global.lockedLiquidity())!).toBeGreaterThanOrEqual(lockedBefore)
    expect((await bb.state.global.totalHarvestedAlgo())!).toBeGreaterThan(0n)
    // not twice: the same slot is handled, a new one finds nothing worth the fee
    expect(v2Harvest(await harvester.tick())?.state).not.toBe('done')
    expect(alerts).toEqual([])
  }, 600_000)

  it('the indexer writes its pokes into qwoop.pokes and its harvests into qwoop.buyback_harvests', async () => {
    const qi = new QwoopIndexer({ db, algod, indexer: algorand.client.indexer, apps: { factories: [v1.factory.appId], buyback: v1.buyback.appId, buybackV2: bb.appId }, startRound, maxIndexerRoundsToSync: 5_000 })
    const target = await round()
    for (let i = 0; i < 100 && (await qi.watermark()) < target; i++) {
      await qi.syncOnce()
      if ((await qi.watermark()) < target) await new Promise((r) => setTimeout(r, 200))
    }
    expect(await qi.watermark()).toBeGreaterThanOrEqual(target)

    const pokes = await db.selectFrom('pokes').selectAll().where('buyback_app_id', '=', bb.appId).orderBy('round').execute()
    const done = await db.selectFrom('keeper_jobs').select('txid').where('kind', '=', 'poke').where('launch_id', '=', -2n).where('state', '=', 'done').execute()
    expect(pokes.map((p) => p.txid).sort()).toEqual(done.map((d) => d.txid).sort())
    for (const p of pokes) {
      expect(p.on_curve).toBe(false)
      expect(p.burn_spend! + p.lp_spend!).toBe(p.spent)
      expect(p.lp_added!).toBeGreaterThan(0n)
      expect(p.caller).toBe(signer.toString())
    }
    // the totals the contract keeps
    expect(pokes.reduce((a, p) => a + p.spent, 0n)).toBe((await bb.state.global.totalSpent())!)
    expect(pokes.reduce((a, p) => a + p.lp_added!, 0n)).toBe((await bb.state.global.totalLpAdded())!)

    const harvests = await db.selectFrom('buyback_harvests').selectAll().execute()
    expect(harvests).toHaveLength(1)
    expect(harvests[0]!.buyback_app_id).toBe(bb.appId)
    expect(harvests[0]!.algo).toBe((await bb.state.global.totalHarvestedAlgo())!)
    expect(harvests[0]!.lp_removed).toBeGreaterThan(0n)
    // burned on chain = what the pokes and the harvest burned
    expect(pokes.reduce((a, p) => a + p.burned, 0n) + harvests[0]!.burned).toBe((await bb.state.global.totalBurned())!)

    // a round read twice changes nothing
    await qi.syncOnce()
    expect(await db.selectFrom('pokes').select('txid').where('buyback_app_id', '=', bb.appId).execute()).toHaveLength(pokes.length)
  }, 300_000)
})
