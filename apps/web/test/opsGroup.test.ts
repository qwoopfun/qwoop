import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { TREASURY, parseGroupFile, toB64 } from '../lib/opsGroup'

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
