/**
 * The Qwoop Window (docs/RULES.md §4): everyone who deposits in the first WINDOW_ROUNDS rounds
 * pays the same price.
 *
 * The creator's first buy is not part of the window: it runs inside the launch call itself, on
 * the fresh curve, from the start price, with the normal fee, capped like a window wallet, and
 * its tokens stay locked until graduation (quoteCreatorBuy). The creator cannot deposit in the
 * window.
 *
 * Inside the window a buy is only a deposit. When the window closes, all deposits execute as
 * one buy on the curve as the creator's first buy left it (the fresh curve when the creator
 * bought nothing), with the normal fee, and every depositor gets a pro-rata share of the
 * tokens (and of the refund, if the deposits overshoot the end of the curve).
 * Shares are floored: the dust (less than one base unit per depositor) stays in the contract
 * and is claimable by nobody.
 */

import { BPS, floorDiv } from './math.js'
import {
  type BuyQuote,
  type CurveParams,
  type CurveState,
  type FeeConfig,
  CurveError,
  initialState,
  isComplete,
  product,
  quoteBuy,
} from './curve.js'

/** Rounds the window stays open, counting the launch round: ~28 s at 2.8 s per round. */
export const WINDOW_ROUNDS = 10n
/** A single wallet can never get more than this share of the supply from the window. */
export const WINDOW_WALLET_SHARE_BPS = 200n
/** Smallest deposit accepted in the window (0.1 ALGO), against dust and box spam. Also the smallest creator's first buy. */
export const MIN_WINDOW_DEPOSIT = 100_000n

export function isWindowOpen(launchRound: bigint, round: bigint): boolean {
  if (round < launchRound) throw new CurveError('INVALID_STATE', 'round before launch')
  return round - launchRound < WINDOW_ROUNDS
}

/**
 * Largest gross deposit per wallet, and largest creator's first buy: what it costs to buy
 * WINDOW_WALLET_SHARE_BPS of the supply from the fresh curve. The creator buys on the fresh
 * curve, so the cap gives the creator at most that share. The window settles after the
 * creator's buy, at a price at least the fresh one (a later and bigger buy has a worse average
 * price), so a capped wallet never gets more than that share either (a bit less when the
 * creator bought first).
 */
export function windowWalletCap(p: CurveParams, f: FeeConfig): bigint {
  const tokensLeft = p.supply - floorDiv(p.supply * WINDOW_WALLET_SHARE_BPS, BPS)
  // Net ALGO that leaves at least `tokensLeft` in the curve: k / (V + net) >= tokensLeft.
  const net = floorDiv(p.virtualAlgo * p.supply, tokensLeft) - p.virtualAlgo
  // Largest gross whose net (gross minus the fee, rounded up) is still <= net.
  return floorDiv(net * BPS, BPS - f.feeBps)
}

/**
 * The creator's first buy, exactly as the factory's launch call executes it: one buy of `algoIn`
 * gross on the fresh curve, before the window opens, with the normal fee. It must be between
 * MIN_WINDOW_DEPOSIT and windowWalletCap(), so the creator never gets more than
 * WINDOW_WALLET_SHARE_BPS of the supply. Below the cap there is never a refund, and the buy can
 * never complete the curve (the factory asserts both).
 */
export function quoteCreatorBuy(p: CurveParams, f: FeeConfig, algoIn: bigint): BuyQuote {
  if (algoIn < MIN_WINDOW_DEPOSIT) throw new CurveError('BELOW_MINIMUM', 'buy below minimum')
  if (algoIn > windowWalletCap(p, f)) throw new CurveError('ABOVE_CAP', 'creator buy cap')
  const q = quoteBuy(p, f, initialState(p), algoIn)
  if (q.completesCurve) throw new CurveError('CURVE_COMPLETE', 'the first buy cannot complete the curve')
  return q
}

/**
 * Executes all window deposits as one buy on the curve as it stands when the window closes:
 * the fresh curve, or the curve right after the creator's first buy (no trade can happen
 * before the window settles). Rejects a complete curve and states no curve can reach.
 */
export function settleWindow(p: CurveParams, f: FeeConfig, s: CurveState, totalDeposits: bigint): BuyQuote {
  if (s.realAlgo < 0n || s.tokenReserve <= 0n || s.tokenReserve > p.supply) {
    throw new CurveError('INVALID_STATE', 'not a curve state')
  }
  // k never decreases: a state below the starting product cannot come from trades
  if (product(p, s) < p.virtualAlgo * p.supply) throw new CurveError('INVALID_STATE', 'not a curve state')
  if (isComplete(p, s)) throw new CurveError('CURVE_COMPLETE', 'curve already complete')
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

/**
 * Average price paid in the window, as microAlgo per token base unit (num / den). The same
 * function gives the average price of the creator's first buy (pass its quote): the window
 * price is at least the creator's, since the window buys after it, higher on the curve (on a
 * tiny supply the floored tokens can put it one base unit below; never on the default curve).
 */
export function windowPrice(settlement: BuyQuote): { num: bigint; den: bigint } {
  return { num: settlement.algoSpent, den: settlement.tokensOut }
}
