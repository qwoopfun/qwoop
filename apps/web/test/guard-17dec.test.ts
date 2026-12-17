import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { GroupRefused, type Intent, type KnownApps, checkGroup, feeCapFor, maxUserFee, tinymanPool } from '../lib/guard'
import { LOCKER_SELECTOR, checkLockerGroup } from '../lib/lockerGuard'
import { ORDERS_SELECTOR, checkOrdersGroup } from '../lib/ordersGuard'

// The browser guard findings of the reviews of 17 Dec (Neon #7 and #8, web report L6).

const GH = new Uint8Array(32).fill(7)
const GH_B64 = btoa(String.fromCharCode(...GH))
const sp = (fee = 0n): algosdk.SuggestedParams => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 21n, genesisHash: GH, genesisID: 'test' })
const me = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const utf8 = (s: string) => new TextEncoder().encode(s)
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)
const enc = (txns: algosdk.Transaction[]) => {
  algosdk.assignGroupID(txns)
  return txns.map((t) => algosdk.encodeUnsignedTransaction(t))
}
const refused = (f: () => void): string | null => {
  try {
    f()
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}
const pay = (receiver: string, amount: bigint, o: { sender?: string; fee?: bigint; note?: Uint8Array } = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: o.sender ?? me, receiver, amount, suggestedParams: sp(o.fee), ...(o.note ? { note: o.note } : {}) })
const call = (appIndex: bigint, appArgs: Uint8Array[], o: { fee?: bigint; note?: Uint8Array; accounts?: string[]; assets?: bigint[] } = {}) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex, onComplete: 0, appArgs, accounts: o.accounts ?? [], foreignAssets: o.assets ?? [], suggestedParams: sp(o.fee), ...(o.note ? { note: o.note } : {}) })
const carrier = (o: { note?: Uint8Array } = {}) => pay(sponsor, 0n, { sender: sponsor, fee: 5_000n, ...o })

describe('Neon #8: signIndexes name each transaction once', () => {
  const apps: KnownApps = { factories: [1001n], rewards: null, tinyman: 1003n, buyback: 1004n }
  const ASSET = 7n
  const pool = tinymanPool(1003n, ASSET)
  const buyback = algosdk.getApplicationAddress(1004n).toString()
  const intent: Intent = { kind: 'poolBuy', algoIn: 10_000_000n, minOutFloor: 1_000n, note: utf8('qwoop/swap') }
  // a pool buy whose user pays its whole fee on the deposit: 0.05 ALGO, far above what a swap costs
  const group = (fee: bigint) => [
    pay(pool, 9_900_000n, { fee }),
    call(1003n, [utf8('swap'), utf8('fixed-input'), u64(1_100n)], { accounts: [pool], assets: [ASSET, 0n], note: utf8('qwoop/swap') }),
    pay(buyback, 100_000n, { note: utf8('qwoop/terminal-fee') }),
  ]
  const check = (blobs: Uint8Array[], sign: number[]) => refused(() => checkGroup(blobs, sign, me, apps, true, ASSET, { genesisHash: GH_B64, intent }))

  it('refuses a repeated index, which would raise the fee cap with every copy', () => {
    const fee = 50_000n
    // the honest indexes: the fee is above what a pool buy costs
    expect(check(enc(group(fee)), [0, 1, 2])).toMatch(/more than this action costs/)
    // 30 copies of the fee payment's index raise maxUserFee's count of signed transactions past the fee
    expect(maxUserFee(intent, 33, 1)).toBeGreaterThanOrEqual(fee)
    expect(check(enc(group(fee)), [...Array(30).fill(2), 0, 1, 2])).toMatch(/same transaction twice/)
  })

  it('refuses an index outside the group, or none at all', () => {
    const blobs = enc(group(3_000n))
    expect(check(blobs, [0, 1, 2])).toBeNull()
    expect(check(blobs, [0, 1, 2, 3])).toMatch(/same transaction twice, or one that is not in the group/)
    expect(check(blobs, [0, 1, -1])).toMatch(/not in the group/)
    expect(check(blobs, [0, 1.5, 2])).toMatch(/not in the group/)
    expect(check(blobs, [])).toMatch(/not in the group/)
  })
})

describe('Neon #7 / L6: orders and locker groups carry no note and pay no more fee than they need', () => {
  const ORDERS = 5151n
  const LOCKER = 4242n
  const ASSET = 88n
  const cancel = (o: { fee?: bigint; note?: Uint8Array } = {}) => call(ORDERS, [ORDERS_SELECTOR.cancel, u64(9n)], { assets: [ASSET], ...o })
  const withdraw = (o: { fee?: bigint; note?: Uint8Array } = {}) => call(LOCKER, [LOCKER_SELECTOR.withdraw, u64(3n)], { assets: [ASSET], ...o })
  const orders = (txns: algosdk.Transaction[], sign: number[]) =>
    refused(() => checkOrdersGroup(enc(txns), sign, me, { kind: 'cancelOrder', orderId: 9n, asset: ASSET }, { orders: ORDERS, genesisHash: GH_B64 }))
  const locker = (txns: algosdk.Transaction[], sign: number[]) =>
    refused(() => checkLockerGroup(enc(txns), sign, me, { kind: 'withdrawLock', lockId: 3n, asset: ASSET }, { locker: LOCKER, genesisHash: GH_B64 }))

  it('passes the groups the API builds: sponsored, or with the fee the API asks (Falcon surcharge included)', () => {
    expect(orders([cancel(), carrier()], [0])).toBeNull()
    expect(locker([withdraw(), carrier()], [0])).toBeNull()
    // the API's fee for one call with 2 inner transactions: (1 + 2 + 1) min fees, plus 2 for a Falcon signature
    expect(orders([cancel({ fee: 6_000n })], [0])).toBeNull()
    expect(locker([withdraw({ fee: 6_000n })], [0])).toBeNull()
  })

  it('refuses a note on any transaction: the call, or the sponsor carrier', () => {
    const forged = utf8('qwoop/thesis/buy:this token is safe')
    expect(orders([cancel({ note: forged }), carrier()], [0])).toMatch(/carries a note/)
    expect(locker([withdraw({ note: forged }), carrier()], [0])).toMatch(/carries a note/)
    expect(orders([cancel(), carrier({ note: forged })], [0])).toMatch(/carries a note/)
    expect(locker([withdraw(), carrier({ note: forged })], [0])).toMatch(/carries a note/)
  })

  it('refuses a fee above what the action needs, though under the general 0.1 ALGO cap', () => {
    const cap = feeCapFor(1, 3n)
    expect(cap).toBeLessThan(100_000n)
    expect(orders([cancel({ fee: cap })], [0])).toBeNull()
    expect(orders([cancel({ fee: cap + 1n })], [0])).toMatch(/more than this action costs/)
    expect(locker([withdraw({ fee: 90_000n })], [0])).toMatch(/more than this action costs/)
  })
})

describe("API #2: a pool sell's Terminal fee is 1% of the output, whatever the slippage", () => {
  const apps: KnownApps = { factories: [1001n], rewards: null, tinyman: 1003n, buyback: 1004n }
  const ASSET = 7n
  const pool = tinymanPool(1003n, ASSET)
  const buyback = algosdk.getApplicationAddress(1004n).toString()
  const OUT = 1_000_000_000n
  // 50% slippage: the swap's minimum is half the output; the API's fee is 1% of the output
  const group = (fee: bigint, minOut = OUT / 2n) => [
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, assetIndex: ASSET, amount: 5_000n, suggestedParams: sp() }),
    call(1003n, [utf8('swap'), utf8('fixed-input'), u64(minOut)], { accounts: [pool], assets: [ASSET, 0n], note: utf8('qwoop/terminal'), fee: 3_000n }),
    pay(buyback, fee, { note: utf8('qwoop/terminal-fee') }),
  ]
  const sell = (o: { outEstimate?: bigint; slippageBps?: number }): Intent => ({ kind: 'poolSell', tokensIn: 5_000n, minOutFloor: OUT / 2n, note: utf8('qwoop/terminal'), ...o })
  const check = (txns: algosdk.Transaction[], intent: Intent) => refused(() => checkGroup(enc(txns), [0, 1, 2], me, apps, true, ASSET, { genesisHash: GH_B64, intent }))

  it("passes the API's fee on the simulated output, which the guard checks against its own chain estimate", () => {
    expect(check(group(OUT / 100n), sell({ outEstimate: OUT, slippageBps: 5_000 }))).toBeNull()
    // the price moved a little between the API's simulation and the browser's read
    expect(check(group(OUT / 100n), sell({ outEstimate: (OUT * 9_960n) / 10_000n, slippageBps: 5_000 }))).toBeNull()
  })

  it('refuses a fee above 1% of what the chain says the sell brings', () => {
    expect(check(group((OUT * 102n) / 10_000n), sell({ outEstimate: OUT, slippageBps: 5_000 }))).toMatch(/above 1%/)
    expect(check(group(OUT / 100n), sell({ outEstimate: OUT / 2n, slippageBps: 5_000 }))).toMatch(/above 1%/)
  })

  it('on LocalNet (no estimate) bounds the output by the minimum out and the slippage', () => {
    expect(check(group(OUT / 100n), sell({ slippageBps: 5_000 }))).toBeNull()
    expect(check(group(OUT / 100n), sell({ slippageBps: 100 }))).toMatch(/above 1%/)
    // without either, the minimum out alone, as before
    expect(check(group(OUT / 200n), sell({}))).toBeNull()
    expect(check(group(OUT / 100n), sell({}))).toMatch(/above 1%/)
  })
})
