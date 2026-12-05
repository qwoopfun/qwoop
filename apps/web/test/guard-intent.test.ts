import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import * as C from '@qwoop/curve'
import { decodeCurve, poolFromLocalState, tradeState } from '../lib/chain'
import { GroupRefused, type GuardOpts, type Intent, type KnownApps, checkGroup, minOutFloor, tinymanPool } from '../lib/guard'
import { checkSignIn } from '../lib/useSession'

const GH = new Uint8Array(32).fill(7)
const GH_B64 = btoa(String.fromCharCode(...GH))
const params = (fee = 0n): algosdk.SuggestedParams => ({ fee, flatFee: true, minFee: 1000n, firstValid: 1n, lastValid: 100n, genesisHash: GH, genesisID: 'test' })
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const sponsor = algosdk.generateAccount().addr.toString()
const apps: KnownApps = { factories: [1001n], rewards: 1002n, tinyman: 1003n, buyback: 1004n }
const factoryAddr = algosdk.getApplicationAddress(1001n).toString()
const buybackAddr = algosdk.getApplicationAddress(1004n).toString()
const ASSET = 7n
const pool = tinymanPool(1003n, ASSET)
const enc = (t: algosdk.Transaction) => algosdk.encodeUnsignedTransaction(t)
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)
const sel = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()

const payTo = (receiver: string, amount: bigint, sender = me, fee = 0n) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender, receiver, amount, suggestedParams: params(fee) })
const appCall = (appIndex: bigint, appArgs: Uint8Array[], sender = me, accounts: string[] = [], foreignAssets: bigint[] = []) =>
  algosdk.makeApplicationCallTxnFromObject({ sender, appIndex, onComplete: algosdk.OnApplicationComplete.NoOpOC, appArgs, accounts, foreignAssets, suggestedParams: params() })
const buyCall = (launchId: bigint, minOut: bigint, sender = me) => appCall(1001n, [sel('buy(pay,uint64,uint64)uint64'), u64(launchId), u64(minOut)], sender)
const sellCall = (launchId: bigint, tokensIn: bigint, minOut: bigint, sender = me) => appCall(1001n, [sel('sell(uint64,uint64,uint64)uint64'), u64(launchId), u64(tokensIn), u64(minOut)], sender)
const swap = (minOut: bigint, sender = me) => appCall(1003n, [new TextEncoder().encode('swap'), new TextEncoder().encode('fixed-input'), u64(minOut)], sender, [pool], [ASSET, 0n])
const carrier = () => payTo(sponsor, 0n, sponsor, 4000n)

const group = (txns: algosdk.Transaction[]) => {
  algosdk.assignGroupID(txns)
  return txns.map(enc)
}
const run = (txns: algosdk.Transaction[], sign: number[], intent?: Intent, opts: Partial<GuardOpts> = {}, grouped = true) => {
  try {
    checkGroup(grouped ? group(txns) : txns.map(enc), sign, me, apps, true, ASSET, { genesisHash: GH_B64, ...(intent ? { intent } : {}), ...opts })
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

const curveBuy: Intent = { kind: 'curveBuy', factory: 1001n, launchId: 5n, algoIn: 10_000_000n, minOutFloor: 900_000n }

describe('the whole group', () => {
  it('lets the API shape through: payment, call, sponsor carrier, one group id', () => {
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), carrier()], [0, 1], curveBuy)).toBeNull()
  })

  it('refuses transactions that are not bound into one group, or bound into another', () => {
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy, {}, false)).toMatch(/not bound together/)
    const a = [payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), payTo(thief, 1n, thief)]
    algosdk.assignGroupID(a)
    const shown = [a[0]!, a[1]!].map(enc) // the group id covers a third transaction the browser never saw
    expect(() => checkGroup(shown, [0, 1], me, apps, true, ASSET, { genesisHash: GH_B64, intent: curveBuy })).toThrow(/not bound together/)
    // a lone sell whose group id covers trades around it that the browser never saw
    const sellI: Intent = { kind: 'curveSell', factory: 1001n, launchId: 5n, tokensIn: 1_000n, minOutFloor: 500n }
    const hidden = [payTo(thief, 1n, thief), sellCall(5n, 1_000n, 600n), payTo(thief, 1n, thief)]
    algosdk.assignGroupID(hidden)
    expect(() => checkGroup([enc(hidden[1]!)], [0], me, apps, true, ASSET, { genesisHash: GH_B64, intent: sellI })).toThrow(/not bound together/)
    // a lone transaction with no group id, or with its own, still goes through
    expect(run([sellCall(5n, 1_000n, 600n)], [0], sellI, {}, false)).toBeNull()
    expect(run([sellCall(5n, 1_000n, 600n)], [0], sellI)).toBeNull()
  })

  it('refuses any transaction from another account than the sponsor carrier', () => {
    // the sandwich: the attacker trades before and after the user, inside the same group
    expect(run([buyCall(9n, 0n, thief), payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), sellCall(9n, 1n, 0n, thief)], [1, 2], curveBuy)).toMatch(/not the fee sponsor/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), payTo(thief, 5n, sponsor)], [0, 1], curveBuy)).toMatch(/not the fee sponsor/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n), carrier(), carrier()], [0, 1], curveBuy)).toMatch(/more than one fee carrier/)
  })

  it('caps the fee the user pays, and refuses another network', () => {
    expect(run([payTo(factoryAddr, 10_000_000n, me, 50_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy)).toMatch(/network fee/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy, { genesisHash: btoa(String.fromCharCode(...new Uint8Array(32))) })).toMatch(/another Algorand network/)
  })
})

describe('the group does what the button asked', () => {
  it('a curve buy: the amount typed (plus at most the box deposit), the launch on screen, a real minimum', () => {
    expect(run([payTo(factoryAddr, 10_021_700n), buyCall(5n, 950_000n)], [0, 1], curveBuy)).toBeNull()
    expect(run([payTo(factoryAddr, 500_000_000n), buyCall(5n, 950_000n)], [0, 1], curveBuy)).toMatch(/not the 10 you typed/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(6n, 950_000n)], [0, 1], curveBuy)).toMatch(/another launch/)
    expect(run([payTo(factoryAddr, 10_000_000n), buyCall(5n, 0n)], [0, 1], curveBuy)).toMatch(/far below the price/)
    expect(run([payTo(factoryAddr, 10_000_000n), sellCall(5n, 1n, 950_000n)], [0, 1], curveBuy)).toMatch(/not the buy/)
  })

  it('a curve sell: the tokens typed, a real minimum, no payment', () => {
    const i: Intent = { kind: 'curveSell', factory: 1001n, launchId: 5n, tokensIn: 1_000n, minOutFloor: 500n }
    expect(run([sellCall(5n, 1_000n, 600n)], [0], i)).toBeNull()
    expect(run([sellCall(5n, 999_999n, 600n)], [0], i)).toMatch(/different amount/)
    expect(run([sellCall(5n, 1_000n, 0n)], [0], i)).toMatch(/far below/)
    expect(run([payTo(factoryAddr, 1n), sellCall(5n, 1_000n, 600n)], [0, 1], i)).toMatch(/should not pay/)
  })

  it('a pool buy: exactly the ALGO typed, one swap, a real minimum', () => {
    const i: Intent = { kind: 'poolBuy', algoIn: 10_000_000n, minOutFloor: 1_000n }
    expect(run([payTo(pool, 9_950_000n), swap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], i)).toBeNull()
    expect(run([payTo(pool, 999_950_000n), swap(1_100n), payTo(buybackAddr, 50_000n)], [0, 1, 2], i)).toMatch(/not the 10 you typed/)
    expect(run([payTo(pool, 9_950_000n), swap(0n), payTo(buybackAddr, 50_000n)], [0, 1, 2], i)).toMatch(/far below/)
    expect(run([payTo(pool, 4_950_000n), swap(1_100n), swap(1_100n), payTo(pool, 4_950_000n), payTo(buybackAddr, 50_000n)], [0, 1, 2, 3, 4], i)).toMatch(/exactly one Tinyman swap/)
    // with a referral share the ALGO typed is still the whole of it: pool + fee + share
    const ref1 = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount: 10_000n, note: new TextEncoder().encode('qwoop/ref/1'), suggestedParams: params() })
    expect(run([payTo(pool, 9_950_000n), swap(1_100n), payTo(buybackAddr, 40_000n), ref1], [0, 1, 2, 3], i)).toBeNull()
    // the 1% cap is 1% of everything the buy takes: a 1% fee (the API's maximum) goes through, more does not
    expect(run([payTo(pool, 9_900_000n), swap(1_100n), payTo(buybackAddr, 100_000n)], [0, 1, 2], i)).toBeNull()
    expect(run([payTo(pool, 9_899_000n), swap(1_100n), payTo(buybackAddr, 101_000n)], [0, 1, 2], i)).toMatch(/above 1%/)
  })

  it('a pool sell: exactly the tokens typed, only the Qwoop fee paid', () => {
    const i: Intent = { kind: 'poolSell', tokensIn: 1_000n, minOutFloor: 4_000_000n }
    const tokens = (amount: bigint) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, assetIndex: ASSET, amount, suggestedParams: params() })
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], i)).toBeNull()
    expect(run([tokens(5_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n)], [0, 1, 2], i)).toMatch(/different amount of tokens/)
    expect(run([tokens(1_000n), swap(1n), payTo(buybackAddr, 0n)], [0, 1, 2], i)).toMatch(/far below/)
    // the referral shares, out of that fee, are the only other payments a sell may hold
    const ref = (level: number, amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount, note: new TextEncoder().encode(`qwoop/ref/${level}`), suggestedParams: params() })
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 16_400n), ref(1, 4_100n)], [0, 1, 2, 3], i)).toBeNull()
    expect(run([tokens(1_000n), swap(4_100_000n), payTo(buybackAddr, 20_500n), payTo(thief, 1n)], [0, 1, 2, 3], i)).not.toBeNull()
  })

  it('claims go only to the account itself and pay nothing', () => {
    const claim = (who: string) => appCall(1001n, [sel('claimTokens(uint64,address)uint64'), u64(5n), algosdk.decodeAddress(who).publicKey])
    const i: Intent = { kind: 'claimTokens', factory: 1001n, launchId: 5n }
    expect(run([claim(me)], [0], i)).toBeNull()
    expect(run([claim(thief)], [0], i)).toMatch(/another account/)
    const rewards = (who: string) => appCall(1002n, [sel('claim(address,uint64,byte[])uint64'), algosdk.decodeAddress(who).publicKey, u64(1n), new Uint8Array([0, 0])])
    expect(run([rewards(me)], [0], { kind: 'claimRewards' })).toBeNull()
    expect(run([rewards(thief)], [0], { kind: 'claimRewards' })).toMatch(/pays another account/)
  })

  it('a launch costs at most the fee and the deposits above the first buy', () => {
    const launch = (deposit: bigint) => appCall(1001n, [sel('launch(pay,string,string,string,byte[32],uint64)uint64'), new Uint8Array([0, 1, 65]), new Uint8Array([0, 1, 65]), new Uint8Array([0, 1, 65]), new Uint8Array(32), u64(deposit)])
    const i: Intent = { kind: 'launch', creatorDeposit: 0n }
    expect(run([payTo(factoryAddr, 10_200_000n), launch(0n)], [0, 1], i)).toBeNull()
    expect(run([payTo(factoryAddr, 300_000_000n), launch(0n)], [0, 1], i)).toMatch(/more than the fee/)
    expect(run([payTo(factoryAddr, 10_200_000n), launch(5n)], [0, 1], i)).toMatch(/different first buy/)
  })
})

describe('the numbers the browser reads from the chain', () => {
  it('the floor keeps the slippage plus a 3% margin, and never goes to 0', () => {
    expect(minOutFloor(1_000_000n, 100)).toBe(960_000n)
    expect(minOutFloor(1_000_000n, 200)).toBe(950_000n)
    expect(minOutFloor(0n, 100)).toBe(1n)
  })

  it('prices a closed, unsettled Window as the curve after its deposits settle, so the floor is never 1', () => {
    const fresh = { realAlgo: 0n, tokenReserve: C.DEFAULT_PARAMS.supply }
    const base = { asset: ASSET, settled: false, ...fresh, completed: false, graduated: false }
    // no deposits: settling changes nothing
    expect(tradeState({ ...base, windowDeposits: 0n })).toEqual(fresh)
    // 5,000 ALGO deposited: the first trade meets the curve after that buy
    const deposits = 5_000_000_000n
    const after = C.settleWindow(C.DEFAULT_PARAMS, C.DEFAULT_FEES, fresh, deposits).next
    expect(tradeState({ ...base, windowDeposits: deposits })).toEqual(after)
    const buy = C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, tradeState({ ...base, windowDeposits: deposits }), 1_000_000_000n).tokensOut
    expect(buy).toBeLessThan(C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, fresh, 1_000_000_000n).tokensOut)
    expect(minOutFloor(buy, 100)).toBeGreaterThan(1n)
    // a settled curve is read as it is
    expect(tradeState({ ...base, settled: true, realAlgo: 123n, tokenReserve: 456n, windowDeposits: deposits })).toEqual({ realAlgo: 123n, tokenReserve: 456n })
  })

  it('decodes a curve box and a Tinyman pool state', () => {
    const v = new Uint8Array(171)
    v.set(u64(ASSET), 0)
    v[48] = 0x80
    v.set(u64(123n), 49)
    v.set(u64(456n), 57)
    v[170] = 0x80
    expect(decodeCurve(v)).toEqual({ asset: ASSET, settled: true, realAlgo: 123n, tokenReserve: 456n, windowDeposits: 0n, completed: false, graduated: true })
    expect(() => decodeCurve(new Uint8Array(170))).toThrow()
    const k = (s: string) => btoa(s)
    const kv = [
      { key: k('asset_1_id'), value: { uint: 7 } },
      { key: k('asset_2_id'), value: { uint: 0 } },
      { key: k('asset_1_reserves'), value: { uint: 1000 } },
      { key: k('asset_2_reserves'), value: { uint: 2000 } },
      { key: k('total_fee_share'), value: { uint: 30 } },
    ]
    expect(poolFromLocalState(kv, ASSET)).toEqual({ reserveAsset: 1000n, reserveAlgo: 2000n, feeBps: 30n })
    expect(() => poolFromLocalState(kv, 8n)).toThrow()
  })
})

describe('the sign-in request', () => {
  const note = (nonce: string, who = me) => new TextEncoder().encode(`qwoop.fun sign-in\naddress: ${who}\nnonce: ${nonce}\nThis transaction pays nothing and is never sent.`)
  const signIn = (o: Partial<{ receiver: string; amount: bigint; fee: bigint; close: string; rekey: string; nonce: string }> = {}) =>
    enc(
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: me,
        receiver: o.receiver ?? me,
        amount: o.amount ?? 0n,
        note: note(o.nonce ?? 'abc'),
        suggestedParams: { ...params(o.fee ?? 0n), genesisHash: algosdk.base64ToBytes('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=') },
        ...(o.close ? { closeRemainderTo: o.close } : {}),
        ...(o.rekey ? { rekeyTo: o.rekey } : {}),
      }),
    )
  it('passes the honest request and refuses a payment, a close-out, a rekey or a fee hidden in it', () => {
    expect(() => checkSignIn(signIn(), me, 'abc', 'testnet')).not.toThrow()
    expect(() => checkSignIn(signIn({ receiver: thief, amount: 5_000_000n }), me, 'abc', 'testnet')).toThrow(/refused/)
    expect(() => checkSignIn(signIn({ close: thief }), me, 'abc', 'testnet')).toThrow(/refused/)
    expect(() => checkSignIn(signIn({ rekey: thief }), me, 'abc', 'testnet')).toThrow(/refused/)
    expect(() => checkSignIn(signIn({ fee: 1000n }), me, 'abc', 'testnet')).toThrow(/refused/)
    expect(() => checkSignIn(signIn({ nonce: 'other' }), me, 'abc', 'testnet')).toThrow(/unexpected note/)
    expect(() => checkSignIn(signIn(), me, 'abc', 'mainnet')).toThrow(/another Algorand network/)
  })
})
