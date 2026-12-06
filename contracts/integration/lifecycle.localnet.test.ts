import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import algosdk from 'algosdk'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BurnVaultClient, BurnVaultFactory } from '../clients/BurnVaultClient'
import { QwoopFactoryClient, QwoopFactoryFactory } from '../clients/QwoopFactoryClient'
import { POOL_BOOTSTRAP_FUNDING, ceilSqrt, eventLogs, isqrt, poolProgram, u64, utf8 } from './helpers'
import { harvest } from '../deploy/deploy'

/**
 * Integration and attack tests on a real chain: AlgoKit LocalNet (`algokit localnet start`).
 *
 * Tinyman v2 is the original bytecode, byte for byte the mainnet app 1002541853 (sha256 dd63834d…,
 * checked on 3 Dec 2026), so graduation runs against the real pool code, not a model of it.
 * Every number is checked against packages/curve, like the offline tests, and here the balances
 * move for real: the in-contract solvency check, the inner groups, the fees and the resources.
 *
 * Run: npm run test:localnet -w @qwoop/contracts
 */

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)
const SUPPLY = P.supply
const DEPOSITORS = 6
const WHALE_BUY = algo(45_000).microAlgo
const MAX_SHARE = (SUPPLY * C.WINDOW_WALLET_SHARE_BPS) / 10_000n
const LAUNCHED = 'Launched(uint64,uint64,address,uint64,uint64)'
const CREATOR_BOUGHT = 'CreatorBought(uint64,address,uint64,uint64,uint64,uint64,uint64,uint64,uint64)'

const tinymanFile = (name: string) => new Uint8Array(readFileSync(new URL(`./tinyman/${name}`, import.meta.url)))
const holderKey = (prefix: string, launchId: bigint, holder: algosdk.Address) =>
  new Uint8Array([...utf8(prefix), ...u64(launchId), ...holder.publicKey])

type Signer = algosdk.Address & { signer: algosdk.TransactionSigner }

/** Opcode budget each factory call consumed, measured with simulate (printed at the end). */
const budgets = new Map<string, number>()
/** Fee headroom for simulated calls with inner transactions. */
const MEASURE_FEE = microAlgo(50_000)
async function measure(label: string, group: { simulate(o: object): Promise<{ simulateResponse: algosdk.modelsv2.SimulateResponse }> }) {
  const r = await group.simulate({ extraOpcodeBudget: 100_000, allowUnnamedResources: true, skipSignatures: true })
  const used = Number(r.simulateResponse.txnGroups[0].appBudgetConsumed ?? 0)
  budgets.set(label, Math.max(budgets.get(label) ?? 0, used))
}
afterAll(() => {
  console.info('opcode budget per call (700 per app call in the group):')
  for (const [k, v] of budgets) console.info(`  ${k}: ${v}`)
})

// quiet: algokit logs every call, which buries the test output
Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
let dispenser: Signer
let deployer: Signer
let platform: Signer
let tinymanId: bigint
let tinymanAddress: algosdk.Address
let vault: BurnVaultClient
let factory: QwoopFactoryClient
/** Stands in for the NFD registry, which LocalNet does not have: approves any call, so the test reads what the factory sent. */
let nfdRegistryMock: bigint
const APPROVE_ALL = ['#pragma version 10', 'int 1'].join('\n')

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}

/** One empty round (LocalNet in dev mode makes a block per transaction group). */
let tick = 0
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `tick ${tick++}` })
}

async function curveOf(launchId: bigint) {
  return (await factory.send.getCurve({ args: { launchId } })).return!
}

async function solvency(): Promise<{ free: bigint; owed: bigint }> {
  const info = await algorand.account.getInformation(factory.appAddress)
  const owed = (await factory.state.global.liabilities()) ?? 0n
  return { free: info.balance.microAlgo - info.minBalance.microAlgo, owed }
}

async function expectSolvent(): Promise<void> {
  const s = await solvency()
  expect(s.free).toBeGreaterThanOrEqual(s.owed)
}

const pay = (from: Signer, amount: bigint) =>
  algorand.createTransaction.payment({ sender: from, receiver: factory.appAddress, amount: microAlgo(amount) })

/** A launched token (with the creator's first buy at the cap), filled through the window and one whale buy, ready to graduate. */
interface Filled {
  launchId: bigint
  asset: bigint
  creator: Signer
  depositors: Signer[]
  whale: Signer
  firstBuy: C.BuyQuote
  settlement: C.BuyQuote
  whaleBuy: C.BuyQuote
  /** Logs of the launch call. */
  launchLogs: Uint8Array[]
  /** Factory solvency right after the launch. */
  afterLaunch: { free: bigint; owed: bigint }
}

async function launchAndFill(): Promise<Filled> {
  const boxMbr = (await factory.send.holderBoxMbr()).return!
  const creator = await funded(CAP + algo(50).microAlgo)
  const depositors = await Promise.all(Array.from({ length: DEPOSITORS }, () => funded(CAP + algo(5).microAlgo)))
  const whale = await funded(WHALE_BUY + algo(100).microAlgo)

  const launchId = (await factory.state.global.launches()) ?? 0n
  // the creator's first buy, at the cap: executed in the launch call, before the window
  const cost = (await factory.send.launchCost({ args: { creatorBuy: CAP } })).return!
  expect(cost).toBe((await factory.send.launchCost({ args: { creatorBuy: 0 } })).return! + CAP)
  const launched = await factory.send.launch({
    sender: creator,
    args: { pay: pay(creator, cost), name: 'Qwoop Test', unitName: 'QTEST', url: 'https://qwoop.fun/t/test.json', metadataHash: new Uint8Array(32), creatorBuy: CAP },
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(10_000),
  })
  const asset = launched.return!
  // the group is [pay, launch]: the app call is the last transaction
  const launchLogs = launched.confirmations.at(-1)!.logs ?? []
  const afterLaunch = await solvency()
  const firstBuy = C.quoteCreatorBuy(P, F, CAP)

  for (const d of depositors) {
    await factory.send.deposit({ sender: d, args: { pay: pay(d, CAP + boxMbr), launchId } })
  }
  await measure('deposit', factory.newGroup().deposit({ extraFee: MEASURE_FEE, sender: whale, args: { pay: pay(whale, CAP + boxMbr), launchId } }))
  // the creator bought at launch and cannot deposit
  await expect(
    factory.send.deposit({ sender: creator, args: { pay: pay(creator, algo(1).microAlgo + boxMbr), launchId } }),
  ).rejects.toThrow(/the creator buys at launch/)
  // the deposits landed inside the window
  expect((await factory.send.windowOpen({ args: { launchId } })).return).toBe(true)
  while ((await factory.send.windowOpen({ args: { launchId } })).return) await nextRound()

  // the window settles on the curve the creator's first buy left
  const total = CAP * BigInt(DEPOSITORS)
  const settlement = C.settleWindow(P, F, firstBuy.next, total)
  const whaleBuy = C.quoteBuy(P, F, settlement.next, WHALE_BUY)
  expect(whaleBuy.completesCurve).toBe(true)

  await measure(
    'buy that settles the window and completes the curve',
    factory.newGroup().buy({ extraFee: MEASURE_FEE, sender: whale, args: { pay: pay(whale, WHALE_BUY + boxMbr), launchId, minTokensOut: 0 } }),
  )
  const before = (await algorand.account.getInformation(whale)).balance.microAlgo
  const bought = await factory.send.buy({
    sender: whale,
    args: { pay: pay(whale, WHALE_BUY + boxMbr), launchId, minTokensOut: whaleBuy.tokensOut },
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(10_000),
  })
  expect(bought.return).toBe(whaleBuy.tokensOut)
  const after = (await algorand.account.getInformation(whale)).balance.microAlgo
  // the overshoot came back: the whale paid what the curve took, the box and the fees only
  expect(before - after).toBeLessThan(whaleBuy.algoSpent + boxMbr + 10_000n)

  return { launchId, asset, creator, depositors, whale, firstBuy, settlement, whaleBuy, launchLogs, afterLaunch }
}

beforeAll(async () => {
  try {
    await algorand.client.algod.status().do()
  } catch {
    throw new Error('LocalNet is not running: start it with `algokit localnet start` (Docker Desktop on Hyper-V, no WSL).')
  }
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(100).microAlgo)
  platform = await funded(algo(1).microAlgo)

  // Tinyman v2, the mainnet bytecode
  const tm = await algorand.send.appCreate({
    sender: deployer,
    approvalProgram: tinymanFile('amm_approval.teal.tok'),
    clearStateProgram: tinymanFile('amm_clear_state.teal.tok'),
    schema: { globalInts: 0, globalByteSlices: 3, localInts: 12, localByteSlices: 2 },
    extraProgramPages: 3,
  })
  tinymanId = tm.appId
  tinymanAddress = tm.appAddress
  await algorand.send.payment({ sender: dispenser, receiver: tinymanAddress, amount: algo(1) })

  const vaultFactory = algorand.client.getTypedAppFactory(BurnVaultFactory, { defaultSender: deployer })
  vault = (await vaultFactory.send.create.bare()).appClient
  await algorand.send.payment({ sender: dispenser, receiver: vault.appAddress, amount: microAlgo(100_000) })

  nfdRegistryMock = (
    await algorand.send.appCreate({ sender: deployer, approvalProgram: APPROVE_ALL, clearStateProgram: APPROVE_ALL })
  ).appId

  const factoryFactory = algorand.client.getTypedAppFactory(QwoopFactoryFactory, { defaultSender: deployer })
  factory = (
    await factoryFactory.send.create.createApplication({
      args: { platform: platform.toString(), burnVault: vault.appId, tinyman: tinymanId, nfdRegistry: nfdRegistryMock, nodeOperator: deployer.toString(), rewards: algosdk.ALGORAND_ZERO_ADDRESS_STRING },
    })
  ).appClient
  await algorand.send.payment({ sender: dispenser, receiver: factory.appAddress, amount: microAlgo(100_000) })
}, 120_000)

describe('the factory on LocalNet', () => {
  it('runs the same Tinyman bytecode as mainnet', async () => {
    // sha256 of the approval program of mainnet app 1002541853, read on 3 Dec 2026
    expect(createHash('sha256').update(tinymanFile('amm_approval.teal.tok')).digest('hex')).toBe(
      'dd63834ddcd51013ec0a22142497ad4c6d74e421e6c79149422c243346691f56',
    )
    const onChain = await algorand.app.getById(tinymanId)
    expect(Buffer.from(onChain.approvalProgram)).toEqual(Buffer.from(tinymanFile('amm_approval.teal.tok')))
  })

  it('cannot be updated or deleted, and neither can the BurnVault', async () => {
    for (const appId of [factory.appId, vault.appId]) {
      await expect(
        algorand.send.appUpdate({
          sender: deployer,
          appId,
          approvalProgram: '#pragma version 10\nint 1',
          clearStateProgram: '#pragma version 10\nint 1',
        }),
      ).rejects.toThrow()
      await expect(algorand.send.appDelete({ sender: deployer, appId })).rejects.toThrow()
    }
  })

  it('launches with box references known before sending, even when other ASAs are created in between', async () => {
    // The race the launch-id keys fix: on mainnet the new ASA id moves with every transaction
    // before ours, so references can only use what is known when the group is built.
    const creator = await funded(algo(20).microAlgo)
    const launchId = (await factory.state.global.launches()) ?? 0n
    const cost = (await factory.send.launchCost({ args: { creatorBuy: 0 } })).return!
    const params = await factory.params.launch({
      sender: creator,
      args: { pay: pay(creator, cost), name: 'Race', unitName: 'RACE', url: '', metadataHash: new Uint8Array(32), creatorBuy: 0 },
      boxReferences: [new Uint8Array([...utf8('c'), ...u64(launchId)])],
      extraFee: microAlgo(1_000),
    })
    // someone else creates assets meanwhile
    for (let i = 0; i < 3; i++) {
      await algorand.send.assetCreate({ sender: dispenser, total: 1n, unitName: `X${i}` })
    }
    const sent = await algorand.newGroup().addAppCallMethodCall(params).send({ populateAppCallResources: false })
    const asset = sent.returns![0]!.returnValue as bigint
    const curve = await curveOf(launchId)
    expect(curve.asset).toBe(asset)
    expect(curve.tokenReserve).toBe(SUPPLY)

    // the ASA: whole supply in the factory, every role empty
    const info = await algorand.asset.getById(asset)
    expect(info.total).toBe(SUPPLY)
    expect(info.manager).toBeUndefined()
    expect(info.reserve).toBeUndefined()
    expect(info.freeze).toBeUndefined()
    expect(info.clawback).toBeUndefined()
    const held = await algorand.asset.getAccountInformation(factory.appAddress, asset)
    expect(held.balance).toBe(SUPPLY)
    await expectSolvent()
  })
})

describe('a token from launch to Tinyman, on LocalNet', () => {
  let t: Filled
  let poolProgramBytes: Uint8Array
  let pool: Signer

  beforeAll(async () => {
    t = await launchAndFill()
    poolProgramBytes = poolProgram(tinymanId, t.asset)
    pool = algorand.account.logicsig(poolProgramBytes)
  }, 300_000)

  it('links to qwoop.algo through the NFD registry, and lets only the creator attest, moving no funds', async () => {
    const utf = (b: Uint8Array) => Buffer.from(b).toString('utf8')
    const algoBefore = (await algorand.account.getInformation(factory.appAddress)).balance.microAlgo
    const link = await factory.send.linkToNfd({
      sender: t.whale,
      args: { nfdAppId: nfdRegistryMock, nfdName: 'launch.qwoop.algo' },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(3_000),
      populateAppCallResources: true,
    })
    const call = link.confirmations[0].innerTxns![0].txn.txn
    expect(call.applicationCall!.appIndex).toBe(nfdRegistryMock)
    expect(call.applicationCall!.appArgs.map(utf).slice(0, 2)).toEqual(['verify_nfd_addr', 'launch.qwoop.algo'])
    expect(call.applicationCall!.appArgs[2]).toEqual(algosdk.encodeUint64(nfdRegistryMock))
    expect(call.applicationCall!.appArgs[3]).toEqual(factory.appAddress.publicKey)

    const attest = await factory.send.attest({
      sender: t.creator,
      args: { launchId: t.launchId, text: 'asa-list PR 1' },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(3_000),
      populateAppCallResources: true,
    })
    const pay = attest.confirmations[0].innerTxns![0].txn.txn
    expect(pay.sender.toString()).toBe(factory.appAddress.toString())
    expect(pay.payment!.receiver.toString()).toBe(factory.appAddress.toString())
    expect(pay.payment!.amount).toBe(0n)
    expect(utf(pay.note)).toBe(`qwoop:attest:${t.launchId}:asa-list PR 1`)
    await expect(
      factory.send.attest({ sender: t.whale, args: { launchId: t.launchId, text: 'x' }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(3_000) }),
    ).rejects.toThrow(/only the creator/)
    // the caller paid every fee: the factory's ALGO did not move
    expect((await algorand.account.getInformation(factory.appAddress)).balance.microAlgo).toBe(algoBefore)
    await expectSolvent()
  })

  it('executed the creator first buy in the launch call, before the window, and logged it', async () => {
    // the factory owed exactly the launch fee and the buy, and held it, right after the launch
    expect(t.afterLaunch.free).toBeGreaterThanOrEqual(t.afterLaunch.owed)
    const c = await curveOf(t.launchId)
    expect(c.creatorLocked).toBe(t.firstBuy.tokensOut)
    expect(c.creatorLocked).toBeLessThanOrEqual(MAX_SHARE)
    // Launched first, then CreatorBought: the real ABI encoding, read back from the chain
    const launched = eventLogs(t.launchLogs, LAUNCHED)
    const bought = eventLogs(t.launchLogs, CREATOR_BOUGHT)
    expect(launched).toHaveLength(1)
    expect(bought).toHaveLength(1)
    const sel = (sig: string) => createHash('sha512-256').update(sig).digest().subarray(0, 4).toString('hex')
    const order = t.launchLogs.map((l) => Buffer.from(l).subarray(0, 4).toString('hex'))
    expect(order.indexOf(sel(LAUNCHED))).toBeLessThan(order.indexOf(sel(CREATOR_BOUGHT)))
    // no Traded and no Deposited for the first buy
    expect(order).not.toContain(sel('Traded(uint64,address,bool,uint64,uint64,uint64,uint64,uint64,uint64,uint64)'))
    expect(order).not.toContain(sel('Deposited(uint64,address,uint64,uint64,uint64)'))
    // Launched(launchId, asset, creator, creatorBuy, round)
    expect(launched[0].readBigUInt64BE(0)).toBe(t.launchId)
    expect(launched[0].readBigUInt64BE(8)).toBe(t.asset)
    expect(Buffer.from(launched[0].subarray(16, 48))).toEqual(Buffer.from(t.creator.publicKey))
    expect(launched[0].readBigUInt64BE(48)).toBe(CAP)
    // CreatorBought(asset, creator, algo, tokens, feeCreator, feePlatform, feeLiquidity, realAlgo, tokenReserve)
    const b = bought[0]
    expect(b.length).toBe(8 + 32 + 7 * 8)
    expect(b.readBigUInt64BE(0)).toBe(t.asset)
    expect(Buffer.from(b.subarray(8, 40))).toEqual(Buffer.from(t.creator.publicKey))
    const words = Array.from({ length: 7 }, (_, i) => b.readBigUInt64BE(40 + 8 * i))
    expect(words).toEqual([
      t.firstBuy.algoSpent,
      t.firstBuy.tokensOut,
      t.firstBuy.fee.creator,
      t.firstBuy.fee.platform,
      t.firstBuy.fee.liquidity,
      t.firstBuy.next.realAlgo,
      t.firstBuy.next.tokenReserve,
    ])
  })

  it('settled the window and the whale buy exactly as packages/curve', async () => {
    const c = await curveOf(t.launchId)
    expect(c.settled).toBe(true)
    expect(c.completed).toBe(true)
    expect(c.windowTokens).toBe(t.settlement.tokensOut)
    expect(c.windowRefund).toBe(t.settlement.refund)
    expect(c.realAlgo).toBe(t.whaleBuy.next.realAlgo)
    expect(c.tokenReserve).toBe(t.whaleBuy.next.tokenReserve)
    expect(c.liquidityFund).toBe(t.firstBuy.fee.liquidity + t.settlement.fee.liquidity + t.whaleBuy.fee.liquidity)
    // the window paid at least the creator's price per token
    expect(t.settlement.algoSpent * t.firstBuy.tokensOut).toBeGreaterThanOrEqual(t.firstBuy.algoSpent * t.settlement.tokensOut)
    // nothing left the factory before graduation
    expect((await algorand.asset.getAccountInformation(factory.appAddress, t.asset)).balance).toBe(SUPPLY)
    await expectSolvent()
  })

  it('computes the pool address the way Tinyman does', async () => {
    const onChain = (await factory.send.poolAddress({ args: { launchId: t.launchId } })).return!
    expect(onChain).toBe(pool.toString())
  })

  it('refuses to trade, sell or claim the ASA before graduation', async () => {
    await expect(
      factory.send.sell({ sender: t.whale, args: { launchId: t.launchId, tokensIn: 1_000_000n, minAlgoOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) }),
    ).rejects.toThrow(/curve complete/)
    await algorand.send.assetOptIn({ sender: t.whale, assetId: t.asset })
    await expect(
      factory.send.claimTokens({ sender: t.whale, args: { launchId: t.launchId, holder: t.whale.toString() }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) }),
    ).rejects.toThrow(/not graduated/)
    await expect(
      factory.send.harvest({ sender: t.whale, args: { launchId: t.launchId }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) }),
    ).rejects.toThrow(/not graduated/)
  })

  it('rejects a pool the caller chose, and a pool nobody bootstrapped', async () => {
    const keeper = await funded(algo(10).microAlgo)
    const cost = (await factory.send.graduationCost({ args: { launchId: t.launchId } })).return!
    const fake = algorand.account.random()
    await expect(
      factory.send.graduate({ sender: keeper, args: { pay: pay(keeper, cost), launchId: t.launchId, pool: fake.toString() }, staticFee: microAlgo(30_000) }),
    ).rejects.toThrow(/not the pool of this token/)
    await expect(
      factory.send.graduate({ sender: keeper, args: { pay: pay(keeper, cost), launchId: t.launchId, pool: pool.toString() }, staticFee: microAlgo(30_000) }),
    ).rejects.toThrow(/pool not bootstrapped/)
  })

  it('graduates in one group: bootstrap the pool, then graduate', async () => {
    const keeper = await funded(algo(10).microAlgo)
    const c = await curveOf(t.launchId)
    const split = C.graduationSplit(P, { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }, c.liquidityFund)
    const reward = split.reward
    const cost = (await factory.send.graduationCost({ args: { launchId: t.launchId } })).return!
    const keeperBefore = (await algorand.account.getInformation(keeper)).balance.microAlgo

    const graduateParams = () =>
      factory.params.graduate({
        sender: keeper,
        args: { pay: pay(keeper, cost), launchId: t.launchId, pool: pool.toString() },
        staticFee: microAlgo(40_000), // covers the bootstrap and every inner transaction (fee pooling)
      })
    const graduateGroup = async () =>
      algorand
        .newGroup()
        .addPayment({ sender: keeper, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING) })
        .addAppCall({
          sender: pool,
          appId: tinymanId,
          onComplete: algosdk.OnApplicationComplete.OptInOC,
          args: [utf8('bootstrap')],
          assetReferences: [t.asset, 0n],
          rekeyTo: tinymanAddress,
          staticFee: microAlgo(0),
        })
        .addAppCallMethodCall(await graduateParams())
    await measure('bootstrap + graduate (whole group)', await graduateGroup())
    await algorand
      .newGroup()
      .addPayment({ sender: keeper, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING) })
      .addAppCall({
        sender: pool,
        appId: tinymanId,
        onComplete: algosdk.OnApplicationComplete.OptInOC,
        args: [utf8('bootstrap')],
        assetReferences: [t.asset, 0n],
        rekeyTo: tinymanAddress,
        staticFee: microAlgo(0),
      })
      .addAppCallMethodCall(await graduateParams())
      .send({ populateAppCallResources: true })

    const after = await curveOf(t.launchId)
    expect(after.graduated).toBe(true)
    expect(after.realAlgo).toBe(0n)
    expect(after.tokenReserve).toBe(0n)

    // the pool, as Tinyman sees it
    const local = await algorand.app.getLocalState(tinymanId, pool)
    const num = (k: string) => (local[k] as { value: bigint }).value
    expect(num('asset_1_id')).toBe(t.asset)
    expect(num('asset_2_id')).toBe(0n)
    expect(num('asset_1_reserves')).toBe(split.poolTokens)
    expect(num('asset_2_reserves')).toBe(split.poolAlgo)
    const issued = isqrt(split.poolTokens * split.poolAlgo)
    expect(num('issued_pool_tokens')).toBe(issued)

    // no price jump: pool price = the curve's last price, within one unit of rounding
    const x = P.virtualAlgo + c.realAlgo
    const y = c.tokenReserve
    const gap = split.poolAlgo * y - split.poolTokens * x
    expect(gap >= 0n && gap < x).toBe(true)

    // LP locked in the factory forever, the rest of the curve in the BurnVault
    const lp = num('pool_token_asset_id')
    expect(after.lpAsset).toBe(lp)
    expect((await algorand.asset.getAccountInformation(factory.appAddress, lp)).balance).toBe(issued - 1_000n)
    expect(after.lpLocked).toBe(issued - 1_000n)
    // the value the harvest keeps forever, recorded from what really went in
    expect(after.issued0).toBe(issued)
    expect(after.rootK0).toBe(ceilSqrt(split.poolTokens * split.poolAlgo))
    expect((await vault.send.burned({ args: { asset: t.asset } })).return).toBe(split.lockedTokens)

    // the keeper paid the bootstrap and the fees, and got the reward back
    const keeperAfter = (await algorand.account.getInformation(keeper)).balance.microAlgo
    expect(keeperAfter - keeperBefore).toBe(reward - POOL_BOOTSTRAP_FUNDING - cost - 42_000n)
    await expectSolvent()
  })

  it('graduates only once', async () => {
    const keeper = await funded(algo(10).microAlgo)
    await expect(
      factory.send.graduate({ sender: keeper, args: { pay: pay(keeper, 100_000n), launchId: t.launchId, pool: pool.toString() }, staticFee: microAlgo(30_000) }),
    ).rejects.toThrow(/already graduated/)
  })

  it('lets every holder claim the ASA, the creator included, and the pool trades', async () => {
    const holders = [t.creator, ...t.depositors, t.whale]
    let claimed = 0n
    for (const h of holders) {
      if (h !== t.whale) await algorand.send.assetOptIn({ sender: h, assetId: t.asset })
      await measure('claimTokens', factory.newGroup().claimTokens({ extraFee: MEASURE_FEE, sender: h, args: { launchId: t.launchId, holder: h.toString() } }))
      const r = await factory.send.claimTokens({
        sender: h,
        args: { launchId: t.launchId, holder: h.toString() },
        coverAppCallInnerTransactionFees: true,
        maxFee: microAlgo(10_000),
      })
      const got = (await algorand.asset.getAccountInformation(h, t.asset)).balance
      expect(got).toBe(r.return)
      claimed += got
    }
    // each depositor got their pro-rata share of the window (same price for all), at most 2%
    const share = C.windowShare(t.settlement, CAP * BigInt(DEPOSITORS), CAP).tokens
    expect(share).toBeLessThanOrEqual(MAX_SHARE)
    for (const d of t.depositors) expect((await algorand.asset.getAccountInformation(d, t.asset)).balance).toBe(share)
    // the creator got the first buy, locked until now
    expect((await algorand.asset.getAccountInformation(t.creator, t.asset)).balance).toBe(t.firstBuy.tokensOut)
    expect((await curveOf(t.launchId)).creatorLocked).toBe(0n)

    // every token is accounted for: holders + pool + BurnVault + window dust in the factory
    const inPool = (await algorand.asset.getAccountInformation(pool, t.asset)).balance
    const burned = (await vault.send.burned({ args: { asset: t.asset } })).return!
    const dust = (await algorand.asset.getAccountInformation(factory.appAddress, t.asset)).balance
    expect(claimed + inPool + burned + dust).toBe(SUPPLY)
    expect(dust).toBeLessThanOrEqual(BigInt(DEPOSITORS + 2))

    // the whale sells on Tinyman: the liquidity is live
    const algoBefore = (await algorand.account.getInformation(t.whale)).balance.microAlgo
    await algorand
      .newGroup()
      .addAssetTransfer({ sender: t.whale, receiver: pool, assetId: t.asset, amount: 1_000_000_000_000n })
      .addAppCall({
        sender: t.whale,
        appId: tinymanId,
        args: [utf8('swap'), utf8('fixed-input'), u64(1n)],
        accountReferences: [pool],
        assetReferences: [t.asset, 0n],
        extraFee: microAlgo(1_000),
      })
      .send()
    expect((await algorand.account.getInformation(t.whale)).balance.microAlgo).toBeGreaterThan(algoBefore)
    await expectSolvent()
  })

  it('pays the creator fees and the platform fees, and stays solvent to the last microAlgo', async () => {
    const c = await curveOf(t.launchId)
    expect(c.creatorFees).toBeGreaterThan(0n)
    await factory.send.claimCreatorFees({ sender: t.whale, args: { launchId: t.launchId }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) })
    expect((await curveOf(t.launchId)).creatorFees).toBe(0n)
    await factory.send.sweepPlatformFees({ sender: t.whale, args: [], coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) })
    expect((await factory.state.global.platformFees()) ?? 0n).toBe(0n)
    await expectSolvent()
  })

  it('harvests the trading fees the locked LP earned on Tinyman, never the liquidity', async () => {
    const trader = await funded(algo(20_000).microAlgo)
    await algorand.send.assetOptIn({ sender: trader, assetId: t.asset })
    const g = await curveOf(t.launchId)
    const lp = g.lpAsset
    const baseline = { lp: g.lpLocked, rootK: g.rootK0, issued: g.issued0 }

    // trading on the pool: each swap leaves 0.25% in the reserves for the LP
    let swaps = 0
    const swap = (algoIn: bigint) =>
      algorand
        .newGroup()
        .addPayment({ sender: trader, receiver: pool, amount: microAlgo(algoIn), note: `buy ${swaps++}` })
        .addAppCall({ sender: trader, appId: tinymanId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [t.asset, 0n], extraFee: microAlgo(1_000) })
        .send()
    const sellAll = async () => {
      const bal = (await algorand.asset.getAccountInformation(trader, t.asset)).balance
      await algorand
        .newGroup()
        .addAssetTransfer({ sender: trader, receiver: pool, assetId: t.asset, amount: bal, note: `sell ${swaps++}` })
        .addAppCall({ sender: trader, appId: tinymanId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [pool], assetReferences: [t.asset, 0n], extraFee: microAlgo(1_000) })
        .send()
    }
    for (let i = 0; i < 5; i++) {
      await swap(algo(2_000).microAlgo)
      await sellAll()
    }

    const value = async () => {
      const l = await algorand.app.getLocalState(tinymanId, pool)
      const v = (k: string) => (l[k] as { value: bigint }).value
      const held = (await algorand.asset.getAccountInformation(factory.appAddress, lp)).balance
      return { held, rootK: isqrt(v('asset_1_reserves') * v('asset_2_reserves')), issued: v('issued_pool_tokens') }
    }
    const before = await value()
    // the LP is worth more than when it was locked
    expect(before.held * before.rootK * baseline.issued).toBeGreaterThan(baseline.lp * baseline.rootK * before.issued)

    const creatorBefore = (await curveOf(t.launchId)).creatorFees
    const platformBefore = (await factory.state.global.platformFees()) ?? 0n
    const burnedBefore = (await vault.send.burned({ args: { asset: t.asset } })).return!
    const algoBefore = (await algorand.account.getInformation(factory.appAddress)).balance.microAlgo
    await measure('harvest', factory.newGroup().harvest({ extraFee: MEASURE_FEE, sender: trader, args: { launchId: t.launchId }, assetReferences: [0n] }))
    // a harvest shares its group with no other app: nobody can wrap it in a swap and the swap back
    await expect(
      algorand
        .newGroup()
        .addAppCallMethodCall(await vault.params.burned({ args: { asset: t.asset }, sender: trader, maxFee: microAlgo(2_000) }))
        .addAppCallMethodCall(await factory.params.harvest({ args: { launchId: t.launchId }, sender: trader, assetReferences: [0n], maxFee: microAlgo(20_000) }))
        .send({ populateAppCallResources: true, coverAppCallInnerTransactionFees: true }),
    ).rejects.toThrow(/no other app call in the group/)
    const removed = await harvest(factory, trader, t.launchId)
    expect(removed).toBeGreaterThan(0n)

    const after = await value()
    expect(after.held).toBe(before.held - removed)
    // the locked value never goes below what graduation locked
    expect(after.held * after.rootK * baseline.issued).toBeGreaterThanOrEqual(baseline.lp * baseline.rootK * after.issued)
    // the ALGO that came out: half to the creator, half to the platform; the tokens to the BurnVault
    const c = await curveOf(t.launchId)
    const toCreator = c.creatorFees - creatorBefore
    const toPlatform = ((await factory.state.global.platformFees()) ?? 0n) - platformBefore
    const algoIn = (await algorand.account.getInformation(factory.appAddress)).balance.microAlgo - algoBefore
    expect(toCreator + toPlatform).toBe(algoIn)
    expect(toCreator).toBe((algoIn * 5_000n) / 10_000n)
    expect((await vault.send.burned({ args: { asset: t.asset } })).return! - burnedBefore).toBeGreaterThan(0n)
    expect(c.lpLocked).toBe(after.held)
    await expect(harvest(factory, trader, t.launchId)).rejects.toThrow(/nothing to harvest/)
    await expectSolvent()
  }, 300_000)
})

describe('griefing on LocalNet: someone bootstraps the pool and opts the BurnVault in first', () => {
  it('still graduates, with the cheaper payment and no bootstrap in the group', async () => {
    const t = await launchAndFill()
    const attacker = await funded(algo(10).microAlgo)
    const pool = algorand.account.logicsig(poolProgram(tinymanId, t.asset))

    await algorand
      .newGroup()
      .addPayment({ sender: attacker, receiver: pool, amount: microAlgo(POOL_BOOTSTRAP_FUNDING) })
      .addAppCall({
        sender: pool,
        appId: tinymanId,
        onComplete: algosdk.OnApplicationComplete.OptInOC,
        args: [utf8('bootstrap')],
        assetReferences: [t.asset, 0n],
        rekeyTo: tinymanAddress,
        staticFee: microAlgo(0),
      })
      .addPayment({ sender: attacker, receiver: attacker, amount: microAlgo(0), extraFee: microAlgo(6_000) })
      .send()
    await vault.send.optIn({
      sender: attacker,
      args: { mbrPayment: algorand.createTransaction.payment({ sender: attacker, receiver: vault.appAddress, amount: microAlgo(100_000) }), asset: t.asset },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(5_000),
    })

    const keeper = await funded(algo(10).microAlgo)
    const cost = (await factory.send.graduationCost({ args: { launchId: t.launchId } })).return!
    expect(cost).toBe(100_000n) // only the LP opt-in left to pay
    // a cheap view call in front gives the group room for the graduate call's references
    await factory
      .newGroup()
      .holderBoxMbr({ sender: keeper, args: [] })
      .graduate({ sender: keeper, args: { pay: pay(keeper, cost), launchId: t.launchId, pool: pool.toString() }, staticFee: microAlgo(30_000) })
      .send({ populateAppCallResources: true })
    expect((await curveOf(t.launchId)).graduated).toBe(true)
    await expectSolvent()
  }, 300_000)
})

describe('opcode budget of trading on the curve, on LocalNet', () => {
  it('settles, claims, buys and sells mid-curve within the budget the calls ask for', async () => {
    const boxMbr = (await factory.send.holderBoxMbr()).return!
    const creator = await funded(CAP + algo(50).microAlgo)
    const a = await funded(CAP + algo(50).microAlgo)
    const b = await funded(algo(2_000).microAlgo)
    const launchId = (await factory.state.global.launches()) ?? 0n
    const cost = (await factory.send.launchCost({ args: { creatorBuy: CAP } })).return!
    const launchArgs = { pay: pay(creator, cost), name: 'Budget', unitName: 'BDGT', url: '', metadataHash: new Uint8Array(32), creatorBuy: CAP }
    const bareCost = (await factory.send.launchCost({ args: { creatorBuy: 0 } })).return!
    const bareArgs = { pay: pay(creator, bareCost), name: 'Budget', unitName: 'BDGT', url: '', metadataHash: new Uint8Array(32), creatorBuy: 0 }
    await measure('launch without a first buy', factory.newGroup().launch({ extraFee: MEASURE_FEE, sender: creator, args: bareArgs }))
    await measure('launch with the creator first buy (cap)', factory.newGroup().launch({ extraFee: MEASURE_FEE, sender: creator, args: launchArgs }))
    await measure('launch with the creator first buy (minimum)', factory.newGroup().launch({ extraFee: MEASURE_FEE, sender: creator, args: { ...launchArgs, pay: pay(creator, cost - CAP + C.MIN_WINDOW_DEPOSIT), creatorBuy: C.MIN_WINDOW_DEPOSIT } }))
    // 2 min fees cover the app call and the ASA creation, not the op-up the first buy needs
    await expect(
      factory.send.launch({ sender: creator, args: { ...launchArgs, pay: pay(creator, cost) }, staticFee: microAlgo(2_000), populateAppCallResources: true }),
    ).rejects.toThrow(/fee/i)
    const sent = await factory.send.launch({ sender: creator, args: { ...launchArgs, pay: pay(creator, cost) }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
    // the first buy's quote tops the budget up with one op-up call, paid from the group's fee
    // credit: a launch with a first buy costs 3 min fees (app call, ASA creation, op-up), not 2
    const inner = (sent.confirmations.at(-1)!.innerTxns ?? []).map((x) => String(x.txn.txn.type))
    expect({ inner, fee: sent.transactions.at(-1)!.fee }).toEqual({ inner: ['acfg', 'appl'], fee: 3_000n })
    await factory.send.deposit({ sender: a, args: { pay: pay(a, CAP + boxMbr), launchId } })
    while ((await factory.send.windowOpen({ args: { launchId } })).return) await nextRound()

    await measure('settleWindow', factory.newGroup().settleWindow({ extraFee: MEASURE_FEE, sender: b, args: { launchId } }))
    await factory.send.settleWindow({ sender: b, args: { launchId }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
    await measure('claimWindow', factory.newGroup().claimWindow({ extraFee: MEASURE_FEE, sender: b, args: { launchId, holder: a.toString() } }))
    await measure('buy with the window claim', factory.newGroup().buy({ extraFee: MEASURE_FEE, sender: a, args: { pay: pay(a, algo(10).microAlgo), launchId, minTokensOut: 0 } }))
    await measure('first buy', factory.newGroup().buy({ extraFee: MEASURE_FEE, sender: b, args: { pay: pay(b, algo(500).microAlgo + boxMbr), launchId, minTokensOut: 0 } }))
    const got = (
      await factory.send.buy({ sender: b, args: { pay: pay(b, algo(500).microAlgo + boxMbr), launchId, minTokensOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
    ).return!
    await measure('sell part', factory.newGroup().sell({ extraFee: MEASURE_FEE, sender: b, args: { launchId, tokensIn: got / 2n, minAlgoOut: 0 } }))
    await measure('sell all', factory.newGroup().sell({ extraFee: MEASURE_FEE, sender: b, args: { launchId, tokensIn: got, minAlgoOut: 0 } }))
    await measure('claimCreatorFees', factory.newGroup().claimCreatorFees({ extraFee: MEASURE_FEE, sender: b, args: { launchId } }))
    await measure('sweepPlatformFees', factory.newGroup().sweepPlatformFees({ extraFee: MEASURE_FEE, sender: b, args: [] }))
    await factory.send.sell({ sender: b, args: { launchId, tokensIn: got, minAlgoOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000) })
    await expectSolvent()
  })
})

describe('sweepSurplus with no rewards app', () => {
  it('books the surplus as platform fees, for the buyback', async () => {
    await algorand.send.payment({ sender: dispenser, receiver: factory.appAddress, amount: algo(2) })
    const fees = (await factory.state.global.platformFees()) ?? 0n
    const r = await factory.send.sweepSurplus({ sender: deployer, args: [] })
    expect(r.return).toBe(algo(2).microAlgo)
    expect((await factory.state.global.platformFees()) ?? 0n).toBe(fees + algo(2).microAlgo)
    await expectSolvent()
  })
})
