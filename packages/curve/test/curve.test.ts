import { describe, expect, it } from 'vitest'
import {
  CurveError,
  DEFAULT_FEES,
  DEFAULT_PARAMS,
  curveTokens,
  graduationReserve,
  graduationSplit,
  initialState,
  marketCapMicroAlgo,
  product,
  quoteBuy,
  quoteSell,
  splitFee,
} from '../src/index.js'

const P = DEFAULT_PARAMS
const F = DEFAULT_FEES
const ALGO = 1_000_000n
const TOKEN = 1_000_000n

describe('curve shape (Pons proportions)', () => {
  it('sells ~71.43% of supply on the curve', () => {
    const sold = curveTokens(P)
    // 5/7 of supply
    expect(sold).toBe(P.supply - graduationReserve(P))
    expect(sold * 10_000n / P.supply).toBe(7142n)
  })

  it('starts at a market cap equal to the virtual reserve', () => {
    expect(marketCapMicroAlgo(P, initialState(P))).toBe(16_000n * ALGO)
  })

  it('completes at exactly targetAlgo raised (within rounding)', () => {
    const q = quoteBuy(P, F, initialState(P), 1_000_000n * ALGO)
    expect(q.completesCurve).toBe(true)
    expect(q.next.tokenReserve).toBe(graduationReserve(P))
    const raised = q.next.realAlgo
    expect(raised >= P.targetAlgo).toBe(true)
    expect(raised - P.targetAlgo <= 1n * ALGO / 1000n).toBe(true) // < 0.001 ALGO of rounding
    expect(q.refund > 0n).toBe(true)
  })

  it('opens the pool at the price where the curve ended, locking ~8.2% of supply', () => {
    const end = quoteBuy(P, F, initialState(P), 1_000_000n * ALGO).next
    const g = graduationSplit(P, end, 0n)
    // pool price = poolAlgo / poolTokens ~ x / y at the end of the curve
    const x = P.virtualAlgo + end.realAlgo
    const lhs = g.poolAlgo * end.tokenReserve
    const rhs = x * g.poolTokens
    expect(lhs >= rhs).toBe(true) // pool price >= curve end price (floored tokens)
    expect(lhs - rhs <= x).toBe(true) // and off by at most one base unit
    expect(g.poolTokens * 10_000n / P.supply).toBe(2040n)
    expect(g.lockedTokens * 10_000n / P.supply).toBe(816n)
  })
})

describe('fees', () => {
  it('takes 1% on a buy, split 60/30/10', () => {
    const q = quoteBuy(P, F, initialState(P), 100n * ALGO)
    expect(q.fee.creator).toBe(600_000n)
    expect(q.fee.platform).toBe(300_000n)
    expect(q.fee.liquidity).toBe(100_000n)
    expect(q.netAlgo).toBe(99n * ALGO)
  })

  it('sends rounding remainders to the coin liquidity fund', () => {
    const s = splitFee(7n, F)
    expect(s.creator + s.platform + s.liquidity).toBe(7n)
    expect(s.liquidity >= 1n).toBe(true)
  })

  it('takes 1% on a sell', () => {
    const bought = quoteBuy(P, F, initialState(P), 1_000n * ALGO)
    const q = quoteSell(P, F, bought.next, bought.tokensOut)
    const fee = q.fee.creator + q.fee.platform + q.fee.liquidity
    expect(fee).toBe((q.grossAlgo + 99n) / 100n)
    expect(q.algoOut + fee).toBe(q.grossAlgo)
  })
})

describe('rejections', () => {
  it('rejects zero and dust amounts', () => {
    expect(() => quoteBuy(P, F, initialState(P), 0n)).toThrow(CurveError)
    expect(() => quoteBuy(P, F, initialState(P), 1n)).toThrow(CurveError)
  })

  it('rejects selling more than was bought', () => {
    const bought = quoteBuy(P, F, initialState(P), 10n * ALGO)
    expect(() => quoteSell(P, F, bought.next, bought.tokensOut + 1n)).toThrow(/cannot sell more/)
  })

  it('rejects trading on a completed curve', () => {
    const end = quoteBuy(P, F, initialState(P), 1_000_000n * ALGO).next
    expect(() => quoteBuy(P, F, end, 1n * ALGO)).toThrow(/complete/)
    expect(() => quoteSell(P, F, end, 1n * TOKEN)).toThrow(/complete/)
  })

  it('sells on a completed curve once the exit is open, with the same formula, and still splits for graduation', () => {
    const end = quoteBuy(P, F, initialState(P), 1_000_000n * ALGO).next
    const q = quoteSell(P, F, end, 1_000n * TOKEN, { exitOpen: true })
    expect(q.algoOut).toBeGreaterThan(0n)
    expect(q.next.tokenReserve).toBe(end.tokenReserve + 1_000n * TOKEN)
    expect(product(P, q.next) >= product(P, end)).toBe(true)
    expect(() => graduationSplit(P, q.next, 0n)).toThrow(/not complete/)
    const g = graduationSplit(P, q.next, 0n, { afterExit: true })
    expect(g.poolAlgo).toBe(q.next.realAlgo)
    expect(g.poolTokens + g.lockedTokens).toBe(q.next.tokenReserve)
  })

  it('keeps k after a full curve', () => {
    const s0 = initialState(P)
    const end = quoteBuy(P, F, s0, 1_000_000n * ALGO).next
    expect(product(P, end) >= product(P, s0)).toBe(true)
  })
})
