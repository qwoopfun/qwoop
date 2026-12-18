/**
 * Routing v2, step (a): one Terminal trade split between the token's Tinyman v2 pool and its Pact V2
 * pool, when two legs pay the trader more than the better pool alone.
 *
 * Pure and in integers only: every output is the exact amount the pool pays (tinymanSwapOut,
 * pactSwapOut), so a split is never judged on a rounded estimate. The search walks the share of the
 * input that goes to the first pool; the sum of two constant-product outputs is concave in that
 * share, so a ternary search lands on the best split (to within the pools' own rounding, a few base
 * units), and the result is then held to the best single pool: a split is returned only when it pays
 * more than that pool by the thresholds below, never less.
 *
 * The Terminal fee is not here: the caller takes its one 1% payment off a buy's ALGO before the split
 * (the legs share what reaches the pools) and off a sell's total ALGO out after it, as on one pool.
 */
import { type PactPool, pactSwapOut } from './pact.js'
import { tinymanSwapOut } from './tinyman.js'

/** The exact output of one pool for `amountIn` (what reaches the pool; ALGO on a buy, tokens on a sell). */
export type LegOut = (amountIn: bigint) => bigint

/** A Tinyman v2 pool's output, at its own total_fee_share. */
export function tinymanLeg(pool: { readonly reserveAlgo: bigint; readonly reserveAsset: bigint; readonly feeBps: bigint }, buy: boolean): LegOut {
  return (x) => (x > 0n ? tinymanSwapOut(pool, buy, x, pool.feeBps) : 0n)
}

/** A Pact V2 pool's output, at its swap fee and manager cut. */
export function pactLeg(pool: Pick<PactPool, 'swapFeeBps' | 'managerFeeBps' | 'reserveAlgo' | 'reserveAsset'>, buy: boolean): LegOut {
  return (x) => (x > 0n ? pactSwapOut(pool, buy, x) : 0n)
}

/**
 * The least gain a split must bring over the best single pool, in bps of that pool's output (0.05%):
 * below it the second leg is not worth its network fee and the larger group.
 */
export const MIN_SPLIT_GAIN_BPS = 5n
/** The least share of the input each leg of a split takes, in bps (5%): no dust legs. */
export const MIN_SPLIT_LEG_BPS = 500n

export interface SplitOptions {
  /** Least gain over the best single pool, in bps of its output (default MIN_SPLIT_GAIN_BPS; 0: any gain). */
  minGainBps?: bigint
  /** Least gain in output units (the extra network fee, priced in the output), default 0. */
  minGainOut?: bigint
  /** Least input per leg, in input units (default MIN_SPLIT_LEG_BPS of the input; 0: none). */
  minLegIn?: bigint
}

/** A split of one trade: `aIn` to pool A and `bIn` to pool B (aIn + bIn is the whole input), with each leg's exact output. */
export interface SplitRoute {
  aIn: bigint
  bIn: bigint
  aOut: bigint
  bOut: bigint
  /** aOut + bOut. */
  out: bigint
  /** What the better pool alone pays for the whole input. */
  single: bigint
}

/**
 * The best split of `amountIn` between pools A and B, or null when no split pays more than the better
 * pool alone by at least `minGainBps` of its output and `minGainOut`, with each leg at least
 * `minLegIn`. A returned split always pays strictly more than either pool alone.
 */
export function bestSplit(a: LegOut, b: LegOut, amountIn: bigint, opts: SplitOptions = {}): SplitRoute | null {
  if (amountIn <= 1n) return null
  const minGainBps = opts.minGainBps ?? MIN_SPLIT_GAIN_BPS
  const minGainOut = opts.minGainOut ?? 0n
  const minLeg = opts.minLegIn ?? (amountIn * MIN_SPLIT_LEG_BPS) / 10_000n
  const leg = minLeg > 1n ? minLeg : 1n
  if (amountIn < 2n * leg) return null
  const single = maxOf(a(amountIn), b(amountIn))
  const f = (x: bigint) => a(x) + b(amountIn - x)
  // ternary search on A's input over [leg, amountIn - leg]; equal values keep the middle third
  let lo = leg
  let hi = amountIn - leg
  while (hi - lo > 2n) {
    const m1 = lo + (hi - lo) / 3n
    const m2 = hi - (hi - lo) / 3n
    const f1 = f(m1)
    const f2 = f(m2)
    if (f1 < f2) lo = m1 + 1n
    else if (f1 > f2) hi = m2 - 1n
    else {
      lo = m1
      hi = m2
    }
  }
  let x = lo
  let best = f(lo)
  for (let c = lo + 1n; c <= hi; c++) {
    const v = f(c)
    if (v > best) {
      best = v
      x = c
    }
  }
  const gain = best - single
  if (gain <= 0n || gain < minGainOut || gain * 10_000n < single * minGainBps) return null
  const aOut = a(x)
  const bOut = b(amountIn - x)
  return { aIn: x, bIn: amountIn - x, aOut, bOut, out: aOut + bOut, single }
}

const maxOf = (x: bigint, y: bigint) => (x > y ? x : y)

/** A leg's share of the whole input, in whole percent (rounded; the two shares of a split add up to 100). */
export function splitShares(aIn: bigint, bIn: bigint): [number, number] {
  const total = aIn + bIn
  if (total <= 0n) return [0, 0]
  const a = Number((aIn * 100n + total / 2n) / total)
  return [a, 100 - a]
}
