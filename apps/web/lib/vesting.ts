import * as C from '@qwoop/curve'
import type { ChainCurve, ChainWindowShare } from './chain'

/**
 * Window vesting on qwoop-factory/2 launches: a depositor's share unlocks 25% when the Window
 * settles (right after it closes) and the rest linearly over 48 h (packages/curve windowVested, the
 * math the factory runs). Launches on the earlier factory (1.1, where $QWOOP lives) hand out the
 * whole share at once. The numbers here come from the chain (the curve box and the depositor's
 * share box), the same state the factory reads, so they never depend on the API.
 */

/** How a launch's Window shares vest, as the API describes the launch (null: no vesting). */
export interface VestingTerms {
  readonly instantBps: number
  readonly seconds: number
  /** Block time the vesting starts (the settlement), null before it. */
  readonly startsAt: number | null
  readonly endsAt: number | null
}

/** One depositor's share at a moment, in base units. */
export interface ShareVesting {
  readonly share: bigint
  /** Tokens of the share sold on the curve or claimed as the ASA so far. */
  readonly released: bigint
  /** Unlocked so far (released or not). */
  readonly vested: bigint
  /** Unlocked and not released: what a sell may use, or a claim send after graduation. */
  readonly available: bigint
  /** Not unlocked yet. */
  readonly locked: bigint
  readonly opened: boolean
  /** When the whole share is unlocked (unix seconds). */
  readonly endsAt: number
}

/**
 * The block clock runs a little behind the browser's: amounts the user is about to sign are taken
 * this much earlier, so a sell of "all unlocked" never asks for tokens the factory has not unlocked yet.
 */
export const VEST_CLOCK_MARGIN_S = 30

/** A share's state at `now` (unix seconds); null before the Window settled or on a 1.1 launch. */
export function shareVesting(curve: ChainCurve, box: ChainWindowShare, now: number): ShareVesting | null {
  if (curve.settledAt === null || !curve.settled || curve.settledAt === 0n || curve.windowDeposits === 0n) return null
  const share = (curve.windowTokens * box.deposit) / curve.windowDeposits
  const vested = C.windowVested(share, curve.settledAt, BigInt(Math.max(0, Math.floor(now))))
  const top = vested > box.released ? vested : box.released
  return {
    share,
    released: box.released,
    vested,
    available: vested > box.released ? vested - box.released : 0n,
    locked: share > top ? share - top : 0n,
    opened: box.opened,
    endsAt: Number(C.windowVestEnd(curve.settledAt)),
  }
}

/**
 * What a holder of a qwoop-factory/2 launch can sell on the curve, or claim after graduation, out of
 * the API's position: `inApp` counts the whole opened share (WindowClaimed adds it once, sells take
 * from it), so the part still vesting comes off; a share not opened yet is not in `inApp`, and the
 * sell or the claim opens it first, so its unlocked part comes on.
 */
export function freeInApp(inApp: bigint, v: ShareVesting | null): bigint {
  if (v === null) return inApp
  const plain = v.opened ? inApp - (v.share - v.released) : inApp
  return (plain > 0n ? plain : 0n) + v.available
}

/** "25% when the Window settles, the rest over 48 hours", from the terms the API states. */
export function vestingWords(t: Pick<VestingTerms, 'instantBps' | 'seconds'>): string {
  const pct = t.instantBps / 100
  const hours = t.seconds / 3600
  return `${pct}% unlocks when the Window settles, right after it closes, and the rest unlocks linearly over the next ${hours} hours`
}
