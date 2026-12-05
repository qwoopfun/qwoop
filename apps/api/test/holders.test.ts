import { describe, expect, it } from 'vitest'
import { type BalancesAbove, type Holding, PAGE, topHolders } from '../src/holders.js'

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
    expect(r).toEqual({ holders: [{ address: addr(2), amount: 50n }, { address: addr(4), amount: 7n }], complete: true })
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
