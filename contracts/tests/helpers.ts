import { createHash } from 'node:crypto'

// Plain TypeScript helpers for the tests. They live outside *.algo.test.ts files, whose arithmetic
// the algorand-typescript test transformer rewrites into AVM types.

/** Algorand address text of 32 public-key bytes: base32 of the key + the last 4 bytes of its sha512/256. */
export function addressText(pk: Uint8Array): string {
  const check = createHash('sha512-256').update(pk).digest().subarray(28)
  const data = Buffer.concat([Buffer.from(pk), check])
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of data) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31]
  return out
}

/** floor(sqrt(v)) for bigint, as Tinyman's bsqrt. */
export function isqrt(v: bigint): bigint {
  if (v < 2n) return v
  let x = v
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + v / x) / 2n
  }
  return x
}
