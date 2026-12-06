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

/** First 4 bytes of sha512/256 of an ARC-4 method or ARC-28 event signature, as hex. */
export function selectorHex(signature: string): string {
  return createHash('sha512-256').update(signature).digest().subarray(0, 4).toString('hex')
}

/** Big-endian uint64 at `offset` (ARC-4 static encoding). */
export function u64At(b: Uint8Array, offset: number): bigint {
  return Buffer.from(b).readBigUInt64BE(offset)
}

/**
 * Decodes an event logged by the algorand-typescript emulator, which writes the fields in
 * alphabetical order (and hashes its own signature for the selector), unlike the compiled TEAL.
 * The real layout and selector are checked against the TEAL and on LocalNet.
 */
export function emulatorEvent(log: Uint8Array, fields: Record<string, 'u64' | 'address'>): Record<string, bigint | string> {
  const out: Record<string, bigint | string> = {}
  let at = 4
  for (const name of Object.keys(fields).sort()) {
    if (fields[name] === 'u64') {
      out[name] = u64At(log, at)
      at += 8
    } else {
      out[name] = Buffer.from(log.subarray(at, at + 32)).toString('hex')
      at += 32
    }
  }
  if (at !== log.length) throw new Error(`event is ${log.length} bytes, fields take ${at}`)
  return out
}
