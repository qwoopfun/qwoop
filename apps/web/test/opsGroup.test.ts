import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { poolProgram } from '@qwoop/market'
import { LOCKER_V2, LOCKER_V2_APP, POL_LP_ASA, QWOOP_ASA, TINYMAN_APP, TINYMAN_QWOOP_POOL, TREASURY, parseGroupFile, toB64 } from '../lib/opsGroup'

const FACTORY = algosdk.getApplicationAddress(3802288143n).toString()
const OTHER = algosdk.generateAccount().addr.toString()
const params: algosdk.SuggestedParams = {
  fee: 1000n,
  minFee: 1000n,
  flatFee: true,
  firstValid: 100n,
  lastValid: 1100n,
  genesisID: 'mainnet-v1.0',
  genesisHash: algosdk.base64ToBytes('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='),
}

function file(txns: algosdk.Transaction[], group = true, network = 'mainnet'): string {
  if (group && txns.length > 1) algosdk.assignGroupID(txns)
  return JSON.stringify({ network, purpose: 'test', txns: txns.map((t) => toB64(algosdk.encodeUnsignedTransaction(t))) })
}
const pay = (over: Partial<Parameters<typeof algosdk.makePaymentTxnWithSuggestedParamsFromObject>[0]> = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver: FACTORY, amount: 2_000_000n, suggestedParams: params, ...over })
const call = (sender = TREASURY) =>
  algosdk.makeApplicationNoOpTxnFromObject({ sender, appIndex: 3802288143n, appArgs: [new Uint8Array([0x9c, 0xee, 0x2e, 0x40])], suggestedParams: params })

describe('ops desk group checks', () => {
  it('accepts a treasury group of a payment and an app call', () => {
    const p = parseGroupFile(file([pay(), call()]))
    expect(p.problems).toEqual([])
    expect(p.out).toBe(2_002_000n)
    expect(p.rows[1]?.method).toBe('9cee2e40')
  })
  it('refuses a rekey', () => {
    expect(parseGroupFile(file([pay({ rekeyTo: OTHER })])).problems.join()).toMatch(/REKEYS/)
  })
  it('refuses a close-out', () => {
    expect(parseGroupFile(file([pay({ closeRemainderTo: OTHER })])).problems.join()).toMatch(/CLOSES/)
  })
  it('refuses another sender', () => {
    expect(parseGroupFile(file([pay(), call(OTHER)])).problems.join()).toMatch(/not the treasury/)
  })
  it('refuses more than the cap', () => {
    expect(parseGroupFile(file([pay({ amount: 31_000_000n })])).problems.join()).toMatch(/cap/)
  })
  it('refuses a group whose id does not match', () => {
    const a = pay()
    const b = call()
    algosdk.assignGroupID([a, b])
    const c = algosdk.makeApplicationNoOpTxnFromObject({ sender: TREASURY, appIndex: 3802288143n, appArgs: [new Uint8Array([1, 2, 3, 4])], suggestedParams: params })
    if (a.group) c.group = a.group
    const f = JSON.stringify({ network: 'mainnet', txns: [a, c].map((t) => toB64(algosdk.encodeUnsignedTransaction(t))) })
    expect(parseGroupFile(f).problems.join()).toMatch(/group id does not match/)
  })
  it('refuses a group without a group id and a non-mainnet file', () => {
    expect(parseGroupFile(file([pay(), call()], false)).problems.join()).toMatch(/one group id/)
    expect(parseGroupFile(file([pay()], true, 'testnet')).problems.join()).toMatch(/not mainnet/)
  })
})

// the treasury liquidity groups (contracts/deploy/pol-cli.ts)
const POOL = TINYMAN_QWOOP_POOL
const utf8 = (x: string) => new TextEncoder().encode(x)
const axfer = (assetIndex: bigint, receiver: string, amount: bigint, over: Partial<Parameters<typeof algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject>[0]> = {}) =>
  algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: TREASURY, receiver, assetIndex, amount, suggestedParams: params, ...over })
const addCall = (minLp = 40_000_000_000n, mode = 'flexible') =>
  algosdk.makeApplicationNoOpTxnFromObject({
    sender: TREASURY,
    appIndex: TINYMAN_APP,
    appArgs: [utf8('add_liquidity'), utf8(mode), algosdk.bigIntToBytes(minLp, 8)],
    accounts: [POOL],
    foreignAssets: [POL_LP_ASA],
    suggestedParams: { ...params, fee: 11_000n },
  })
const polAdd = (algoIn = 1_000_000_000n, optIn = true) => [
  ...(optIn ? [axfer(POL_LP_ASA, TREASURY, 0n)] : []),
  axfer(QWOOP_ASA, POOL, 1_790_528_518_305n),
  pay({ receiver: POOL, amount: algoIn }),
  addCall(),
]
const lockerMethod = (sig: string) => algosdk.ABIMethod.fromSignature(sig).getSelector()
const polLock = (optIn = true, lpReceiver = LOCKER_V2) => [
  ...(optIn
    ? [
        pay({ receiver: LOCKER_V2, amount: 109_300n }),
        algosdk.makeApplicationNoOpTxnFromObject({ sender: TREASURY, appIndex: LOCKER_V2_APP, appArgs: [lockerMethod('optIn(pay,uint64)void'), algosdk.bigIntToBytes(POL_LP_ASA, 8)], foreignAssets: [POL_LP_ASA], suggestedParams: { ...params, fee: 2_000n } }),
      ]
    : []),
  axfer(POL_LP_ASA, lpReceiver, 40_412_903_523n),
  pay({ receiver: LOCKER_V2, amount: 31_700n }),
  algosdk.makeApplicationNoOpTxnFromObject({ sender: TREASURY, appIndex: LOCKER_V2_APP, appArgs: [lockerMethod('lock(axfer,pay,uint64)uint64'), algosdk.bigIntToBytes(1_829_119_165n, 8)], foreignAssets: [POL_LP_ASA], suggestedParams: { ...params, fee: 11_000n } }),
]

describe('ops desk: treasury liquidity (POL)', () => {
  it('knows the real pool and locker addresses', () => {
    expect(new algosdk.LogicSigAccount(poolProgram(TINYMAN_APP, QWOOP_ASA)).address().toString()).toBe(POOL)
    expect(algosdk.getApplicationAddress(LOCKER_V2_APP).toString()).toBe(LOCKER_V2)
  })
  it('accepts the POL add of 1,000 ALGO, with and without the LP opt-in, under its own cap', () => {
    for (const optIn of [true, false]) {
      const p = parseGroupFile(file(polAdd(1_000_000_000n, optIn)))
      expect(p.problems).toEqual([])
      expect(p.kind).toBe('pol-add')
      expect(p.cap).toBe(1_050_000_000n)
      expect(p.out).toBe(1_000_000_000n + 11_000n + (optIn ? 3_000n : 2_000n))
    }
    const rows = parseGroupFile(file(polAdd())).rows
    expect(rows[1]?.asset).toEqual({ id: QWOOP_ASA, name: '$QWOOP', amount: 1_790_528_518_305n })
    expect(rows[1]?.label).toBe('Tinyman pool $QWOOP')
    expect(rows[2]?.label).toBe('Tinyman pool $QWOOP')
    expect(rows[3]?.detail).toBe('add_liquidity flexible, min 40,000 LP')
  })
  it('accepts the LP lock, with and without the locker opt-in', () => {
    for (const optIn of [true, false]) {
      const p = parseGroupFile(file(polLock(optIn)))
      expect(p.problems).toEqual([])
      expect(p.kind).toBe('pol-lock')
      expect(p.cap).toBe(30_000_000n)
    }
    const rows = parseGroupFile(file(polLock())).rows
    expect(rows[2]?.asset?.name).toBe('LP $QWOOP-ALGO')
    expect(rows[2]?.label).toBe('Locker v2')
    expect(rows[4]?.detail).toBe('lock until 2027-12-18 08:39 UTC')
  })
  it('refuses an asset transfer to any other address', () => {
    const bad = parseGroupFile(file([axfer(POL_LP_ASA, TREASURY, 0n), axfer(QWOOP_ASA, OTHER, 1_000n), pay({ receiver: POOL, amount: 1_000_000_000n }), addCall()]))
    expect(bad.problems.join()).toMatch(/only the Tinyman pool \$QWOOP may receive it/)
    expect(bad.kind).toBe('other')
    expect(bad.problems.join()).toMatch(/cap/)
    expect(parseGroupFile(file(polLock(false, OTHER))).problems.join()).toMatch(/only Locker v2 may receive it/)
    // $QWOOP to the locker, the LP to the pool: each asset has one receiver
    expect(parseGroupFile(file([axfer(QWOOP_ASA, LOCKER_V2, 5n)])).problems.join()).toMatch(/only the Tinyman pool/)
    expect(parseGroupFile(file([axfer(POL_LP_ASA, POOL, 5n)])).problems.join()).toMatch(/only Locker v2/)
    // a lone transfer to the pool is not the POL add
    expect(parseGroupFile(file([axfer(QWOOP_ASA, POOL, 5n)])).problems.join()).toMatch(/outside the POL add/)
  })
  it('refuses any other ASA', () => {
    const p = parseGroupFile(file([axfer(31566704n, POOL, 1_000n), pay({ receiver: POOL, amount: 1_000_000_000n }), addCall()]))
    expect(p.problems.join()).toMatch(/moves asset 31566704/)
    expect(p.kind).toBe('other')
  })
  it('refuses 1,051 ALGO in a POL add', () => {
    const p = parseGroupFile(file(polAdd(1_051_000_000n)))
    expect(p.kind).toBe('pol-add')
    expect(p.problems.join()).toMatch(/over the 1,050 ALGO cap/)
  })
  it('keeps the 30 ALGO cap for everything else', () => {
    // a payment to the pool without the add call is a plain group
    expect(parseGroupFile(file([pay({ receiver: POOL, amount: 31_000_000n })])).problems.join()).toMatch(/30 ALGO cap/)
    // a Tinyman call that is not a flexible add does not lift the cap
    const swap = [axfer(QWOOP_ASA, POOL, 1_790_528_518_305n), pay({ receiver: POOL, amount: 1_000_000_000n }), addCall(1n, 'single')]
    const s = parseGroupFile(file(swap))
    expect(s.kind).toBe('other')
    expect(s.problems.join()).toMatch(/30 ALGO cap/)
    // the lock group is held to 30 ALGO too
    const big = parseGroupFile(file([axfer(POL_LP_ASA, LOCKER_V2, 1n), pay({ receiver: LOCKER_V2, amount: 31_000_000n }), polLock(false)[2]!]))
    expect(big.problems.join()).toMatch(/30 ALGO cap/)
  })
  it('still refuses rekey, close-out and asset close in the POL groups', () => {
    const rekey = polAdd()
    rekey[2] = pay({ receiver: POOL, amount: 1_000_000_000n, rekeyTo: OTHER })
    expect(parseGroupFile(file(rekey)).problems.join()).toMatch(/REKEYS/)
    const close = polAdd()
    close[2] = pay({ receiver: POOL, amount: 1_000_000_000n, closeRemainderTo: OTHER })
    expect(parseGroupFile(file(close)).problems.join()).toMatch(/CLOSES the account/)
    const assetClose = polLock(false)
    assetClose[0] = axfer(POL_LP_ASA, LOCKER_V2, 40_412_903_523n, { closeRemainderTo: OTHER })
    expect(parseGroupFile(file(assetClose)).problems.join()).toMatch(/CLOSES an asset holding/)
    const axRekey = polLock(false)
    axRekey[0] = axfer(POL_LP_ASA, LOCKER_V2, 40_412_903_523n, { rekeyTo: OTHER })
    expect(parseGroupFile(file(axRekey)).problems.join()).toMatch(/REKEYS/)
  })
})
