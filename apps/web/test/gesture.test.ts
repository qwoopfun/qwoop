import { describe, expect, it } from 'vitest'
import { sheetCloses, sheetOffset, stepTab, swipeDir } from '../lib/gesture'

describe('swipeDir', () => {
  it('reads a quick sideways swipe', () => {
    expect(swipeDir(-90, 10, 220)).toBe('next')
    expect(swipeDir(90, -12, 220)).toBe('prev')
  })
  it('ignores taps, scrolls and slow drags', () => {
    expect(swipeDir(-30, 0, 100)).toBeNull()
    expect(swipeDir(-80, 70, 200)).toBeNull()
    expect(swipeDir(-120, 0, 1500)).toBeNull()
    expect(swipeDir(-120, 0, 0)).toBeNull()
  })
})

describe('sheetCloses', () => {
  it('closes past 80 px or on a flick', () => {
    expect(sheetCloses(81, 900)).toBe(true)
    expect(sheetCloses(40, 60)).toBe(true)
  })
  it('stays open for a short slow drag, an upward drag or a jitter', () => {
    expect(sheetCloses(60, 400)).toBe(false)
    expect(sheetCloses(-50, 50)).toBe(false)
    expect(sheetCloses(8, 5)).toBe(false)
  })
})

describe('sheetOffset', () => {
  it('follows down and brakes up', () => {
    expect(sheetOffset(50)).toBe(50)
    expect(sheetOffset(-400)).toBe(-24)
    expect(sheetOffset(-4)).toBe(-4)
  })
})

describe('stepTab', () => {
  const tabs = ['holders', 'trades', 'about'] as const
  it('moves one tab and stops at the ends', () => {
    expect(stepTab(tabs, 'holders', 'next')).toBe('trades')
    expect(stepTab(tabs, 'about', 'next')).toBe('about')
    expect(stepTab(tabs, 'holders', 'prev')).toBe('holders')
  })
})
