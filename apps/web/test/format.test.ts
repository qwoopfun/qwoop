import { describe, expect, it } from 'vitest'
import { MINUS, fmtInt, fmtPct, fmtPrice, fmtUsd } from '../lib/format'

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

describe('fmtPct', () => {
  it('always signs a change and keeps one decimal', () => {
    expect(fmtPct(38)).toBe('+38.0%')
    expect(fmtPct(-2.14)).toBe(`${MINUS}2.1%`)
    expect(fmtPct(0.04)).toBe('0.0%')
    expect(fmtPct(-0.04)).toBe('0.0%')
    expect(fmtPct(12.345)).toBe('+12.3%')
  })

  it('uses the typographic minus, as wide as the plus', () => {
    expect(fmtPct(-5)).toBe('−5.0%')
    expect(fmtPct(-5)).not.toContain('-')
  })

  it('drops the decimal from 1,000% up and groups the thousands', () => {
    expect(fmtPct(999.94)).toBe('+999.9%')
    expect(fmtPct(1250)).toBe('+1,250%')
    expect(fmtPct(-1250)).toBe(`${MINUS}1,250%`)
  })

  it('never prints NaN or Infinity', () => {
    expect(fmtPct(Number.NaN)).toBe('0.0%')
    expect(fmtPct(Number.POSITIVE_INFINITY)).toBe('0.0%')
  })
})

describe('fmtInt', () => {
  it('groups thousands and rounds', () => {
    expect(fmtInt(5638)).toBe('5,638')
    expect(fmtInt(1234567.6)).toBe('1,234,568')
    expect(fmtInt(0)).toBe('0')
  })
})
