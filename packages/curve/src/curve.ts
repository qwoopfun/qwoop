/**
 * The Qwoop bonding curve: constant product with a virtual ALGO reserve (the Pons v2 model).
 *
 *   x = virtualAlgo + realAlgo      (microAlgo)
 *   y = tokenReserve                (token base units still held by the curve)
 *   x * y >= k0 = virtualAlgo * supply, and k never decreases
 *
 * The curve sells tokens until realAlgo reaches targetAlgo. At that point the remaining
 * reserve (graduationReserve) is split between the graduation pool and a permanent lock,
 * so that the pool opens at exactly the price where the curve ended (no price jump).
 *
 * This file is the single source of truth for the math. The contract mirrors it with
 * byte math (b*, b/), and the API and UI use it for quotes. Any change here must be
 * reflected in contracts/ and covered by the property tests.
 */

import { BPS, bpsOfCeil, ceilDiv, floorDiv, min } from './math.js'

export interface CurveParams {
  /** Total token supply in base units (all of it is minted into the curve at launch). */
  readonly supply: bigint
  /** Virtual ALGO reserve in microAlgo. Pons uses 0.4 x targetAlgo. */
  readonly virtualAlgo: bigint
  /** Real ALGO raised on the curve at graduation, in microAlgo. */
  readonly targetAlgo: bigint
}

export interface FeeConfig {
  /** Total trading fee in basis points (100 = 1%). */
  readonly feeBps: bigint
  /** Share of the fee for the creator, in basis points of the fee. */
  readonly creatorShareBps: bigint
  /** Share of the fee for the platform (buyback and burn), in basis points of the fee. */
  readonly platformShareBps: bigint
  // The remainder goes to the coin's own liquidity fund.
}

export interface CurveState {
  /** Real ALGO held by the curve (excludes accrued fees and the liquidity fund). */
  readonly realAlgo: bigint
  /** Tokens still held by the curve. Starts at supply, ends at graduationReserve. */
  readonly tokenReserve: bigint
}

export interface FeeSplit {
  readonly creator: bigint
  readonly platform: bigint
  /** Goes to the coin's liquidity fund, added to its pool at graduation. */
  readonly liquidity: bigint
}

export interface BuyQuote {
  readonly tokensOut: bigint
  /** ALGO actually taken from the buyer (algoIn minus refund). */
  readonly algoSpent: bigint
  /** ALGO returned when the buy would overshoot the end of the curve. */
  readonly refund: bigint
  /** ALGO that entered the curve reserve. */
  readonly netAlgo: bigint
  readonly fee: FeeSplit
  readonly next: CurveState
  /** True when this buy sold the last token of the curve. */
  readonly completesCurve: boolean
}

export interface SellQuote {
  /** ALGO paid to the seller, after the fee. */
  readonly algoOut: bigint
  /** ALGO removed from the curve reserve (algoOut + fee). */
  readonly grossAlgo: bigint
  readonly fee: FeeSplit
  readonly next: CurveState
}

export interface GraduationSplit {
  /** ALGO that goes into the graduation pool. */
  readonly poolAlgo: bigint
  /** Tokens that go into the graduation pool. */
  readonly poolTokens: bigint
  /** Tokens locked forever (sent to the burn vault). */
  readonly lockedTokens: bigint
  /**
   * Part of the liquidity fund (after the reward) that could not be paired without moving the
   * price; the factory books it as platform fees.
   */
  readonly unusedLiquidityFund: bigint
  /** Paid to whoever graduates the token, out of the liquidity fund first: min(reward, fund). */
  readonly reward: bigint
}

export class CurveError extends Error {
  constructor(
    readonly code:
      | 'ZERO_AMOUNT'
      | 'CURVE_COMPLETE'
      | 'FEES_EXCEED_INPUT'
      | 'SELL_EXCEEDS_CIRCULATING'
      | 'INVALID_PARAMS'
      | 'INVALID_STATE'
      /** The creator's first buy is below MIN_WINDOW_DEPOSIT. */
      | 'BELOW_MINIMUM'
      /** The creator's first buy is above windowWalletCap(). */
      | 'ABOVE_CAP',
    message: string,
  ) {
    super(message)
    this.name = 'CurveError'
  }
}

const MICRO = 1_000_000n

/** The v1 curve (docs/RULES.md §2). */
export const DEFAULT_PARAMS: CurveParams = {
  supply: 1_000_000_000n * MICRO, // 1B tokens, 6 decimals
  virtualAlgo: 16_000n * MICRO, // 0.4 x target
  targetAlgo: 40_000n * MICRO,
}

/** 1% fee: 60% creator, 30% platform, 10% coin liquidity (docs/RULES.md §3). */
export const DEFAULT_FEES: FeeConfig = {
  feeBps: 100n,
  creatorShareBps: 6_000n,
  platformShareBps: 3_000n,
}

export function validateParams(p: CurveParams): void {
  if (p.supply <= 0n || p.virtualAlgo <= 0n || p.targetAlgo <= 0n) {
    throw new CurveError('INVALID_PARAMS', 'supply, virtualAlgo and targetAlgo must be positive')
  }
}

export function validateFees(f: FeeConfig): void {
  if (f.feeBps < 0n || f.feeBps >= BPS) throw new CurveError('INVALID_PARAMS', 'feeBps out of range')
  if (f.creatorShareBps < 0n || f.platformShareBps < 0n || f.creatorShareBps + f.platformShareBps > BPS) {
    throw new CurveError('INVALID_PARAMS', 'fee shares out of range')
  }
}

export function initialState(p: CurveParams): CurveState {
  validateParams(p)
  return { realAlgo: 0n, tokenReserve: p.supply }
}

/** Tokens left in the curve when it completes: ceil(supply * V / (V + R)). */
export function graduationReserve(p: CurveParams): bigint {
  return ceilDiv(p.supply * p.virtualAlgo, p.virtualAlgo + p.targetAlgo)
}

/** Tokens the curve sells in total. */
export function curveTokens(p: CurveParams): bigint {
  return p.supply - graduationReserve(p)
}

export function isComplete(p: CurveParams, s: CurveState): boolean {
  return s.tokenReserve <= graduationReserve(p)
}

/** Current product x * y. */
export function product(p: CurveParams, s: CurveState): bigint {
  return (p.virtualAlgo + s.realAlgo) * s.tokenReserve
}

/** Splits a fee; rounding remainders go to the coin's liquidity fund. */
export function splitFee(fee: bigint, f: FeeConfig): FeeSplit {
  const creator = floorDiv(fee * f.creatorShareBps, BPS)
  const platform = floorDiv(fee * f.platformShareBps, BPS)
  return { creator, platform, liquidity: fee - creator - platform }
}

/** Smallest gross amount whose net (after the fee) is at least `net`. */
export function grossForNet(net: bigint, feeBps: bigint): bigint {
  let gross = ceilDiv(net * BPS, BPS - feeBps)
  // The ceil() fee rounding can take one extra micro unit.
  while (gross - bpsOfCeil(gross, feeBps) < net) gross += 1n
  return gross
}

export function quoteBuy(
  p: CurveParams,
  f: FeeConfig,
  s: CurveState,
  algoIn: bigint,
): BuyQuote {
  if (algoIn <= 0n) throw new CurveError('ZERO_AMOUNT', 'algoIn must be positive')
  const yEnd = graduationReserve(p)
  if (s.tokenReserve <= yEnd) throw new CurveError('CURVE_COMPLETE', 'curve already complete')

  const x = p.virtualAlgo + s.realAlgo
  const y = s.tokenReserve
  const k = x * y

  let gross = algoIn
  let feeTotal = bpsOfCeil(gross, f.feeBps)
  if (feeTotal >= gross) throw new CurveError('FEES_EXCEED_INPUT', 'amount too small to cover fees')
  let net = gross - feeTotal

  let newY = ceilDiv(k, x + net)
  let completesCurve = false

  if (newY <= yEnd) {
    // Overshoot: sell exactly what is left and refund the rest.
    completesCurve = true
    newY = yEnd
    const netNeeded = ceilDiv(k, yEnd) - x
    gross = grossForNet(netNeeded, f.feeBps)
    if (gross > algoIn) gross = algoIn // cannot happen, kept as a guard
    feeTotal = bpsOfCeil(gross, f.feeBps)
    net = gross - feeTotal
  }

  const tokensOut = y - newY
  if (tokensOut <= 0n) throw new CurveError('ZERO_AMOUNT', 'amount too small to buy one base unit')

  return {
    tokensOut,
    algoSpent: gross,
    refund: algoIn - gross,
    netAlgo: net,
    fee: splitFee(feeTotal, f),
    next: { realAlgo: s.realAlgo + net, tokenReserve: newY },
    completesCurve,
  }
}

/**
 * Seconds after a curve completes without graduating when sells on it open again (the factory's
 * EXIT_DELAY_SECONDS: the way out if graduation never comes). 30 days.
 */
export const EXIT_DELAY_SECONDS = 2_592_000n

/**
 * `opts.exitOpen`: the curve completed, never graduated, and EXIT_DELAY_SECONDS have passed, so the
 * factory takes sells again, with the same formula.
 */
export function quoteSell(p: CurveParams, f: FeeConfig, s: CurveState, tokensIn: bigint, opts: { exitOpen?: boolean } = {}): SellQuote {
  if (tokensIn <= 0n) throw new CurveError('ZERO_AMOUNT', 'tokensIn must be positive')
  if (isComplete(p, s) && !opts.exitOpen) throw new CurveError('CURVE_COMPLETE', 'curve complete, trade on the pool')
  const newY = s.tokenReserve + tokensIn
  if (newY > p.supply) throw new CurveError('SELL_EXCEEDS_CIRCULATING', 'cannot sell more than was bought')

  const x = p.virtualAlgo + s.realAlgo
  const k = x * s.tokenReserve
  const newX = ceilDiv(k, newY) // rounded up: the seller gets the floor
  const grossAlgo = x - newX
  if (grossAlgo <= 0n) throw new CurveError('ZERO_AMOUNT', 'amount too small to receive ALGO')
  if (grossAlgo > s.realAlgo) throw new CurveError('INVALID_STATE', 'reserve underflow')

  const feeTotal = bpsOfCeil(grossAlgo, f.feeBps)
  return {
    algoOut: grossAlgo - feeTotal,
    grossAlgo,
    fee: splitFee(feeTotal, f),
    next: { realAlgo: s.realAlgo - grossAlgo, tokenReserve: newY },
  }
}

/** Paid to whoever graduates a token, out of its liquidity fund (the factory's GRADUATION_REWARD). */
export const GRADUATION_REWARD = 2_000_000n

/**
 * Split at graduation, exactly as the factory does it. `liquidityFund` is the curve's whole fund
 * (as stored on chain): the graduation reward comes out of it first (`opts.reward`, default
 * GRADUATION_REWARD, at most the fund). The pool gets all the real ALGO plus as much of the rest
 * of the fund as can be paired, and tokens at the curve's final price: poolTokens / poolAlgo = y / x.
 * Everything else from the final reserve is locked forever.
 */
export function graduationSplit(
  p: CurveParams,
  s: CurveState,
  liquidityFund: bigint,
  opts: { afterExit?: boolean; reward?: bigint } = {},
): GraduationSplit {
  // after the exit opened, sells may have taken the reserve back above the graduation reserve
  if (!isComplete(p, s) && !opts.afterExit) throw new CurveError('INVALID_STATE', 'curve not complete')
  if (liquidityFund < 0n) throw new CurveError('INVALID_STATE', 'negative liquidity fund')
  const rewardCap = opts.reward ?? GRADUATION_REWARD
  if (rewardCap < 0n) throw new CurveError('INVALID_PARAMS', 'negative graduation reward')
  const reward = min(rewardCap, liquidityFund)
  const fund = liquidityFund - reward
  const x = p.virtualAlgo + s.realAlgo
  const y = s.tokenReserve
  // poolTokens = floor((real + fund) * y / x) must stay <= y, so the usable fund is capped at virtualAlgo.
  const usableFund = min(fund, p.virtualAlgo)
  const poolAlgo = s.realAlgo + usableFund
  const poolTokens = floorDiv(poolAlgo * y, x)
  return {
    poolAlgo,
    poolTokens,
    lockedTokens: y - poolTokens,
    unusedLiquidityFund: fund - usableFund,
    reward,
  }
}

/** Spot price as a fraction of microAlgo per token base unit: x / y. */
export function spotPrice(p: CurveParams, s: CurveState): { num: bigint; den: bigint } {
  return { num: p.virtualAlgo + s.realAlgo, den: s.tokenReserve }
}

/** Fully diluted market cap in microAlgo, floored: supply * x / y. */
export function marketCapMicroAlgo(p: CurveParams, s: CurveState): bigint {
  return floorDiv(p.supply * (p.virtualAlgo + s.realAlgo), s.tokenReserve)
}

/** Curve progress in basis points (0..10_000), by ALGO raised. */
export function progressBps(p: CurveParams, s: CurveState): bigint {
  if (isComplete(p, s)) return BPS
  return min(BPS, floorDiv(s.realAlgo * BPS, p.targetAlgo))
}
