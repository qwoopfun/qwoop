import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import ordersSpec from '../../../contracts/smart_contracts/artifacts/qwoop_orders/QwoopOrders.arc56.json' with { type: 'json' }
import { GroupRefused } from '../lib/guard'
import { tinymanOut } from '../lib/market'
import {
  MIN_LIMIT_PRICE,
  OPT_IN_COST,
  PLACE_COST,
  buyMinOut,
  fillQuote,
  fillsAround,
  guardMinOutFloor,
  humanOrders,
  orderPrice,
  parsePrice,
  plainPrice,
  poolPrice,
  priceTooLong,
  protectMinOut,
  sellMinOut,
} from '../lib/orders'
import { ORDERS_SELECTOR, type OrdersIntent, type OrdersMarket, checkOrdersGroup, ordersIntent } from '../lib/ordersGuard'

/**
 * The browser's check of QwoopOrders groups: the shapes the API builds (apps/api/src/orders.ts) go
 * through, and every way a compromised API could bend them is refused before the wallet opens. The
 * same shapes, built by the real API on LocalNet, go through this guard in
 * apps/api/test/orders.localnet.test.ts.
 */
const GH = new Uint8Array(32).fill(7)
const GH_B64 = btoa(String.fromCharCode(...GH))
const params = (fee = 0n): algosdk.SuggestedParams => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 21n, genesisHash: GH, genesisID: 'test' })
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const ORDERS = 5151n
const OTHER_APP = 5252n
const appAddr = algosdk.getApplicationAddress(ORDERS).toString()
const ASSET = 88n
const EXPIRES = 1_900_000_000n
const COST = 48_100n
/** The contract's opt-in to a new token, paid by the first order on it (qwoop-orders/2). */
const OPT = 100_000n
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)

const pay = (receiver: string, amount: bigint, extra: Partial<{ sender: string; closeRemainderTo: string; rekeyTo: string; fee: bigint }> = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: extra.sender ?? me, receiver, amount, suggestedParams: params(extra.fee), ...(extra.closeRemainderTo ? { closeRemainderTo: extra.closeRemainderTo } : {}), ...(extra.rekeyTo ? { rekeyTo: extra.rekeyTo } : {}) })
const axfer = (receiver: string, amount: bigint, extra: Partial<{ assetIndex: bigint; closeRemainderTo: string; assetSender: string }> = {}) =>
  algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver, amount, assetIndex: extra.assetIndex ?? ASSET, suggestedParams: params(), ...(extra.closeRemainderTo ? { closeRemainderTo: extra.closeRemainderTo } : {}), ...(extra.assetSender ? { assetSender: extra.assetSender } : {}) })
const call = (appArgs: Uint8Array[], extra: Partial<{ appIndex: bigint; onComplete: algosdk.OnApplicationComplete }> = {}) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: extra.appIndex ?? ORDERS, onComplete: extra.onComplete ?? algosdk.OnApplicationComplete.NoOpOC, appArgs, suggestedParams: params(), foreignAssets: [ASSET] })
const carrier = () => pay(sponsor, 0n, { sender: sponsor, fee: 5_000n })

const ownerOptIn = (asset = ASSET) => axfer(me, 0n, { assetIndex: asset })
const appOptIn = (asset = ASSET) => call([ORDERS_SELECTOR.optIn, u64(asset)])
/** The user's payment that the contract's optIn takes as its argument, right before it. */
const optPay = (amount = OPT) => pay(appAddr, amount)
const buyPay = (amount = 5_000_000n + COST) => pay(appAddr, amount)
const buyCall = (o: Partial<{ asset: bigint; minOut: bigint; expiresAt: bigint }> = {}) => call([ORDERS_SELECTOR.placeBuy, u64(o.asset ?? ASSET), u64(o.minOut ?? 1_000_000n), u64(o.expiresAt ?? EXPIRES)])
const sellAxfer = (amount = 7_000_000n, assetIndex = ASSET) => axfer(appAddr, amount, { assetIndex })
const sellPay = (amount = COST) => pay(appAddr, amount)
const sellCall = (o: Partial<{ minOut: bigint; expiresAt: bigint }> = {}) => call([ORDERS_SELECTOR.placeSell, u64(o.minOut ?? 2_000_000n), u64(o.expiresAt ?? EXPIRES)])
const cancelCall = (id = 9n) => call([ORDERS_SELECTOR.cancel, u64(id)])

const buy: OrdersIntent = { kind: 'placeBuy', asset: ASSET, algoIn: 5_000_000n, minOut: 1_000_000n, expiresAt: EXPIRES, decimals: 6 }
const sell: OrdersIntent = { kind: 'placeSell', asset: ASSET, tokensIn: 7_000_000n, minOut: 2_000_000n, expiresAt: EXPIRES, decimals: 6 }
const cancel: OrdersIntent = { kind: 'cancelOrder', orderId: 9n, asset: ASSET }

/**
 * The token as the chain has it (6 decimals). The buy's pool: 1,000 ALGO and 200 tokens (5 ALGO per
 * token), so 5 ALGO buy about 0.98 token, under the buy's 1-token minimum: a resting limit. The sell's
 * pool: 1,000 ALGO and 5,000 tokens (0.2 ALGO per token), so 7 tokens bring about 1.38 ALGO, under the
 * sell's 2 ALGO minimum: a resting limit too.
 */
const BUY_POOL = { reserveAlgo: 1_000_000_000n, reserveAsset: 200_000_000n, feeBps: 30n }
const SELL_POOL = { reserveAlgo: 1_000_000_000n, reserveAsset: 5_000_000_000n, feeBps: 30n }
const buyMarket: OrdersMarket = { decimals: 6, pool: BUY_POOL }
const sellMarket: OrdersMarket = { decimals: 6, pool: SELL_POOL }

/** Groups the transactions (a sponsor carrier last unless told not to) and runs the guard; null when it lets them through. */
function run(txns: algosdk.Transaction[], intent: OrdersIntent, sign?: number[], o: { carrier?: boolean; orders?: bigint | null; group?: boolean; market?: OrdersMarket | null | 'none'; round?: bigint } = {}) {
  const all = o.carrier === false ? txns : [...txns, carrier()]
  if (o.group !== false) algosdk.assignGroupID(all)
  const signIndexes = sign ?? txns.map((_, i) => i)
  const market = o.market === 'none' ? undefined : o.market !== undefined ? o.market : intent.kind === 'placeSell' ? sellMarket : buyMarket
  try {
    checkOrdersGroup(all.map((t) => algosdk.encodeUnsignedTransaction(t)), signIndexes, me, intent, { orders: o.orders === undefined ? ORDERS : o.orders, genesisHash: GH_B64, ...(market !== undefined ? { market } : {}), ...(o.round !== undefined ? { round: o.round } : {}) })
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

describe('the orders selectors', () => {
  it('are the ARC-56 spec methods, with the same arguments', () => {
    const spec = Object.fromEntries((ordersSpec.methods as { name: string; args: { type: string }[]; returns: { type: string } }[]).map((m) => [m.name, `${m.name}(${m.args.map((a) => a.type).join(',')})${m.returns.type}`]))
    for (const [name, selector] of Object.entries(ORDERS_SELECTOR)) {
      expect(algosdk.ABIMethod.fromSignature(spec[name]!).getSelector()).toEqual(selector)
    }
  })
})

describe('a limit buy', () => {
  it('lets the API shapes through: with the owner opt-in and the contract opt-in, with either, with none, sponsored or not', () => {
    expect(run([ownerOptIn(), optPay(), appOptIn(), buyPay(), buyCall()], buy)).toBeNull()
    expect(run([optPay(), appOptIn(), buyPay(), buyCall()], buy)).toBeNull()
    expect(run([ownerOptIn(), buyPay(), buyCall()], buy)).toBeNull()
    expect(run([buyPay(), buyCall()], buy)).toBeNull()
    expect(run([buyPay(), buyCall()], buy, undefined, { carrier: false })).toBeNull()
  })

  it('refuses a lower price (a smaller minimum out), another token or expiry than the form asked', () => {
    expect(run([buyPay(), buyCall({ minOut: 999_999n })], buy)).toMatch(/different price/)
    expect(run([buyPay(), buyCall({ minOut: 1n })], buy)).toMatch(/different price/)
    expect(run([buyPay(), buyCall({ asset: 89n })], buy)).toMatch(/different token/)
    expect(run([buyPay(), buyCall({ expiresAt: EXPIRES + 86_400n })], buy)).toMatch(/different expiry/)
    expect(run([optPay(), appOptIn(89n), buyPay(), buyCall()], buy)).toMatch(/opts the orders contract in to a different token/)
  })

  it('refuses another amount, and asks for exactly the ALGO typed plus placeCost', () => {
    expect(COST).toBe(PLACE_COST)
    expect(run([buyPay(4_000_000n + COST), buyCall()], buy)).toMatch(/would take/)
    // a compromised API could otherwise spend up to 0.1 ALGO more on the same minimum (a worse price)
    expect(run([buyPay(5_000_000n + COST + 1n), buyCall()], buy)).toMatch(/would take/)
    expect(run([buyPay(5_000_000n + 100_000n), buyCall()], buy)).toMatch(/would take/)
    expect(run([buyPay(5_000_000n + COST - 1n), buyCall()], buy)).toMatch(/would take/)
    expect(run([buyPay(), buyCall(), pay(appAddr, 1_000_000n)], buy)).toMatch(/pays more than one order/)
  })

  it('refuses ALGO or tokens going anywhere but the contract, and tokens leaving the wallet', () => {
    expect(run([pay(thief, 5_000_000n + COST), buyCall()], buy)).toMatch(/not the Qwoop orders contract/)
    expect(run([buyPay(), buyCall(), axfer(appAddr, 1n)], buy)).toMatch(/does not send tokens/)
    expect(run([axfer(thief, 1n), buyPay(), buyCall()], buy)).toMatch(/not the Qwoop orders contract/)
    expect(run([ownerOptIn(89n), buyPay(), buyCall()], buy)).toMatch(/different token than the order/)
  })

  it('refuses close-outs, rekeys, clawbacks, other apps, more calls', () => {
    expect(run([pay(appAddr, 5_000_000n + COST, { closeRemainderTo: thief }), buyCall()], buy)).toMatch(/empty your account/)
    expect(run([pay(appAddr, 5_000_000n + COST, { rekeyTo: thief }), buyCall()], buy)).toMatch(/hand control/)
    expect(run([axfer(me, 0n, { closeRemainderTo: thief }), buyPay(), buyCall()], buy)).toMatch(/close out your tokens/)
    expect(run([axfer(appAddr, 1n, { assetSender: thief }), buyPay(), buyCall()], buy)).toMatch(/clawback/)
    expect(run([buyPay(), call([ORDERS_SELECTOR.placeBuy, u64(ASSET), u64(1_000_000n), u64(EXPIRES)], { appIndex: OTHER_APP })], buy)).toMatch(/not to the Qwoop orders contract/)
    expect(run([buyPay(), call([ORDERS_SELECTOR.placeBuy, u64(ASSET), u64(1_000_000n), u64(EXPIRES)], { onComplete: algosdk.OnApplicationComplete.OptInOC })], buy)).toMatch(/more than a plain call/)
    expect(run([buyPay(), buyCall(), cancelCall()], buy)).toMatch(/exactly one limit buy/)
    expect(run([optPay(), appOptIn(), optPay(), appOptIn(), buyPay(), buyCall()], buy)).toMatch(/more than once/)
  })

  it('refuses a group that is not bound together, a stranger in it, or a build without the app id', () => {
    expect(run([buyPay(), buyCall()], buy, undefined, { group: false })).toMatch(/not bound together/)
    expect(run([buyPay(), buyCall(), pay(thief, 1n, { sender: thief })], buy, [0, 1])).toMatch(/not the fee sponsor/)
    expect(run([buyPay(), buyCall()], buy, undefined, { orders: null })).toMatch(/without the orders app id/)
  })
})

describe("the contract's opt-in, paid by the first order on a token (qwoop-orders/2)", () => {
  it('is exactly 0.1 ALGO, the constant the site shows', () => {
    expect(OPT).toBe(OPT_IN_COST)
  })

  it('refuses an optIn without its payment right before it, or with the payment elsewhere in the group', () => {
    expect(run([appOptIn(), buyPay(), buyCall()], buy)).toMatch(/opt-in to this token is missing/)
    expect(run([appOptIn(), optPay(), buyPay(), buyCall()], buy)).toMatch(/opt-in to this token is missing/)
    expect(run([optPay(), ownerOptIn(), appOptIn(), buyPay(), buyCall()], buy)).toMatch(/opt-in to this token is missing/)
    expect(run([appOptIn(), sellAxfer(), sellPay(), sellCall()], sell)).toMatch(/opt-in to this token is missing/)
  })

  it('refuses any other amount for it: more, less, nothing, or the order payment standing in', () => {
    expect(run([optPay(OPT + 1n), appOptIn(), buyPay(), buyCall()], buy)).toMatch(/not the 0.1 ALGO it takes/)
    expect(run([optPay(OPT - 1n), appOptIn(), buyPay(), buyCall()], buy)).toMatch(/not the 0.1 ALGO it takes/)
    expect(run([optPay(0n), appOptIn(), buyPay(), buyCall()], buy)).toMatch(/not the 0.1 ALGO it takes/)
    expect(run([optPay(1_000_000n), appOptIn(), sellAxfer(), sellPay(), sellCall()], sell)).toMatch(/not the 0.1 ALGO it takes/)
    // the order's own payment cannot double as the opt-in's: the placeBuy then has no payment before it
    expect(run([buyPay(), appOptIn(), buyCall()], buy)).toMatch(/not the 0.1 ALGO it takes|missing or goes elsewhere/)
  })

  it('refuses the payment going anywhere but the contract, or one the user does not sign', () => {
    expect(run([pay(thief, OPT), appOptIn(), buyPay(), buyCall()], buy)).toMatch(/not the Qwoop orders contract/)
    // a payment by someone else in the group is not the user's: the opt-in has no payment of its own
    expect(run([pay(appAddr, OPT, { sender: sponsor }), appOptIn(), buyPay(), buyCall()], buy, [1, 2, 3])).toMatch(/not the fee sponsor|opt-in to this token is missing/)
  })

  it('takes 0.1 ALGO only tied to an optIn of the order token, never on its own or in a cancel', () => {
    expect(run([optPay(), buyPay(), buyCall()], buy)).toMatch(/pays more than one order takes/)
    expect(run([optPay(), appOptIn(), buyPay(), buyCall(), optPay()], buy)).toMatch(/pays more than one order takes/)
    expect(run([optPay(), sellAxfer(), sellPay(), sellCall()], sell)).toMatch(/moves more than one order takes/)
    expect(run([optPay(), appOptIn(), cancelCall()], cancel)).toMatch(/not the cancel you asked for/)
    expect(run([optPay(), cancelCall()], cancel)).toMatch(/should not pay/)
  })
})

describe('a limit sell', () => {
  it('lets the API shapes through, with or without the contract opt-in', () => {
    expect(run([optPay(), appOptIn(), sellAxfer(), sellPay(), sellCall()], sell)).toBeNull()
    expect(run([sellAxfer(), sellPay(), sellCall()], sell)).toBeNull()
  })

  it('refuses a lower price, another amount, token or expiry', () => {
    expect(run([sellAxfer(), sellPay(), sellCall({ minOut: 1_999_999n })], sell)).toMatch(/different price/)
    expect(run([sellAxfer(8_000_000n), sellPay(), sellCall()], sell)).toMatch(/different amount/)
    expect(run([sellAxfer(7_000_000n, 89n), sellPay(), sellCall()], sell)).toMatch(/different token than the order/)
    expect(run([sellAxfer(), sellPay(), sellCall({ expiresAt: EXPIRES - 1n })], sell)).toMatch(/different expiry/)
  })

  it('asks for exactly placeCost and refuses anything more', () => {
    expect(run([sellAxfer(), sellPay(COST + 1n), sellCall()], sell)).toMatch(/not the 0.0481 ALGO/)
    expect(run([sellAxfer(), sellPay(COST - 1n), sellCall()], sell)).toMatch(/not the 0.0481 ALGO/)
    expect(run([sellAxfer(), sellPay(), sellCall(), pay(appAddr, 1n)], sell)).toMatch(/moves more than one order/)
    expect(run([ownerOptIn(), sellAxfer(), sellPay(), sellCall()], sell)).toMatch(/moves more than one order/)
    expect(run([axfer(thief, 7_000_000n), sellPay(), sellCall()], sell)).toMatch(/not the Qwoop orders contract/)
  })
})

describe('a placed order against the chain', () => {
  // what the pool would give each default order now, worked out as QwoopOrders.fill() does
  const buyQuote = fillQuote('buy', buy.kind === 'placeBuy' ? buy.algoIn : 0n, BUY_POOL)
  const sellQuote = fillQuote('sell', sell.kind === 'placeSell' ? sell.tokensIn : 0n, SELL_POOL)
  const buyWith = (minOut: bigint): OrdersIntent => ({ ...buy, minOut }) as OrdersIntent
  const sellWith = (minOut: bigint): OrdersIntent => ({ ...sell, minOut }) as OrdersIntent

  it('refuses decimals that disagree with the chain (an API that lied about them)', () => {
    expect(run([buyPay(), buyCall()], buy, undefined, { market: { ...buyMarket, decimals: 0 } })).toMatch(/worked out with 6 decimals, but the token has 0 on chain/)
    expect(run([sellAxfer(), sellPay(), sellCall()], sell, undefined, { market: { ...sellMarket, decimals: 12 } })).toMatch(/but the token has 12 on chain/)
  })

  it('refuses a minimum out under 99% of the pool quote (less the 0.5% allowance), buy and sell', () => {
    expect(buyQuote).toBeGreaterThan(0n)
    expect(buyQuote).toBeLessThan(1_000_000n) // the default buy rests under the market
    const lowBuy = guardMinOutFloor(buyQuote) - 1n
    expect(run([buyPay(), buyCall({ minOut: lowBuy })], buyWith(lowBuy))).toMatch(/fill right away/)
    expect(run([buyPay(), buyCall({ minOut: 1n })], buyWith(1n))).toMatch(/fill right away/)
    const lowSell = guardMinOutFloor(sellQuote) - 1n
    expect(run([sellAxfer(), sellPay(), sellCall({ minOut: lowSell })], sellWith(lowSell))).toMatch(/fill right away/)
    // at the floor itself it goes
    const atFloor = guardMinOutFloor(buyQuote)
    expect(run([buyPay(), buyCall({ minOut: atFloor })], buyWith(atFloor))).toBeNull()
  })

  it('lets an immediate order through once the form clamped it to 99% of the quote, even after the pool moved a little', () => {
    // 5 ALGO at "at most 10 ALGO per token", twice the pool's ~5: the typed minimum is 0.5 token
    const typed = buyMinOut(5_000_000n, parsePrice('10')!, 6)
    expect(typed).toBe(500_000n)
    expect(run([buyPay(), buyCall({ minOut: typed })], buyWith(typed))).toMatch(/fill right away/)
    const { minOut, clamped } = protectMinOut(typed, buyQuote)
    expect(clamped).toBe(true)
    expect(minOut).toBe((buyQuote * 9_900n) / 10_000n)
    expect(run([buyPay(), buyCall({ minOut })], buyWith(minOut))).toBeNull()
    // the guard reads the pool again: a 0.3% better price since the form read it still goes, a 1% one does not
    const moved = (bps: bigint): OrdersMarket => ({ decimals: 6, pool: { ...BUY_POOL, reserveAsset: (BUY_POOL.reserveAsset * (10_000n + bps)) / 10_000n } })
    expect(run([buyPay(), buyCall({ minOut })], buyWith(minOut), undefined, { market: moved(30n) })).toBeNull()
    expect(run([buyPay(), buyCall({ minOut })], buyWith(minOut), undefined, { market: moved(100n) })).toMatch(/fill right away/)
  })

  it('refuses when the chain could not be read or the token has no pool; LocalNet (null) skips the check', () => {
    expect(run([buyPay(), buyCall()], buy, undefined, { market: 'none' })).toMatch(/could not be read from the chain/)
    expect(run([buyPay(), buyCall()], buy, undefined, { market: { decimals: 6, pool: null } })).toMatch(/no Tinyman v2 pool/)
    expect(run([buyPay(), buyCall({ minOut: 1n })], buyWith(1n), undefined, { market: null })).toBeNull()
    // a cancel needs no market
    expect(run([cancelCall()], cancel, undefined, { market: 'none' })).toBeNull()
  })
})

describe('the pool quote and the 99% floor', () => {
  it('quotes a fill as the contract does: the 1% fee off the ALGO in on a buy, off the ALGO out on a sell, floored', () => {
    expect(fillQuote('buy', 1_000_000n, BUY_POOL)).toBe(tinymanOut(990_000n, BUY_POOL.reserveAlgo, BUY_POOL.reserveAsset, 30n))
    expect(fillQuote('buy', 1_000_099n, BUY_POOL)).toBe(tinymanOut(1_000_099n - 10_000n, BUY_POOL.reserveAlgo, BUY_POOL.reserveAsset, 30n))
    const gross = tinymanOut(7_000_000n, SELL_POOL.reserveAsset, SELL_POOL.reserveAlgo, 30n)
    expect(fillQuote('sell', 7_000_000n, SELL_POOL)).toBe(gross - gross / 100n)
    expect(fillQuote('buy', 1_000_000n, { reserveAlgo: 0n, reserveAsset: 0n, feeBps: 30n })).toBe(0n)
    expect(poolPrice(BUY_POOL, 6)).toBeCloseTo(5, 12)
    expect(poolPrice({ reserveAlgo: 0n, reserveAsset: 1n, feeBps: 30n }, 6)).toBeNull()
  })

  it('leaves a resting limit alone and raises one through the market to 99% of the quote', () => {
    expect(protectMinOut(1_000_000n, 900_000n)).toEqual({ minOut: 1_000_000n, clamped: false })
    expect(protectMinOut(895_000n, 900_000n)).toEqual({ minOut: 895_000n, clamped: false }) // within 1%: its own minimum already protects it
    expect(protectMinOut(500_000n, 900_000n)).toEqual({ minOut: 891_000n, clamped: true })
    expect(protectMinOut(1n, 0n)).toEqual({ minOut: 1n, clamped: false }) // an empty pool sets no floor
    expect(guardMinOutFloor(1_000_000n)).toBe(985_000n)
  })
})

describe('the validity window', () => {
  // the API builds every orders group valid for 20 rounds from now (routes/tx.ts VALIDITY_ROUNDS)
  const at = (firstValid: bigint, lastValid: bigint) => (ts: algosdk.Transaction[]) => ts.map((t) => Object.assign(t, { firstValid, lastValid }))
  it('lets a group valid only for the next 20 rounds through', () => {
    expect(run(at(1n, 21n)([cancelCall()]), cancel, undefined, { round: 3n })).toBeNull()
  })
  it('refuses a group that stays valid too long, starts later, has expired or carries a lease', () => {
    expect(run(at(1n, 1001n)([cancelCall()]), cancel)).toMatch(/longer than a trade needs/)
    expect(run(at(500n, 520n)([cancelCall()]), cancel, undefined, { round: 3n })).toMatch(/only becomes valid later/)
    expect(run(at(1n, 21n)([cancelCall()]), cancel, undefined, { round: 30n })).toMatch(/already expired/)
    const leased = cancelCall()
    Object.assign(leased, { lease: new Uint8Array(32).fill(1) })
    expect(run([leased], cancel)).toMatch(/lease/)
  })
})

describe('a cancel', () => {
  it('lets the API shapes through: the call, or the opt-in back to the token and the call', () => {
    expect(run([cancelCall()], cancel)).toBeNull()
    expect(run([ownerOptIn(), cancelCall()], cancel)).toBeNull()
  })

  it('refuses another order, a payment, or tokens leaving the wallet', () => {
    expect(run([cancelCall(10n)], cancel)).toMatch(/another order/)
    expect(run([pay(appAddr, 1n), cancelCall()], cancel)).toMatch(/should not pay/)
    expect(run([axfer(appAddr, 1n), cancelCall()], cancel)).toMatch(/does not send tokens/)
    expect(run([call([ORDERS_SELECTOR.optIn, u64(ASSET)])], cancel)).toMatch(/not the cancel you asked for/)
  })
})

describe('the intent', () => {
  it('reads the form body, never anything else', () => {
    expect(ordersIntent('placeOrder', { assetId: '88', side: 'buy', amountIn: '5000000', minOut: '1000000', expiresAt: String(EXPIRES), decimals: 6 })).toEqual(buy)
    expect(ordersIntent('placeOrder', { assetId: '88', side: 'sell', amountIn: '7000000', minOut: '2000000', expiresAt: String(EXPIRES), decimals: 6 })).toEqual(sell)
    // the decimals the form worked with must be there to be checked against the chain
    expect(() => ordersIntent('placeOrder', { assetId: '88', side: 'buy', amountIn: '5000000', minOut: '1000000', expiresAt: String(EXPIRES) })).toThrow(/decimals/)
    expect(() => ordersIntent('placeOrder', { assetId: '88', side: 'buy', amountIn: '5000000', minOut: '1000000', expiresAt: String(EXPIRES), decimals: 20 })).toThrow(/decimals/)
    expect(() => ordersIntent('placeOrder', { assetId: '88', side: 'buy', amountIn: '5000000', minOut: '1000000', expiresAt: String(EXPIRES), decimals: '6' })).toThrow(/decimals/)
    expect(ordersIntent('cancelOrder', { orderId: '9', assetId: '88' })).toEqual(cancel)
    expect(() => ordersIntent('placeOrder', { assetId: '88', side: 'both', amountIn: '1', minOut: '1', expiresAt: '1' })).toThrow(GroupRefused)
    expect(() => ordersIntent('placeOrder', { assetId: '88', side: 'buy', amountIn: '-1', minOut: '1', expiresAt: '1' })).toThrow(GroupRefused)
    expect(() => ordersIntent('fill', {})).toThrow(GroupRefused)
  })
})

describe('the price math', () => {
  it('reads a price as an exact fraction', () => {
    expect(parsePrice('0.00012')).toEqual({ num: 12n, den: 100_000n })
    expect(parsePrice('3')).toEqual({ num: 3n, den: 1n })
    expect(parsePrice('.5')).toEqual({ num: 5n, den: 10n })
    expect(parsePrice('0')).toBeNull()
    expect(parsePrice('1e-5')).toBeNull()
    expect(parsePrice('')).toBeNull()
  })

  it('refuses a price with more than 18 decimals instead of cutting it', () => {
    // cut to 18 decimals, 0.0000000000000000059 would have become 0.000000000000000005, 15% lower
    expect(parsePrice('0.0000000000000000059')).toBeNull()
    expect(priceTooLong('0.0000000000000000059')).toBe(true)
    expect(parsePrice('0.000000000000000005')).toEqual({ num: 5n, den: 10n ** 18n })
    expect(priceTooLong('0.000000000000000005')).toBe(false)
    expect(priceTooLong('12')).toBe(false)
  })

  it('fills the price field with exactly the price it uses, and nothing under the smallest price', () => {
    for (const v of [MIN_LIMIT_PRICE, 1.23456789e-12, 3.3e-9, 0.000123456789, 0.5, 7, 12_345.678]) {
      const s = plainPrice(v)
      expect(s).not.toBe('')
      expect(priceTooLong(s)).toBe(false)
      const p = parsePrice(s)!
      // 6 significant digits of the value, and the string is read back to the digit
      expect(Math.abs(Number(p.num) / Number(p.den) - v) / v).toBeLessThan(1e-5)
      expect(s).toBe(Number(s).toFixed(s.includes('.') ? s.split('.')[1]!.length : 0))
    }
    expect(plainPrice(5e-18)).toBe('')
    expect(plainPrice(MIN_LIMIT_PRICE / 2)).toBe('')
    expect(plainPrice(0)).toBe('')
  })

  it('never fills a buy above, nor a sell below, the price typed', () => {
    // 10 ALGO at 0.0001 ALGO per token (6 decimals): at least 100,000 tokens
    const p = parsePrice('0.0001')!
    expect(buyMinOut(10_000_000n, p, 6)).toBe(100_000_000_000n)
    // 100,000 tokens at 0.0001: at least 10 ALGO after the fee
    expect(sellMinOut(100_000_000_000n, p, 6)).toBe(10_000_000n)
    // rounding goes the user's way: a buy's tokens up, a sell's ALGO up
    const odd = parsePrice('0.0003')!
    const out = buyMinOut(1_000_000n, odd, 6)
    expect((out * odd.num * 1_000_000n) / (odd.den * 10n ** 6n)).toBeGreaterThanOrEqual(1_000_000n - 1n)
    expect(1_000_000n * odd.den * 10n ** 6n).toBeLessThanOrEqual(out * odd.num * 1_000_000n)
    const algoOut = sellMinOut(3_333_333n, odd, 6)
    expect(algoOut * 10n ** 6n * odd.den).toBeGreaterThanOrEqual(3_333_333n * odd.num * 1_000_000n)
    expect(orderPrice({ side: 'buy', amountIn: '10000000', minOut: '100000000000' }, 6)).toBeCloseTo(0.0001, 12)
    expect(orderPrice({ side: 'sell', amountIn: '100000000000', minOut: '10000000' }, 6)).toBeCloseTo(0.0001, 12)
  })

  it('places the fill point under a buy and above a sell, by the two fees', () => {
    expect(fillsAround('buy', 1)).toBeCloseTo(0.99 * 0.997, 9)
    expect(fillsAround('sell', 1)).toBeCloseTo(1 / (0.99 * 0.997), 9)
    // the pool's own fee from the chain, when the panel has it: 0.36% on most pools
    expect(fillsAround('buy', 1, 36n)).toBeCloseTo(0.99 * 0.9964, 9)
    expect(fillsAround('sell', 1, 36n)).toBeCloseTo(1 / (0.99 * 0.9964), 9)
  })

  it('says the contract refusals plainly', () => {
    expect(humanOrders('logic eval error: assert failed: only the owner')).toMatch(/Only the wallet/)
    expect(humanOrders('orders_disabled')).toMatch(/not switched on/)
    expect(humanOrders('something new')).toBe('something new')
  })
})
