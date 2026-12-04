import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { GroupRefused, type KnownApps, checkGroup, parseFactories } from '../lib/guard'

const params: algosdk.SuggestedParams = { fee: 0n, minFee: 1000n, firstValid: 1n, lastValid: 100n, genesisHash: new Uint8Array(32), genesisID: 'test' }
const me = algosdk.generateAccount().addr.toString()
const thief = algosdk.generateAccount().addr.toString()
const apps: KnownApps = { factories: [1001n], rewards: 1002n, tinyman: 1003n }
const factoryAddr = algosdk.getApplicationAddress(1001n).toString()
/** A second factory version next to the first (1001 keeps trading, 2001 takes new launches). */
const twoFactories: KnownApps = { factories: [1001n, 2001n], rewards: 1002n, tinyman: 1003n }
const v2Addr = algosdk.getApplicationAddress(2001n).toString()
const pool = algosdk.generateAccount().addr.toString()
const enc = (t: algosdk.Transaction) => algosdk.encodeUnsignedTransaction(t)

const pay = (o: Partial<{ sender: string; receiver: string; closeRemainderTo: string; rekeyTo: string }> = {}) =>
  algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: o.sender ?? me, receiver: o.receiver ?? factoryAddr, amount: 1_000_000n, suggestedParams: params, ...(o.closeRemainderTo ? { closeRemainderTo: o.closeRemainderTo } : {}), ...(o.rekeyTo ? { rekeyTo: o.rekeyTo } : {}) })
const call = (appIndex: bigint, accounts: string[] = [], onComplete = algosdk.OnApplicationComplete.NoOpOC) =>
  algosdk.makeApplicationCallTxnFromObject({ sender: me, appIndex, onComplete, accounts, suggestedParams: params })

const refused = (blobs: Uint8Array[], sign: number[], requireIds = false, known = apps) => {
  try {
    checkGroup(blobs, sign, me, known, requireIds)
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
