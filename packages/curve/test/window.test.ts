/**
 * The Qwoop Window (docs/RULES.md §4): fixed cases and properties.
 *  - everyone in the window pays the same price (up to one base unit of rounding)
 *  - shares never add up to more than was bought, and the dust is below one unit per depositor
 *  - a capped wallet never gets more than 2% of the supply
 *  - settling is exactly one buy of all deposits on the curve as the creator's first buy left it
 *  - the creator's first buy (at launch, before the window, on the fresh curve) gives at most 2%
 *    of the supply, and the window price is never below the creator's price
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  type CurveParams,
  CurveError,
  DEFAULT_FEES,
  DEFAULT_PARAMS,
  MIN_WINDOW_DEPOSIT,
  WINDOW_ROUNDS,
  initialState,
  isComplete,
  isWindowOpen,
  graduationReserve,
  product,
  quoteBuy,
  quoteCreatorBuy,
  quoteSell,
  settleWindow,
  windowPrice,
  windowShare,
  windowWalletCap,
} from '../src/index.js'

const P = DEFAULT_PARAMS
const F = DEFAULT_FEES
const ALGO = 1_000_000n

describe('window, fixed cases', () => {
  it('stays open for 10 rounds, counting the launch round', () => {
    const launch = 1_000n
    expect(isWindowOpen(launch, launch)).toBe(true)
    expect(isWindowOpen(launch, launch + WINDOW_ROUNDS - 1n)).toBe(true)
    expect(isWindowOpen(launch, launch + WINDOW_ROUNDS)).toBe(false)
    expect(() => isWindowOpen(launch, launch - 1n)).toThrow(CurveError)
  })

  it('caps a wallet at about 330 ALGO on the default curve', () => {
    const cap = windowWalletCap(P, F)
    expect(cap / ALGO).toBe(329n)
    // Buying the cap alone from the fresh curve gives at most 2% of the supply.
    const alone = quoteBuy(P, F, initialState(P), cap)
    expect(alone.tokensOut <= (P.supply * 2n) / 100n).toBe(true)
    // ...and one more ALGO would give more than 2%.
    const over = quoteBuy(P, F, initialState(P), cap + ALGO)
    expect(over.tokensOut > (P.supply * 2n) / 100n).toBe(true)
  })

  it('gives three equal depositors the same tokens', () => {
    const total = 300n * ALGO
    const s = settleWindow(P, F, initialState(P), total)
    const a = windowShare(s, total, 100n * ALGO)
    expect(a.tokens).toBe(s.tokensOut / 3n)
    expect(s.tokensOut - 3n * a.tokens < 3n).toBe(true)
  })

  it("settles on the curve as the creator's first buy left it", () => {
    const creator = quoteCreatorBuy(P, F, 10n * ALGO)
    const s = settleWindow(P, F, creator.next, 10n * ALGO)
    expect(s).toEqual(quoteBuy(P, F, creator.next, 10n * ALGO))
    // the same deposits buy fewer tokens than on the fresh curve
    expect(s.tokensOut < settleWindow(P, F, initialState(P), 10n * ALGO).tokensOut).toBe(true)
  })

  it('rejects a complete curve and states no curve can reach', () => {
    const complete = quoteBuy(P, F, initialState(P), 100_000n * ALGO).next
    expect(isComplete(P, complete)).toBe(true)
    expect(() => settleWindow(P, F, complete, 10n * ALGO)).toThrow(expect.objectContaining({ code: 'CURVE_COMPLETE' }))
    const bad = (s: { realAlgo: bigint; tokenReserve: bigint }) =>
      expect(() => settleWindow(P, F, s, 10n * ALGO)).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }))
    bad({ realAlgo: -1n, tokenReserve: P.supply })
    bad({ realAlgo: 0n, tokenReserve: P.supply + 1n })
    bad({ realAlgo: 0n, tokenReserve: 0n })
    // tokens out without ALGO in: below the starting product
    bad({ realAlgo: 0n, tokenReserve: P.supply - 1n })
    bad({ realAlgo: ALGO, tokenReserve: P.supply - P.supply / 10n })
  })
})

describe("creator's first buy, fixed cases", () => {
  const cap = windowWalletCap(P, F)

  it('is one buy on the fresh curve, between 0.1 ALGO and the cap (329.828901 ALGO)', () => {
    expect(cap).toBe(329_828_901n)
    for (const algo of [MIN_WINDOW_DEPOSIT, 50n * ALGO, cap]) {
      const q = quoteCreatorBuy(P, F, algo)
      expect(q).toEqual(quoteBuy(P, F, initialState(P), algo))
      expect(q.refund).toBe(0n)
      expect(q.completesCurve).toBe(false)
      expect(q.algoSpent).toBe(algo)
    }
    expect(quoteCreatorBuy(P, F, cap).tokensOut <= (P.supply * 2n) / 100n).toBe(true)
  })

  it('refuses a buy below the minimum or above the cap, like the factory', () => {
    expect(() => quoteCreatorBuy(P, F, 0n)).toThrow(expect.objectContaining({ code: 'BELOW_MINIMUM' }))
    expect(() => quoteCreatorBuy(P, F, MIN_WINDOW_DEPOSIT - 1n)).toThrow(expect.objectContaining({ code: 'BELOW_MINIMUM' }))
    expect(() => quoteCreatorBuy(P, F, cap + 1n)).toThrow(expect.objectContaining({ code: 'ABOVE_CAP' }))
    expect(() => quoteCreatorBuy(P, F, cap + 1n)).toThrow(CurveError)
  })

  it('pays the start price; a capped window wallet after it gets a bit less than 2% at a higher price', () => {
    const creator = quoteCreatorBuy(P, F, cap)
    const s = settleWindow(P, F, creator.next, cap)
    const share = windowShare(s, cap, cap)
    expect(share.tokens < creator.tokensOut).toBe(true)
    expect(share.tokens <= (P.supply * 2n) / 100n).toBe(true)
    // more than 1.9% still
    expect(share.tokens > (P.supply * 190n) / 10_000n).toBe(true)
    const c = windowPrice(creator)
    const w = windowPrice(s)
    expect(w.num * c.den > c.num * w.den).toBe(true)
  })
})

// Small curves too, so that a window can fill the whole curve and trigger refunds.
const paramsArb: fc.Arbitrary<CurveParams> = fc.oneof(
  fc.constant(DEFAULT_PARAMS),
  fc
    .record({
      supplyTokens: fc.bigInt({ min: 1_000n, max: 10_000_000_000n }),
      targetAlgo: fc.bigInt({ min: 1n, max: 5_000n }),
      ratioBps: fc.bigInt({ min: 1_000n, max: 10_000n }),
    })
    .map(({ supplyTokens, targetAlgo, ratioBps }) => ({
      supply: supplyTokens * ALGO,
      targetAlgo: targetAlgo * ALGO,
      virtualAlgo: (targetAlgo * ALGO * ratioBps) / 10_000n || 1n,
    })),
)

describe('window, properties', () => {
  it('charges everyone the same price and never hands out more than was bought', () => {
    fc.assert(
      fc.property(
        paramsArb,
        fc.array(fc.bigInt({ min: MIN_WINDOW_DEPOSIT, max: 400n * ALGO }), { minLength: 1, maxLength: 60 }),
        (p, deposits) => {
          const total = deposits.reduce((a, b) => a + b, 0n)
          let s
          try {
            s = settleWindow(p, F, initialState(p), total)
          } catch (e) {
            if (e instanceof CurveError && (e.code === 'ZERO_AMOUNT' || e.code === 'FEES_EXCEED_INPUT')) return
            throw e
          }
          expect(s.algoSpent + s.refund).toBe(total)
          let tokens = 0n
          let refund = 0n
          for (const d of deposits) {
            const share = windowShare(s, total, d)
            // Same price for all: share / deposit equals tokensOut / total, within one base unit.
            const exact = s.tokensOut * d
            expect(exact - share.tokens * total >= 0n).toBe(true)
            expect(exact - share.tokens * total < total).toBe(true)
            tokens += share.tokens
            refund += share.refund
          }
          const n = BigInt(deposits.length)
          expect(tokens <= s.tokensOut).toBe(true)
          expect(s.tokensOut - tokens < n).toBe(true)
          expect(refund <= s.refund).toBe(true)
          expect(s.refund - refund < n).toBe(true)
          if (s.refund > 0n) expect(isComplete(p, s.next)).toBe(true)
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it('never gives a capped wallet more than 2% of the supply', () => {
    fc.assert(
      fc.property(
        paramsArb,
        fc.array(fc.bigInt({ min: 0n, max: 10_000n }), { minLength: 1, maxLength: 40 }),
        (p, weightsBps) => {
          const cap = windowWalletCap(p, F)
          if (cap < MIN_WINDOW_DEPOSIT) return
          // Every depositor puts between the minimum and the cap.
          const deposits = weightsBps.map((w) => MIN_WINDOW_DEPOSIT + ((cap - MIN_WINDOW_DEPOSIT) * w) / 10_000n)
          const total = deposits.reduce((a, b) => a + b, 0n)
          let s
          try {
            s = settleWindow(p, F, initialState(p), total)
          } catch {
            return
          }
          for (const d of deposits) {
            expect(windowShare(s, total, d).tokens <= (p.supply * 200n) / 10_000n).toBe(true)
          }
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it('is never cheaper than buying the same amount alone right after the window', () => {
    fc.assert(
      fc.property(paramsArb, fc.bigInt({ min: MIN_WINDOW_DEPOSIT, max: 5_000n * ALGO }), (p, total) => {
        let s
        try {
          s = settleWindow(p, F, initialState(p), total)
        } catch {
          return
        }
        // The window is one buy: splitting it across wallets cannot beat buying it in one go.
        const single = quoteBuy(p, F, initialState(p), total)
        expect(s.tokensOut).toBe(single.tokensOut)
        expect(s.algoSpent).toBe(single.algoSpent)
      }),
      { numRuns: 1_000 },
    )
  })
})

/** A creator's first buy anywhere between the minimum and the cap, from a weight in bps. */
function creatorAmount(cap: bigint, weightBps: bigint): bigint {
  return MIN_WINDOW_DEPOSIT + ((cap - MIN_WINDOW_DEPOSIT) * weightBps) / 10_000n
}

// Tiny supplies on big curves too: a base unit is then worth a lot of ALGO, the worst case for rounding.
const creatorParamsArb: fc.Arbitrary<CurveParams> = fc.oneof(
  paramsArb,
  fc
    .record({
      supplyTokens: fc.bigInt({ min: 1_000n, max: 20_000n }),
      targetAlgo: fc.bigInt({ min: 1_000n, max: 100_000n }),
      ratioBps: fc.bigInt({ min: 1_000n, max: 10_000n }),
    })
    .map(({ supplyTokens, targetAlgo, ratioBps }) => ({
      supply: supplyTokens * ALGO,
      targetAlgo: targetAlgo * ALGO,
      virtualAlgo: (targetAlgo * ALGO * ratioBps) / 10_000n,
    })),
)

describe("creator's first buy, properties", () => {
  it('never gives the creator more than 2% of the supply, never refunds, never completes the curve', () => {
    fc.assert(
      fc.property(creatorParamsArb, fc.bigInt({ min: 0n, max: 10_000n }), (p, w) => {
        const cap = windowWalletCap(p, F)
        if (cap < MIN_WINDOW_DEPOSIT) {
          expect(() => quoteCreatorBuy(p, F, MIN_WINDOW_DEPOSIT)).toThrow(CurveError)
          return
        }
        const algo = creatorAmount(cap, w)
        let q
        try {
          q = quoteCreatorBuy(p, F, algo)
        } catch (e) {
          // a tiny curve where the minimum cannot buy one base unit
          if (e instanceof CurveError && e.code === 'ZERO_AMOUNT') return
          throw e
        }
        expect(q.tokensOut <= (p.supply * 200n) / 10_000n).toBe(true)
        expect(q.refund).toBe(0n)
        expect(q.algoSpent).toBe(algo)
        expect(q.completesCurve).toBe(false)
        expect(isComplete(p, q.next)).toBe(false)
      }),
      { numRuns: 3_000 },
    )
  })

  it('keeps every capped window wallet at 2% of the supply or less after the creator bought', () => {
    fc.assert(
      fc.property(
        creatorParamsArb,
        fc.bigInt({ min: 0n, max: 10_000n }),
        fc.array(fc.bigInt({ min: 0n, max: 10_000n }), { minLength: 1, maxLength: 40 }),
        (p, cw, weightsBps) => {
          const cap = windowWalletCap(p, F)
          if (cap < MIN_WINDOW_DEPOSIT) return
          let creator
          try {
            creator = quoteCreatorBuy(p, F, creatorAmount(cap, cw))
          } catch {
            return
          }
          const deposits = weightsBps.map((w) => creatorAmount(cap, w))
          const total = deposits.reduce((a, b) => a + b, 0n)
          let s
          try {
            s = settleWindow(p, F, creator.next, total)
          } catch (e) {
            if (e instanceof CurveError && (e.code === 'ZERO_AMOUNT' || e.code === 'FEES_EXCEED_INPUT')) return
            throw e
          }
          for (const d of deposits) {
            expect(windowShare(s, total, d).tokens <= (p.supply * 200n) / 10_000n).toBe(true)
          }
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it("charges the window at least the creator's price (up to one base unit of rounding)", () => {
    fc.assert(
      fc.property(
        creatorParamsArb,
        fc.bigInt({ min: 0n, max: 10_000n }),
        fc.bigInt({ min: MIN_WINDOW_DEPOSIT, max: 5_000n * ALGO }),
        (p, cw, total) => {
          const cap = windowWalletCap(p, F)
          if (cap < MIN_WINDOW_DEPOSIT) return
          let creator, s
          try {
            creator = quoteCreatorBuy(p, F, creatorAmount(cap, cw))
            s = settleWindow(p, F, creator.next, total)
          } catch {
            return
          }
          // average price, microAlgo per base unit: window algoSpent / tokens >= creator algoSpent / tokens.
          // Both buys round their tokens down, so on a tiny supply (a base unit worth ~100 microAlgo)
          // the creator's price can come out above the window's by one base unit, never more.
          const c = windowPrice(creator)
          const w = windowPrice(s)
          expect(w.num * (c.den + 1n) >= c.num * w.den).toBe(true)
          if (p === DEFAULT_PARAMS) expect(w.num * c.den > c.num * w.den).toBe(true)
        },
      ),
      { numRuns: 3_000 },
    )
  })

  it("charges the window strictly more than the creator on the default curve, for any first buy and window", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000n }),
        fc.bigInt({ min: MIN_WINDOW_DEPOSIT, max: 60_000n * ALGO }),
        (cw, total) => {
          const creator = quoteCreatorBuy(P, F, creatorAmount(windowWalletCap(P, F), cw))
          const s = settleWindow(P, F, creator.next, total)
          const c = windowPrice(creator)
          const w = windowPrice(s)
          expect(w.num * c.den > c.num * w.den).toBe(true)
        },
      ),
      { numRuns: 3_000 },
    )
  })

  it('rounds in favour of the curve: k grows, tokens and ALGO add up, and everyone can sell back at a loss', () => {
    fc.assert(
      fc.property(
        creatorParamsArb,
        fc.bigInt({ min: 0n, max: 10_000n }),
        fc.array(fc.bigInt({ min: MIN_WINDOW_DEPOSIT, max: 400n * ALGO }), { minLength: 1, maxLength: 30 }),
        (p, cw, deposits) => {
          const cap = windowWalletCap(p, F)
          if (cap < MIN_WINDOW_DEPOSIT) return
          const fresh = initialState(p)
          let creator, s
          const total = deposits.reduce((a, b) => a + b, 0n)
          try {
            creator = quoteCreatorBuy(p, F, creatorAmount(cap, cw))
            s = settleWindow(p, F, creator.next, total)
          } catch {
            return
          }
          // k never decreases
          expect(product(p, creator.next) >= product(p, fresh)).toBe(true)
          expect(product(p, s.next) >= product(p, creator.next)).toBe(true)
          // ALGO: the reserve is exactly what entered net of fees, and every fee is 1% rounded up
          expect(s.next.realAlgo).toBe(creator.netAlgo + s.netAlgo)
          const fee = (q: typeof s) => q.fee.creator + q.fee.platform + q.fee.liquidity
          expect(fee(creator) + creator.netAlgo).toBe(creator.algoSpent)
          expect(fee(s) + s.netAlgo).toBe(s.algoSpent)
          expect(fee(creator) * 10_000n >= creator.algoSpent * F.feeBps).toBe(true)
          // tokens: the creator + the window shares + the dust + the reserve = supply, shares floored
          const shares = deposits.map((d) => windowShare(s, total, d))
          const sharesTotal = shares.reduce((a, x) => a + x.tokens, 0n)
          expect(sharesTotal <= s.tokensOut).toBe(true)
          expect(creator.tokensOut + s.tokensOut + s.next.tokenReserve).toBe(p.supply)
          expect(s.next.tokenReserve >= graduationReserve(p)).toBe(true)
          // bank run: everyone sells everything back (through the 30-day exit if the window filled the curve)
          const exitOpen = isComplete(p, s.next)
          let state = s.next
          let paidOut = 0n
          for (const amount of [creator.tokensOut, ...shares.map((x) => x.tokens)]) {
            if (amount === 0n) continue
            let q
            try {
              q = quoteSell(p, F, state, amount, { exitOpen })
            } catch (e) {
              if (e instanceof CurveError && e.code === 'ZERO_AMOUNT') continue
              throw e
            }
            state = q.next
            paidOut += q.algoOut
          }
          expect(state.realAlgo >= 0n).toBe(true)
          expect(paidOut < creator.algoSpent + s.algoSpent).toBe(true)
        },
      ),
      { numRuns: 2_000 },
    )
  })
})
