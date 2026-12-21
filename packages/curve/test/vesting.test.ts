/**
 * Window vesting (qwoop-factory/2): fixed edge cases and properties.
 *  - 25% at the settlement, the rest linear over 48 h, floored, exactly the share at the end
 *  - never more than the share, never decreasing in time
 *  - any sequence of claims (each one "unlocked now minus already claimed") adds up to the share
 *    exactly once the 48 h are over, and never to more at any moment
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  CurveError,
  DEFAULT_FEES,
  DEFAULT_PARAMS,
  WINDOW_VEST_INSTANT_BPS,
  WINDOW_VEST_SECONDS,
  initialState,
  settleWindow,
  windowShare,
  windowVestEnd,
  windowVested,
  windowWalletCap,
} from '../src/index.js'

const T0 = 1_765_000_000n
const CAP = windowWalletCap(DEFAULT_PARAMS, DEFAULT_FEES)

describe('windowVested: the constants', () => {
  it('unlocks 25% at once and the rest over 48 hours', () => {
    expect(WINDOW_VEST_INSTANT_BPS).toBe(2_500n)
    expect(WINDOW_VEST_SECONDS).toBe(48n * 3600n)
    expect(windowVestEnd(T0)).toBe(T0 + 172_800n)
  })
})

describe('windowVested: edges', () => {
  const share = 6_543_210_987_654n // an odd share, so every floor matters

  it('gives exactly floor(25%) at the settlement, and the same for a time before it', () => {
    expect(windowVested(share, T0, T0)).toBe((share * 2_500n) / 10_000n)
    expect(windowVested(share, T0, T0 - 1n)).toBe((share * 2_500n) / 10_000n)
    expect(windowVested(share, T0, 0n)).toBe((share * 2_500n) / 10_000n)
  })

  it('grows by the linear part one second later, floored', () => {
    const instant = (share * 2_500n) / 10_000n
    expect(windowVested(share, T0, T0 + 1n)).toBe(instant + (share - instant) / 172_800n)
  })

  it('is half of the rest at 24 h', () => {
    const instant = (share * 2_500n) / 10_000n
    expect(windowVested(share, T0, T0 + 86_400n)).toBe(instant + (share - instant) / 2n)
  })

  it('is one floor below the share just before 48 h, and the whole share at 48 h and after', () => {
    const before = windowVested(share, T0, T0 + 172_799n)
    expect(before).toBeLessThan(share)
    const instant = (share * 2_500n) / 10_000n
    expect(before).toBe(instant + ((share - instant) * 172_799n) / 172_800n)
    expect(windowVested(share, T0, T0 + 172_800n)).toBe(share)
    expect(windowVested(share, T0, T0 + 172_801n)).toBe(share)
    expect(windowVested(share, T0, T0 + 10n ** 9n)).toBe(share)
  })

  it('handles a share of 0, 1, 3 and 4 base units (the 25% floors to nothing below 4)', () => {
    expect(windowVested(0n, T0, T0)).toBe(0n)
    expect(windowVested(0n, T0, T0 + 999_999n)).toBe(0n)
    expect(windowVested(1n, T0, T0)).toBe(0n)
    expect(windowVested(1n, T0, T0 + 172_799n)).toBe(0n)
    expect(windowVested(1n, T0, T0 + 172_800n)).toBe(1n)
    expect(windowVested(3n, T0, T0)).toBe(0n)
    expect(windowVested(4n, T0, T0)).toBe(1n)
    expect(windowVested(3n, T0, T0 + 172_800n)).toBe(3n)
  })

  it('handles a capped wallet share (just under 2% of the supply) without overflow', () => {
    const q = settleWindow(DEFAULT_PARAMS, DEFAULT_FEES, initialState(DEFAULT_PARAMS), CAP * 20n)
    const s = windowShare(q, CAP * 20n, CAP).tokens
    expect(s).toBeGreaterThan(0n)
    expect(windowVested(s, T0, T0)).toBe((s * 2_500n) / 10_000n)
    expect(windowVested(s, T0, T0 + 172_800n)).toBe(s)
    // the whole supply as one share still fits the formula
    expect(windowVested(DEFAULT_PARAMS.supply, T0, T0 + 172_800n)).toBe(DEFAULT_PARAMS.supply)
  })

  it('rejects negative inputs', () => {
    expect(() => windowVested(-1n, T0, T0)).toThrow(CurveError)
    expect(() => windowVested(1n, -1n, T0)).toThrow(CurveError)
    expect(() => windowVested(1n, T0, -1n)).toThrow(CurveError)
  })
})

describe('windowVested: properties', () => {
  const share = fc.bigInt({ min: 0n, max: DEFAULT_PARAMS.supply })
  const offset = fc.bigInt({ min: -1_000n, max: 400_000n })

  it('is between floor(25%) and the share, and never decreases in time', () => {
    fc.assert(
      fc.property(share, offset, offset, (s, a, b) => {
        const [t1, t2] = a <= b ? [a, b] : [b, a]
        const v1 = windowVested(s, T0, T0 + t1)
        const v2 = windowVested(s, T0, T0 + t2)
        expect(v1).toBeGreaterThanOrEqual((s * 2_500n) / 10_000n)
        expect(v2).toBeLessThanOrEqual(s)
        expect(v2).toBeGreaterThanOrEqual(v1)
      }),
      { numRuns: 2_000 },
    )
  })

  it('pays a share exactly once over any sequence of claims: never more than unlocked, all of it after 48 h', () => {
    fc.assert(
      fc.property(share, fc.array(fc.bigInt({ min: 0n, max: 200_000n }), { maxLength: 30 }), (s, times) => {
        let claimed = 0n
        for (const t of [...times].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))) {
          const unlocked = windowVested(s, T0, T0 + t)
          const got = unlocked - claimed
          expect(got).toBeGreaterThanOrEqual(0n)
          claimed += got
          expect(claimed).toBeLessThanOrEqual(unlocked)
          expect(claimed).toBeLessThanOrEqual(s)
        }
        claimed += windowVested(s, T0, T0 + WINDOW_VEST_SECONDS) - claimed
        expect(claimed).toBe(s)
      }),
      { numRuns: 1_000 },
    )
  })
})
