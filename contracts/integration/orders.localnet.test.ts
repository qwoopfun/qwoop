import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import algosdk from 'algosdk'
import { beforeAll, describe, expect, it } from 'vitest'
import { APP_SPEC, QwoopOrdersFactory, type QwoopOrdersClient } from '../clients/QwoopOrdersClient'
import { type Signer, deployTinymanLocal } from '../deploy/deploy'
import { POOL_BOOTSTRAP_FUNDING, eventLogs, poolProgram, u64, utf8 } from './helpers'

/**
 * QwoopOrders (qwoop-orders/2) on a real chain (AlgoKit LocalNet, dev mode) against the original
 * Tinyman v2 bytecode: limit buys and sells that fill at their limit or better and never below it,
 * cancel and expiry, the opt-in its caller pays exactly (v2, review notes of 16 Dec O1, O2),
 * and the attacks: the v1 drain of the opt-in reserve (nothing left to drain), a rekey from an app
 * call, a swap around a fill in the same group, two fills in one group, a sell order on a freezable
 * asset, a non-owner cancel, a fill after expiry, an update or delete of the app.
 *
 * Run: npm run test:localnet -w @qwoop/contracts -- orders
 */

const FEE_BPS = 100n
const BPS = 10_000n
const EXEC_DEPOSIT = 10_000n
const DAY = 86_400
const BOX_MBR = 2_500n + 400n * (1n + 8n + 32n + 8n * 6n)
/** Global.assetOptInMinBalance on chain: what optIn takes, exactly. */
const OPT_IN_COST = 100_000n

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
let dispenser: Signer
let deployer: Signer
let treasury: Signer
let keeper: Signer
let alice: Signer
let bob: Signer
let whale: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let orders: QwoopOrdersClient
let token: bigint
let tokenPool: algosdk.Address
let freezy: bigint

let n = 0
const note = (tag = 'o') => `${tag} ${n++}`

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}
const nextRound = () => algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
const latest = async () => {
  const s = await algod.status().do()
  return Number((await algod.block(s.lastRound).do()).block.header.timestamp)
}
async function jump(seconds: number): Promise<void> {
  await algod.setBlockOffsetTimestamp(seconds).do()
  try {
    await nextRound()
  } finally {
    await algod.setBlockOffsetTimestamp(0).do()
  }
}
const balance = async (a: string | algosdk.Address) => (await algorand.account.getInformation(a)).balance.microAlgo
const tokens = async (a: string | algosdk.Address, id: bigint) => (await algorand.asset.getAccountInformation(a, id)).balance

/** The contract's assert messages by program counter (ARC-56 source info): algod reports only the pc. */
const ERRORS = new Map<number, string>()
for (const i of APP_SPEC.sourceInfo?.approval?.sourceInfo ?? []) if (i.errorMessage) for (const pc of i.pc) ERRORS.set(pc, i.errorMessage)

/** The attempt fails, and the contract's own message (looked up from the pc) or the error matches `re`. */
async function refused(attempt: Promise<unknown>, re: RegExp): Promise<void> {
  let err: unknown
  try {
    await attempt
  } catch (e) {
    err = e
  }
  expect(err, 'the call went through').toBeDefined()
  const msg = err instanceof Error ? err.message : String(err)
  const pc = /app=(\d+), pc=(\d+)/.exec(msg)
  const ours = pc !== null && BigInt(pc[1]!) === orders?.appId ? ERRORS.get(Number(pc[2])) : undefined
  expect(ours !== undefined ? `${ours} (${msg})` : msg).toMatch(re)
}

// ---------------------------------------------------------------- Tinyman

const poolOf = (asset: bigint) => algorand.account.logicsig(poolProgram(tinyman.appId, asset)).addr

async function poolLocal(asset: bigint) {
  const local = await algorand.app.getLocalState(tinyman.appId, poolOf(asset))
  return (k: string) => (local[k] as { value: bigint }).value
}

/** A Tinyman v2 (asset, ALGO) pool with `tokenAmount` and `algoAmount` in it, made by `who`. */
async function makePool(who: Signer, asset: bigint, tokenAmount: bigint, algoAmount: bigint): Promise<void> {
  const pool = algorand.account.logicsig(poolProgram(tinyman.appId, asset))
  await algorand
    .newGroup()
    .addPayment({ sender: who, receiver: pool.addr, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note('boot') })
    .addAppCall({ sender: pool, appId: tinyman.appId, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [asset, 0n], rekeyTo: tinyman.appAddress, staticFee: microAlgo(0) })
    .addPayment({ sender: who, receiver: who, amount: microAlgo(0), extraFee: microAlgo(6_000), note: note('boot') })
    .send()
  const lp = (await poolLocal(asset))('pool_token_asset_id')
  await algorand.send.assetOptIn({ sender: who, assetId: lp, note: note() })
  await algorand
    .newGroup()
    .addAssetTransfer({ sender: who, receiver: pool.addr, assetId: asset, amount: tokenAmount, note: note('add') })
    .addPayment({ sender: who, receiver: pool.addr, amount: microAlgo(algoAmount), note: note('add') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('add_initial_liquidity')], accountReferences: [pool.addr], assetReferences: [lp], extraFee: microAlgo(1_000), note: note('add') })
    .send()
}

async function swapBuy(who: Signer, asset: bigint, amount: bigint): Promise<void> {
  await algorand
    .newGroup()
    .addPayment({ sender: who, receiver: poolOf(asset), amount: microAlgo(amount), note: note('buy') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [poolOf(asset)], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('buy') })
    .send()
}

async function swapSell(who: Signer, asset: bigint, amount: bigint): Promise<void> {
  await algorand
    .newGroup()
    .addAssetTransfer({ sender: who, receiver: poolOf(asset), assetId: asset, amount, note: note('sell') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [poolOf(asset)], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note('sell') })
    .send()
}

/** Tinyman v2 fixed-input output, with its fee on the input rounded up (for estimates only). */
async function quote(asset: bigint, side: 'buy' | 'sell', amountIn: bigint): Promise<bigint> {
  const num = await poolLocal(asset)
  const r1 = num('asset_1_reserves')
  const r2 = num('asset_2_reserves')
  const fee = num('total_fee_share')
  const net = amountIn - (amountIn * fee + BPS - 1n) / BPS
  return side === 'buy' ? (r1 * net) / (r2 + net) : (r2 * net) / (r1 + net)
}

// ---------------------------------------------------------------- the app

async function expiresIn(days: number): Promise<bigint> {
  return BigInt((await latest()) + days * DAY)
}

async function placeBuy(who: Signer, asset: bigint, algoIn: bigint, minOut: bigint, days = 7): Promise<bigint> {
  const cost = (await orders.send.placeCost({ sender: who, args: [] })).return!
  const res = await orders.send.placeBuy({
    sender: who,
    args: {
      pay: algorand.createTransaction.payment({ sender: who, receiver: orders.appAddress, amount: microAlgo(algoIn + cost), note: note('pb') }),
      asset,
      minOut,
      expiresAt: await expiresIn(days),
    },
    populateAppCallResources: true,
    note: note('pb'),
  })
  return res.return!
}

async function placeSell(who: Signer, asset: bigint, amount: bigint, minOut: bigint, days = 7): Promise<bigint> {
  const cost = (await orders.send.placeCost({ sender: who, args: [] })).return!
  const res = await orders.send.placeSell({
    sender: who,
    args: {
      axfer: algorand.createTransaction.assetTransfer({ sender: who, receiver: orders.appAddress, assetId: asset, amount, note: note('ps') }),
      pay: algorand.createTransaction.payment({ sender: who, receiver: orders.appAddress, amount: microAlgo(cost), note: note('ps') }),
      minOut,
      expiresAt: await expiresIn(days),
    },
    populateAppCallResources: true,
    note: note('ps'),
  })
  return res.return!
}

/** The app opts in to `asset`, `who` paying `amount` (exactly OPT_IN_COST unless an attack says otherwise). */
const optIn = (who: Signer, asset: bigint, amount = OPT_IN_COST) =>
  orders.send.optIn({
    sender: who,
    args: { pay: algorand.createTransaction.payment({ sender: who, receiver: orders.appAddress, amount: microAlgo(amount), note: note('oi') }), asset },
    populateAppCallResources: true,
    coverAppCallInnerTransactionFees: true,
    maxFee: microAlgo(5_000),
    note: note('oi'),
  })

/** The app's ALGO above its minimum balance: v2 never spends what sits above the orders' funds. */
const free = async () => {
  const info = await algorand.account.getInformation(orders.appAddress)
  return info.balance.microAlgo - info.minBalance.microAlgo
}

const fill = (who: Signer, id: bigint) =>
  orders.send.fill({ sender: who, args: { id }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000), note: note('fill') })

/** The app never holds less than its orders' funds: ALGO above its minimum balance and each asset. */
async function assertSolvent(): Promise<void> {
  const info = await algorand.account.getInformation(orders.appAddress)
  const free = info.balance.microAlgo - info.minBalance.microAlgo
  const escrowed = (await orders.state.global.escrowedAlgo()) ?? 0n
  expect(free).toBeGreaterThanOrEqual(escrowed)
  const boxes = await orders.state.box.orders.getMap()
  const sells = new Map<bigint, bigint>()
  let buys = 0n
  for (const o of boxes.values()) {
    if (o.side === 1n) sells.set(o.asset, (sells.get(o.asset) ?? 0n) + o.amountIn)
    else buys += o.amountIn
  }
  expect(escrowed).toBe(buys + EXEC_DEPOSIT * BigInt(boxes.size))
  for (const [asset, amount] of sells) expect(await tokens(orders.appAddress, asset)).toBeGreaterThanOrEqual(amount)
}

beforeAll(async () => {
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(30_000).microAlgo)
  treasury = await funded(algo(1).microAlgo)
  keeper = await funded(algo(10).microAlgo)
  alice = await funded(algo(5_000).microAlgo)
  bob = await funded(algo(1_000).microAlgo)
  whale = await funded(algo(100_000).microAlgo)
  tinyman = await deployTinymanLocal(algorand, deployer)

  token = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'TKN', assetName: 'Token', note: note() })).assetId
  freezy = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'FRZ', assetName: 'Freezy', freeze: deployer.toString(), clawback: deployer.toString(), note: note() })).assetId
  await makePool(deployer, token, 10n ** 12n, algo(10_000).microAlgo)
  await makePool(deployer, freezy, 10n ** 12n, algo(1_000).microAlgo)
  tokenPool = poolOf(token)
  for (const who of [alice, bob, whale]) {
    for (const a of [token, freezy]) await algorand.send.assetOptIn({ sender: who, assetId: a, note: note() })
  }
  await algorand.send.assetTransfer({ sender: deployer, receiver: bob, assetId: token, amount: 50n * 10n ** 9n, note: note() })
  await algorand.send.assetTransfer({ sender: deployer, receiver: whale, assetId: token, amount: 200n * 10n ** 9n, note: note() })
  await algorand.send.assetTransfer({ sender: deployer, receiver: bob, assetId: freezy, amount: 10n ** 9n, note: note() })

  orders = (
    await algorand.client.getTypedAppFactory(QwoopOrdersFactory, { defaultSender: deployer }).send.create.createApplication({
      args: { tinyman: tinyman.appId, treasury: treasury.toString() },
      note: 'qwoop:orders:1',
    })
  ).appClient
  // the app account's own minimum balance
  await algorand.send.payment({ sender: deployer, receiver: orders.appAddress, amount: microAlgo(100_000), note: note() })
}, 300_000)

describe('QwoopOrders on LocalNet', () => {
  it('is qwoop-orders/2 and cannot be updated or deleted', async () => {
    expect((await orders.send.version({ args: [] })).return).toBe('qwoop-orders/2')
    const program = new Uint8Array([0x0a, 0x81, 0x01, 0x43]) // #pragma version 10; int 1; return
    await refused(algorand.send.appUpdate({ sender: deployer, appId: orders.appId, approvalProgram: program, clearStateProgram: program, note: note() }), /logic eval error|rejected|err/i)
    await refused(algorand.send.appDelete({ sender: deployer, appId: orders.appId, note: note() }), /logic eval error|rejected|err/i)
  })

  it('opts in only to assets with a live pool, on exactly optInCost from the caller', async () => {
    expect((await orders.send.optInCost({ sender: keeper, args: [] })).return).toBe(OPT_IN_COST)
    const lonely = (await algorand.send.assetCreate({ sender: deployer, total: 1_000n, unitName: 'NOP', note: note() })).assetId
    // no pool: the app finds no reserves (algod may refuse to read the missing local state first)
    await refused(optIn(keeper, lonely), /no live Tinyman pool|cannot fetch key/i)
    // the v1 call (no payment) is gone, and a payment of anything but the holding's minimum is refused
    await refused(optIn(keeper, token, 0n), /exactly optInCost/i)
    await refused(optIn(keeper, token, OPT_IN_COST - 1n), /exactly optInCost/i)
    await refused(optIn(keeper, token, OPT_IN_COST + 1n), /exactly optInCost/i)
    const before = await free()
    const keeperBefore = await balance(keeper)
    for (const a of [token, freezy]) {
      await optIn(keeper, a)
      expect((await orders.send.isOptedIn({ sender: keeper, args: { asset: a } })).return).toBe(true)
    }
    // the app's free ALGO is what it was: each holding's minimum came from the caller
    expect(await free()).toBe(before)
    // the caller paid the two holdings and the fees (the call and its inner opt-in), nothing else
    expect(keeperBefore - (await balance(keeper))).toBe(2n * (OPT_IN_COST + 2_000n + 1_000n))
    await refused(optIn(keeper, token), /already opted in/i)
    await assertSolvent()
  })

  it('refuses bad orders', async () => {
    const cost = (await orders.send.placeCost({ sender: alice, args: [] })).return!
    expect(cost).toBe(BOX_MBR + EXEC_DEPOSIT)
    const buy = async (algoIn: bigint, expiresAt: bigint, receiver = orders.appAddress, asset = token) =>
      orders.send.placeBuy({
        sender: alice,
        args: { pay: algorand.createTransaction.payment({ sender: alice, receiver, amount: microAlgo(algoIn + cost), note: note() }), asset, minOut: 1n, expiresAt },
        populateAppCallResources: true,
        note: note(),
      })
    await refused(buy(999_999n, await expiresIn(1)), /buy below the minimum/i)
    await refused(buy(algo(5).microAlgo, await expiresIn(31)), /more than 30 days/i)
    await refused(buy(algo(5).microAlgo, BigInt(await latest())), /in the future/i)
    await refused(buy(algo(5).microAlgo, await expiresIn(1), alice), /must go to the app/i)
    const other = (await algorand.send.assetCreate({ sender: deployer, total: 1_000n, unitName: 'OTH', note: note() })).assetId
    await refused(buy(algo(5).microAlgo, await expiresIn(1), orders.appAddress, other), /not opted in/i)
    // a sell order on an asset whose issuer can freeze or claw back the tokens held here
    await refused(placeSell(bob, freezy, 10n ** 8n, algo(1).microAlgo), /can be frozen/i)
    // a sell asking for less than 1 ALGO
    await refused(placeSell(bob, token, 10n ** 6n, 999_999n), /sell below the minimum/i)
    expect((await orders.state.global.openOrders()) ?? 0n).toBe(0n)
  })

  it('a limit buy waits below its price, then fills at it or better', async () => {
    const algoIn = algo(100).microAlgo
    const fee = (algoIn * FEE_BPS) / BPS
    const now = await quote(token, 'buy', algoIn - fee)
    // the limit: 5% more tokens than the pool gives now (a price 5% lower)
    const minOut = (now * 105n) / 100n
    const id = await placeBuy(alice, token, algoIn, minOut)
    await assertSolvent()
    await refused(fill(keeper, id), /below the limit|inner tx 1 failed/i) // Tinyman refuses its minimum out first, or the app its limit

    // a whale sells: the price falls past the limit
    await swapSell(whale, token, 100n * 10n ** 9n)
    const aliceTokens = await tokens(alice, token)
    const aliceAlgo = await balance(alice)
    const treasuryAlgo = await balance(treasury)
    const keeperAlgo = await balance(keeper)
    const expected = await quote(token, 'buy', algoIn - fee)
    const res = await fill(keeper, id)
    const got = (await tokens(alice, token)) - aliceTokens
    expect(got).toBeGreaterThanOrEqual(minOut)
    // everything the swap gave, not just the minimum
    expect(got).toBeGreaterThanOrEqual(expected - 1n)
    expect((await balance(alice)) - aliceAlgo).toBe(BOX_MBR)
    expect((await balance(treasury)) - treasuryAlgo).toBe(fee)
    // the deposit covers the keeper's fees
    expect(await balance(keeper)).toBeGreaterThanOrEqual(keeperAlgo)
    const ev = eventLogs(res.confirmation.logs, 'OrderFilled(uint64,address,uint64,uint64,uint64,uint64,uint64,address)')
    expect(ev).toHaveLength(1)
    await refused(fill(keeper, id), /unknown order/i)
    await assertSolvent()
  })

  it('a limit sell waits above its price, then fills, the owner gets at least the minimum after the fee', async () => {
    const amount = 10n * 10n ** 9n
    const gross = await quote(token, 'sell', amount)
    const minOut = (gross * 99n * 105n) / (100n * 100n) // 5% above what it gives now, after the fee
    const id = await placeSell(bob, token, amount, minOut)
    await assertSolvent()
    await refused(fill(keeper, id), /below the limit|inner tx 1 failed/i) // Tinyman refuses its minimum out first, or the app its limit

    // buyers lift the price past the limit
    await swapBuy(whale, token, algo(3_000).microAlgo)
    const bobAlgo = await balance(bob)
    const treasuryAlgo = await balance(treasury)
    await fill(keeper, id)
    const got = (await balance(bob)) - bobAlgo - BOX_MBR
    expect(got).toBeGreaterThanOrEqual(minOut)
    const fee = (await balance(treasury)) - treasuryAlgo
    // the fee is 1% of the pool output, the owner got the other 99%
    expect(fee).toBe(((got + fee) * FEE_BPS) / BPS)
    await assertSolvent()
  })

  it('a sell order on a freezable asset is refused, a buy of it is allowed and can always be cancelled', async () => {
    const id = await placeBuy(alice, freezy, algo(2).microAlgo, 1n)
    const before = await balance(alice)
    await refused(orders.send.cancel({ sender: bob, args: { id }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() }), /only the owner/i)
    await orders.send.cancel({ sender: alice, args: { id }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    // everything back: the ALGO, the box, the deposit; less only the fee of the cancel call itself
    expect((await balance(alice)) - before).toBe(algo(2).microAlgo + BOX_MBR + EXEC_DEPOSIT - 2_000n)
    await assertSolvent()
  })

  it('cancel gives a sell back whole; expiry returns funds to the owner and the deposit to the caller', async () => {
    const amount = 10n ** 9n
    const id = await placeSell(bob, token, amount, algo(1_000_000).microAlgo)
    const bobTokens = await tokens(bob, token)
    await orders.send.cancel({ sender: bob, args: { id }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    expect((await tokens(bob, token)) - bobTokens).toBe(amount)

    const late = await placeBuy(alice, token, algo(3).microAlgo, 10n ** 15n, 1)
    await refused(orders.send.expire({ sender: keeper, args: { id: late }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() }), /not expired/i)
    await jump(DAY + 60)
    await refused(fill(keeper, late), /order expired/i)
    const aliceAlgo = await balance(alice)
    const keeperAlgo = await balance(keeper)
    await orders.send.expire({ sender: keeper, args: { id: late }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    expect((await balance(alice)) - aliceAlgo).toBe(algo(3).microAlgo + BOX_MBR)
    expect((await balance(keeper)) - keeperAlgo).toBe(EXEC_DEPOSIT - 3_000n) // the call and its two inner payments
    await assertSolvent()
  })

  it('no swap and no second fill can sit in the same group as a fill', async () => {
    // a buy order the price already allows
    const id = await placeBuy(alice, token, algo(10).microAlgo, 1n)
    const fillTxn = await orders.params.fill({ sender: keeper, args: { id }, staticFee: microAlgo(12_000), note: note('f') })
    await refused(
      algorand
        .newGroup()
        .addPayment({ sender: whale, receiver: tokenPool, amount: algo(1_000), note: note('front') })
        .addAppCall({ sender: whale, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), u64(1n)], accountReferences: [tokenPool], assetReferences: [token, 0n], staticFee: microAlgo(2_000), note: note('front') })
        .addAppCallMethodCall(fillTxn)
        .send({ populateAppCallResources: true }),
      /no other app call/i,
    )
    const id2 = await placeBuy(alice, token, algo(10).microAlgo, 1n)
    await refused(
      algorand
        .newGroup()
        .addAppCallMethodCall(await orders.params.fill({ sender: keeper, args: { id }, staticFee: microAlgo(12_000), note: note('f1') }))
        .addAppCallMethodCall(await orders.params.fill({ sender: keeper, args: { id: id2 }, staticFee: microAlgo(12_000), note: note('f2') }))
        .send({ populateAppCallResources: true }),
      /no other app call/i,
    )
    // alone, both fill
    await fill(keeper, id)
    await fill(keeper, id2)
    expect((await orders.state.global.openOrders()) ?? 0n).toBe(0n)
    expect((await orders.state.global.escrowedAlgo()) ?? 0n).toBe(0n)
    await assertSolvent()
  })

  it('the v1 drain has nothing to drain: opt-ins cost their caller, never the app, and a surplus stays put', async () => {
    // an order holds 900 ALGO, and 5 ALGO sit above the orders' funds (a plain payment, or what a lower
    // box minimum would leave): v1 called that the reserve and spent it on anyone's opt-ins
    const id = await placeBuy(alice, token, algo(900).microAlgo, 10n ** 15n)
    await algorand.send.payment({ sender: deployer, receiver: orders.appAddress, amount: algo(5), note: note() })
    const escrowed = (await orders.state.global.escrowedAlgo()) ?? 0n
    const surplus = (await free()) - escrowed
    expect(surplus).toBeGreaterThanOrEqual(algo(5).microAlgo)

    // Mallory walks existing pools, as in the Neon review: without paying, every opt-in is refused
    const mallory = await funded(algo(10).microAlgo)
    const pooled: bigint[] = []
    for (let i = 0; i < 5; i++) {
      const a = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 12n, unitName: `J${i}`, note: note() })).assetId
      await makePool(deployer, a, 10n ** 9n, algo(1).microAlgo)
      pooled.push(a)
      await refused(optIn(mallory, a, 0n), /exactly optInCost/i)
    }
    expect((await free()) - escrowed).toBe(surplus)
    // paying, each opt-in costs her 0.1 ALGO and the fees; the app's free ALGO does not move
    const malloryBefore = await balance(mallory)
    for (const a of pooled) await optIn(mallory, a)
    expect(malloryBefore - (await balance(mallory))).toBe(5n * (OPT_IN_COST + 3_000n))
    expect((await free()) - escrowed).toBe(surplus)
    await assertSolvent()

    // nor more than the holding: an order-sized payment cannot ride in on an opt-in
    const a = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 12n, unitName: 'JX', note: note() })).assetId
    await makePool(deployer, a, 10n ** 9n, algo(1).microAlgo)
    const cost = (await orders.send.placeCost({ sender: mallory, args: [] })).return!
    await refused(
      algorand
        .newGroup()
        .addAppCallMethodCall(
          await orders.params.optIn({
            sender: mallory,
            args: { pay: algorand.createTransaction.payment({ sender: mallory, receiver: orders.appAddress, amount: microAlgo(algo(1).microAlgo + cost), note: note() }), asset: a },
            staticFee: microAlgo(3_000),
            note: note(),
          }),
        )
        .send({ populateAppCallResources: true }),
      /exactly optInCost/i,
    )

    const before = await balance(alice)
    await orders.send.cancel({ sender: alice, args: { id }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    expect((await balance(alice)) - before).toBe(algo(900).microAlgo + BOX_MBR + EXEC_DEPOSIT - 2_000n)
    expect((await free()) - ((await orders.state.global.escrowedAlgo()) ?? 0n)).toBe(surplus)
    await assertSolvent()
  }, 300_000)

  it('refuses an app call that would rekey its sender', async () => {
    const id = await placeBuy(alice, token, algo(2).microAlgo, 10n ** 15n)
    await refused(
      orders.send.cancel({ sender: alice, args: { id }, rekeyTo: bob, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() }),
      /no rekey/i,
    )
    const cost = (await orders.send.placeCost({ sender: alice, args: [] })).return!
    await refused(
      orders.send.placeBuy({
        sender: alice,
        args: { pay: algorand.createTransaction.payment({ sender: alice, receiver: orders.appAddress, amount: microAlgo(algo(2).microAlgo + cost), note: note() }), asset: token, minOut: 1n, expiresAt: await expiresIn(1) },
        rekeyTo: bob,
        populateAppCallResources: true,
        note: note(),
      }),
      /no rekey/i,
    )
    // alice still controls her account: she cancels the order herself
    await orders.send.cancel({ sender: alice, args: { id }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    expect((await algod.accountInformation(alice).do()).authAddr).toBeUndefined()
    await assertSolvent()
  })
})
