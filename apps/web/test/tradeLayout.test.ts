import { describe, expect, it } from 'vitest'
import { CHART_MIN, SIDE_MAX, SIDE_MIN, TABS_ONLY, clampBottom, defaultBottom, readSizes, readSplit } from '../lib/tradeLayout'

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

  it('opens the list tall enough for 6-8 rows on a laptop and never below the chart minimum', () => {
    // a 1366x768 laptop: about 600 px under the header and the token bar
    // (the chart keeps 300 px, the list gets 293: about 6 rows under its tab bar and header)
    expect(defaultBottom(600)).toBe(293)
    expect(600 - 7 - defaultBottom(600)).toBe(300)
    // a tall screen: 45% of the column
    expect(defaultBottom(1000)).toBe(450)
    // a short window: the chart keeps its minimum before the list grows
    expect(defaultBottom(500)).toBe(225)
    expect(500 - 7 - defaultBottom(500)).toBeGreaterThanOrEqual(CHART_MIN)
  })

  it('takes the split view from the shared key, and from the old per-page value only while that key is unset', () => {
    const old = { side: null, bottom: null, split: true } as const
    expect(readSplit('split', { side: null, bottom: null })).toBe(true)
    expect(readSplit('flow', old)).toBe(false)
    expect(readSplit(null, old)).toBe(true)
    expect(readSplit(null, { side: null, bottom: null })).toBe(false)
    expect(readSplit('nonsense', old)).toBe(false)
  })

  it('remembers the split view, and only a real true turns it on', () => {
    expect(readSizes(JSON.stringify({ side: 400, bottom: 300, split: true }))).toEqual({ side: 400, bottom: 300, split: true })
    expect(readSizes(JSON.stringify({ side: 400, bottom: 300, split: 'yes' }))).toEqual({ side: 400, bottom: 300 })
    expect(readSizes(JSON.stringify({ side: 400 }))).toEqual({ side: 400, bottom: null })
  })
})
