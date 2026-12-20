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

/** One page of holders with more than `min` base units: the rows, whether more were left out, and the round it was read at, if said. */
export type BalancesAbove = (min: bigint, limit: number) => Promise<{ rows: Holding[]; more: boolean; round?: bigint }>

export const PAGE = 100
const MAX_PROBES = 14

/**
 * The top `n` holders (amount > 0), biggest first, found with at most MAX_PROBES pages. `complete`
 * says the search saw every holder (a token with at most one page of them). The holders all come
 * from one page: `round` is the round that page was read at (0n when the indexer did not say), never
 * that of a later probe the search threw away.
 */
export async function topHolders(above: BalancesAbove, total: bigint, n = 20): Promise<{ holders: Holding[]; complete: boolean; round: bigint }> {
  const sort = (rows: Holding[]) => rows.filter((r) => r.amount > 0n).sort((a, b) => (a.amount === b.amount ? a.address.localeCompare(b.address) : a.amount > b.amount ? -1 : 1))
  let probes = 1
  const all = await above(0n, PAGE)
  if (!all.more) return { holders: sort(all.rows).slice(0, n), complete: true, round: all.round ?? 0n }
  // a threshold with too many above it (lo) and one with at most a page above it (hi, rows known)
  let lo = 0n
  let hi = total
  let best: Holding[] = []
  let bestRound = 0n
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
    bestRound = r.round ?? 0n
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
      bestRound = r.round ?? 0n
    }
  }
  return { holders: sort(best).slice(0, n), complete: false, round: bestRound }
}

/** A holding with the parts of it a Qwoop contract keeps for its owner. */
export interface HoldingWithLocks extends Holding {
  /** Base units in the Qwoop Locker, included in `amount`. */
  readonly locked: bigint
  /** Base units the launch's factory keeps for the owner (bought on the curve, not claimed yet), included in `amount`. */
  readonly inApp: bigint
}

/** A contract account that keeps tokens for their owners: what each owner has in it. */
export interface Custodian {
  readonly address: string
  readonly kind: 'locker' | 'app'
  readonly owners: ReadonlyMap<string, bigint>
}

/**
 * The top holders with what Qwoop's contracts keep for their owners given back to them: the Locker's
 * open locks (Jeremy on TG, 20 Dec: a lock must not hide a holder) and a launch's unclaimed curve
 * tokens in its factory (Neon, 20 Dec: an unclaimed whale can claim and sell in one group). Each
 * custodian's row is replaced by its owners' amounts, each added to its owner (who may not be in the
 * list at all); what it holds beyond them stays as its row.
 *
 * The list comes from the chain's indexer and the owners from Qwoop's database, which can be a few
 * rounds apart: a custodian whose owners add up to more than it can hold on the list is left as it is
 * (nothing counted twice) and `skewed` says so, for the caller to keep the answer only briefly. Biggest
 * first (ties by address), all of them unless `n` is given.
 */
export function withCustody(holders: readonly Holding[], custodians: readonly Custodian[], complete: boolean, n = Number.POSITIVE_INFINITY): { holders: HoldingWithLocks[]; skewed: boolean } {
  const by = new Map<string, { amount: bigint; locked: bigint; inApp: bigint }>()
  for (const h of holders) by.set(h.address, { amount: h.amount, locked: 0n, inApp: 0n })
  // the smallest amount the list shows: a custodian off the list holds at most that much (any, when the list is every holder)
  const floor = holders.length === 0 ? 0n : holders.reduce((m, h) => (h.amount < m ? h.amount : m), holders[0]!.amount)
  let skewed = false
  for (const c of custodians) {
    let given = 0n
    for (const [owner, amount] of c.owners) if (amount > 0n && owner !== c.address) given += amount
    if (given === 0n) continue
    const row = by.get(c.address)
    const held = row?.amount ?? 0n
    const room = row !== undefined ? held : complete ? 0n : floor
    if (given > room) {
      skewed = true
      continue
    }
    for (const [owner, amount] of c.owners) {
      if (amount <= 0n || owner === c.address) continue
      const o = by.get(owner) ?? { amount: 0n, locked: 0n, inApp: 0n }
      by.set(owner, { amount: o.amount + amount, locked: o.locked + (c.kind === 'locker' ? amount : 0n), inApp: o.inApp + (c.kind === 'app' ? amount : 0n) })
    }
    if (row !== undefined) {
      if (held > given) by.set(c.address, { ...row, amount: held - given })
      else by.delete(c.address)
    }
  }
  const list = [...by]
    .map(([address, v]) => ({ address, amount: v.amount, locked: v.locked, inApp: v.inApp }))
    .sort((a, b) => (a.amount === b.amount ? (a.address < b.address ? -1 : a.address > b.address ? 1 : 0) : a.amount > b.amount ? -1 : 1))
    .slice(0, n)
  return { holders: list, skewed }
}
