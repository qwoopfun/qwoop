/**
 * The Qwoop Window (docs/RULES.md §4): fixed cases and properties.
 *  - everyone in the window pays the same price (up to one base unit of rounding)
 *  - shares never add up to more than was bought, and the dust is below one unit per depositor
 *  - a capped wallet never gets more than 2% of the supply
 *  - settling is exactly one buy of all deposits on the fresh curve
 */
import fc from 'fast-check'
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
  quoteBuy,
  settleWindow,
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

  it('settles only on the fresh curve', () => {
    const after = quoteBuy(P, F, initialState(P), 10n * ALGO).next
    expect(() => settleWindow(P, F, after, 10n * ALGO)).toThrow(CurveError)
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
