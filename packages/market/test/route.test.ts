import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { pactSwapOut } from '../src/pact.js'
import { MIN_SPLIT_GAIN_BPS, MIN_SPLIT_LEG_BPS, bestSplit, pactLeg, splitShares, tinymanLeg } from '../src/route.js'
import { tinymanSwapOut } from '../src/tinyman.js'

const ALGO = 1_000_000n

/** Random pools of one token: Tinyman at its own fee, Pact at its fee and manager cut, prices within 10x of each other. */
const pools = fc.record({
  tAlgo: fc.bigInt({ min: 50n * ALGO, max: 10_000_000n * ALGO }),
  pAlgo: fc.bigInt({ min: 50n * ALGO, max: 10_000_000n * ALGO }),
  price: fc.bigInt({ min: 1n, max: 1_000_000n }),
  skewBps: fc.bigInt({ min: 1_000n, max: 100_000n }),
  tFee: fc.bigInt({ min: 1n, max: 100n }),
  pFee: fc.bigInt({ min: 0n, max: 100n }),
  pManager: fc.constantFrom(0n, 0n, 0n, 2_500n, 5_000n),
})
type Pools = typeof pools extends fc.Arbitrary<infer T> ? T : never
const legsOf = (p: Pools, buy: boolean) => {
  const tm = { reserveAlgo: p.tAlgo, reserveAsset: p.tAlgo * p.price, feeBps: p.tFee }
  const pc = { reserveAlgo: p.pAlgo, reserveAsset: (p.pAlgo * p.price * p.skewBps) / 10_000n, swapFeeBps: p.pFee, managerFeeBps: p.pManager }
  return { tm, pc, a: tinymanLeg(tm, buy), b: pactLeg(pc, buy) }
}
/** An input in the pools' own unit: up to twice the smaller pool's side. */
const inputFor = (p: Pools, buy: boolean, frac: bigint) => {
  const { tm, pc } = legsOf(p, buy)
  const side = buy ? (tm.reserveAlgo < pc.reserveAlgo ? tm.reserveAlgo : pc.reserveAlgo) : tm.reserveAsset < pc.reserveAsset ? tm.reserveAsset : pc.reserveAsset
  const x = (side * frac) / 10_000n
  return x > 10n ? x : 10n
}

describe('bestSplit: Tinyman + Pact', () => {
  it('never pays less than the best single pool, and its legs add up exactly to the input (property)', () => {
    fc.assert(
      fc.property(pools, fc.boolean(), fc.bigInt({ min: 1n, max: 20_000n }), (p, buy, frac) => {
        const { a, b } = legsOf(p, buy)
        const amountIn = inputFor(p, buy, frac)
        const single = a(amountIn) > b(amountIn) ? a(amountIn) : b(amountIn)
        const r = bestSplit(a, b, amountIn, { minGainBps: 0n, minLegIn: 0n })
        if (r === null) return
        expect(r.aIn + r.bIn).toBe(amountIn)
        expect(r.aIn).toBeGreaterThan(0n)
        expect(r.bIn).toBeGreaterThan(0n)
        // the outputs are the pools' own exact integers, not an estimate
        expect(r.aOut).toBe(a(r.aIn))
        expect(r.bOut).toBe(b(r.bIn))
        expect(r.out).toBe(r.aOut + r.bOut)
        expect(r.single).toBe(single)
        expect(r.out).toBeGreaterThan(single)
      }),
      { numRuns: 400 },
    )
  })

  it('finds the best split to within the pools’ rounding (property, against a 2,000-point grid)', () => {
    fc.assert(
      fc.property(pools, fc.boolean(), fc.bigInt({ min: 100n, max: 20_000n }), (p, buy, frac) => {
        const { a, b } = legsOf(p, buy)
        const amountIn = inputFor(p, buy, frac)
        const r = bestSplit(a, b, amountIn, { minGainBps: 0n, minLegIn: 0n })
        const got = r?.out ?? (a(amountIn) > b(amountIn) ? a(amountIn) : b(amountIn))
        let grid = 0n
        for (let k = 0n; k <= 2_000n; k++) {
          const x = (amountIn * k) / 2_000n
          const v = a(x) + b(amountIn - x)
          if (v > grid) grid = v
        }
        // concave only up to the pools' integer rounding, so the ternary search can stop on a rounding
        // plateau a few base units off: at most 4 units plus 0.1 ppm of the output under the grid's best
        // (seen: 8 units on 1.13e9, 50/50 ALGO pools, price 40, skew 2308 bps)
        expect(got + 4n + grid / 10_000_000n).toBeGreaterThanOrEqual(grid)
      }),
      { numRuns: 200 },
    )
  })

  it('is never chosen under the gain threshold, and each leg keeps its minimum share (property)', () => {
    fc.assert(
      fc.property(pools, fc.boolean(), fc.bigInt({ min: 1n, max: 20_000n }), fc.bigInt({ min: 0n, max: 200n }), (p, buy, frac, minGainBps) => {
        const { a, b } = legsOf(p, buy)
        const amountIn = inputFor(p, buy, frac)
        const r = bestSplit(a, b, amountIn, { minGainBps })
        const free = bestSplit(a, b, amountIn, { minGainBps: 0n })
        if (r === null) {
          // refused only when the best split (same leg rule) gains less than the threshold
          if (free !== null) expect((free.out - free.single) * 10_000n).toBeLessThan(free.single * minGainBps)
          return
        }
        expect((r.out - r.single) * 10_000n).toBeGreaterThanOrEqual(r.single * minGainBps)
        const minLeg = (amountIn * MIN_SPLIT_LEG_BPS) / 10_000n
        expect(r.aIn).toBeGreaterThanOrEqual(minLeg)
        expect(r.bIn).toBeGreaterThanOrEqual(minLeg)
      }),
      { numRuns: 400 },
    )
  })

  it('does not split a small trade on deep pools (the gain is under 0.05%)', () => {
    // 10 ALGO into two pools of 100,000 ALGO at the same price and fee
    const tm = { reserveAlgo: 100_000n * ALGO, reserveAsset: 100_000n * ALGO * 50n, feeBps: 36n }
    const pc = { reserveAlgo: 100_000n * ALGO, reserveAsset: 100_000n * ALGO * 50n, swapFeeBps: 36n, managerFeeBps: 0n }
    expect(bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), 10n * ALGO)).toBeNull()
    // with no threshold there is a (tiny) gain, so the default threshold is what stops it
    const free = bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), 10n * ALGO, { minGainBps: 0n })
    expect(free).not.toBeNull()
    expect((free!.out - free!.single) * 10_000n).toBeLessThan(free!.single * MIN_SPLIT_GAIN_BPS)
  })

  it('does not split when the gain is under the extra network fee', () => {
    const tm = { reserveAlgo: 1_000n * ALGO, reserveAsset: 1_000n * ALGO, feeBps: 36n }
    const pc = { reserveAlgo: 1_000n * ALGO, reserveAsset: 1_000n * ALGO, swapFeeBps: 36n, managerFeeBps: 0n }
    const r = bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), 100n * ALGO)
    expect(r).not.toBeNull()
    const gain = r!.out - r!.single
    expect(bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), 100n * ALGO, { minGainOut: gain + 1n })).toBeNull()
    expect(bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), 100n * ALGO, { minGainOut: gain })).not.toBeNull()
  })

  it('does not split when a pool is far off the other one’s price', () => {
    // Pact prices the token 3x dearer: every ALGO belongs on Tinyman
    const tm = { reserveAlgo: 1_000n * ALGO, reserveAsset: 3_000n * ALGO, feeBps: 36n }
    const pc = { reserveAlgo: 1_000n * ALGO, reserveAsset: 1_000n * ALGO, swapFeeBps: 36n, managerFeeBps: 0n }
    expect(bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), 10n * ALGO)).toBeNull()
  })

  it('matches the 18 Dec data for goETH: ~1,000 ALGO, mostly on Tinyman, a gain of a few tenths of a percent', () => {
    // reserves of 18 Dec, both at 0.36%, the same price
    const tm = { reserveAlgo: 46_650n * ALGO, reserveAsset: 46_650n * 1_000n, feeBps: 36n }
    const pc = { reserveAlgo: 11_158n * ALGO, reserveAsset: 11_158n * 1_000n, swapFeeBps: 36n, managerFeeBps: 0n }
    const toPool = 990n * ALGO // 1,000 ALGO less the 1% Terminal fee
    const r = bestSplit(tinymanLeg(tm, true), pactLeg(pc, true), toPool)
    expect(r).not.toBeNull()
    const [tPct, pPct] = splitShares(r!.aIn, r!.bIn)
    expect(tPct).toBeGreaterThanOrEqual(75)
    expect(tPct).toBeLessThanOrEqual(88)
    expect(tPct + pPct).toBe(100)
    const gainBps = ((r!.out - r!.single) * 10_000n) / r!.single
    expect(gainBps).toBeGreaterThanOrEqual(10n)
    expect(gainBps).toBeLessThanOrEqual(60n)
    // and the legs are exactly what each pool pays
    expect(r!.aOut).toBe(tinymanSwapOut(tm, true, r!.aIn, 36n))
    expect(r!.bOut).toBe(pactSwapOut(pc, true, r!.bIn))
  })

  it('splits sells the same way', () => {
    const tm = { reserveAlgo: 20_000n * ALGO, reserveAsset: 20_000n * ALGO, feeBps: 36n }
    const pc = { reserveAlgo: 10_000n * ALGO, reserveAsset: 10_000n * ALGO, swapFeeBps: 36n, managerFeeBps: 0n }
    const r = bestSplit(tinymanLeg(tm, false), pactLeg(pc, false), 2_000n * ALGO)
    expect(r).not.toBeNull()
    expect(splitShares(r!.aIn, r!.bIn)[0]).toBeGreaterThan(55)
  })

  it('refuses inputs too small to split', () => {
    const tm = { reserveAlgo: 1_000n * ALGO, reserveAsset: 1_000n * ALGO, feeBps: 36n }
    expect(bestSplit(tinymanLeg(tm, true), tinymanLeg(tm, true), 1n)).toBeNull()
    expect(bestSplit(tinymanLeg(tm, true), tinymanLeg(tm, true), 0n)).toBeNull()
  })

  it('splitShares rounds to whole percent that add up to 100', () => {
    expect(splitShares(60n, 40n)).toEqual([60, 40])
    expect(splitShares(2n, 1n)).toEqual([67, 33])
    expect(splitShares(0n, 0n)).toEqual([0, 0])
  })
})
