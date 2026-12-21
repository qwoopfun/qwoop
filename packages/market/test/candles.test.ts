import * as C from '@qwoop/curve'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  type Print,
  CandleError,
  INTERVALS,
  applyPrint,
  buildCandles,
  bucketStart,
  curvePrice,
  curvePrint,
  launchPrice,
  marketCapAlgo,
} from '../src/index.js'

describe('prices', () => {
  it('starts every curve at 16,000 ALGO of market cap', () => {
    expect(launchPrice()).toBeCloseTo(16_000 / 1e9, 18)
    expect(marketCapAlgo(launchPrice())).toBeCloseTo(16_000, 6)
  })

  it('matches packages/curve spotPrice and market cap', () => {
    const q = C.quoteBuy(C.DEFAULT_PARAMS, C.DEFAULT_FEES, C.initialState(C.DEFAULT_PARAMS), 1_000_000_000n)
    const sp = C.spotPrice(C.DEFAULT_PARAMS, q.next)
    expect(curvePrice(q.next.realAlgo, q.next.tokenReserve)).toBeCloseTo(Number(sp.num) / Number(sp.den), 15)
    const mc = Number(C.marketCapMicroAlgo(C.DEFAULT_PARAMS, q.next)) / 1e6
    expect(marketCapAlgo(curvePrice(q.next.realAlgo, q.next.tokenReserve))).toBeCloseTo(mc, 3)
  })

  it('turns a trade event into a print at the spot price after it', () => {
    const p = curvePrint(
      {
        name: 'Traded',
        asset: 1n,
        trader: 'X',
        isBuy: true,
        algo: 5_000_000n,
        tokens: 1n,
        feeCreator: 0n,
        feePlatform: 0n,
        feeLiquidity: 0n,
        realAlgo: 4_000_000_000n,
        tokenReserve: 800_000_000_000_000n,
      },
      100,
    )
    expect(p).toEqual({ time: 100, price: 20_000 / 800_000_000, volume: 5_000_000n })
  })

  it("turns the creator's first buy at launch into a print, priced like packages/curve", () => {
    const P = C.DEFAULT_PARAMS
    const q = C.quoteCreatorBuy(P, C.DEFAULT_FEES, C.windowWalletCap(P, C.DEFAULT_FEES))
    const p = curvePrint(
      {
        name: 'CreatorBought',
        asset: 1n,
        creator: 'CREATOR',
        algo: q.algoSpent,
        tokens: q.tokensOut,
        feeCreator: q.fee.creator,
        feePlatform: q.fee.platform,
        feeLiquidity: q.fee.liquidity,
        realAlgo: q.next.realAlgo,
        tokenReserve: q.next.tokenReserve,
      },
      100,
    )
    const sp = C.spotPrice(P, q.next)
    expect(p.time).toBe(100)
    expect(p.volume).toBe(q.algoSpent)
    expect(p.price).toBeCloseTo(Number(sp.num) / Number(sp.den), 15)
    expect(p.price > launchPrice()).toBe(true)
  })
})

describe('candles', () => {
  it('buckets by interval and opens each candle at the previous close', () => {
    const prints: Print[] = [
      { time: 0, price: 1, volume: 10n },
      { time: 30, price: 3, volume: 5n },
      { time: 59, price: 2, volume: 1n },
      { time: 125, price: 1.5, volume: 7n },
    ]
    const c = buildCandles(prints, INTERVALS['1m'], 0.5)
    expect(c).toEqual([
      { time: 0, open: 0.5, high: 3, low: 0.5, close: 2, volume: 16n, trades: 3 },
      { time: 120, open: 2, high: 2, low: 1.5, close: 1.5, volume: 7n, trades: 1 },
    ])
  })

  it('rejects out-of-order prints and bad intervals', () => {
    const c = applyPrint([], { time: 600, price: 1, volume: 1n }, 60)
    expect(() => applyPrint(c, { time: 0, price: 1, volume: 1n }, 60)).toThrow(CandleError)
    expect(() => bucketStart(1, 0)).toThrow(CandleError)
    expect(() => bucketStart(1, 1.5)).toThrow(CandleError)
  })

  it('keeps OHLC consistent, sums volume and runs old to new (property)', () => {
    const print = fc.record({
      time: fc.integer({ min: 0, max: 200_000 }),
      price: fc.double({ min: 1e-9, max: 1, noNaN: true }),
      volume: fc.bigInt({ min: 0n, max: 10n ** 12n }),
    })
    fc.assert(
      fc.property(fc.array(print, { maxLength: 60 }), fc.constantFrom(...Object.values(INTERVALS)), (prints, interval) => {
        const candles = buildCandles(prints, interval, 1e-6)
        let prevClose = 1e-6
        let prevTime = -Infinity
        for (const k of candles) {
          expect(k.time % interval).toBe(0)
          expect(k.time).toBeGreaterThan(prevTime)
          expect(k.open).toBe(prevClose)
          expect(k.low).toBeLessThanOrEqual(Math.min(k.open, k.close))
          expect(k.high).toBeGreaterThanOrEqual(Math.max(k.open, k.close))
          prevClose = k.close
          prevTime = k.time
        }
        expect(candles.reduce((s, k) => s + k.volume, 0n)).toBe(prints.reduce((s, p) => s + p.volume, 0n))
        expect(candles.reduce((s, k) => s + k.trades, 0)).toBe(prints.length)
        // incremental = batch
        const sorted = [...prints].sort((a, b) => a.time - b.time)
        let inc: ReturnType<typeof buildCandles> = []
        for (const p of sorted) inc = applyPrint(inc, p, interval, 1e-6)
        expect(inc).toEqual(candles)
      }),
    )
  })
})
