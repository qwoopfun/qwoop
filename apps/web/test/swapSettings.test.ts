import { describe, expect, it } from 'vitest'
import { AUTO_SLIPPAGE_BPS, DEFAULT_SETTINGS, decimalToMicro, parseSettings, sameSettings, shareOf, slippageBpsOf } from '../lib/useSwapSettings'

describe('swap settings', () => {
  it('fall back to the defaults on missing, broken or out-of-range storage', () => {
    expect(parseSettings(null)).toBe(DEFAULT_SETTINGS)
    expect(parseSettings('{not json')).toBe(DEFAULT_SETTINGS)
    expect(parseSettings('null')).toBe(DEFAULT_SETTINGS)
    expect(parseSettings('[1,2]')).toEqual(DEFAULT_SETTINGS)
    // one bad row falls back alone; the good row stays
    const s = parseSettings(JSON.stringify({ buy: [1, 2, 3, -4], sell: [5, 10, 20, 100], slippagePct: 80 }))
    expect(s.buy).toEqual(DEFAULT_SETTINGS.buy)
    expect(s.sell).toEqual([5, 10, 20, 100])
    expect(s.slippagePct).toBeNull()
    expect(parseSettings(JSON.stringify({ buy: [1, 2, 3], sell: [10, 25, 50, 101] }))).toEqual(DEFAULT_SETTINGS)
  })

  it('keep valid custom values and turn slippage into basis points', () => {
    const s = parseSettings(JSON.stringify({ buy: [0.5, 2, 25, 1000], sell: [1, 33.33, 50, 100], slippagePct: 0.25 }))
    expect(s).toEqual({ buy: [0.5, 2, 25, 1000], sell: [1, 33.33, 50, 100], slippagePct: 0.25 })
    expect(slippageBpsOf(s)).toBe(25)
    expect(slippageBpsOf(DEFAULT_SETTINGS)).toBe(AUTO_SLIPPAGE_BPS)
    expect(sameSettings(s, { ...s })).toBe(true)
    expect(sameSettings(s, { ...s, slippagePct: null })).toBe(false)
  })

  it('take a share of a balance in micro units, 100% being the exact balance', () => {
    const bal = 123_456_789_012_345_679n // above 2^53: floats would lose the last digits
    expect(shareOf(bal, 100)).toBe('123456789012.345679')
    expect(decimalToMicro(shareOf(bal, 100))).toBe(bal)
    expect(shareOf(1_000_000n, 25)).toBe('0.25')
    expect(shareOf(3n, 50)).toBe('0.000001')
    expect(shareOf(0n, 50)).toBe('0')
    expect(decimalToMicro(shareOf(bal, 33.33))).toBeLessThanOrEqual(bal)
  })

  it('read typed amounts exactly', () => {
    expect(decimalToMicro('50')).toBe(50_000_000n)
    expect(decimalToMicro('0.1')).toBe(100_000n)
    expect(decimalToMicro('.5')).toBe(500_000n)
    expect(decimalToMicro('1.1234567')).toBe(1_123_456n)
    expect(decimalToMicro('')).toBe(0n)
    expect(decimalToMicro('.')).toBe(0n)
    expect(decimalToMicro('1.2.3')).toBe(0n)
  })
})
