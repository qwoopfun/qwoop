import { describe, expect, it } from 'vitest'
import { type BalancesAbove, type Holding, PAGE, topHolders, withCustody } from '../src/holders.js'

/** A fake indexer over a list of balances, counting the pages asked for. */
function fake(balances: Holding[]) {
  const calls: bigint[] = []
  const above: BalancesAbove = async (min, limit) => {
    calls.push(min)
    const rows = balances.filter((b) => b.amount > min).sort((a, b) => a.address.localeCompare(b.address))
    return { rows: rows.slice(0, limit), more: rows.length > limit }
  }
  return { above, calls }
}
const addr = (i: number) => `H${String(i).padStart(57, '0')}`

describe('topHolders', () => {
  it('reads a small token in one page and sorts it', async () => {
    const f = fake([{ address: addr(1), amount: 5n }, { address: addr(2), amount: 50n }, { address: addr(3), amount: 0n }, { address: addr(4), amount: 7n }])
    const r = await topHolders(f.above, 1_000n, 2)
    expect(r).toEqual({ holders: [{ address: addr(2), amount: 50n }, { address: addr(4), amount: 7n }], complete: true, round: 0n })
    expect(f.calls).toHaveLength(1)
  })

  it('finds the true top 20 of thousands of holders in a few pages', async () => {
    // 5,000 holders: amounts spread over many orders of magnitude, a few whales
    const balances: Holding[] = Array.from({ length: 5_000 }, (_, i) => ({ address: addr(i), amount: BigInt(((i * 7919) % 5_000) + 1) * 1_000n }))
    balances.push({ address: addr(9_001), amount: 10n ** 12n }, { address: addr(9_002), amount: 3n * 10n ** 11n })
    const total = balances.reduce((s, b) => s + b.amount, 0n)
    const f = fake(balances)
    const r = await topHolders(f.above, total, 20)
    const truth = [...balances].sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : a.address.localeCompare(b.address))).slice(0, 20)
    expect(r.holders).toEqual(truth)
    expect(r.complete).toBe(false)
    expect(f.calls.length).toBeLessThanOrEqual(14)
  })

  it('stops at the probe limit with what it found', async () => {
    // every holder equal: no threshold splits them, the search gives up cleanly
    const balances = Array.from({ length: PAGE * 3 }, (_, i) => ({ address: addr(i), amount: 1_000n }))
    const f = fake(balances)
    const r = await topHolders(f.above, 300_000n, 20)
    expect(r.holders).toEqual([])
    expect(f.calls.length).toBeLessThanOrEqual(14)
  })
})

describe('topHolders round', () => {
  it('keeps the round of the page its holders came from, never that of a later probe it threw away', async () => {
    const balances: Holding[] = Array.from({ length: 5_000 }, (_, i) => ({ address: addr(i), amount: BigInt(((i * 7919) % 5_000) + 1) * 1_000n }))
    const total = balances.reduce((s, b) => s + b.amount, 0n)
    let round = 100n
    const kept: { round: bigint; more: boolean }[] = []
    const above: BalancesAbove = async (min, limit) => {
      const rows = balances.filter((b) => b.amount > min).sort((a, b) => a.address.localeCompare(b.address))
      // a new round every page
      const page = { rows: rows.slice(0, limit), more: rows.length > limit, round: round++ }
      kept.push({ round: page.round, more: page.more })
      return page
    }
    const r = await topHolders(above, total, 20)
    // the last page that had no more after it is the one the holders came from
    const from = kept.filter((p) => !p.more).at(-1)!.round
    expect(r.round).toBe(from)
    expect(kept.at(-1)!.round).toBeGreaterThanOrEqual(from)
  })
})

describe('withCustody', () => {
  const L = addr(99)
  const F = addr(98)
  const locker = (owners: [string, bigint][]) => ({ address: L, kind: 'locker' as const, owners: new Map(owners) })
  it('gives the Locker\'s tokens back to their owners, also to owners not in the list, and re-sorts', () => {
    const list = [{ address: L, amount: 300n }, { address: addr(1), amount: 100n }, { address: addr(2), amount: 50n }]
    expect(withCustody(list, [locker([[addr(2), 120n], [addr(3), 160n]])], true)).toEqual({
      holders: [
        { address: addr(2), amount: 170n, locked: 120n, inApp: 0n },
        { address: addr(3), amount: 160n, locked: 160n, inApp: 0n },
        { address: addr(1), amount: 100n, locked: 0n, inApp: 0n },
        { address: L, amount: 20n, locked: 0n, inApp: 0n }, // sent to the Locker without a lock
      ],
      skewed: false,
    })
  })
  it('gives a factory\'s unclaimed tokens back too, and keeps the rest as its own', () => {
    const list = [{ address: F, amount: 500n }, { address: addr(1), amount: 100n }]
    const r = withCustody(list, [{ address: F, kind: 'app', owners: new Map([[addr(1), 50n], [addr(4), 200n]]) }], true)
    expect(r.holders).toEqual([
      { address: F, amount: 250n, locked: 0n, inApp: 0n },
      { address: addr(4), amount: 200n, locked: 0n, inApp: 200n },
      { address: addr(1), amount: 150n, locked: 0n, inApp: 50n },
    ])
  })
  it('leaves no custodian row when its owners account for all it holds, and keeps the cut at n', () => {
    const r = withCustody([{ address: L, amount: 100n }, { address: addr(1), amount: 10n }], [locker([[addr(2), 100n]])], true, 1)
    expect(r.holders).toEqual([{ address: addr(2), amount: 100n, locked: 100n, inApp: 0n }])
  })
  it('counts nothing twice when the database is ahead of the chain list (skewed)', () => {
    // the chain list has not seen the lock yet: the whale still holds 400 in its wallet, the Locker 0
    const list = [{ address: addr(1), amount: 400n }, { address: addr(2), amount: 50n }]
    const r = withCustody(list, [locker([[addr(1), 400n]])], true)
    expect(r).toEqual({ holders: [{ address: addr(1), amount: 400n, locked: 0n, inApp: 0n }, { address: addr(2), amount: 50n, locked: 0n, inApp: 0n }], skewed: true })
    // off a partial list the Locker holds at most the smallest amount shown
    expect(withCustody(list, [locker([[addr(3), 50n]])], false).skewed).toBe(false)
    expect(withCustody(list, [locker([[addr(3), 51n]])], false).skewed).toBe(true)
    // and more than its row on the list is impossible too
    expect(withCustody([{ address: L, amount: 10n }], [locker([[addr(3), 11n]])], false).skewed).toBe(true)
  })
  it('skips empty locks and a lock owned by the Locker itself, and lists everyone by default', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ address: addr(i + 1), amount: BigInt(100 + i) }))
    const r = withCustody(many, [locker([[addr(50), 0n], [L, 5n]])], true)
    expect(r.holders).toHaveLength(30)
    expect(r.skewed).toBe(false)
  })
  it('changes nothing without a custodian, and breaks ties by address', () => {
    expect(withCustody([{ address: addr(2), amount: 5n }, { address: addr(1), amount: 5n }], [], true).holders).toEqual([
      { address: addr(1), amount: 5n, locked: 0n, inApp: 0n },
      { address: addr(2), amount: 5n, locked: 0n, inApp: 0n },
    ])
  })
})
