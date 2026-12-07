import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { GroupRefused, type KnownApps, checkGroup, parseFactories, tinymanPool } from '../lib/guard'

const params: algosdk.SuggestedParams = { fee: 0n, minFee: 1000n, firstValid: 1n, lastValid: 100n, genesisHash: new Uint8Array(32), genesisID: 'test' }
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const apps: KnownApps = { factories: [1001n], rewards: 1002n, tinyman: 1003n, buyback: 1004n }
const factoryAddr = algosdk.getApplicationAddress(1001n).toString()
/** A second factory version next to the first (1001 keeps trading, 2001 takes new launches). */
const twoFactories: KnownApps = { factories: [1001n, 2001n], rewards: 1002n, tinyman: 1003n, buyback: 1004n }
const v2Addr = algosdk.getApplicationAddress(2001n).toString()
/** The token traded in these tests, and its Tinyman pool, computed the way the browser does. */
const ASSET = 7n
const pool = tinymanPool(1003n, ASSET)
/** Someone else's pool: an account the API could name if it were compromised. */
const strangerPool = algosdk.generateAccount().addr.toString()
const enc = (t: algosdk.Transaction) => algosdk.encodeUnsignedTransaction(t)

const pay = (o: Partial<{ sender: string; receiver: string; closeRemainderTo: string; rekeyTo: string }> = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: o.sender ?? me, receiver: o.receiver ?? factoryAddr, amount: 1_000_000n, suggestedParams: params, ...(o.closeRemainderTo ? { closeRemainderTo: o.closeRemainderTo } : {}), ...(o.rekeyTo ? { rekeyTo: o.rekeyTo } : {}) })
const call = (appIndex: bigint, accounts: string[] = [], onComplete = algosdk.OnApplicationComplete.NoOpOC) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex, onComplete, accounts, suggestedParams: params })

/** Binds the transactions into one group, as the API's composer does (the guard refuses a loose set). */
export const grouped = (blobs: Uint8Array[]): Uint8Array[] => {
  if (blobs.length < 2) return blobs
  const txns = blobs.map((b) => algosdk.decodeUnsignedTransaction(b))
  algosdk.assignGroupID(txns)
  return txns.map((t) => algosdk.encodeUnsignedTransaction(t))
}

const refused = (blobs: Uint8Array[], sign: number[], requireIds = false, known = apps, asset: bigint | null = ASSET) => {
  try {
    checkGroup(grouped(blobs), sign, me, known, requireIds, asset ?? undefined)
    return null
  } catch (e) {
    expect(e).toBeInstanceOf(GroupRefused)
    return (e as Error).message
  }
}

describe('the group check before the wallet signs', () => {
  it('lets a normal buy, a pool swap, an opt-in and a rewards claim through', () => {
    expect(refused([enc(pay()), enc(call(1001n))], [0, 1])).toBeNull()
    expect(refused([enc(pay({ receiver: pool })), enc(call(1003n, [pool]))], [0, 1])).toBeNull()
    const optIn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: me, assetIndex: 7n, amount: 0n, suggestedParams: params })
    expect(refused([enc(optIn), enc(call(1001n))], [0, 1])).toBeNull()
    expect(refused([enc(call(1002n))], [0])).toBeNull()
  })

  it('refuses a rekey, a close-out, a stranger receiver, another app and other transaction types', () => {
    expect(refused([enc(pay({ rekeyTo: thief }))], [0])).toMatch(/hand control/)
    expect(refused([enc(pay({ closeRemainderTo: thief }))], [0])).toMatch(/empty your account/)
    expect(refused([enc(pay({ receiver: thief })), enc(call(1001n))], [0, 1])).toMatch(/not a Qwoop or Tinyman contract/)
    expect(refused([enc(call(999n))], [0])).toMatch(/app call in this group is not/)
    expect(refused([enc(call(1001n, [], algosdk.OnApplicationComplete.UpdateApplicationOC))], [0])).toMatch(/more than a plain call/)
    expect(refused([enc(pay({ sender: thief }))], [0])).toMatch(/not from your account/)
    const keyreg = algosdk.makeKeyRegistrationTxnWithSuggestedParamsFromObject({ sender: me, suggestedParams: params })
    expect(refused([enc(keyreg)], [0])).toMatch(/never asks you to sign/)
    const close = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: factoryAddr, closeRemainderTo: thief, assetIndex: 7n, amount: 1n, suggestedParams: params })
    expect(refused([enc(close)], [0])).toMatch(/close out your tokens/)
  })

  it('lets the Terminal fee to QwoopBuyback through up to 1% of the swap, read from the group itself', () => {
    const withBuyback: KnownApps = { ...apps, buyback: 1004n }
    const fee = algosdk.getApplicationAddress(1004n).toString()
    const swap = (minOut: bigint) => algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: 1003n, onComplete: algosdk.OnApplicationComplete.NoOpOC, accounts: [pool], appArgs: [new TextEncoder().encode('swap'), new TextEncoder().encode('fixed-input'), algosdk.bigIntToBytes(minOut, 8)], suggestedParams: params })
    const feePay = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: fee, amount, suggestedParams: params })
    const toPool = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, amount, suggestedParams: params })
    const tokensToPool = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, assetIndex: 7n, amount: 1_000n, suggestedParams: params })
    // a buy of 10 ALGO: 9.95 to the pool, 0.05 fee
    expect(refused([enc(toPool(9_950_000n)), enc(swap(1n)), enc(feePay(50_000n))], [0, 1, 2], false, withBuyback)).toBeNull()
    // 2% of it is refused, whatever the quote says
    expect(refused([enc(toPool(9_950_000n)), enc(swap(1n)), enc(feePay(200_000n))], [0, 1, 2], false, withBuyback)).toMatch(/above 1% of the trade/)
    // a sell: the cap is 1% of the swap's minimum ALGO out
    expect(refused([enc(tokensToPool), enc(swap(4_000_000n)), enc(feePay(20_000n))], [0, 1, 2], false, withBuyback)).toBeNull()
    expect(refused([enc(tokensToPool), enc(swap(4_000_000n)), enc(feePay(40_001n))], [0, 1, 2], false, withBuyback)).toMatch(/above 1%/)
    // without a swap in the group, nothing may go to QwoopBuyback
    expect(refused([enc(feePay(1n))], [0], false, withBuyback)).toMatch(/above 1%/)
    // and a build that does not know QwoopBuyback refuses the payment as a stranger's
    expect(refused([enc(toPool(9_950_000n)), enc(swap(1n)), enc(feePay(50_000n))], [0, 1, 2], false, { ...apps, buyback: null })).toMatch(/not a Qwoop or Tinyman contract/)
  })

  it('lets the Terminal fee go to the treasury the build names, under the same 1% cap, and nowhere else', () => {
    const treasury = algosdk.generateAccount().addr.toString()
    const withTreasury: KnownApps = { ...apps, treasury }
    const swap = (minOut: bigint) => algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: 1003n, onComplete: algosdk.OnApplicationComplete.NoOpOC, accounts: [pool], appArgs: [new TextEncoder().encode('swap'), new TextEncoder().encode('fixed-input'), algosdk.bigIntToBytes(minOut, 8)], suggestedParams: params })
    const pay = (receiver: string, amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver, amount, suggestedParams: params })
    const toPool = pay(pool, 9_950_000n)
    expect(refused([enc(toPool), enc(swap(1n)), enc(pay(treasury, 50_000n))], [0, 1, 2], false, withTreasury)).toBeNull()
    expect(refused([enc(toPool), enc(swap(1n)), enc(pay(treasury, 200_000n))], [0, 1, 2], false, withTreasury)).toMatch(/above 1% of the trade/)
    // the buyback's address still counts, and both together are one fee under one cap
    const buyback = algosdk.getApplicationAddress(1004n).toString()
    expect(refused([enc(toPool), enc(swap(1n)), enc(pay(treasury, 60_000n)), enc(pay(buyback, 60_000n))], [0, 1, 2, 3], false, withTreasury)).toMatch(/above 1%/)
    // without a swap nothing may go to the treasury either
    expect(refused([enc(pay(treasury, 1n))], [0], false, withTreasury)).toMatch(/above 1%/)
    // a build without the treasury refuses it as a stranger's; a malformed one is ignored
    expect(refused([enc(toPool), enc(swap(1n)), enc(pay(treasury, 50_000n))], [0, 1, 2], false, apps)).toMatch(/not a Qwoop or Tinyman contract/)
    expect(refused([enc(toPool), enc(swap(1n)), enc(pay(treasury, 50_000n))], [0, 1, 2], false, { ...apps, treasury: 'A'.repeat(58) })).toMatch(/not a Qwoop or Tinyman contract/)
  })

  it('lets referral shares through next to a swap, each within its share of the fee, never twice, never alone', () => {
    const fee = algosdk.getApplicationAddress(1004n).toString()
    const swap = (minOut: bigint) => algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: 1003n, onComplete: algosdk.OnApplicationComplete.NoOpOC, accounts: [pool], appArgs: [new TextEncoder().encode('swap'), new TextEncoder().encode('fixed-input'), algosdk.bigIntToBytes(minOut, 8)], suggestedParams: params })
    const feePay = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: fee, amount, suggestedParams: params })
    const toPool = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, amount, suggestedParams: params })
    const ref = (level: number, amount: bigint, to = thief) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: to, amount, note: new TextEncoder().encode(`qwoop/ref/${level}`), suggestedParams: params })
    const r1 = algosdk.generateAccount().addr.toString()
    const r2 = algosdk.generateAccount().addr.toString()
    // a 100 ALGO buy: fee 0.5 ALGO, of which 20% / 3% / 2% to the three levels, the rest to QwoopBuyback
    const buy = (refs: algosdk.Transaction[], toBuyback = 375_000n) => [enc(toPool(99_500_000n)), enc(swap(1n)), enc(feePay(toBuyback)), ...refs.map(enc)]
    expect(refused(buy([ref(1, 100_000n, r1), ref(2, 15_000n, r2), ref(3, 10_000n)]), [0, 1, 2, 3, 4, 5])).toBeNull()
    expect(refused(buy([ref(1, 100_000n, r1)], 400_000n), [0, 1, 2, 3])).toBeNull()
    // a level above its share of the whole fee
    expect(refused(buy([ref(1, 150_000n, r1)], 350_000n), [0, 1, 2, 3])).toMatch(/above its share/)
    expect(refused(buy([ref(3, 20_000n)], 480_000n), [0, 1, 2, 3])).toMatch(/above its share/)
    // the same level twice
    expect(refused(buy([ref(1, 50_000n, r1), ref(1, 50_000n, r2)], 400_000n), [0, 1, 2, 3, 4])).toMatch(/same referral level twice/)
    // fee plus referrals still within 1% of the trade
    expect(refused(buy([ref(1, 300_000n, r1)], 1_200_000n), [0, 1, 2, 3])).toMatch(/above 1% of the trade/)
    // without a swap, a "referral" is a payment to a stranger
    expect(refused([enc(ref(1, 1_000n)), enc(call(1001n))], [0, 1])).toMatch(/not a Qwoop or Tinyman contract/)
    // a note that only looks like one
    const fake = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: thief, amount: 1_000n, note: new TextEncoder().encode('qwoop/ref/4'), suggestedParams: params })
    expect(refused([enc(toPool(99_500_000n)), enc(swap(1n)), enc(feePay(500_000n)), enc(fake)], [0, 1, 2, 3])).toMatch(/not a Qwoop or Tinyman contract/)
  })

  it("lets the call author's share through next to a swap: once, within 15% of the fee, never alone", () => {
    const fee = algosdk.getApplicationAddress(1004n).toString()
    const swap = (minOut: bigint) => algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: 1003n, onComplete: algosdk.OnApplicationComplete.NoOpOC, accounts: [pool], appArgs: [new TextEncoder().encode('swap'), new TextEncoder().encode('fixed-input'), algosdk.bigIntToBytes(minOut, 8)], suggestedParams: params })
    const feePay = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: fee, amount, suggestedParams: params })
    const toPool = (amount: bigint) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: pool, amount, suggestedParams: params })
    const postId = '3f2a8c1e-5b7d-4e9f-a1c2-6d8e0f1a2b3c'
    const author = algosdk.generateAccount().addr.toString()
    const callPay = (amount: bigint, note = `qwoop/call/${postId}`) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: me, receiver: author, amount, note: new TextEncoder().encode(note), suggestedParams: params })
    // a 99 ALGO buy: fee 1 ALGO (1% of 100), 15% of it (0.15 ALGO) to the author, the rest to QwoopBuyback
    const buy = (extra: algosdk.Transaction[], toBuyback = 850_000n) => [enc(toPool(99_000_000n)), enc(swap(1n)), enc(feePay(toBuyback)), ...extra.map(enc)]
    expect(refused(buy([callPay(150_000n)]), [0, 1, 2, 3])).toBeNull()
    // above 15% of the whole fee
    expect(refused(buy([callPay(160_000n)], 840_000n), [0, 1, 2, 3])).toMatch(/call author's payment .* above its share/)
    // twice
    expect(refused(buy([callPay(70_000n), callPay(70_000n)], 860_000n), [0, 1, 2, 3, 4])).toMatch(/call author twice/)
    // fee plus author still within 1% of the trade
    expect(refused(buy([callPay(150_000n)], 1_000_000n), [0, 1, 2, 3])).toMatch(/above 1% of the trade/)
    // without a swap, a "call payment" is a payment to a stranger
    expect(refused([enc(callPay(1_000n)), enc(call(1001n))], [0, 1])).toMatch(/not a Qwoop or Tinyman contract/)
    // notes that only look like one
    expect(refused(buy([callPay(150_000n, 'qwoop/call/not-a-uuid')]), [0, 1, 2, 3])).toMatch(/not a Qwoop or Tinyman contract/)
    expect(refused(buy([callPay(150_000n, `qwoop/call/${postId}x`)]), [0, 1, 2, 3])).toMatch(/not a Qwoop or Tinyman contract/)
  })

  it("trades only the chosen token, on that token's own pool", () => {
    const optIn = (asset: bigint) => algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: me, receiver: me, assetIndex: asset, amount: 0n, suggestedParams: params })
    const swapOn = (p: string, assets: bigint[] = [ASSET, 0n]) => algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex: 1003n, onComplete: algosdk.OnApplicationComplete.NoOpOC, accounts: [p], foreignAssets: assets, suggestedParams: params })
    // the API's own shape: opt-in, ALGO to the pool, the swap naming [asset, ALGO]
    expect(refused([enc(optIn(ASSET)), enc(pay({ receiver: pool })), enc(swapOn(pool))], [0, 1, 2])).toBeNull()
    // a compromised API routes the ALGO into a pool of its own, for a junk token
    expect(refused([enc(optIn(99n)), enc(pay({ receiver: strangerPool })), enc(swapOn(strangerPool, [99n, 0n]))], [0, 1, 2])).toMatch(/not the token's own Tinyman pool/)
    // the pool of another token, even a real one, is not this token's
    const other = tinymanPool(1003n, 99n)
    expect(refused([enc(pay({ receiver: other })), enc(swapOn(other, [99n, 0n]))], [0, 1])).toMatch(/not the token's own Tinyman pool/)
    expect(refused([enc(pay({ receiver: pool })), enc(swapOn(pool, [99n, 0n]))], [0, 1])).toMatch(/different token/)
    // an opt-in or a transfer of another token
    expect(refused([enc(optIn(99n)), enc(pay({ receiver: pool })), enc(swapOn(pool))], [0, 1, 2])).toMatch(/different token than the one you picked/)
    // a Tinyman call when the site does not know which token the trade is for
    expect(refused([enc(pay({ receiver: pool })), enc(swapOn(pool))], [0, 1], false, apps, null)).toMatch(/does not know which token/)
  })

  it('a pool named by a call to another app is not trusted', () => {
    expect(refused([enc(pay({ receiver: pool })), enc(call(1001n, [pool]))], [0, 1])).toMatch(/not a Qwoop or Tinyman contract/)
  })

  it('on mainnet a build without the contract ids refuses to sign at all', () => {
    const none: KnownApps = { factories: [], rewards: null, tinyman: null }
    expect(refused([enc(pay())], [0], true, none)).toMatch(/without the contract ids/)
    // elsewhere it still checks the sender, rekeys and close-outs
    expect(refused([enc(pay({ receiver: thief }))], [0], false, none)).toBeNull()
    expect(refused([enc(pay({ rekeyTo: thief }))], [0], false, none)).toMatch(/hand control/)
  })

  it('with two factories, a group for either one goes through, and a third app does not', () => {
    expect(refused([enc(pay()), enc(call(1001n))], [0, 1], true, twoFactories)).toBeNull()
    expect(refused([enc(pay({ receiver: v2Addr })), enc(call(2001n))], [0, 1], true, twoFactories)).toBeNull()
    expect(refused([enc(call(3001n))], [0], true, twoFactories)).toMatch(/app call in this group is not/)
    expect(refused([enc(pay({ receiver: algosdk.getApplicationAddress(3001n).toString() }))], [0], true, twoFactories)).toMatch(/not a Qwoop or Tinyman contract/)
    // a build that knows only v1 refuses v2's groups
    expect(refused([enc(pay({ receiver: v2Addr })), enc(call(2001n))], [0, 1], true, apps)).toMatch(/not a Qwoop or Tinyman contract/)
  })
})

describe('the factory ids baked into the build', () => {
  it('reads the list, oldest first, or else the older single id', () => {
    expect(parseFactories('1001, 2001', undefined)).toEqual([1001n, 2001n])
    expect(parseFactories('1001,2001', '9')).toEqual([1001n, 2001n])
    expect(parseFactories(undefined, '1001')).toEqual([1001n])
    expect(parseFactories('', '1001')).toEqual([1001n])
    expect(parseFactories(undefined, undefined)).toEqual([])
  })

  it('fails closed on a list with a bad entry: no ids, so mainnet refuses to sign', () => {
    expect(parseFactories('1001,abc', '1001')).toEqual([])
    expect(parseFactories('1001,,2001', undefined)).toEqual([])
    expect(parseFactories('0', undefined)).toEqual([])
    expect(parseFactories(undefined, '-5')).toEqual([])
    const none: KnownApps = { factories: parseFactories('1001,x', undefined), rewards: 1002n, tinyman: 1003n }
    expect(refused([enc(pay()), enc(call(1001n))], [0, 1], true, none)).toMatch(/without the contract ids/)
  })
})
