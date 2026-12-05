import { describe, expect, it } from 'vitest'
import { fmtPrice, fmtUsd } from '../lib/format'

describe('fmtPrice', () => {
  it('keeps ordinary prices at 4 significant digits', () => {
    expect(fmtPrice(0)).toBe('0')
    expect(fmtPrice(1.23456)).toBe('1.235')
    expect(fmtPrice(0.006958)).toBe('0.006958')
    expect(fmtPrice(0.0001234)).toBe('0.0001234')
  })
  it('writes long runs of zeros as a subscript count', () => {
    expect(fmtPrice(0.0000001124)).toBe('0.0₆1124')
    expect(fmtPrice(0.00000001742)).toBe('0.0₇1742')
    expect(fmtPrice(0.00005222)).toBe('0.0₄5222')
    expect(fmtPrice(1e-7)).toBe('0.0₆1')
    expect(fmtPrice(0.000000999999)).toBe('0.0₅1')
    expect(fmtPrice(1.5e-12)).toBe('0.0₁₁15')
    expect(fmtPrice(-0.0000001124)).toBe('-0.0₆1124')
  })
  it('formats dollars', () => {
    expect(fmtUsd(1234.5)).toBe('$1,234.5')
    expect(fmtUsd(0.2512)).toBe('$0.2512')
    expect(fmtUsd(0.00000002)).toBe('$0.0₇2')
  })
})
