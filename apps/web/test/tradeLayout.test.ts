import { describe, expect, it } from 'vitest'
import { CHART_MIN, SIDE_MAX, SIDE_MIN, TABS_ONLY, clampBottom, readSizes } from '../lib/tradeLayout'

describe('the trading layout sizes', () => {
  it('reads saved sizes and clamps the trade panel to 280-480 px', () => {
    expect(readSizes(null)).toEqual({ side: null, bottom: null })
    expect(readSizes('{"side":400,"bottom":300}')).toEqual({ side: 400, bottom: 300 })
    expect(readSizes('{"side":10}').side).toBe(SIDE_MIN)
    expect(readSizes('{"side":9999}').side).toBe(SIDE_MAX)
  })

  it('treats anything unreadable as the default', () => {
    expect(readSizes('not json')).toEqual({ side: null, bottom: null })
    expect(readSizes('{"side":"wide","bottom":-4}')).toEqual({ side: null, bottom: null })
    expect(readSizes('{"side":null,"bottom":1e999}')).toEqual({ side: null, bottom: null })
  })

  it('keeps the bottom panel between its tab bar and the chart minimum', () => {
    const column = 800
    expect(clampBottom(5, column)).toBe(TABS_ONLY)
    expect(clampBottom(5000, column)).toBe(column - 7 - CHART_MIN)
    expect(clampBottom(300, column)).toBe(300)
  })

  it('a drag that ends near the tab bar shuts the panel; a key press moves by its exact step', () => {
    expect(clampBottom(TABS_ONLY + 20, 800, true)).toBe(TABS_ONLY)
    expect(clampBottom(TABS_ONLY + 16, 800)).toBe(TABS_ONLY + 16)
  })
})
