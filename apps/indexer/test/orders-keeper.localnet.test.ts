import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { POOL_BOOTSTRAP_FUNDING, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import { beforeAll, describe, expect, it } from 'vitest'
import { QwoopOrdersFactory, type QwoopOrdersClient } from '../../../contracts/clients/QwoopOrdersClient'
import { type Signer, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import type { Alert } from '../src/alert.js'
import { OrdersKeeper, type OrderOutcome, SKIP, feeOf, quoteOut, sellPoolMin } from '../src/orders.js'

/**
 * The limit-order keeper on AlgoKit LocalNet against the Tinyman v2 mainnet bytecode: it fills a buy
 * and a sell once the pool pays their limit, leaves the others, holds a buy in a pool the reserve
 * watch flagged (and fills it once the flag is gone), skips a buy whose owner cannot receive the
 * tokens, expires an order past its date, and is never out of pocket: each order's deposit pays its
 * fees. Then the security review's attacks (16 Dec, findings 3, 6, 8, 9): sell orders that can never
 * expire, frozen holdings, a low reserve and an empty treasury do not hold back a fillable order, cost
 * a bounded number of algod reads, and raise one alert per reason per window. No database: the
 * reserve watch's verdict is handed in.
 *
 * Run: npx vitest run test/orders-keeper.localnet.test.ts (in apps/indexer, LocalNet up)
 */

Config.configure({ logger: nullLogger })
const DAY = 86_400
const BPS = 10_000n

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
let dispenser: Signer
let deployer: Signer
let treasury: Signer
let keeperAcct: Signer
let alice: Signer
let bob: Signer
let carol: Signer
let whale: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let orders: QwoopOrdersClient
let token: bigint
let flagged: bigint
let keeper: OrdersKeeper
const pausedPools = new Set<string>()
const alerts: Alert[] = []

let n = 0
const note = (tag = 'k') => `${tag} ${n++}`
const utf8 = (s: string) => new TextEncoder().encode(s)

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount), note: note('fund') })
  return a
}
const nextRound = () => algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
async function latest(): Promise<number> {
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

const poolOf = (asset: bigint) => algorand.account.logicsig(poolProgram(tinyman.appId, asset)).addr

async function pool(asset: bigint) {
  const local = await algorand.app.getLocalState(tinyman.appId, poolOf(asset))
  const v = (k: string) => (local[k] as { value: bigint }).value
  return { reserveAsset: v('asset_1_reserves'), reserveAlgo: v('asset_2_reserves'), feeBps: v('total_fee_share') }
}

async function makePool(who: Signer, asset: bigint, tokenAmount: bigint, algoAmount: bigint): Promise<void> {
  const lsig = algorand.account.logicsig(poolProgram(tinyman.appId, asset))
  await algorand
    .newGroup()
    .addPayment({ sender: who, receiver: lsig.addr, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note('boot') })
    .addAppCall({ sender: lsig, appId: tinyman.appId, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [asset, 0n], rekeyTo: tinyman.appAddress, staticFee: microAlgo(0) })
    .addPayment({ sender: who, receiver: who, amount: microAlgo(0), extraFee: microAlgo(6_000), note: note('boot') })
    .send()
  const local = await algorand.app.getLocalState(tinyman.appId, lsig.addr)
  const lp = (local.pool_token_asset_id as { value: bigint }).value
  await algorand.send.assetOptIn({ sender: who, assetId: lp, note: note() })
  await algorand
    .newGroup()
    .addAssetTransfer({ sender: who, receiver: lsig.addr, assetId: asset, amount: tokenAmount, note: note('add') })
    .addPayment({ sender: who, receiver: lsig.addr, amount: microAlgo(algoAmount), note: note('add') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('add_initial_liquidity')], accountReferences: [lsig.addr], assetReferences: [lp], extraFee: microAlgo(1_000), note: note('add') })
    .send()
}

async function swap(who: Signer, asset: bigint, side: 'buy' | 'sell', amount: bigint): Promise<void> {
  const g = algorand.newGroup()
  if (side === 'buy') g.addPayment({ sender: who, receiver: poolOf(asset), amount: microAlgo(amount), note: note('buy') })
  else g.addAssetTransfer({ sender: who, receiver: poolOf(asset), assetId: asset, amount, note: note('sell') })
  await g
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('swap'), utf8('fixed-input'), algosdk.encodeUint64(1n)], accountReferences: [poolOf(asset)], assetReferences: [asset, 0n], staticFee: microAlgo(2_000), note: note(side) })
    .send()
}

async function placeBuy(who: Signer, asset: bigint, algoIn: bigint, minOut: bigint, days = 7, app: QwoopOrdersClient = orders): Promise<bigint> {
  const cost = (await app.send.placeCost({ sender: who, args: [] })).return!
  const res = await app.send.placeBuy({
    sender: who,
    args: {
      pay: algorand.createTransaction.payment({ sender: who, receiver: app.appAddress, amount: microAlgo(algoIn + cost), note: note('pb') }),
      asset,
      minOut,
      expiresAt: BigInt((await latest()) + Math.round(days * DAY)),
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
      expiresAt: BigInt((await latest()) + Math.round(days * DAY)),
    },
    populateAppCallResources: true,
    note: note('ps'),
  })
  return res.return!
}

const byId = (rs: OrderOutcome[], id: bigint) => rs.find((r) => r.id === id)

beforeAll(async () => {
  dispenser = await algorand.account.localNetDispenser()
  deployer = await funded(algo(30_000).microAlgo)
  treasury = await funded(algo(1).microAlgo)
  keeperAcct = await funded(algo(5).microAlgo)
  alice = await funded(algo(2_000).microAlgo)
  bob = await funded(algo(100).microAlgo)
  carol = await funded(algo(100).microAlgo)
  whale = await funded(algo(50_000).microAlgo)
  tinyman = await deployTinymanLocal(algorand, deployer)

  token = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'TKN', note: note() })).assetId
  flagged = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'FLG', note: note() })).assetId
  await makePool(deployer, token, 10n ** 12n, algo(10_000).microAlgo)
  await makePool(deployer, flagged, 10n ** 12n, algo(1_000).microAlgo)
  for (const who of [alice, bob, whale]) for (const a of [token, flagged]) await algorand.send.assetOptIn({ sender: who, assetId: a, note: note() })
  await algorand.send.assetTransfer({ sender: deployer, receiver: bob, assetId: token, amount: 20n * 10n ** 9n, note: note() })
  await algorand.send.assetTransfer({ sender: deployer, receiver: whale, assetId: token, amount: 300n * 10n ** 9n, note: note() })

  orders = (
    await algorand.client.getTypedAppFactory(QwoopOrdersFactory, { defaultSender: deployer }).send.create.createApplication({
      args: { tinyman: tinyman.appId, treasury: treasury.toString() },
      note: 'qwoop:orders:1',
    })
  ).appClient
  // the app's own minimum balance and the 20 ALGO opt-in reserve
  await algorand.send.payment({ sender: deployer, receiver: orders.appAddress, amount: algo(20.1), note: note() })
  for (const a of [token, flagged]) {
    await orders.send.optIn({ sender: deployer, args: { asset: a }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
  }

  keeper = new OrdersKeeper({
    algorand,
    ordersAppId: orders.appId,
    tinymanAppId: tinyman.appId,
    signer: keeperAcct,
    paused: async () => ({ alarm: false, pools: new Set(pausedPools) }),
    alert: (a) => alerts.push(a),
  })
}, 300_000)

describe('the limit-order keeper on LocalNet', () => {
  let dipBuy: bigint
  let topSell: bigint
  let topSellMin: bigint
  let nowBuy: bigint
  let heldBuy: bigint
  let carolBuy: bigint
  let shortBuy: bigint
  let keeperStart: bigint

  it('pure math: the keeper calls fillable only what the pool pays', async () => {
    const p = await pool(token)
    const out = quoteOut(p, 'buy', algo(10).microAlgo)
    // the Tinyman formula with the fee rounded up: never above the exact formula
    const exact = (p.reserveAsset * (algo(10).microAlgo - (algo(10).microAlgo * p.feeBps) / BPS)) / (p.reserveAlgo + algo(10).microAlgo - (algo(10).microAlgo * p.feeBps) / BPS)
    expect(out).toBeLessThanOrEqual(exact)
    expect(sellPoolMin(990_000n)).toBe(1_000_000n)
    expect(feeOf(1_000_000n)).toBe(10_000n)
  })

  it('fills what the pool pays now, leaves the rest, holds a flagged buy, skips an owner with no opt-in', async () => {
    const p = await pool(token)
    const buyIn = (a: bigint) => a - feeOf(a)
    // fills now: 10% below today's quote
    nowBuy = await placeBuy(alice, token, algo(10).microAlgo, (quoteOut(p, 'buy', buyIn(algo(10).microAlgo)) * 90n) / 100n)
    // needs a dip: 8% more tokens than today
    dipBuy = await placeBuy(alice, token, algo(100).microAlgo, (quoteOut(p, 'buy', buyIn(algo(100).microAlgo)) * 108n) / 100n)
    // needs a pump: 8% more ALGO than today
    topSellMin = (quoteOut(p, 'sell', 10n ** 10n) * 99n * 108n) / 10_000n
    topSell = await placeSell(bob, token, 10n ** 10n, topSellMin)
    // fillable, but in a pool the reserve watch flagged
    const f = await pool(flagged)
    heldBuy = await placeBuy(alice, flagged, algo(5).microAlgo, (quoteOut(f, 'buy', buyIn(algo(5).microAlgo)) * 90n) / 100n)
    pausedPools.add(poolOf(flagged).toString())
    // fillable, but carol never opted in to the token
    carolBuy = await placeBuy(carol, token, algo(5).microAlgo, 1n)
    // never fillable, expires in a day
    shortBuy = await placeBuy(bob, token, algo(2).microAlgo, 10n ** 14n, 1)

    keeperStart = await balance(keeperAcct)
    const aliceTokens = await tokens(alice, token)
    const treasuryBefore = await balance(treasury)
    const rs = await keeper.tick()
    // six placed, the one filled is forgotten at once
    expect(keeper.open.length).toBe(5)
    expect(byId(rs, nowBuy)?.state).toBe('done')
    expect(byId(rs, carolBuy)).toMatchObject({ state: 'skipped', note: 'owner not opted in to the asset' })
    for (const id of [dipBuy, topSell, heldBuy, shortBuy]) expect(byId(rs, id)).toBeUndefined()
    expect(await tokens(alice, token)).toBeGreaterThan(aliceTokens)
    expect(await balance(treasury)).toBe(treasuryBefore + feeOf(algo(10).microAlgo))
    expect(alerts).toEqual([])
  })

  it('fills the buy after a dip and the sell after a pump', async () => {
    await swap(whale, token, 'sell', 100n * 10n ** 9n)
    let rs = await keeper.tick()
    expect(byId(rs, dipBuy)?.state).toBe('done')
    expect(byId(rs, topSell)).toBeUndefined()

    const bobAlgo = await balance(bob)
    await swap(whale, token, 'buy', algo(2_500).microAlgo)
    rs = await keeper.tick()
    expect(byId(rs, topSell)?.state).toBe('done')
    // the seller got at least the limit, in ALGO, plus the box's minimum balance back
    expect(await balance(bob)).toBeGreaterThanOrEqual(bobAlgo + topSellMin)
    expect(keeper.open.map((o) => o.id).sort()).toEqual([heldBuy, carolBuy, shortBuy].sort())
  })

  it('fills the flagged buy once the flag is gone', async () => {
    let rs = await keeper.tick()
    expect(byId(rs, heldBuy)).toBeUndefined()
    pausedPools.clear()
    rs = await keeper.tick()
    expect(byId(rs, heldBuy)?.state).toBe('done')
  })

  it('expires an order past its date and keeps the deposit for the fees', async () => {
    const bobAlgo = await balance(bob)
    await jump(DAY + 60)
    const rs = await keeper.tick()
    expect(byId(rs, shortBuy)).toMatchObject({ act: 'expire', state: 'done' })
    // bob gets his 2 ALGO and the box's minimum balance back (the deposit went to the keeper)
    expect(await balance(bob)).toBeGreaterThanOrEqual(bobAlgo + algo(2).microAlgo)
    expect(keeper.open.map((o) => o.id)).toEqual([carolBuy])
  })

  it('was never out of pocket, and the app still holds every open order', async () => {
    // 4 fills and an expiry: each order's 0.01 ALGO deposit covered its own fees
    expect(await balance(keeperAcct)).toBeGreaterThanOrEqual(keeperStart)
    const info = await algorand.account.getInformation(orders.appAddress)
    const escrowed = (await orders.state.global.escrowedAlgo()) ?? 0n
    expect(info.balance.microAlgo - info.minBalance.microAlgo).toBeGreaterThanOrEqual(escrowed)
    expect(escrowed).toBe(algo(5).microAlgo + 10_000n)
    expect(alerts).toEqual([])
  })
})


describe('cheap orders cannot stall the keeper (security review, 16 Dec)', () => {
  const fillable = async (asset: bigint, algoIn: bigint) => (quoteOut(await pool(asset), 'buy', algoIn - feeOf(algoIn)) * 90n) / 100n
  const ids = (rs: OrderOutcome[], state: OrderOutcome['state'], note?: string) =>
    rs.filter((r) => r.state === state && (note === undefined || r.note === note)).map((r) => r.id)
  let clock = Date.now()
  const later: Alert[] = []
  let k2: OrdersKeeper
  let poisoned: bigint[] = []

  beforeAll(() => {
    // a keeper with its own clock (caches, rests and alert windows), on the same app and account
    k2 = new OrdersKeeper({ algorand, ordersAppId: orders.appId, tinymanAppId: tinyman.appId, signer: keeperAcct, alert: (a) => later.push(a), now: () => clock })
  })

  it('15 sell orders that can never expire do not hold back a fillable buy, and are checked from a cache', async () => {
    // Mallory: 15 sells no pool will pay, a minute to live, then she leaves the token, so no expiry can pay her back
    const mallory = await funded(algo(5).microAlgo)
    await algorand.send.assetOptIn({ sender: mallory, assetId: token, note: note() })
    await algorand.send.assetTransfer({ sender: deployer, receiver: mallory, assetId: token, amount: 15n * 1_000_000n, note: note() })
    poisoned = []
    for (let i = 0; i < 15; i++) poisoned.push(await placeSell(mallory, token, 1_000_000n, 10n ** 15n, 60 / DAY))
    await algorand.send.assetOptOut({ sender: mallory, assetId: token, creator: deployer, note: note() })
    await jump(120)

    // a keeper allowed only 3 reads per tick still fills first: carol's check, alice's and the app's holding
    const capped = new OrdersKeeper({ algorand, ordersAppId: orders.appId, tinymanAppId: tinyman.appId, signer: keeperAcct, alert: (a) => later.push(a), maxLookupsPerTick: 3, now: () => clock })
    const buy1 = await placeBuy(alice, token, algo(2).microAlgo, await fillable(token, algo(2).microAlgo))
    let rs = await capped.tick()
    expect(byId(rs, buy1)?.state).toBe('done')
    expect(capped.lastTick).toEqual({ lookups: 3, sends: 1, failures: 0, deferred: 15 })

    // the default keeper: the fill first, every poisoned expiry skipped without a send
    const buy2 = await placeBuy(alice, token, algo(2).microAlgo, await fillable(token, algo(2).microAlgo))
    rs = await k2.tick()
    expect(byId(rs, buy2)?.state).toBe('done')
    expect(rs[0]?.id === buy2 || rs[1]?.id === buy2).toBe(true)
    // and carol's buy from above, still waiting for her opt-in
    expect(ids(rs, 'skipped', SKIP.notOptedIn)).toEqual(expect.arrayContaining(poisoned))
    expect(ids(rs, 'skipped', SKIP.notOptedIn)).toHaveLength(16)
    expect(k2.lastTick).toMatchObject({ sends: 1, failures: 0, deferred: 0 })
    expect(k2.lastTick.lookups).toBeLessThanOrEqual(25)

    // the next tick reads nothing for them: the holdings are cached
    rs = await k2.tick()
    expect(ids(rs, 'skipped', SKIP.notOptedIn)).toHaveLength(16)
    expect(k2.lastTick).toEqual({ lookups: 0, sends: 0, failures: 0, deferred: 0 })
    expect(later).toEqual([])
  })

  it('skips a buy whose owner is frozen, and raises one alert for a frozen app holding, whatever the orders and ticks', async () => {
    const frz = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'FRZ', freeze: deployer, manager: deployer, note: note() })).assetId
    await makePool(deployer, frz, 10n ** 12n, algo(200).microAlgo)
    await orders.send.optIn({ sender: deployer, args: { asset: frz }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    const dave = await funded(algo(20).microAlgo)
    const erin = await funded(algo(20).microAlgo)
    for (const who of [dave, erin]) await algorand.send.assetOptIn({ sender: who, assetId: frz, note: note() })
    const daveBuy = await placeBuy(dave, frz, algo(2).microAlgo, await fillable(frz, algo(2).microAlgo))
    await algorand.send.assetFreeze({ sender: deployer, assetId: frz, account: dave, frozen: true, note: note() })
    let rs = await k2.tick()
    expect(byId(rs, daveBuy)).toMatchObject({ act: 'fill', state: 'skipped', note: SKIP.ownerFrozen })

    // the token's freeze address freezes the app's own holding: every buy of it would fail
    await algorand.send.assetFreeze({ sender: deployer, assetId: frz, account: orders.appAddress, frozen: true, note: note() })
    const erinBuys = [await placeBuy(erin, frz, algo(2).microAlgo, 1n), await placeBuy(erin, frz, algo(2).microAlgo, 1n)]
    for (let i = 0; i < 3; i++) {
      rs = await k2.tick()
      expect(ids(rs, 'skipped', SKIP.appFrozen).sort()).toEqual([...erinBuys].sort())
      expect(k2.lastTick.failures).toBe(0)
      clock += 60_000
    }
    expect(later.filter((a) => a.kind === 'order_blocked')).toHaveLength(1)
    // after the window, one more, saying how many were held back
    clock += 60 * 60_000
    rs = await k2.tick()
    const blocked = later.filter((a) => a.kind === 'order_blocked')
    expect(blocked).toHaveLength(2)
    expect(blocked[1]).toMatchObject({ heldBack: 5 })
    expect(later.filter((a) => a.kind !== 'order_blocked')).toEqual([])

    // unfrozen: once the blocked holdings are read again (15 min), all three fill
    await algorand.send.assetFreeze({ sender: deployer, assetId: frz, account: orders.appAddress, frozen: false, note: note() })
    await algorand.send.assetFreeze({ sender: deployer, assetId: frz, account: dave, frozen: false, note: note() })
    clock += 16 * 60_000
    rs = await k2.tick()
    expect(ids(rs, 'done').sort()).toEqual([daveBuy, ...erinBuys].sort())
  })

  it('sends that fail have their own small budget, rest for hours, and raise one alert', async () => {
    // four owners whose holdings are read once while they are opted in (their buys fill), who then leave the token
    const owners: Signer[] = []
    const sells: bigint[] = []
    for (let i = 0; i < 4; i++) {
      const who = await funded(algo(10).microAlgo)
      await algorand.send.assetOptIn({ sender: who, assetId: token, note: note() })
      await algorand.send.assetTransfer({ sender: deployer, receiver: who, assetId: token, amount: 1_000_000n, note: note() })
      sells.push(await placeSell(who, token, 1_000_000n, 10n ** 15n, 60 / DAY))
      await placeBuy(who, token, algo(1).microAlgo, 1n)
      owners.push(who)
    }
    clock += 20 * 60_000
    let rs = await k2.tick()
    expect(ids(rs, 'done')).toHaveLength(4)
    for (const who of owners) await algorand.send.assetTransfer({ sender: who, receiver: deployer, assetId: token, amount: 0n, closeAssetTo: deployer, note: note() })
    await jump(120)

    // the cached holdings say "opted in": the expiries are sent and fail, three at most, after the fill
    const buy = await placeBuy(alice, token, algo(2).microAlgo, await fillable(token, algo(2).microAlgo))
    const before = later.length
    rs = await k2.tick()
    expect(byId(rs, buy)?.state).toBe('done')
    expect(k2.lastTick).toMatchObject({ sends: 1, failures: 3 })
    const failed = ids(rs, 'failed')
    expect(failed).toEqual(sells.slice(0, 3))
    for (const id of failed) expect(byId(rs, id)?.note).toMatch(/must opt in.*resting/)
    expect(byId(rs, sells[3]!)).toBeUndefined()
    expect(later.slice(before).map((a) => a.kind)).toEqual(['order_fill_failed'])

    // next tick: those three rest, the fourth fails in turn, and its alert is held back
    rs = await k2.tick()
    for (const id of failed) expect(byId(rs, id)).toBeUndefined()
    expect(byId(rs, sells[3]!)?.state).toBe('failed')
    // an hour later all four still rest, and no new alert came
    clock += 60 * 60_000
    rs = await k2.tick()
    for (const id of sells) expect(byId(rs, id)).toBeUndefined()
    expect(k2.lastTick.failures).toBe(0)
    expect(later.slice(before).map((a) => a.kind)).toEqual(['order_fill_failed'])
  })

  it('alerts once per window on a low reserve and an empty treasury, and holds small fills until the treasury can take their fee', async () => {
    // a second orders app whose treasury was never funded, and a keeper that wants 100 ALGO of reserve
    const emptyTreasury = algorand.account.random()
    const o2 = (
      await algorand.client.getTypedAppFactory(QwoopOrdersFactory, { defaultSender: deployer }).send.create.createApplication({
        args: { tinyman: tinyman.appId, treasury: emptyTreasury.toString() },
        note: `qwoop:orders:1 ${note()}`,
      })
    ).appClient
    await algorand.send.payment({ sender: deployer, receiver: o2.appAddress, amount: algo(20.1), note: note() })
    await o2.send.optIn({ sender: deployer, args: { asset: token }, populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000), note: note() })
    let t = Date.now()
    const got: Alert[] = []
    const k3 = new OrdersKeeper({ algorand, ordersAppId: o2.appId, tinymanAppId: tinyman.appId, signer: keeperAcct, alert: (a) => got.push(a), lowReserve: algo(100).microAlgo, now: () => t })

    // a 5 ALGO buy: its 0.05 ALGO fee cannot open the treasury
    const small = await placeBuy(alice, token, algo(5).microAlgo, await fillable(token, algo(5).microAlgo), 7, o2)
    let rs = await k3.tick()
    expect(byId(rs, small)).toMatchObject({ state: 'skipped', note: SKIP.treasuryEmpty })
    expect(got.map((a) => a.kind).sort()).toEqual(['orders_reserve_low', 'orders_treasury_low'])
    expect(got.find((a) => a.kind === 'orders_treasury_low')).toMatchObject({ balance: 0n, treasury: emptyTreasury.toString() })

    // the health read comes back every 5 minutes, the alerts only after the hour
    t += 6 * 60_000
    await k3.tick()
    t += 20 * 60_000
    await k3.tick()
    expect(got).toHaveLength(2)
    t += 40 * 60_000
    await k3.tick()
    expect(got).toHaveLength(4)
    expect(got.slice(2).map((a) => a.heldBack)).toEqual([2, 2])

    // someone sends the treasury 0.1 ALGO: the small fill goes through at the next read
    await algorand.send.payment({ sender: dispenser, receiver: emptyTreasury, amount: algo(0.1), note: note() })
    t += 11_000
    rs = await k3.tick()
    expect(byId(rs, small)?.state).toBe('done')
    expect(await balance(emptyTreasury)).toBe(algo(0.1).microAlgo + feeOf(algo(5).microAlgo))
  })
})
