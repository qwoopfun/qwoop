import algosdk from 'algosdk'
import { createHash } from 'node:crypto'

/** Shared by the LocalNet tests. */

// one source for the pool program: packages/market (the keeper computes the same address)
export { POOL_BOOTSTRAP_FUNDING, POOL_TEMPLATE, poolProgram } from '@qwoop/market'

export const utf8 = (s: string) => new TextEncoder().encode(s)
export const u64 = (v: bigint) => algosdk.encodeUint64(v)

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

export function ceilSqrt(v: bigint): bigint {
  const r = isqrt(v)
  return r * r < v ? r + 1n : r
}

/** ARC-28 selector (first 4 bytes of sha512/256 of the signature). */
export const eventSelector = (signature: string) => createHash('sha512-256').update(signature).digest().subarray(0, 4)

/** The logs of a confirmed app call that carry the event `signature`, without their selector. */
export function eventLogs(logs: Uint8Array[] | undefined, signature: string): Buffer[] {
  const sel = eventSelector(signature)
  return (logs ?? []).map((l) => Buffer.from(l)).filter((l) => l.subarray(0, 4).equals(sel)).map((l) => l.subarray(4))
}
