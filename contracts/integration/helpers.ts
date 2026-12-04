import algosdk from 'algosdk'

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
