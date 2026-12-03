/**
 * The Qwoop Window (docs/RULES.md §4): everyone who buys in the first WINDOW_ROUNDS rounds
 * pays the same price.
 *
 * Inside the window a buy is only a deposit. When the window closes, all deposits execute as
 * one buy on the fresh curve, with the normal fee, and every depositor gets a pro-rata share
 * of the tokens (and of the refund, if the deposits overshoot the end of the curve).
 * Shares are floored: the dust (less than one base unit per depositor) stays in the contract
 * and is claimable by nobody.
 */

import { BPS, floorDiv } from './math.js'
import { type BuyQuote, type CurveParams, type CurveState, type FeeConfig, CurveError, quoteBuy } from './curve.js'

/** Rounds the window stays open, counting the launch round: ~28 s at 2.8 s per round. */
export const WINDOW_ROUNDS = 10n
/** A single wallet can never get more than this share of the supply from the window. */
export const WINDOW_WALLET_SHARE_BPS = 200n
/** Smallest deposit accepted in the window (0.1 ALGO), against dust and box spam. */
export const MIN_WINDOW_DEPOSIT = 100_000n

export function isWindowOpen(launchRound: bigint, round: bigint): boolean {
  if (round < launchRound) throw new CurveError('INVALID_STATE', 'round before launch')
  return round - launchRound < WINDOW_ROUNDS
}

/**
 * Largest gross deposit per wallet: what it costs to buy WINDOW_WALLET_SHARE_BPS of the
 * supply from the fresh curve. The window price is at least the fresh price (a bigger buy has
 * a worse average price), so a capped wallet never gets more than that share.
 */
export function windowWalletCap(p: CurveParams, f: FeeConfig): bigint {
  const tokensLeft = p.supply - floorDiv(p.supply * WINDOW_WALLET_SHARE_BPS, BPS)
  // Net ALGO that leaves at least `tokensLeft` in the curve: k / (V + net) >= tokensLeft.
  const net = floorDiv(p.virtualAlgo * p.supply, tokensLeft) - p.virtualAlgo
  // Largest gross whose net (gross minus the fee, rounded up) is still <= net.
  return floorDiv(net * BPS, BPS - f.feeBps)
}

/** Executes all window deposits as one buy on the fresh curve. */
export function settleWindow(p: CurveParams, f: FeeConfig, s: CurveState, totalDeposits: bigint): BuyQuote {
  if (s.realAlgo !== 0n || s.tokenReserve !== p.supply) {
    throw new CurveError('INVALID_STATE', 'the window settles on the fresh curve only')
  }
  return quoteBuy(p, f, s, totalDeposits)
}

export interface WindowShare {
  readonly tokens: bigint
  readonly refund: bigint
}

/** One depositor's share of the settled window, floored. */
export function windowShare(settlement: BuyQuote, totalDeposits: bigint, deposit: bigint): WindowShare {
  if (totalDeposits <= 0n || deposit < 0n || deposit > totalDeposits) {
    throw new CurveError('INVALID_STATE', 'deposit out of range')
  }
  return {
    tokens: floorDiv(settlement.tokensOut * deposit, totalDeposits),
    refund: floorDiv(settlement.refund * deposit, totalDeposits),
  }
}

/** Average price paid in the window, as microAlgo per token base unit (num / den). */
export function windowPrice(settlement: BuyQuote): { num: bigint; den: bigint } {
  return { num: settlement.algoSpent, den: settlement.tokensOut }
}

