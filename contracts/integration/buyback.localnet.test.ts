import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import algosdk from 'algosdk'
import { beforeAll, describe, expect, it } from 'vitest'
import { QwoopBuybackClient, QwoopBuybackFactory } from '../clients/QwoopBuybackClient'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal, poke, setToken } from '../deploy/deploy'
import { POOL_BOOTSTRAP_FUNDING, poolProgram, utf8 } from './helpers'

/**
 * The $QWOOP buyback on a real chain (AlgoKit LocalNet), deployed by the same code as mainnet
 * (deploy/deploy.ts) against the original Tinyman v2 bytecode.
 *
 * The story: deploy, wire the apps once, launch $QWOOP, buy it on the curve with the platform
 * fees, graduate it, then buy it on its Tinyman pool, and lock every unit in the BurnVault.
 *
 * Run: npm run test:localnet -w @qwoop/contracts
 */

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const TREASURY_BPS = 2_000n
const POKE_INTERVAL = 300n
const POKE_REWARD = 20_000n
const WHALE_BUY = algo(45_000).microAlgo

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
let dispenser: Signer
let deployer: Signer
let treasury: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let d: Deployment
let buyback: QwoopBuybackClient
let launchId: bigint
let asset: bigint

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}

let tick = 0
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `bb tick ${tick++}` })
}
const round = async () => (await algorand.client.algod.status().do()).lastRound

async function waitPokeInterval(): Promise<void> {
  const last = (await buyback.state.global.lastPoke()) ?? 0n
  while ((await round()) < last + POKE_INTERVAL) await nextRound()
}

const balance = async (a: string | algosdk.Address) => (await algorand.account.getInformation(a)).balance.microAlgo
const free = async (a: string | algosdk.Address) => {
  const i = await algorand.account.getInformation(a)
  return i.balance.microAlgo - i.minBalance.microAlgo
}
const pay = (from: Signer, amount: bigint) =>
  algorand.createTransaction.payment({ sender: from, receiver: d.factory.appAddress, amount: microAlgo(amount) })
const curveOf = async () => (await d.factory.send.getCurve({ args: { launchId } })).return!

async function expectFactorySolvent(): Promise<void> {
  const owed = (await d.factory.state.global.liabilities()) ?? 0n
  expect(await free(d.factory.appAddress)).toBeGreaterThanOrEqual(owed)
}

beforeAll(async () => {
  try {
    await algorand.client.algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(100).microAlgo)
  treasury = await funded(algo(1).microAlgo)
  tinyman = await deployTinymanLocal(algorand, deployer)
  d = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: TREASURY_BPS, tinyman: tinyman.appId, nfdRegistry: 0n })
  buyback = d.buyback
  while ((await round()) < POKE_INTERVAL) await nextRound()
}, 120_000)

describe('QwoopBuyback setup, on LocalNet', () => {
  it('is wired by the deploy: the factory pays its platform fees to the buyback', async () => {
    expect(await d.factory.state.global.platform()).toBe(buyback.appAddress.toString())
    expect(await buyback.state.global.factory()).toBe(d.factory.appId)
    expect(await buyback.state.global.treasuryBps()).toBe(TREASURY_BPS)
    expect(await free(buyback.appAddress)).toBe(0n)
  })

  it('cannot be updated or deleted', async () => {
    await expect(
      algorand.send.appUpdate({ sender: deployer, appId: buyback.appId, approvalProgram: '#pragma version 10\nint 1', clearStateProgram: '#pragma version 10\nint 1' }),
    ).rejects.toThrow()
    await expect(algorand.send.appDelete({ sender: deployer, appId: buyback.appId })).rejects.toThrow()
  })

  it('refuses a treasury share above 50%', async () => {
    const f = algorand.client.getTypedAppFactory(QwoopBuybackFactory, { defaultSender: deployer })
    await expect(
      f.send.create.createApplication({ args: { treasury: treasury.toString(), treasuryBps: 5_001n, burnVault: d.burnVault.appId, tinyman: tinyman.appId } }),
    ).rejects.toThrow(/treasury share above 50%/)
  })

  it('takes its factory once, only from the creator, and only a factory that names it as platform', async () => {
    await expect(
      buyback.send.setFactory({ sender: deployer, args: { factory: d.factory.appId }, populateAppCallResources: true }),
    ).rejects.toThrow(/factory already set/)

    // a second buyback cannot claim the factory: the factory pays the first one
    const other = (
      await algorand.client
        .getTypedAppFactory(QwoopBuybackFactory, { defaultSender: deployer })
        .send.create.createApplication({ args: { treasury: treasury.toString(), treasuryBps: 0n, burnVault: d.burnVault.appId, tinyman: tinyman.appId } })
    ).appClient
    const stranger = await funded(algo(1).microAlgo)
    await expect(
      other.send.setFactory({ sender: stranger, args: { factory: d.factory.appId }, populateAppCallResources: true }),
    ).rejects.toThrow(/creator only/)
    await expect(
      other.send.setFactory({ sender: deployer, args: { factory: d.factory.appId }, populateAppCallResources: true }),
    ).rejects.toThrow(/factory platform is not this app/)
  })

  it('does nothing before $QWOOP is set', async () => {
    const caller = await funded(algo(1).microAlgo)
    await expect(poke(buyback, caller)).rejects.toThrow(/token not set/)
  })
})

describe('the $QWOOP buyback, from the curve to Tinyman, on LocalNet', () => {
  let caller: Signer

  beforeAll(async () => {
    caller = await funded(algo(5).microAlgo)
    // $QWOOP is launched like any token, with no creator deposit
    const creator = await funded(algo(20).microAlgo)
    launchId = (await d.factory.state.global.launches()) ?? 0n
    const cost = (await d.factory.send.launchCost({ args: { creatorDeposit: 0 } })).return!
    asset = (
      await d.factory.send.launch({
        sender: creator,
        args: { pay: pay(creator, cost), name: 'Qwoop', unitName: 'QWOOP', url: 'https://qwoop.fun/t/qwoop.json', metadataHash: new Uint8Array(32), creatorDeposit: 0 },
        coverAppCallInnerTransactionFees: true,
        maxFee: microAlgo(10_000),
      })
    ).return!
  }, 120_000)

  it('takes the launch id of $QWOOP once, only from the creator', async () => {
    const stranger = await funded(algo(1).microAlgo)
    await expect(setToken(buyback, stranger, launchId)).rejects.toThrow(/creator only/)
    await setToken(buyback, deployer, launchId)
    expect(await buyback.state.global.asset()).toBe(asset)
    await expect(setToken(buyback, deployer, launchId)).rejects.toThrow(/token already set/)
  })

  it('stays out of the Qwoop Window: it buys only after, like everyone else', async () => {
    await algorand.send.payment({ sender: dispenser, receiver: buyback.appAddress, amount: algo(50) })
    expect((await d.factory.send.windowOpen({ args: { launchId } })).return).toBe(true)
    await expect(poke(buyback, caller)).rejects.toThrow(/window open/)
  })

  it('buys on the curve: the treasury share first, the rest into $QWOOP, the caller paid back', async () => {
    while ((await d.factory.send.windowOpen({ args: { launchId } })).return) await nextRound()
    const boxMbr = (await d.factory.send.holderBoxMbr()).return!
    // the 50 ALGO sent in, plus the platform fees already in the factory ($QWOOP's own launch fee)
    const fresh = algo(50).microAlgo + ((await d.factory.state.global.platformFees()) ?? 0n)
    const cut = (fresh * TREASURY_BPS) / 10_000n
    const spend = fresh - cut - POKE_REWARD - boxMbr
    // an empty window settles without moving the curve, so the buy prices on the fresh curve
    const quote = C.quoteBuy(P, F, C.initialState(P), spend)

    const treasuryBefore = await balance(treasury)
    await poke(buyback, caller)

    expect((await balance(treasury)) - treasuryBefore).toBe(cut)
    expect(await buyback.state.global.totalSpent()).toBe(spend)
    expect(await buyback.state.global.hasBox()).toBe(1n)
    expect(await buyback.state.global.budget()).toBe(0n)
    expect(await free(buyback.appAddress)).toBe(0n)
    // on the curve the tokens sit in the factory's balance box until graduation
    expect((await d.factory.send.balanceOf({ args: { launchId, holder: buyback.appAddress.toString() } })).return).toBe(quote.tokensOut)
    expect((await curveOf()).realAlgo).toBe(quote.next.realAlgo)
    await expectFactorySolvent()
  })

  it('waits between pokes', async () => {
    await algorand.send.payment({ sender: dispenser, receiver: buyback.appAddress, amount: algo(10) })
    await expect(poke(buyback, caller)).rejects.toThrow(/too soon/)
  })

  it('after graduation: claims its curve tokens, buys on Tinyman, and locks all of it in the BurnVault', async () => {
    // a whale completes the curve; its fees are the platform fees the buyback spends
    const whale = await funded(WHALE_BUY + algo(100).microAlgo)
    const boxMbr = (await d.factory.send.holderBoxMbr()).return!
    await d.factory.send.buy({
      sender: whale,
      args: { pay: pay(whale, WHALE_BUY + boxMbr), launchId, minTokensOut: 0 },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(20_000),
    })
    expect((await curveOf()).completed).toBe(true)
    await waitPokeInterval()
    await expect(poke(buyback, caller)).rejects.toThrow(/waiting for graduation/)

    // anyone graduates it: bootstrap the pool and graduate, one group
    const keeper = await funded(algo(10).microAlgo)
    const pool = algorand.account.logicsig(poolProgram(tinyman.appId, asset))
    const cost = (await d.factory.send.graduationCost({ args: { launchId } })).return!
    await algorand
      .newGroup()
      .addPayment({ sender: keeper, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING) })
      .addAppCall({
        sender: pool,
        appId: tinyman.appId,
        onComplete: algosdk.OnApplicationComplete.OptInOC,
        args: [utf8('bootstrap')],
        assetReferences: [asset, 0n],
        rekeyTo: tinyman.appAddress,
        staticFee: microAlgo(0),
      })
      .addAppCallMethodCall(
        await d.factory.params.graduate({ sender: keeper, args: { pay: pay(keeper, cost), launchId, pool: pool.toString() }, staticFee: microAlgo(40_000) }),
      )
      .send({ populateAppCallResources: true })
    expect((await curveOf()).graduated).toBe(true)

    const local = await algorand.app.getLocalState(tinyman.appId, pool)
    const num = (k: string) => (local[k] as { value: bigint }).value
    const algoReserve = num('asset_2_reserves')
    const onCurve = (await d.factory.send.balanceOf({ args: { launchId, holder: buyback.appAddress.toString() } })).return!
    const platformFees = (await d.factory.state.global.platformFees()) ?? 0n
    expect(platformFees).toBeGreaterThan(0n)
    const budgetBefore = (await buyback.state.global.budget()) ?? 0n
    const freeBefore = (await free(buyback.appAddress)) + platformFees
    const cut = ((freeBefore - budgetBefore) * TREASURY_BPS) / 10_000n
    const available = budgetBefore + (freeBefore - budgetBefore - cut) - POKE_REWARD
    // reserve × pool fee / 2, the fee read from the pool (Tinyman's total_fee_share, 30 bps)
    const spend = C.min(available - 100_000n, (algoReserve * num('total_fee_share')) / 20_000n)
    const burnedBefore = (await d.burnVault.send.burned({ args: { asset } })).return!
    const spentBefore = (await buyback.state.global.totalSpent())!
    const treasuryBefore = await balance(treasury)

    await poke(buyback, caller)

    expect((await d.factory.state.global.platformFees()) ?? 0n).toBe(0n)
    expect((await balance(treasury)) - treasuryBefore).toBe(cut)
    expect(await buyback.state.global.hasBox()).toBe(0n)
    expect((await d.factory.send.balanceOf({ args: { launchId, holder: buyback.appAddress.toString() } })).return).toBe(0n)
    expect((await buyback.state.global.totalSpent())! - spentBefore).toBe(spend)
    // nothing stays with the buyback: the curve tokens and the swap output are in the BurnVault
    expect((await algorand.asset.getAccountInformation(buyback.appAddress, asset)).balance).toBe(0n)
    const burned = (await d.burnVault.send.burned({ args: { asset } })).return! - burnedBefore
    expect(burned).toBeGreaterThan(onCurve)
    expect(await buyback.state.global.totalBurned()).toBe(burned)
    // the pool got the ALGO
    const after = await algorand.app.getLocalState(tinyman.appId, pool)
    expect((after['asset_2_reserves'] as { value: bigint }).value).toBeGreaterThan(algoReserve)
    await expectFactorySolvent()
  }, 300_000)

  it('keeps spending on the pool with fresh fees, a small slice at a time', async () => {
    await algorand.send.payment({ sender: dispenser, receiver: buyback.appAddress, amount: algo(5_000) })
    await waitPokeInterval()
    const pool = algorand.account.logicsig(poolProgram(tinyman.appId, asset))
    const local = await algorand.app.getLocalState(tinyman.appId, pool)
    const algoReserve = (local['asset_2_reserves'] as { value: bigint }).value
    const feeBps = (local['total_fee_share'] as { value: bigint }).value
    expect(feeBps).toBe(30n)
    const spentBefore = (await buyback.state.global.totalSpent())!
    // no other app may share the group: a swap cannot wrap the poke
    await expect(
      algorand
        .newGroup()
        .addAppCallMethodCall(await d.factory.params.curveBoxMbr({ args: [], sender: caller, maxFee: microAlgo(2_000) }))
        .addAppCallMethodCall(await buyback.params.poke({ args: [], sender: caller, maxFee: microAlgo(50_000) }))
        .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true }),
    ).rejects.toThrow(/no other app call in the group/)
    await poke(buyback, caller)
    // capped at reserve × fee / 2, well below what was available: a sandwich costs more in fees than it earns
    expect((await buyback.state.global.totalSpent())! - spentBefore).toBe((algoReserve * feeBps) / 20_000n)
    expect((await buyback.state.global.budget())!).toBeGreaterThan(algo(3_000).microAlgo)
    expect((await algorand.asset.getAccountInformation(buyback.appAddress, asset)).balance).toBe(0n)
  }, 300_000)
})

describe('the deploy without an NFD registry (LocalNet)', () => {
  it('refuses linkToNfd instead of calling app 0', async () => {
    await expect(
      d.factory.send.linkToNfd({
        sender: deployer,
        args: { nfdAppId: 1n, nfdName: 'qwoop.algo' },
        coverAppCallInnerTransactionFees: true,
        maxFee: microAlgo(3_000),
      }),
    ).rejects.toThrow(/no NFD registry on this network/)
  })
})
