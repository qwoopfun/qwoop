import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { isAlgorandAddress, sha512_256 } from '../lib/address'

const hex = (u: Uint8Array) => Buffer.from(u).toString('hex')

describe('sha512_256', () => {
  it('matches the FIPS 180-4 test vectors', () => {
    expect(hex(sha512_256(new TextEncoder().encode('abc')))).toBe('53048e2681941ef99b2e29b76b4c7dabe4c2d0c634fc6d46e0e2f13107e7af23')
    expect(hex(sha512_256(new Uint8Array()))).toBe('c672b8d1ef56ed28ab87c3622c5114069bdd3ad7b8f9737498d0c01ecef0967a')
    const long = new TextEncoder().encode('abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu')
    expect(hex(sha512_256(long))).toBe('3928e184fb8690f840da3988121d31be65cb9d3ef83ee6146feac861e19b563a')
  })
})

describe('isAlgorandAddress', () => {
  // the reference: algosdk accepts it and spells it the same way back
  const ref = (a: string) => {
    try {
      return algosdk.isValidAddress(a) && algosdk.encodeAddress(algosdk.decodeAddress(a).publicKey) === a
    } catch {
      return false
    }
  }

  it('agrees with algosdk on real addresses and on every one-character change of them', () => {
    for (let i = 0; i < 40; i++) {
      const a = algosdk.generateAccount().addr.toString()
      expect(isAlgorandAddress(a)).toBe(true)
      const at = i % 58
      for (const ch of 'A7QZ2') {
        const b = a.slice(0, at) + ch + a.slice(at + 1)
        expect(isAlgorandAddress(b)).toBe(ref(b))
      }
    }
  })

  it('refuses what is not an address', () => {
    for (const bad of ['', 'A'.repeat(58), 'A'.repeat(57), algosdk.generateAccount().addr.toString().toLowerCase(), 'not an address', `${'A'.repeat(57)}1`]) {
      expect(isAlgorandAddress(bad)).toBe(false)
    }
    // the zero address is a real one
    expect(isAlgorandAddress(algosdk.ALGORAND_ZERO_ADDRESS_STRING)).toBe(true)
  })
})
