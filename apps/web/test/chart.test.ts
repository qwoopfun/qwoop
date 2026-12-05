import { describe, expect, it } from 'vitest'
import { fillGaps, niceTicks } from '../lib/chart'

const c = (time: number, open: number, close: number, volume = 1n) => ({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume, trades: 1 })

describe('fillGaps', () => {
  it('fills quiet buckets with flat slots at the previous close, up to now', () => {
    const s = fillGaps([c(600, 1, 2), c(1500, 2, 3)], 300, 2_000, 100)
    expect(s.map((x) => x.time)).toEqual([600, 900, 1200, 1500, 1800])
    expect(s.map((x) => x.gap)).toEqual([false, true, true, false, true])
    expect(s[1]).toMatchObject({ open: 2, close: 2, volume: 0n })
    expect(s[4]).toMatchObject({ open: 3, close: 3 })
  })
  it('keeps only the last max slots, starting from the close before them', () => {
    const s = fillGaps([c(0, 1, 5), c(3000, 5, 6)], 300, 3_000, 3)
    expect(s.map((x) => x.time)).toEqual([2400, 2700, 3000])
    expect(s[0]).toMatchObject({ close: 5, gap: true })
  })
  it('leaves candles off the grid alone', () => {
    expect(fillGaps([c(601, 1, 2)], 300, 5_000, 10).map((x) => x.time)).toEqual([601])
  })
  it('is empty without candles', () => {
    expect(fillGaps([], 300, 5_000, 10)).toEqual([])
  })
})

describe('niceTicks', () => {
  it('picks round steps', () => {
    expect(niceTicks(0.83, 1.21, 5)).toEqual([0.9, 1, 1.1, 1.2])
    expect(niceTicks(1.123e-7, 1.14e-7, 5)).toEqual([1.125e-7, 1.13e-7, 1.135e-7, 1.14e-7])
  })
})
