import { Uint64 } from '@algorandfoundation/algorand-typescript'
import { TestExecutionContext } from '@algorandfoundation/algorand-typescript-testing'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { EXEC_DEPOSIT, FEE_BPS, MAX_ORDER_SECONDS, MIN_ORDER_ALGO, QwoopOrders, feeOf, sellPoolMin } from '../smart_contracts/qwoop_orders/contract.algo'

/**
 * Offline tests for QwoopOrders: the fee and limit math over random amounts (fast-check), the
 * constants Lucian decided (Dec 15), and the version. Fills, cancels, expiries, the reserve and
 * the group attacks run on LocalNet against Tinyman v2 (integration/orders.localnet.test.ts).
 */

const ctx = new TestExecutionContext()
const n = (v: unknown): bigint => BigInt((v as { valueOf(): bigint | number }).valueOf())
const MAX_U64 = 2n ** 64n - 1n

afterEach(() => ctx.reset())

describe('QwoopOrders math', () => {
  it('keeps the constants decided on Dec 15', () => {
    expect(n(FEE_BPS)).toBe(100n)
    expect(n(MAX_ORDER_SECONDS)).toBe(30n * 86_400n)
    expect(n(EXEC_DEPOSIT)).toBe(10_000n)
    expect(n(MIN_ORDER_ALGO)).toBe(1_000_000n)
  })

  it('the fee is 1% rounded down, never more than the amount', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 60n }), (a) => {
        const fee = n(feeOf(Uint64(a)))
        expect(fee).toBe((a * 100n) / 10_000n)
        expect(fee).toBeLessThanOrEqual(a)
      }),
      { numRuns: 2_000 },
    )
  })

  it('a sell that gets at least sellPoolMin from the pool leaves the owner at least minOut after the fee', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1_000_000n, max: 2n ** 56n }), fc.bigInt({ min: 0n, max: 2n ** 40n }), (minOut, extra) => {
        const poolMin = n(sellPoolMin(Uint64(minOut)))
        // at the bound and anywhere above it
        for (const x of [poolMin, poolMin + extra]) {
          if (x > MAX_U64) continue
          const owner = x - n(feeOf(Uint64(x)))
          expect(owner).toBeGreaterThanOrEqual(minOut)
        }
        // and it is the smallest such output: one unit less can leave the owner short
        const below = poolMin - 1n
        expect(below - (below * 100n) / 10_000n).toBeLessThanOrEqual(minOut)
      }),
      { numRuns: 2_000 },
    )
  })

  it('sellPoolMin never overflows for any sell the contract accepts', () => {
    // the largest ALGO amount that can exist (10 billion ALGO in microALGO) is far below 2^64 × 0.99
    const big = 10n ** 16n
    expect(n(sellPoolMin(Uint64(big)))).toBe((big * 10_000n + 9_899n) / 9_900n)
  })
})

describe('QwoopOrders', () => {
  it('reports its version', () => {
    const c = ctx.contract.create(QwoopOrders)
    expect(c.version()).toBe('qwoop-orders/1')
  })
})
