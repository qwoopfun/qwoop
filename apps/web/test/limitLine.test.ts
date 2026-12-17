import { describe, expect, it } from 'vitest'
import { EMPTY_DRAFT, type LimitDraft, type PriceAxis, draftLinePrice, limitReducer, presetPrice, priceToY, sideAt, snapPrice, yToPrice } from '../lib/limitLine'
import { fmtPrice } from '../lib/format'
import { plainPrice } from '../lib/orders'

/** A linear price axis like the chart's: `top` at row 0, `bottom` at the last row, in the unit shown. */
const axis = (top: number, bottom: number, height = 301, k = 1): PriceAxis => ({
  toY: (p) => ((top - p) / (top - bottom)) * (height - 1),
  toPrice: (y) => top - (y / (height - 1)) * (top - bottom),
  height,
  k,
})

describe('priceToY / yToPrice', () => {
  it('maps a price to its row and back (ALGO)', () => {
    const a = axis(2e-7, 1e-7)
    expect(priceToY(1.5e-7, a)).toBeCloseTo(150, 6)
    const r = yToPrice(150, a)!
    expect(r.price).toBeCloseTo(1.5e-7, 15)
    expect(r.text).toBe(plainPrice(r.price))
  })
  it('works in dollars: the row is the ALGO price times USD per ALGO, the price comes back in ALGO', () => {
    const usd = 0.25
    const a = axis(2e-7 * usd, 1e-7 * usd, 301, usd)
    expect(priceToY(1.5e-7, a)).toBeCloseTo(150, 6)
    expect(yToPrice(150, a)!.price).toBeCloseTo(1.5e-7, 15)
  })
  it('snaps to the price one pixel spans', () => {
    // 1e-7 over 300 rows: a pixel is about 3.3e-10, so the price lands on a multiple of 1e-10
    const r = yToPrice(77.3, axis(2e-7, 1e-7))!
    expect(Math.abs(r.price / 1e-10 - Math.round(r.price / 1e-10))).toBeLessThan(1e-6)
    // within a pixel of the unsnapped price
    expect(Math.abs(r.price - (2e-7 - (77.3 / 300) * 1e-7))).toBeLessThan(3.4e-10)
  })
  it('holds the row inside the pane', () => {
    const a = axis(2e-7, 1e-7)
    expect(yToPrice(-50, a)!.price).toBeCloseTo(2e-7, 15)
    expect(yToPrice(10_000, a)!.price).toBeCloseTo(1e-7, 15)
  })
  it('gives nothing under the smallest limit price, or without an axis', () => {
    expect(yToPrice(300, axis(1e-12, -1e-12))).toBeNull()
    expect(yToPrice(10, { ...axis(1, 0), height: 0 })).toBeNull()
    expect(priceToY(0, axis(1, 0))).toBeNull()
    expect(priceToY(1, { ...axis(1, 0), toY: () => null })).toBeNull()
  })
  it('the text it gives is the price it gives, digit for digit', () => {
    for (const y of [0, 13, 99.5, 150, 299]) {
      const r = yToPrice(y, axis(3.14159e-5, 2.71828e-5))!
      expect(draftLinePrice(r.text)).toBe(r.price)
    }
  })
})

describe('snapPrice', () => {
  it('rounds to the power of ten under the step', () => {
    expect(snapPrice(1.23456e-7, 3.3e-10)).toBeCloseTo(1.235e-7, 15)
    expect(snapPrice(0.123456, 0.002)).toBeCloseTo(0.123, 12)
  })
  it('leaves the price alone without a step', () => {
    expect(snapPrice(1.23456e-7, 0)).toBe(1.23456e-7)
    expect(snapPrice(1.23456e-7, Number.NaN)).toBe(1.23456e-7)
  })
})

describe('the limit draft (form and chart in sync)', () => {
  const open: LimitDraft = { ...EMPTY_DRAFT, active: true, price: '0.00000002' }

  it('input -> line: the typed text is the line price', () => {
    const s = limitReducer(open, { type: 'type', text: '0,0000000291' })
    expect(s.price).toBe('0.0000000291')
    expect(draftLinePrice(s.price)).toBe(2.91e-8)
  })
  it('an unreadable or too long field hides the line', () => {
    expect(draftLinePrice('')).toBeNull()
    expect(draftLinePrice('.')).toBeNull()
    expect(draftLinePrice('0')).toBeNull()
    expect(draftLinePrice(`0.${'0'.repeat(18)}1`)).toBeNull()
  })
  it('drag -> input: the dragged price is written as the field writes prices', () => {
    const s = limitReducer(open, { type: 'drag', price: 2.9153718e-8 })
    expect(s.price).toBe(plainPrice(2.9153718e-8))
    expect(s.price).toBe('0.0000000291537')
    // and the line drawn from the field sits at that same number
    expect(draftLinePrice(s.price)).toBe(Number(s.price))
  })
  it('a drag under the smallest limit price leaves the field as it was', () => {
    expect(limitReducer(open, { type: 'drag', price: 1e-13 })).toBe(open)
  })
  it('preset -> line: the market price moved by the preset', () => {
    const s = limitReducer(open, { type: 'preset', market: 4e-8, pct: -25 })
    expect(s.price).toBe(presetPrice(4e-8, -25))
    expect(draftLinePrice(s.price)).toBeCloseTo(3e-8, 20)
    const up = limitReducer(open, { type: 'preset', market: 4e-8, pct: 100 })
    expect(draftLinePrice(up.price)).toBeCloseTo(8e-8, 20)
  })
  it('the line label shows the field price to its digits', () => {
    const s = limitReducer(open, { type: 'drag', price: 2.9153718e-8 })
    expect(fmtPrice(draftLinePrice(s.price)!, 6)).toBe('0.0₇291537')
    expect(fmtPrice(2.915e-8)).toBe('0.0₇2915')
  })
  it('opens and closes with the Limit tab, switches side, keeps the same state when nothing changes', () => {
    const a = limitReducer(EMPTY_DRAFT, { type: 'mode', active: true })
    expect(a.active).toBe(true)
    expect(limitReducer(a, { type: 'mode', active: true })).toBe(a)
    expect(limitReducer(a, { type: 'side', side: 'sell' }).side).toBe('sell')
    expect(limitReducer(a, { type: 'mode', active: false }).active).toBe(false)
  })
  it('takes the open orders in, and keeps the state when they are the same', () => {
    const orders = [{ id: '7', side: 'buy' as const, price: 2e-8 }]
    const s = limitReducer(open, { type: 'orders', orders })
    expect(s.orders).toEqual(orders)
    expect(limitReducer(s, { type: 'orders', orders: [{ id: '7', side: 'buy', price: 2e-8 }] })).toBe(s)
    expect(limitReducer(s, { type: 'orders', orders: [] }).orders).toEqual([])
  })
})

describe('a drag across the market price turns the side', () => {
  const at = (market: number | null, side: 'buy' | 'sell' = 'buy') => limitReducer({ ...EMPTY_DRAFT, active: true, side, market }, { type: 'drag', price: market === null ? 1e-7 : market * 1.04 })

  it('above the pool price a sell, below it a buy', () => {
    expect(at(3e-8).side).toBe('sell')
    const back = limitReducer({ ...EMPTY_DRAFT, active: true, side: 'sell', market: 3e-8 }, { type: 'drag', price: 2.8e-8 })
    expect(back.side).toBe('buy')
    expect(sideAt(3e-8, 3e-8)).toBeNull()
  })

  it('keeps the side without a market price, and typing never turns it', () => {
    expect(at(null, 'buy').side).toBe('buy')
    const typed = limitReducer({ ...EMPTY_DRAFT, active: true, side: 'buy', market: 3e-8 }, { type: 'type', text: '0.00000004' })
    expect(typed.side).toBe('buy')
  })

  it('takes the market price from the form', () => {
    expect(limitReducer(EMPTY_DRAFT, { type: 'market', market: 3e-8 }).market).toBe(3e-8)
  })
})
