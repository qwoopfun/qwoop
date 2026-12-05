/**
 * The biggest holders of any token, for the Terminal's token page. The Algorand indexer lists an
 * asset's balances in address order only, with a "more than X" filter; so the search looks for a
 * balance X with at most one page of holders above it (and as many as it can get), then sorts them.
 * A dozen requests at most, and the API keeps the answer for a few minutes.
 */

export interface Holding {
  readonly address: string
  readonly amount: bigint
}

/** One page of holders with more than `min` base units: the rows, and whether more were left out. */
export type BalancesAbove = (min: bigint, limit: number) => Promise<{ rows: Holding[]; more: boolean }>

export const PAGE = 100
const MAX_PROBES = 14

/**
 * The top `n` holders (amount > 0), biggest first, found with at most MAX_PROBES pages. `complete`
 * says the search saw every holder (a token with at most one page of them).
 */
export async function topHolders(above: BalancesAbove, total: bigint, n = 20): Promise<{ holders: Holding[]; complete: boolean }> {
  const sort = (rows: Holding[]) => rows.filter((r) => r.amount > 0n).sort((a, b) => (a.amount === b.amount ? a.address.localeCompare(b.address) : a.amount > b.amount ? -1 : 1))
  let probes = 1
  const all = await above(0n, PAGE)
  if (!all.more) return { holders: sort(all.rows).slice(0, n), complete: true }
  // a threshold with too many above it (lo) and one with at most a page above it (hi, rows known)
  let lo = 0n
  let hi = total
  let best: Holding[] = []
  // steps of ten down from the total, then halving between the last two
  for (let t = total / 10n; t > 0n && probes < MAX_PROBES; t /= 10n) {
    const r = await above(t, PAGE)
    probes++
    if (r.more) {
      lo = t
      break
    }
    hi = t
    best = r.rows
    if (best.length >= n) break
  }
  while (best.length < n && hi - lo > 1n && probes < MAX_PROBES) {
    const mid = (lo + hi) / 2n
    const r = await above(mid, PAGE)
    probes++
    if (r.more) lo = mid
    else {
      hi = mid
      best = r.rows
    }
  }
  return { holders: sort(best).slice(0, n), complete: false }
}
