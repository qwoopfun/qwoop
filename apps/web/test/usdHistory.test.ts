import type { Candle } from '@qwoop/market'
import { describe, expect, it } from 'vitest'
import { usdConverter } from '../lib/usdHistory'

const c = (time: number, open: number, close: number, high = Math.max(open, close), low = Math.min(open, close)): Candle => ({ time, open, high, low, close, volume: 1n }) as Candle

describe('usdConverter', () => {
  // ALGO falls from $0.125 to $0.10: a dollar costs 8, then 10 ALGO
  const usdc = [c(0, 8, 8), c(900, 8, 9), c(1800, 9, 10)]

  it('USDC itself stays at a dollar while ALGO moves', () => {
    const usd = usdConverter(usdc, [], 0.1)
    for (const x of usdc) {
      expect(usd(x).open).toBeCloseTo(1, 9)
      expect(usd(x).close).toBeCloseTo(1, 9)
    }
  })

  it('a token flat in ALGO falls in dollars with ALGO', () => {
    const usd = usdConverter(usdc, [], 0.1)
    expect(usd(c(0, 100, 100)).close).toBeCloseTo(12.5, 9)
    expect(usd(c(1800, 100, 100)).close).toBeCloseTo(10, 9)
  })

  it('a bucket USDC did not trade in keeps its last close; older ones read the daily candles; the newest the live price', () => {
    const usd = usdConverter([c(86_400, 10, 10), c(90_000, 10, 20)], [c(0, 4, 5)], 0.04)
    expect(usd(c(87_300, 1, 1)).k).toBeCloseTo(0.1, 9)
    expect(usd(c(100, 1, 1)).k).toBeCloseTo(0.2, 9)
    expect(usd(c(90_000, 1, 1)).k).toBe(0.04)
    expect(usd(c(95_000, 1, 1)).k).toBe(0.04)
  })

  it('without USDC candles, the live price for all; the wick always covers the body', () => {
    expect(usdConverter([], [], 0.1)(c(5, 10, 20))).toMatchObject({ open: 1, close: 2, k: 0.1 })
    const x = usdConverter(usdc, [], 0.1)(c(1800, 100, 100, 101, 99))
    expect(x.high).toBeGreaterThanOrEqual(Math.max(x.open, x.close))
    expect(x.low).toBeLessThanOrEqual(Math.min(x.open, x.close))
  })
})
