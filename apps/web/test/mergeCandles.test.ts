import { describe, expect, it } from 'vitest'
import type { Candle } from '../lib/api'
import { mergeCandles } from '../lib/live'

const c = (t: number, close = '1'): Candle => ({ t, o: '1', h: '1', l: '1', c: close, v: '0' as Candle['v'] })

describe('mergeCandles', () => {
  it('replaces the last kept candle, which grew since, and adds the new ones', () => {
    const out = mergeCandles([c(60), c(120), c(180, '1')], [c(180, '2'), c(240)], 10)
    expect(out.map((x) => x.t)).toEqual([60, 120, 180, 240])
    expect(out[2]?.c).toBe('2')
  })

  it('keeps what it had when the top-up is empty', () => {
    const kept = [c(60), c(120)]
    expect(mergeCandles(kept, [], 10)).toBe(kept)
  })

  it('keeps only the newest max', () => {
    const out = mergeCandles([c(60), c(120), c(180)], [c(180), c(240), c(300)], 3)
    expect(out.map((x) => x.t)).toEqual([180, 240, 300])
  })

  it('takes a top-up that reaches back over several kept candles', () => {
    const out = mergeCandles([c(60), c(120), c(180)], [c(120, '5'), c(180, '6')], 10)
    expect(out.map((x) => `${x.t}:${x.c}`)).toEqual(['60:1', '120:5', '180:6'])
  })
})
