/**
 * Property tests on the curve math (docs/RULES.md §2-3):
 *  - k never decreases
 *  - tokens are conserved: holders + curve reserve = supply
 *  - ALGO is conserved: everything paid in = real reserve + accrued fees + everything paid out
 *  - nobody gets out more than they put in (round trips lose money)
 *  - fees are exactly 1%, split 60/30/10 without negative shares
 *  - solvency: every holder can always sell everything back (bank run)
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  type CurveParams,
  type CurveState,
  CurveError,
  DEFAULT_FEES,
  DEFAULT_PARAMS,
  bpsOfCeil,
  graduationReserve,
  GRADUATION_REWARD,
  graduationSplit,
  initialState,
  isComplete,
  product,
  quoteBuy,
  quoteSell,
} from '../src/index.js'

const F = DEFAULT_FEES
const ALGO = 1_000_000n
const TRADERS = 5

type Op =
  | { kind: 'buy'; trader: number; algo: bigint }
  | { kind: 'sell'; trader: number; fractionBps: bigint }

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant('buy' as const),
    trader: fc.integer({ min: 0, max: TRADERS - 1 }),
    // from dust to more than the whole curve
    algo: fc.oneof(fc.bigInt({ min: 1n, max: 10n * ALGO }), fc.bigInt({ min: 1n, max: 60_000n * ALGO })),
  }),
  fc.record({
    kind: fc.constant('sell' as const),
    trader: fc.integer({ min: 0, max: TRADERS - 1 }),
    fractionBps: fc.bigInt({ min: 1n, max: 10_000n }),
  }),
)

// Smaller curves too, so that graduation and edge cases are hit often.
const paramsArb: fc.Arbitrary<CurveParams> = fc.oneof(
  fc.constant(DEFAULT_PARAMS),
  fc
    .record({
      supplyTokens: fc.bigInt({ min: 1_000n, max: 10_000_000_000n }),
      targetAlgo: fc.bigInt({ min: 1n, max: 100_000n }),
      ratioBps: fc.bigInt({ min: 1_000n, max: 10_000n }),
    })
    .map(({ supplyTokens, targetAlgo, ratioBps }) => ({
      supply: supplyTokens * 1_000_000n,
      targetAlgo: targetAlgo * ALGO,
      virtualAlgo: (targetAlgo * ALGO * ratioBps) / 10_000n || 1n,
    })),
)

interface Ledger {
  state: CurveState
  holdings: bigint[]
  paidIn: bigint
  paidOut: bigint
  fees: bigint
  spentBy: bigint[]
  receivedBy: bigint[]
}

/** Each share is non-negative and none exceeds its nominal share by more than one micro unit. */
function expectFeeShares(fee: { creator: bigint; platform: bigint; liquidity: bigint }): void {
  const total = fee.creator + fee.platform + fee.liquidity
  expect(fee.creator >= 0n && fee.platform >= 0n && fee.liquidity >= 0n).toBe(true)
  expect(fee.creator <= (total * F.creatorShareBps) / 10_000n).toBe(true)
  expect(fee.platform <= (total * F.platformShareBps) / 10_000n).toBe(true)
}

function apply(p: CurveParams, l: Ledger, op: Op): void {
  const k0 = product(p, l.state)
  if (op.kind === 'buy') {
    if (isComplete(p, l.state)) return
    let q
    try {
      q = quoteBuy(p, F, l.state, op.algo)
    } catch (e) {
      if (e instanceof CurveError && (e.code === 'FEES_EXCEED_INPUT' || e.code === 'ZERO_AMOUNT')) return
      throw e
    }
    const feeTotal = q.fee.creator + q.fee.platform + q.fee.liquidity
    expectFeeShares(q.fee)
    expect(feeTotal).toBe(bpsOfCeil(q.algoSpent, F.feeBps))
    expect(q.algoSpent + q.refund).toBe(op.algo)
    expect(q.netAlgo + feeTotal).toBe(q.algoSpent)
    l.state = q.next
    l.holdings[op.trader]! += q.tokensOut
    l.paidIn += q.algoSpent
    l.fees += feeTotal
    l.spentBy[op.trader]! += q.algoSpent
  } else {
    if (isComplete(p, l.state)) return
    const amount = (l.holdings[op.trader]! * op.fractionBps) / 10_000n
    if (amount === 0n) return
    let q
    try {
      q = quoteSell(p, F, l.state, amount)
    } catch (e) {
      if (e instanceof CurveError && e.code === 'ZERO_AMOUNT') return
      throw e
    }
    const feeTotal = q.fee.creator + q.fee.platform + q.fee.liquidity
    expectFeeShares(q.fee)
    expect(feeTotal).toBe(bpsOfCeil(q.grossAlgo, F.feeBps))
    l.state = q.next
    l.holdings[op.trader]! -= amount
    l.paidOut += q.algoOut
    l.fees += feeTotal
    l.receivedBy[op.trader]! += q.algoOut
  }
  // k never decreases
  expect(product(p, l.state) >= k0).toBe(true)
}

function checkInvariants(p: CurveParams, l: Ledger): void {
  const held = l.holdings.reduce((a, b) => a + b, 0n)
  expect(held + l.state.tokenReserve).toBe(p.supply)
  expect(l.state.tokenReserve >= graduationReserve(p)).toBe(true)
  expect(l.state.tokenReserve <= p.supply).toBe(true)
  expect(l.state.realAlgo >= 0n).toBe(true)
  // ALGO conservation: the contract holds exactly reserve + fees
  expect(l.paidIn - l.paidOut).toBe(l.state.realAlgo + l.fees)
}

function newLedger(p: CurveParams): Ledger {
  return {
    state: initialState(p),
    holdings: Array(TRADERS).fill(0n),
    paidIn: 0n,
    paidOut: 0n,
    fees: 0n,
    spentBy: Array(TRADERS).fill(0n),
    receivedBy: Array(TRADERS).fill(0n),
  }
}

describe('curve properties', () => {
  it('keeps k, tokens and ALGO conserved over random trade sequences', () => {
    fc.assert(
      fc.property(paramsArb, fc.array(opArb, { maxLength: 60 }), (p, ops) => {
        const l = newLedger(p)
        for (const op of ops) {
          apply(p, l, op)
          checkInvariants(p, l)
        }
      }),
      { numRuns: 2_000 },
    )
  })

  it('stays solvent: everyone can sell everything back, and nobody ends up with a profit', () => {
    fc.assert(
      fc.property(paramsArb, fc.array(opArb, { maxLength: 40 }), (p, ops) => {
        const l = newLedger(p)
        for (const op of ops) apply(p, l, op)
        if (isComplete(p, l.state)) return // graduated: exit is on the pool
        for (let t = 0; t < TRADERS; t++) {
          if (l.holdings[t]! > 0n) apply(p, l, { kind: 'sell', trader: t, fractionBps: 10_000n })
        }
        checkInvariants(p, l)
        // Holdings left are only dust that cannot be sold for one microAlgo.
        // With everybody out, the traders as a group lost at least the fees.
        expect(l.paidOut <= l.paidIn).toBe(true)
        expect(l.state.realAlgo >= 0n).toBe(true)
      }),
      { numRuns: 2_000 },
    )
  })

  it('never pays more on an immediate round trip than was spent', () => {
    fc.assert(
      fc.property(
        paramsArb,
        fc.array(opArb, { maxLength: 20 }),
        fc.bigInt({ min: 1n, max: 60_000n * ALGO }),
        (p, ops, algo) => {
          const l = newLedger(p)
          for (const op of ops) apply(p, l, op)
          if (isComplete(p, l.state)) return
          let buy
          try {
            buy = quoteBuy(p, F, l.state, algo)
          } catch {
            return
          }
          if (buy.completesCurve) return
          let sell
          try {
            sell = quoteSell(p, F, buy.next, buy.tokensOut)
          } catch {
            return
          }
          expect(sell.algoOut < buy.algoSpent).toBe(true)
        },
      ),
      { numRuns: 3_000 },
    )
  })

  it('gives more tokens for more ALGO (monotonic quotes)', () => {
    fc.assert(
      fc.property(paramsArb, fc.bigInt({ min: 1n, max: 50_000n * ALGO }), fc.bigInt({ min: 1n, max: 1_000n * ALGO }), (p, a, extra) => {
        const s = initialState(p)
        let q1, q2
        try {
          q1 = quoteBuy(p, F, s, a)
          q2 = quoteBuy(p, F, s, a + extra)
        } catch {
          return
        }
        expect(q2.tokensOut >= q1.tokensOut).toBe(true)
      }),
      { numRuns: 2_000 },
    )
  })

  it('splits graduation without creating tokens or moving the price down', () => {
    fc.assert(
      fc.property(paramsArb, fc.bigInt({ min: 0n, max: 100_000n * ALGO }), (p, fund) => {
        const end = quoteBuy(p, F, initialState(p), p.targetAlgo * 10n + 1_000n * ALGO).next
        expect(isComplete(p, end)).toBe(true)
        const g = graduationSplit(p, end, fund)
        expect(g.poolTokens + g.lockedTokens).toBe(end.tokenReserve)
        expect(g.poolTokens >= 0n && g.lockedTokens >= 0n).toBe(true)
        // pool price (poolAlgo / poolTokens) >= curve end price (x / y)
        const x = p.virtualAlgo + end.realAlgo
        expect(g.poolAlgo * end.tokenReserve >= x * g.poolTokens).toBe(true)
        // the reward comes out of the fund first, the rest is pooled or left unused
        expect(g.reward).toBe(fund < GRADUATION_REWARD ? fund : GRADUATION_REWARD)
        expect(g.reward + g.poolAlgo - end.realAlgo + g.unusedLiquidityFund).toBe(fund)
      }),
      { numRuns: 2_000 },
    )
  })
})
