import { describe, expect, it } from 'vitest'
import { WINDOW_SECONDS, windowClock } from '../lib/windowClock'

describe('windowClock', () => {
  it('counts whole seconds from 10 up and tenths below', () => {
    expect(windowClock(25, 0, 0).label).toBe('25s')
    expect(windowClock(25, 0, 400).label).toBe('25s')
    expect(windowClock(12, 0, 2500).label).toBe('9.5s')
  })
  it('stops at zero and gives the share left', () => {
    expect(windowClock(3, 0, 10_000)).toEqual({ left: 0, label: '0.0s', share: 0 })
    expect(windowClock(WINDOW_SECONDS, 0, 0).share).toBe(1)
  })
  it('ignores a clock that runs behind the server count', () => {
    expect(windowClock(8, 5000, 1000).label).toBe('8.0s')
  })
})
