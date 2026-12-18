import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import { beforeAll, describe, expect, it } from 'vitest'
import { QwoopBuybackV2Factory, type QwoopBuybackV2Client } from '../clients/QwoopBuybackV2Client'
import type { QwoopFactoryV2Client } from '../clients/QwoopFactoryV2Client'
import type { QwoopRewardsV2Client } from '../clients/QwoopRewardsV2Client'
import {
  BUYBACK_V2_FUNDING,
  BUYBACK_V2_MIN_SPEND,
  type Deployment,
  type Signer,
  type V2Progress,
  deployBuybackV2,
  deployFactoryForBuybackV2,
  deployQwoop,
  deployRewardsV2,
  deployTinymanLocal,
  buybackV2PoolDepth,
  graduate,
  harvestV2,
  pokeV2,
  deployV2Set,
  setTokenV2,
  v2WiringProblems,
  verifyAppCode,
} from '../deploy/deploy'
import { POOL_BOOTSTRAP_FUNDING, poolProgram, u64, utf8 } from './helpers'

/**
 * QwoopBuybackV2 and QwoopRewardsV2 on a real chain (AlgoKit LocalNet, dev mode) against the
 * original Tinyman v2 bytecode.
 *
 * The story: a v1 deployment launches and graduates $QWOOP (as on mainnet), then the v2 buyback
 * takes the ASA, a factory names it as platform, and it spends: half burned, half liquidity locked
 * for good. Then the attacks: oxhulk's sandwich (GHSA-88xf-rp4v-3wqh) with a front-buy 19x the
 * pool, the same within the price tolerance, and a just-in-time liquidity inflation; a fees-only
 * harvest; and the rewards fix (GHSA-xpm4-f2c5-h5pg): the buyback share waits for activation.
 *
 * Run: npm run test:localnet -w @qwoop/contracts
 */

const TREASURY_BPS = 2_000n
const LP_BPS = 5_000n
const POKE_INTERVAL = 300n
const POKE_REWARD = 30_000n
const MIN_TWAP = 600
const OBSERVE_EVERY = 3_600
const CHALLENGE = 172_800
const WHALE_BUY = algo(45_000).microAlgo

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
let dispenser: Signer
let deployer: Signer
let treasury: Signer
let caller: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let v1: Deployment
let bb: QwoopBuybackV2Client
let factory2: QwoopFactoryV2Client
let rewards2: QwoopRewardsV2Client
let asset: bigint
let lp: bigint
let pool: algosdk.Address

let n = 0
const note = (tag = 'v2') => `${tag} ${n++}`

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}
const nextRound = () => algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
const round = async () => (await algod.status().do()).lastRound
const latest = async () => {
  const s = await algod.status().do()
  return Number((await algod.block(s.lastRound).do()).block.header.timestamp)
}
/** Moves the block clock forward (dev mode adds the offset to the next block only). */
async function jump(seconds: number): Promise<void> {
  const before = await latest()
  await algod.setBlockOffsetTimestamp(seconds).do()
  try {
    await nextRound()
  } finally {
    await algod.setBlockOffsetTimestamp(0).do()
  }
  expect(await latest()).toBeGreaterThanOrEqual(before + seconds)
}
async function waitPokeInterval(): Promise<void> {
  const last = (await bb.state.global.lastPoke()) ?? 0n
  while ((await round()) < last + POKE_INTERVAL) await nextRound()
}
/** Ready for a poke: the interval passed and the price average is long enough. */
async function ready(): Promise<void> {
  await waitPokeInterval()
  await jump(MIN_TWAP + 10)
}

const balance = async (a: string | algosdk.Address) => (await algorand.account.getInformation(a)).balance.microAlgo
const tokens = async (a: string | algosdk.Address, id: bigint) => (await algorand.asset.getAccountInformation(a, id)).balance
async function poolState() {
  const local = await algorand.app.getLocalState(tinyman.appId, pool)
  const num = (k: string) => (local[k] as { value: bigint }).value
  const raw = (k: string) => {
    const v = local[k] as { valueRaw?: Uint8Array; value: unknown }
    return v.valueRaw ?? (v.value as Uint8Array)
  }
  return { r1: num('asset_1_reserves'), r2: num('asset_2_reserves'), issued: num('issued_pool_tokens'), fee: num('total_fee_share'), cumulative: raw('asset_1_cumulative_price') }
}
const toBig = (b: Uint8Array) => (b.length === 0 ? 0n : BigInt(`0x${Buffer.from(b).toString('hex')}`))
const isqrt = (v: bigint): bigint => {
  if (v < 2n) return v
  let x = BigInt(Math.floor(Math.sqrt(Number(v))))
  while (x * x > v) x--
  while ((x + 1n) * (x + 1n) <= v) x++
  return x
}

/** A trader on the pool, from its own account, in its own group (as an attacker would). */
async function buy(who: Signer, amount: bigint): Promise<void> {
  await algorand
    .newGroup()
    .addPayment({ sender: who, receiver: pool, amount: microAlgo(amount), note: note('buy') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('buy') })
    .send()
}
async function sell(who: Signer, amount: bigint): Promise<void> {
  await algorand
    .newGroup()
    .addAssetTransfer({ sender: who, receiver: pool, assetId: asset, amount, note: note('sell') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('sell') })
    .send()
}
async function optIn(who: Signer, id: bigint): Promise<void> {
  await algorand.send.assetOptIn({ sender: who, assetId: id, note: note('optin') })
}

beforeAll(async () => {
  try {
    await algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(200).microAlgo)
  treasury = await funded(algo(1).microAlgo)
  caller = await funded(algo(20).microAlgo)
  tinyman = await deployTinymanLocal(algorand, deployer)
  v1 = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: TREASURY_BPS, tinyman: tinyman.appId, nfdRegistry: 0n })

  // $QWOOP, as on mainnet: launched on the v1 factory, completed by a whale, graduated to Tinyman
  const creator = await funded(algo(20).microAlgo)
  const launchId = (await v1.factory.state.global.launches()) ?? 0n
  const cost = (await v1.factory.send.launchCost({ args: { creatorBuy: 0 } })).return!
  asset = (
    await v1.factory.send.launch({
      sender: creator,
      args: {
        pay: algorand.createTransaction.payment({ sender: creator, receiver: v1.factory.appAddress, amount: microAlgo(cost) }),
        name: 'Qwoop',
        unitName: 'QWOOP',
        url: 'https://qwoop.fun/t/qwoop.json',
        metadataHash: new Uint8Array(32),
        creatorBuy: 0,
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
}, 300_000)

describe('QwoopBuybackV2 setup', () => {
  it('refuses a treasury or liquidity share above 50%', async () => {
    const f = algorand.client.getTypedAppFactory(QwoopBuybackV2Factory, { defaultSender: deployer })
    const args = { treasury: treasury.toString(), treasuryBps: TREASURY_BPS, lpBps: LP_BPS, burnVault: v1.burnVault.appId, tinyman: tinyman.appId }
    await expect(f.send.create.createApplication({ args: { ...args, treasuryBps: 5_001n }, note: note() })).rejects.toThrow(/treasury share above 50%/)
    await expect(f.send.create.createApplication({ args: { ...args, lpBps: 5_001n }, note: note() })).rejects.toThrow(/liquidity share above 50%/)
  })

  it('refuses a pool too small for a poke, and starts once the ALGO reserve reaches the floor', async () => {
    // floor(r × 30 / 20,000) >= MIN_SPEND (5 ALGO) needs r >= 3,333.333334 ALGO at Tinyman's 0.3%
    const maker = await funded(algo(3_700).microAlgo)
    const small = (
      await algorand.send.assetCreate({ sender: maker, total: 10n ** 15n, decimals: 6, assetName: 'Small', unitName: 'SMALL', note: note('asa') })
    ).assetId
    await v1.burnVault.send.optIn({
      sender: maker,
      args: { mbrPayment: algorand.createTransaction.payment({ sender: maker, receiver: v1.burnVault.appAddress, amount: microAlgo(100_000), note: note() }), asset: small },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(5_000),
      note: note(),
    })
    const smallPool = algorand.account.logicsig(poolProgram(tinyman.appId, small))
    await algorand
      .newGroup()
      .addPayment({ sender: maker, receiver: smallPool.addr, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note('boot') })
      .addAppCall({ sender: smallPool, appId: tinyman.appId, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [small, 0n], rekeyTo: tinyman.appAddress, staticFee: microAlgo(0) })
      .addPayment({ sender: maker, receiver: maker, amount: microAlgo(0), extraFee: microAlgo(6_000), note: note('boot') })
      .send()
    const local = async () => {
      const l = await algorand.app.getLocalState(tinyman.appId, smallPool.addr)
      return (k: string) => (l[k] as { value: bigint }).value
    }
    const smallLp = (await local())('pool_token_asset_id')
    await algorand.send.assetOptIn({ sender: maker, assetId: smallLp, note: note() })
    await algorand
      .newGroup()
      .addAssetTransfer({ sender: maker, receiver: smallPool.addr, assetId: small, amount: 10n ** 12n, note: note('add') })
      .addPayment({ sender: maker, receiver: smallPool.addr, amount: microAlgo(3_333_000_000n), note: note('add') })
      .addAppCall({ sender: maker, appId: tinyman.appId, args: [utf8('add_initial_liquidity')], accountReferences: [smallPool.addr], assetReferences: [smallLp], extraFee: microAlgo(1_000), note: note('add') })
      .send()
    expect((await local())('total_fee_share')).toBe(30n)
    expect((await local())('asset_2_reserves')).toBe(3_333_000_000n)
    // the deploy's pre-check reads the same numbers (npm run deploy:v2 stops before any app exists)
    expect(await buybackV2PoolDepth(algorand, tinyman.appId, small)).toEqual({ algoReserve: 3_333_000_000n, feeBps: 30n, cap: 4_999_500n, deepEnough: false })

    // its own creator: the main buyback below is created by `deployer` with the same note and args
    const b = await deployBuybackV2(algorand, { deployer: maker, treasury: treasury.toString(), treasuryBps: TREASURY_BPS, lpBps: LP_BPS, burnVault: v1.burnVault.appId, tinyman: tinyman.appId })
    await expect(setTokenV2(b, maker, small)).rejects.toThrow(/pool too small for a poke/)
    expect(await b.state.global.tokenSet()).toBeFalsy()

    // a trader buys 10 ALGO of it: the reserve passes the floor and the same call goes through
    await algorand
      .newGroup()
      .addPayment({ sender: maker, receiver: smallPool.addr, amount: algo(10), note: note('buy') })
      .addAppCall({ sender: maker, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [smallPool.addr], assetReferences: [small, 0n], staticFee: microAlgo(2_000), note: note('buy') })
      .send()
    const reserve = (await local())('asset_2_reserves')
    expect(reserve).toBeGreaterThan(3_333_333_334n)
    const depth = await buybackV2PoolDepth(algorand, tinyman.appId, small)
    expect(depth.deepEnough).toBe(true)
    expect(depth.cap).toBeGreaterThanOrEqual(BUYBACK_V2_MIN_SPEND)
    await setTokenV2(b, maker, small)
    expect(await b.state.global.tokenSet()).toBeTruthy()
    expect(await b.state.global.anchor()).toBe(reserve)
  })

  it('is deployed, wired to a new factory and given $QWOOP once, by the creator only', async () => {
    bb = await deployBuybackV2(algorand, { deployer, treasury: treasury.toString(), treasuryBps: TREASURY_BPS, lpBps: LP_BPS, burnVault: v1.burnVault.appId, tinyman: tinyman.appId })
    await expect(pokeV2(bb, caller)).rejects.toThrow(/token not set/)
    const stranger = await funded(algo(1).microAlgo)
    await expect(setTokenV2(bb, stranger, asset)).rejects.toThrow(/creator only/)
    await setTokenV2(bb, deployer, asset)
    await expect(setTokenV2(bb, deployer, asset)).rejects.toThrow(/token already set/)
    lp = (await bb.state.global.lpAsset())!
    expect(await bb.state.global.asset()).toBe(asset)
    expect(await bb.state.global.anchor()).toBe((await poolState()).r2)
    // the first observation is Tinyman's cumulative price brought to this block
    expect(await bb.state.global.obsAt()).toBeGreaterThan(0n)

    rewards2 = await deployRewardsV2(algorand, { deployer, buyback: bb.appAddress.toString(), poster: deployer.toString(), guardian: treasury.toString() })
    factory2 = await deployFactoryForBuybackV2(
      algorand,
      { deployer, burnVault: v1.burnVault.appId, tinyman: tinyman.appId, nfdRegistry: 0n, nodeOperator: treasury.toString(), rewards: rewards2.appAddress.toString() },
      bb,
    )
    expect(await factory2.state.global.platform()).toBe(bb.appAddress.toString())
    expect(await bb.state.global.factory()).toBe(factory2.appId)
    await expect(bb.send.setFactory({ sender: deployer, args: { factory: factory2.appId }, populateAppCallResources: true, note: note() })).rejects.toThrow(/factory already set/)
  })

  it('cannot be updated or deleted', async () => {
    await expect(
      algorand.send.appUpdate({ sender: deployer, appId: bb.appId, approvalProgram: '#pragma version 10\nint 1', clearStateProgram: '#pragma version 10\nint 1' }),
    ).rejects.toThrow()
    await expect(algorand.send.appDelete({ sender: deployer, appId: bb.appId })).rejects.toThrow()
  })
})

describe('an honest poke: the treasury share, then half burned and half locked as liquidity', () => {
  it('waits for a price average at least 10 minutes long', async () => {
    await algorand.send.payment({ sender: dispenser, receiver: bb.appAddress, amount: algo(5_000), note: note() })
    await waitPokeInterval()
    await expect(pokeV2(bb, caller)).rejects.toThrow(/price average too short/)
  })

  it('pays the treasury, burns half the spend and locks the other half in the pool', async () => {
    await jump(MIN_TWAP + 10)
    // a launch on the new factory pays its 10 ALGO fee to this buyback through sweepPlatformFees
    const creator = await funded(algo(20).microAlgo)
    const cost = (await factory2.send.launchCost({ args: { creatorBuy: 0 }, note: note() })).return!
    await factory2.send.launch({
      sender: creator,
      args: {
        pay: algorand.createTransaction.payment({ sender: creator, receiver: factory2.appAddress, amount: microAlgo(cost) }),
        name: 'Other',
        unitName: 'OTH',
        url: 'https://qwoop.fun/t/oth.json',
        metadataHash: new Uint8Array(32),
        creatorBuy: 0,
      },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
      note: note(),
    })
    const platformFees = (await factory2.state.global.platformFees()) ?? 0n
    expect(platformFees).toBeGreaterThan(0n)

    const before = await poolState()
    const fresh = algo(5_000).microAlgo + platformFees
    const cut = (fresh * TREASURY_BPS) / 10_000n
    const spend = (before.r2 * before.fee) / 20_000n
    const lpSpend = (spend * LP_BPS) / 10_000n
    const treasuryBefore = await balance(treasury)
    const vaultBefore = await tokens(v1.burnVault.appAddress, asset)

    await pokeV2(bb, caller)

    expect((await factory2.state.global.platformFees()) ?? 0n).toBe(0n)
    expect((await balance(treasury)) - treasuryBefore).toBe(cut)
    expect(await bb.state.global.totalSpent()).toBe(spend)
    // nothing stays here but the LP: the bought $QWOOP is in the BurnVault
    expect(await tokens(bb.appAddress, asset)).toBe(0n)
    const burned = (await tokens(v1.burnVault.appAddress, asset)) - vaultBefore
    expect(burned).toBeGreaterThan(0n)
    expect(await bb.state.global.totalBurned()).toBe(burned)
    const lpHeld = await tokens(bb.appAddress, lp)
    expect(lpHeld).toBeGreaterThan(0n)
    expect(await bb.state.global.totalLpAdded()).toBe(lpHeld)
    // the LP it got is about issued x lpSpend / (2 x reserve): the single add charges the fee on half
    const after = await poolState()
    const expectedLp = (before.issued * lpSpend) / (2n * before.r2)
    expect(lpHeld).toBeGreaterThan((expectedLp * 97n) / 100n)
    // the pool got the spend, less Tinyman's protocol fee (1/6 of its 0.3%), kept outside the reserves
    expect(after.r2 - before.r2).toBeLessThanOrEqual(spend)
    expect(after.r2 - before.r2).toBeGreaterThan(spend - (spend * 30n) / 10_000n)
    // the locked liquidity is what the LP holds now (sqrt(k) units, rounded up)
    const locked = (await bb.state.global.lockedLiquidity())!
    expect(locked).toBeGreaterThanOrEqual((lpHeld * isqrt(after.r1 * after.r2)) / after.issued)
    // the budget: everything left of the fresh money minus the spend and the reward
    expect(await bb.state.global.budget()).toBe(fresh - cut - spend - POKE_REWARD)
    // the anchor follows the pool up (here the pool grew by the spend only)
    expect(await bb.state.global.anchor()).toBe(after.r2)
    // the new observation is exactly Tinyman's cumulative price (the poke traded in this block)
    const obs = (await bb.state.global.obsCumulative())!.asByteArray()!
    expect(toBig(obs)).toBe(toBig(after.cumulative))
    expect(toBig(obs)).toBeGreaterThan(0n)
  }, 120_000)

  it('waits between pokes, and observe only once an hour', async () => {
    await expect(pokeV2(bb, caller)).rejects.toThrow(/too soon/)
    await expect(bb.send.observe({ sender: caller, args: [], populateAppCallResources: true, note: note() })).rejects.toThrow(/observed recently/)
  })
})

describe("oxhulk's sandwich (GHSA-88xf-rp4v-3wqh) and its cousins", () => {
  let attacker: Signer

  beforeAll(async () => {
    attacker = await funded(algo(2_000_000).microAlgo)
    await optIn(attacker, asset)
  }, 120_000)

  it('a front-buy 19x the pool: the poke refuses, nothing leaves the budget', async () => {
    await ready()
    const s = await poolState()
    const budget = (await bb.state.global.budget())!
    const spent = (await bb.state.global.totalSpent())!
    await buy(attacker, s.r2 * 19n)
    await expect(pokeV2(bb, attacker)).rejects.toThrow(/price above its average/)
    expect(await bb.state.global.budget()).toBe(budget)
    expect(await bb.state.global.totalSpent()).toBe(spent)
    // the attacker unwinds at a loss (two pool fees on a huge trade)
    await sell(attacker, await tokens(attacker, asset))
    expect(await balance(attacker)).toBeLessThan(algo(2_000_000).microAlgo)
  }, 120_000)

  it('a front-buy inside the 5% tolerance: the spend stays at the anchored cap and the round trip loses', async () => {
    // the dump above moved the price for a few seconds only: a fresh, quiet average first
    await jump(OBSERVE_EVERY + 10)
    await bb.send.observe({ sender: caller, args: [], populateAppCallResources: true, note: note() })
    await ready()
    const anchor = (await bb.state.global.anchor())!
    const s = await poolState()
    const honestCap = ((s.r2 < anchor ? s.r2 : anchor) * s.fee) / 20_000n
    const start = await balance(attacker)
    // about +4% on the price: x such that ((r2 + x) / r2)^2 = 1.04
    await buy(attacker, (s.r2 * 198n) / 10_000n)
    const spentBefore = (await bb.state.global.totalSpent())!
    await pokeV2(bb, attacker)
    const spent = (await bb.state.global.totalSpent())! - spentBefore
    expect(spent).toBe(honestCap)
    await sell(attacker, await tokens(attacker, asset))
    // the poke reward does not cover the two pool fees: the sandwich loses
    expect(await balance(attacker)).toBeLessThan(start)
  }, 120_000)

  it('liquidity added just before the poke does not lift the cap', async () => {
    await ready()
    const anchor = (await bb.state.global.anchor())!
    const s = await poolState()
    // add 3x the pool at the current price (a flexible add, no price move)
    const algoIn = s.r2 * 3n
    const tokenIn = (s.r1 * algoIn) / s.r2
    await buy(attacker, algoIn + algoIn / 50n) // get the tokens first
    await jump(OBSERVE_EVERY + 10)
    await bb.send.observe({ sender: caller, args: [], populateAppCallResources: true, note: note() })
    await waitPokeInterval()
    await jump(MIN_TWAP + 10)
    const s2 = await poolState()
    const tIn = tokenIn < (await tokens(attacker, asset)) ? (s2.r1 * algoIn) / s2.r2 : await tokens(attacker, asset)
    await optIn(attacker, lp)
    await algorand
      .newGroup()
      .addAssetTransfer({ sender: attacker, receiver: pool, assetId: asset, amount: tIn, note: note('add') })
      .addPayment({ sender: attacker, receiver: pool, amount: microAlgo((tIn * s2.r2) / s2.r1), note: note('add') })
      .addAppCall({ sender: attacker, appId: tinyman.appId, args: [utf8('add_liquidity'), utf8('flexible'), u64(1n)], accountReferences: [pool], assetReferences: [lp], staticFee: microAlgo(3_000), note: note('add') })
      .send()
    const inflated = await poolState()
    expect(inflated.r2).toBeGreaterThan(anchor * 3n)
    const spentBefore = (await bb.state.global.totalSpent())!
    await pokeV2(bb, caller)
    const spent = (await bb.state.global.totalSpent())! - spentBefore
    // the cap used the anchor, not the inflated reserve
    expect(spent).toBe((anchor * inflated.fee) / 20_000n)
    expect(spent * 3n).toBeLessThan((inflated.r2 * inflated.fee) / 20_000n)
    // and the anchor rises by at most 25% per poke
    expect(await bb.state.global.anchor()).toBe(anchor + (anchor * 2_500n) / 10_000n)
  }, 300_000)

  it('a poke inside a swap group is refused', async () => {
    await ready()
    await expect(
      algorand
        .newGroup()
        .addPayment({ sender: attacker, receiver: pool, amount: algo(5), note: note('pre') })
        .addAppCall({ sender: attacker, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('pre') })
        .addAppCallMethodCall(await bb.params.poke({ sender: attacker, args: [], assetReferences: [0n], maxFee: microAlgo(100_000) }))
        .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true }),
    ).rejects.toThrow(/no other app call in the group/)
  }, 120_000)
})

describe('harvest: the trading fees out, never the liquidity', () => {
  it('after volume, takes only the growth: the $QWOOP burned, the ALGO to the treasury', async () => {
    const trader = await funded(algo(100_000).microAlgo)
    await optIn(trader, asset)
    for (let i = 0; i < 12; i++) {
      await buy(trader, algo(3_000).microAlgo)
      await sell(trader, await tokens(trader, asset))
    }
    await jump(OBSERVE_EVERY + 10)
    await bb.send.observe({ sender: caller, args: [], populateAppCallResources: true, note: note() })
    await jump(MIN_TWAP + 10)

    const s = await poolState()
    const lpBefore = await tokens(bb.appAddress, lp)
    const lockedBefore = (await bb.state.global.lockedLiquidity())!
    const keep = (await bb.send.lpToKeep({ sender: caller, args: [], populateAppCallResources: true, note: note() })).return!
    expect(keep).toBeLessThan(lpBefore)
    // the liquidity it keeps is at least everything ever locked
    expect((keep * isqrt(s.r1 * s.r2)) / s.issued).toBeGreaterThanOrEqual(lockedBefore - 1n)
    const treasuryBefore = await balance(treasury)
    const burnedBefore = (await bb.state.global.totalBurned())!

    const removed = await harvestV2(bb, caller)

    expect(removed).toBeGreaterThan(0n)
    expect(removed).toBeLessThan(lpBefore - keep)
    const lpAfter = await tokens(bb.appAddress, lp)
    expect(lpAfter).toBe(lpBefore - removed)
    expect(lpAfter).toBeGreaterThan(keep)
    expect(await balance(treasury)).toBeGreaterThan(treasuryBefore)
    expect((await bb.state.global.totalBurned())!).toBeGreaterThan(burnedBefore)
    expect(await tokens(bb.appAddress, asset)).toBe(0n)
    // the locked liquidity never goes down
    expect((await bb.state.global.lockedLiquidity())!).toBeGreaterThanOrEqual(lockedBefore)
    await expect(harvestV2(bb, caller)).rejects.toThrow(/nothing to harvest/)
  }, 300_000)
})

describe('QwoopRewardsV2 (GHSA-xpm4-f2c5-h5pg): the buyback share waits for the root to go live', () => {
  const hash = (c: string) => new Uint8Array(32).fill(c.charCodeAt(0))
  const unallocated = async () => (await rewards2.send.unallocated({ sender: caller, args: [], note: note() })).return!
  const post = (total: bigint, toBuyback: bigint) =>
    rewards2.send.postRoot({ sender: deployer, args: { root: hash('r'), total, toBuyback, dataHash: hash('d') }, staticFee: microAlgo(2_000), note: note() })

  it('posts without paying, a cancel keeps the money, activation pays it', async () => {
    await algorand.send.payment({ sender: dispenser, receiver: rewards2.appAddress, amount: algo(20), note: note() })
    expect(await unallocated()).toBe(algo(20).microAlgo)
    const bbBefore = await balance(bb.appAddress)

    await expect(post(algo(5).microAlgo, algo(16).microAlgo)).rejects.toThrow(/more than this app holds/)
    await post(algo(5).microAlgo, algo(3).microAlgo)
    expect(await balance(bb.appAddress)).toBe(bbBefore)
    expect(await unallocated()).toBe(algo(12).microAlgo)

    await rewards2.send.cancelRoot({ sender: treasury, args: [], note: note() })
    expect(await balance(bb.appAddress)).toBe(bbBefore)
    expect(await unallocated()).toBe(algo(20).microAlgo)
    expect(await rewards2.state.global.toBuybackTotal()).toBe(0n)

    await post(algo(5).microAlgo, algo(3).microAlgo)
    await jump(CHALLENGE + 5)
    await rewards2.send.activate({ sender: caller, args: [], staticFee: microAlgo(2_000), note: note() })
    expect(await balance(bb.appAddress)).toBe(bbBefore + algo(3).microAlgo)
    expect(await rewards2.state.global.toBuybackTotal()).toBe(algo(3).microAlgo)
    expect(await rewards2.state.global.liveTotal()).toBe(algo(5).microAlgo)
    expect(await unallocated()).toBe(algo(12).microAlgo)
  }, 120_000)
})

describe('deployV2Set (npm run deploy:v2): the set next to the live v1, resumable', () => {
  it('stops after the rewards app, resumes from the printed ids without a second app, and reads back right', async () => {
    const owner = await funded(algo(10).microAlgo)
    const poster = await funded(algo(1).microAlgo)
    const params = {
      treasury: treasury.toString(),
      treasuryBps: TREASURY_BPS,
      lpBps: LP_BPS,
      burnVault: v1.burnVault.appId,
      tinyman: tinyman.appId,
      nfdRegistry: 0n,
      metadataRegistry: 0n,
      nodeOperator: treasury.toString(),
      rewardsPoster: poster.toString(),
      rewardsGuardian: treasury.toString(),
      asset,
    }
    const printed: V2Progress = {}
    // a run that dies right after the rewards app exists (as a dropped connection would)
    await expect(
      deployV2Set(algorand, { deployer: owner, ...params }, {}, (name, appId) => {
        printed[name] = appId
        if (name === 'rewards') throw new Error('connection lost')
      }),
    ).rejects.toThrow(/connection lost/)
    expect(printed.buyback).toBeGreaterThan(0n)
    expect(printed.rewards).toBeGreaterThan(0n)
    expect(printed.factory).toBeUndefined()

    // the rerun continues from the printed ids: one new app (the factory), the rest read back
    const created: string[] = []
    const set = await deployV2Set(algorand, { deployer: owner, ...params }, { ...printed }, (name) => created.push(name))
    expect(created).toEqual(['factory'])
    expect(set.buyback.appId).toBe(printed.buyback)
    expect(set.rewards.appId).toBe(printed.rewards)
    expect(await v2WiringProblems(set, params)).toEqual([])
    expect(await balance(set.buyback.appAddress)).toBeGreaterThanOrEqual(BUYBACK_V2_FUNDING)

    // a third run changes nothing, and a wrong expectation is reported
    const again = await deployV2Set(algorand, { deployer: owner, ...params }, { buyback: set.buyback.appId, rewards: set.rewards.appId, factory: set.factory.appId })
    expect(again.factory.appId).toBe(set.factory.appId)
    expect(await v2WiringProblems(set, { ...params, rewardsPoster: treasury.toString(), lpBps: 4_000n })).toEqual([
      `buyback.lpBps = ${LP_BPS}, expected 4000`,
      `rewards.poster = ${poster.toString()}, expected ${treasury.toString()}`,
    ])

    // the code on chain is the compiled TEAL of this commit, and a wrong artifact is caught
    expect(await verifyAppCode(algorand, set.buyback.appId, 'qwoop_buyback_v2/QwoopBuybackV2')).toMatch(/^[0-9a-f]{64}$/)
    expect(await verifyAppCode(algorand, set.rewards.appId, 'qwoop_rewards_v2/QwoopRewardsV2')).toMatch(/^[0-9a-f]{64}$/)
    expect(await verifyAppCode(algorand, set.factory.appId, 'qwoop_factory_v2/QwoopFactoryV2')).toMatch(/^[0-9a-f]{64}$/)
    await expect(verifyAppCode(algorand, set.rewards.appId, 'qwoop_rewards/QwoopRewards')).rejects.toThrow(/not the compiled TEAL/)

    // someone else's app id is never wired in on a resume
    await expect(deployV2Set(algorand, { deployer: owner, ...params }, { buyback: bb.appId })).rejects.toThrow(/not by the deployer/)
  }, 180_000)
})
