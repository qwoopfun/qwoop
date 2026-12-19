import { falcon1024 } from '@algorandfoundation/falcon-wasm'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { isFalconSigned, publicSignedTxn, signFeeOk, signatureCheck } from '../src/signature.js'

/** Sign-in with a Falcon-1024 account (Pera Quantum), 14 Dec: the pqsig is checked, not refused. */
const params = { fee: 0, flatFee: true, firstValid: 1, lastValid: 1000, genesisHash: new Uint8Array(32), genesisID: 'test', minFee: 0 }
const payTo = (a: algosdk.Address) => algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: a, receiver: a, amount: 0, note: new TextEncoder().encode('qwoop sign-in'), suggestedParams: params })

function falconAccount(sendingAddress?: algosdk.Address) {
  const { publicKey, privateKey } = falcon1024.generateKey()
  return algosdk.addressWithSignersFromRawFalcon1024Signer({ falcon1024PublicKey: publicKey, falcon1024Signer: async (m: Uint8Array) => falcon1024.signCompressed(privateKey, m) }, sendingAddress)
}
async function signed(acct: ReturnType<typeof falconAccount>, txn: algosdk.Transaction) {
  const [blob] = await acct.txnSigner([txn], [0])
  return { blob: Buffer.from(blob!), stxn: algosdk.decodeSignedTransaction(blob!) }
}

describe('signatureCheck: Falcon-1024', () => {
  it('lets in a native Falcon account signing for itself', async () => {
    const acct = falconAccount()
    const { blob, stxn } = await signed(acct, payTo(acct.address))
    expect(isFalconSigned(blob)).toBe(true)
    expect(blob.toString('base64').length).toBeLessThan(8_000)
    expect(signatureCheck(stxn, acct.address)).toBe('ok')
  })
  it('lets in an old account upgraded to Falcon (its auth address is the Falcon key)', async () => {
    const old = algosdk.generateAccount().addr
    const acct = falconAccount(old)
    const { stxn } = await signed(acct, payTo(old))
    const falconAddr = algosdk.addressFromPQSig(stxn.pqsig!)
    expect(signatureCheck(stxn, falconAddr)).toBe('ok')
    // without the rekey, the old address is not this key's
    expect(signatureCheck(stxn, old)).toBe('invalid')
  })
  it('refuses a Falcon key signing for someone else', async () => {
    const victim = algosdk.generateAccount().addr
    const acct = falconAccount(victim)
    const { stxn } = await signed(acct, payTo(victim))
    expect(signatureCheck(stxn, victim)).toBe('invalid')
  })
  it('refuses a changed signature and a changed transaction', async () => {
    const acct = falconAccount()
    const { stxn } = await signed(acct, payTo(acct.address))
    const sig = new Uint8Array(stxn.pqsig!.sig)
    sig[40] = sig[40]! ^ 1
    expect(signatureCheck(new algosdk.SignedTransaction({ txn: stxn.txn, pqsig: { ...stxn.pqsig!, sig } }), acct.address)).toBe('invalid')
    const other = payTo(acct.address)
    other.note = new TextEncoder().encode('another note')
    expect(signatureCheck(new algosdk.SignedTransaction({ txn: other, pqsig: stxn.pqsig! }), acct.address)).toBe('invalid')
  })
  it('refuses a pqsig of another scheme as unsupported', async () => {
    const acct = falconAccount()
    const { stxn } = await signed(acct, payTo(acct.address))
    expect(signatureCheck(new algosdk.SignedTransaction({ txn: stxn.txn, pqsig: { ...stxn.pqsig!, sch: new TextEncoder().encode('m1') } }), acct.address)).toBe('unsupported')
  })
})

describe('signatureCheck: ed25519 and the rest', () => {
  it('still lets in a standard account and refuses another key', () => {
    const me = algosdk.generateAccount()
    const stxn = algosdk.decodeSignedTransaction(payTo(me.addr).signTxn(me.sk))
    expect(signatureCheck(stxn, me.addr)).toBe('ok')
    expect(signatureCheck(stxn, algosdk.generateAccount().addr)).toBe('invalid')
    expect(isFalconSigned(Buffer.from(payTo(me.addr).signTxn(me.sk)))).toBe(false)
  })
  it('knows the head Pera Quantum sent back on 14 Dec', () => {
    expect(isFalconSigned(Buffer.from('82a5707173696784a2706bc5' + '00'.repeat(3_380), 'hex'))).toBe(true)
    expect(isFalconSigned(Buffer.alloc(0))).toBe(false)
  })
})

/** 19 Dec: Pera puts a fee (3,000 microALGO seen) on what a Falcon account signs. */
describe('signFeeOk and publicSignedTxn: the fee a wallet adds', () => {
  const withFee = (a: algosdk.Address, fee: number, lastValid = 1000) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: a, receiver: a, amount: 0, note: new TextEncoder().encode('qwoop sign-in'), suggestedParams: { ...params, fee, lastValid } })
  it('takes fee 0 from any account', async () => {
    const acct = falconAccount()
    expect(signFeeOk((await signed(acct, payTo(acct.address))).stxn)).toBe(true)
    const ed = algosdk.generateAccount()
    expect(signFeeOk(algosdk.decodeSignedTransaction(payTo(ed.addr).signTxn(ed.sk)))).toBe(true)
  })
  it('takes a small fee from a Falcon signature only', async () => {
    const acct = falconAccount()
    expect(signFeeOk((await signed(acct, withFee(acct.address, 3_000))).stxn)).toBe(true)
    expect(signFeeOk((await signed(acct, withFee(acct.address, 10_000))).stxn)).toBe(true)
    expect(signFeeOk((await signed(acct, withFee(acct.address, 10_001))).stxn)).toBe(false)
    const ed = algosdk.generateAccount()
    expect(signFeeOk(algosdk.decodeSignedTransaction(withFee(ed.addr, 3_000).signTxn(ed.sk)))).toBe(false)
  })
  it('refuses a Falcon fee on a window longer than the one the API builds', async () => {
    const acct = falconAccount()
    expect(signFeeOk((await signed(acct, withFee(acct.address, 3_000, 1001))).stxn)).toBe(true)
    expect(signFeeOk((await signed(acct, withFee(acct.address, 3_000, 1002))).stxn)).toBe(false)
  })
  it('keeps a vote with a fee out of the public list until the chain is past its last round', async () => {
    const acct = falconAccount()
    const paid = (await signed(acct, withFee(acct.address, 3_000))).blob.toString('base64')
    const free = (await signed(acct, payTo(acct.address))).blob.toString('base64')
    expect(publicSignedTxn(free, 0n)).toBe(free)
    expect(publicSignedTxn(paid, 500n)).toBeNull()
    expect(publicSignedTxn(paid, 1000n)).toBeNull() // lastValid itself: it could still land
    expect(publicSignedTxn(paid, 1001n)).toBe(paid)
    expect(publicSignedTxn('not base64 of a txn', 5_000n)).toBeNull()
  })
  it('never sees a second signature next to the first: algosdk refuses to decode it', async () => {
    const acct = falconAccount()
    const { blob } = await signed(acct, withFee(acct.address, 3_000))
    const ed = algosdk.generateAccount()
    const edStxn = algosdk.decodeSignedTransaction(withFee(acct.address, 3_000).signTxn(ed.sk))
    // the Falcon envelope with an ed25519 sig added next to its pqsig
    const raw = algosdk.msgpackRawDecode(blob) as Record<string, unknown>
    raw.sig = edStxn.sig
    expect(() => algosdk.decodeSignedTransaction(algosdk.msgpackRawEncode(raw))).toThrow()
  })
})
