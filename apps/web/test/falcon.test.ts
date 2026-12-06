import { encodeEmptySignature } from '@txnlab/use-wallet'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { isFalconSignature } from '../lib/falcon'

const pqsig = () => ({ sch: algosdk.FALCON_1024_SCHEME, slt: 0, pk: new Uint8Array(1793).fill(7), sig: new Uint8Array() })
// a tiny program (#pragma version 10; int 1)
const program = new Uint8Array([0x0a, 0x81, 0x01])

describe('which accounts count as Falcon (pqsig)', () => {
  it('a native Falcon-1024 account does', () => {
    expect(isFalconSignature(encodeEmptySignature({ pqsig: pqsig() }))).toBe(true)
  })

  it('a logicsig that carries a pqsig delegation does', () => {
    const lsig = new algosdk.LogicSig(program)
    lsig.pqsig = pqsig()
    expect(isFalconSignature(encodeEmptySignature({ lsig }))).toBe(true)
  })

  it('a plain logicsig account does not (the API would answer not_falcon)', () => {
    expect(isFalconSignature(encodeEmptySignature({ lsig: new algosdk.LogicSig(program) }))).toBe(false)
  })

  it('an ed25519 account, an unknown account and garbage do not', () => {
    expect(isFalconSignature('gA==')).toBe(false)
    expect(isFalconSignature(undefined)).toBe(false)
    expect(isFalconSignature('not base64 msgpack')).toBe(false)
  })
})
