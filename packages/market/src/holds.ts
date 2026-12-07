/**
 * Window shares whose claim qwoop.fun holds back until a date. The contracts are immutable and let
 * anyone claim at any time: this is only what the site and its transaction builder offer, shown to
 * the holder with the date. The share stays in the contract, whole, in the holder's name.
 *
 * $QWOOP (factory 3802288143, launch 0) launched before the factory that vests Window shares; its
 * Window claims open on qwoop.fun with the token locks, so a holder can claim and lock in one go.
 */
export interface WindowClaimHold {
  readonly factory: bigint
  readonly launchId: bigint
  /** ISO time the site starts offering the claim again. */
  readonly until: string
}

export const WINDOW_CLAIM_HOLDS: readonly WindowClaimHold[] = [{ factory: 3802288143n, launchId: 0n, until: '2026-12-10T16:00:00Z' }]

/** The date a launch's Window claims open on qwoop.fun again, or null when they are not held (now or any more). */
export function windowClaimHold(factory: bigint, launchId: bigint, now: number = Date.now()): Date | null {
  const h = WINDOW_CLAIM_HOLDS.find((x) => x.factory === factory && x.launchId === launchId)
  if (!h) return null
  const until = new Date(h.until)
  return until.getTime() > now ? until : null
}
