import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { address, isCanonicalAddress } from '../src/schemas.js'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** The 3 other spellings of an address: the last character's 2 padding bits changed (GHSA-fqqf). */
function aliases(a: string): string[] {
  const i = ALPHABET.indexOf(a.at(-1)!)
  return [0, 1, 2, 3].map((k) => a.slice(0, -1) + ALPHABET[(i & ~3) | k]!).filter((x) => x !== a)
}

describe('canonical addresses (GHSA-fqqf)', () => {
  it('accepts the canonical spelling and refuses the 3 aliases that pass the checksum', () => {
    for (let n = 0; n < 20; n++) {
      const a = algosdk.generateAccount().addr.toString()
      expect(isCanonicalAddress(a)).toBe(true)
      expect(address.safeParse(a).success).toBe(true)
      for (const x of aliases(a)) {
        expect(algosdk.isValidAddress(x)).toBe(true) // the reason this test exists
        expect(isCanonicalAddress(x)).toBe(false)
        expect(address.safeParse(x).success).toBe(false)
      }
    }
  })

  it('still refuses junk', () => {
    expect(isCanonicalAddress('')).toBe(false)
    expect(isCanonicalAddress('A'.repeat(58))).toBe(false)
    expect(isCanonicalAddress(algosdk.generateAccount().addr.toString().toLowerCase())).toBe(false)
  })
})
