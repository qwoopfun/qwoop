import { ROUND_TIMES } from './round-times.js'

/**
 * A mainnet round's time without a call: interpolated between anchors 250,000 rounds apart (minutes
 * of error at most), and past the last anchor extrapolated from `latest` (the scan's own round and
 * clock) or at 2.8 s a round.
 */
export function roundTime(round: bigint, latest?: { round: bigint; at: Date }): Date {
  const r = Number(round)
  const t = ROUND_TIMES
  const last = t[t.length - 1]!
  if (r >= last[0]) {
    if (latest && latest.round > BigInt(last[0])) {
      const span = Number(latest.round) - last[0]
      const secs = latest.at.getTime() / 1000 - last[1]
      return new Date((last[1] + ((r - last[0]) * secs) / span) * 1000)
    }
    return new Date((last[1] + (r - last[0]) * 2.8) * 1000)
  }
  let lo = 0
  let hi = t.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (t[mid]![0] <= r) lo = mid
    else hi = mid
  }
  const [r0, s0] = t[lo]!
  const [r1, s1] = t[hi]!
  if (r <= r0) return new Date(s0 * 1000)
  return new Date((s0 + ((r - r0) * (s1 - s0)) / (r1 - r0)) * 1000)
}
