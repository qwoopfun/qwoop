/**
 * The small slice of ARC-4 the factory events use: static tuples of uint64, address and bool.
 * Consecutive bools are packed into one byte, most significant bit first (ARC-4 §Encoding).
 */

import { sha512_256 } from '@noble/hashes/sha2.js'

export type AbiType = 'uint64' | 'address' | 'bool'

export type TsOf<T extends AbiType> = T extends 'uint64' ? bigint : T extends 'address' ? string : boolean

export class AbiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AbiError'
  }
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32NoPad(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (const b of bytes) {
    buffer = (buffer << 8) | b
    bits += 8
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31]
  return out
}

/** Algorand address string of a 32-byte public key: base32(pk + last 4 bytes of sha512/256(pk)). */
export function encodeAddress(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new AbiError('a public key has 32 bytes')
  const checksum = sha512_256(publicKey).subarray(28, 32)
  const full = new Uint8Array(36)
  full.set(publicKey, 0)
  full.set(checksum, 32)
  return base32NoPad(full)
}

/** ARC-28 event selector: first 4 bytes of sha512/256("Name(type,type,...)"). */
export function eventSelector(name: string, types: readonly AbiType[]): Uint8Array {
  const signature = `${name}(${types.join(',')})`
  const bytes = new Uint8Array(signature.length)
  for (let i = 0; i < signature.length; i++) {
    const c = signature.charCodeAt(i)
    if (c > 0x7f) throw new AbiError('event signatures are ASCII')
    bytes[i] = c
  }
  return sha512_256(bytes).subarray(0, 4)
}

/** Byte length of a static tuple of these types. */
export function tupleSize(types: readonly AbiType[]): number {
  let size = 0
  let i = 0
  while (i < types.length) {
    const t = types[i]
    if (t === 'bool') {
      let run = 0
      while (i < types.length && types[i] === 'bool') {
        run++
        i++
      }
      size += Math.ceil(run / 8)
      continue
    }
    size += t === 'uint64' ? 8 : 32
    i++
  }
  return size
}

function readUint64(bytes: Uint8Array, at: number): bigint {
  let v = 0n
  for (let k = 0; k < 8; k++) v = (v << 8n) | BigInt(bytes[at + k] as number)
  return v
}

/** Decodes a static ARC-4 tuple. Throws unless `bytes` has exactly the tuple's size. */
export function decodeTuple(types: readonly AbiType[], bytes: Uint8Array): (bigint | string | boolean)[] {
  if (bytes.length !== tupleSize(types)) {
    throw new AbiError(`expected ${tupleSize(types)} bytes, got ${bytes.length}`)
  }
  const out: (bigint | string | boolean)[] = []
  let at = 0
  let i = 0
  while (i < types.length) {
    const t = types[i]
    if (t === 'bool') {
      let bit = 0
      while (i < types.length && types[i] === 'bool') {
        if (bit === 8) {
          bit = 0
          at++
        }
        out.push(((bytes[at] as number) & (0x80 >> bit)) !== 0)
        bit++
        i++
      }
      at++
      continue
    }
    if (t === 'uint64') {
      out.push(readUint64(bytes, at))
      at += 8
    } else {
      out.push(encodeAddress(bytes.subarray(at, at + 32)))
      at += 32
    }
    i++
  }
  return out
}
