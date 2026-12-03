/**
 * Integer helpers. Everything in Qwoop is bigint: microAlgo and token base units.
 * Rounding is always explicit, and always in favour of the curve.
 */

export const BPS = 10_000n

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError('ceilDiv: divisor must be positive')
  if (a < 0n) throw new RangeError('ceilDiv: dividend must be non-negative')
  return a === 0n ? 0n : (a - 1n) / b + 1n
}

export function floorDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError('floorDiv: divisor must be positive')
  if (a < 0n) throw new RangeError('floorDiv: dividend must be non-negative')
  return a / b
}

/** ceil(amount * bps / 10_000): fees are rounded up, so the curve never loses a micro unit. */
export function bpsOfCeil(amount: bigint, bps: bigint): bigint {
  return ceilDiv(amount * bps, BPS)
}

export function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b
}
