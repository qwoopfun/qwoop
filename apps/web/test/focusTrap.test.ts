import { describe, expect, it } from 'vitest'
import { arrowTarget, trapTarget } from '../lib/useFocusTrap'

describe('trapTarget', () => {
  it('wraps Tab from the last control to the first, Shift+Tab from the first to the last', () => {
    expect(trapTarget(3, 2, false)).toBe(0)
    expect(trapTarget(3, 0, true)).toBe(2)
  })

  it('lets the browser move focus in the middle', () => {
    expect(trapTarget(3, 0, false)).toBeNull()
    expect(trapTarget(3, 1, true)).toBeNull()
  })

  it('pulls focus back in from outside, and does nothing with no controls', () => {
    expect(trapTarget(3, -1, false)).toBe(0)
    expect(trapTarget(3, -1, true)).toBe(2)
    expect(trapTarget(0, -1, false)).toBeNull()
  })

  it('keeps a single control focused', () => {
    expect(trapTarget(1, 0, false)).toBe(0)
    expect(trapTarget(1, 0, true)).toBe(0)
  })
})

describe('arrowTarget', () => {
  it('moves down and up with wrap-around, Home and End jump, other keys do nothing', () => {
    expect(arrowTarget(2, 0, 'ArrowDown')).toBe(1)
    expect(arrowTarget(2, 1, 'ArrowDown')).toBe(0)
    expect(arrowTarget(2, 0, 'ArrowUp')).toBe(1)
    expect(arrowTarget(3, -1, 'ArrowUp')).toBe(2)
    expect(arrowTarget(3, 1, 'Home')).toBe(0)
    expect(arrowTarget(3, 1, 'End')).toBe(2)
    expect(arrowTarget(3, 1, 'Enter')).toBeNull()
    expect(arrowTarget(0, -1, 'ArrowDown')).toBeNull()
  })
})
