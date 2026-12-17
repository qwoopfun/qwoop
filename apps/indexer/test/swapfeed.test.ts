import { describe, expect, it } from 'vitest'
import { SwapFeed } from '../src/market.js'
import type { ChainTxn } from '../src/scan.js'

// The hand-over of the Tinyman swaps from the launchpad's pass to the Terminal (market.ts).

const tx = (id: string, round: number) => ({ id, confirmedRound: BigInt(round) }) as unknown as ChainTxn
const ids = (r: { txns: ChainTxn[] } | null) => r?.txns.map((t) => t.id)

function clock(start = 0) {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

describe('SwapFeed', () => {
  it('gives the rounds it holds, up to the last one asked for', () => {
    const c = clock()
    const f = new SwapFeed({ now: c.now })
    f.publish(100n, 110n, [tx('a', 100), tx('b', 105), tx('c', 110), tx('late', 111)])
    // a transaction outside the complete range is never held (its round was not complete)
    expect(f.held).toEqual({ from: 100n, to: 110n, txns: 3 })
    expect(f.take(100n, 120n)).toEqual({ to: 110n, txns: [tx('a', 100), tx('b', 105), tx('c', 110)] })
    expect(f.take(101n, 107n)).toEqual({ to: 107n, txns: [tx('b', 105)] })
    // nothing past what it holds yet: to is below from, so the caller waits
    expect(f.take(111n, 200n)).toEqual({ to: 110n, txns: [] })
  })

  it('refuses a start it does not hold, and anything once the launchpad stopped feeding it', () => {
    const c = clock()
    const f = new SwapFeed({ now: c.now, freshMs: 30_000 })
    expect(f.take(1n, 10n)).toBeNull()
    f.publish(100n, 110n, [tx('a', 100)])
    expect(f.take(99n, 120n)).toBeNull()
    expect(f.take(112n, 120n)).toBeNull()
    c.advance(30_001)
    expect(f.take(100n, 120n)).toBeNull()
    // a pass that read nothing complete still says the launchpad is alive
    f.publish(111n, 110n, [])
    expect(f.take(100n, 120n)).toEqual({ to: 110n, txns: [tx('a', 100)] })
  })

  it('a pass that reads the tail again replaces those rounds and extends the rest, never duplicating', () => {
    const c = clock()
    const f = new SwapFeed({ now: c.now })
    f.publish(100n, 110n, [tx('a', 100), tx('b', 108), tx('c', 110)])
    // the next pass starts 8 rounds back (its rescan) and reads to 120; round 108 now has two swaps
    f.publish(103n, 120n, [tx('b', 108), tx('b2', 108), tx('c', 110), tx('d', 115)])
    expect(f.held).toEqual({ from: 100n, to: 120n, txns: 5 })
    expect(ids(f.take(100n, 200n))).toEqual(['a', 'b', 'b2', 'c', 'd'])
    // a lagging pass that completes less than before keeps the rounds it did not read again
    f.publish(113n, 114n, [])
    expect(ids(f.take(100n, 200n))).toEqual(['a', 'b', 'b2', 'c', 'd'])
    expect(f.held.to).toBe(120n)
  })

  it('a pass that does not join what it holds starts afresh', () => {
    const c = clock()
    const f = new SwapFeed({ now: c.now })
    f.publish(100n, 110n, [tx('a', 100)])
    f.publish(500n, 510n, [tx('z', 505)])
    expect(f.held).toEqual({ from: 500n, to: 510n, txns: 1 })
    expect(f.take(100n, 110n)).toBeNull()
  })

  it('keeps at most keepRounds rounds, and forgets what the Terminal has', () => {
    const c = clock()
    const f = new SwapFeed({ now: c.now, keepRounds: 10n })
    f.publish(1n, 25n, [tx('a', 3), tx('b', 16), tx('c', 25)])
    expect(f.held).toEqual({ from: 16n, to: 25n, txns: 2 })
    f.forget(20n)
    expect(f.held).toEqual({ from: 20n, to: 25n, txns: 1 })
    // forgetting backwards changes nothing
    f.forget(5n)
    expect(f.held.from).toBe(20n)
    expect(f.take(19n, 30n)).toBeNull()
  })
})
