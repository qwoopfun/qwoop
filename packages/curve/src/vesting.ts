/**
 * Window vesting (factory `qwoop-factory/2`, 6 Dec 2026): a window depositor's tokens unlock over
 * time instead of all at once, so a farm of wallets that bought the window cannot dump the whole
 * window on the market minutes after it.
 *
 * The clock starts when the window settles (the block timestamp of the settlement), the moment a
 * window share becomes usable: from then on it can be sold on the curve, and claimed as the ASA
 * after graduation. WINDOW_VEST_INSTANT_BPS of the share is unlocked at once; the rest unlocks
 * linearly over WINDOW_VEST_SECONDS. Every amount is floored, and at the end the whole share is
 * unlocked exactly. The factory mirrors this function; the contract tests compare both.
 *
 * Launches on the earlier factories (`qwoop-factory/1`, `/1.1`) have no vesting.
 */

import { BPS, floorDiv } from './math.js'
import { CurveError } from './curve.js'

/** Share of a window depositor's tokens unlocked as soon as the window settles: 25%. */
export const WINDOW_VEST_INSTANT_BPS = 2_500n
/** The other 75% unlocks linearly over this long after the settlement, by block timestamp: 48 h. */
export const WINDOW_VEST_SECONDS = 172_800n

/**
 * Tokens of a window share of `share` base units unlocked at block timestamp `now`, for a window
 * that settled at `settledAt`. Never more than `share`, never decreasing in `now`, exactly `share`
 * from settledAt + WINDOW_VEST_SECONDS on. A `now` before the settlement counts as the settlement.
 */
export function windowVested(share: bigint, settledAt: bigint, now: bigint): bigint {
  if (share < 0n || settledAt < 0n || now < 0n) throw new CurveError('INVALID_STATE', 'negative input')
  const instant = floorDiv(share * WINDOW_VEST_INSTANT_BPS, BPS)
  const elapsed = now > settledAt ? now - settledAt : 0n
  if (elapsed >= WINDOW_VEST_SECONDS) return share
  return instant + floorDiv((share - instant) * elapsed, WINDOW_VEST_SECONDS)
}

/** When a window that settled at `settledAt` is fully unlocked (a block timestamp). */
export function windowVestEnd(settledAt: bigint): bigint {
  return settledAt + WINDOW_VEST_SECONDS
}
