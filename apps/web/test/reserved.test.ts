import { describe, expect, it } from 'vitest'
import { notOfficial } from '../lib/reserved'

describe('notOfficial', () => {
  it('names the well-known ticker a token copies', () => {
    expect(notOfficial('USDC', 'Frog')).toBe('USDC')
    expect(notOfficial('FROG', 'Algorand')).toBe('ALGO')
    expect(notOfficial('wUSDC', 'Frog')).toBe('USDC')
    expect(notOfficial('FROG', 'Slow Neon Frog')).toBeNull()
  })

  it('leaves the one official token alone, and only for its own ticker', () => {
    const official = { QWOOP: '123' }
    expect(notOfficial('QWOOP', 'Qwoop', '123', official)).toBeNull()
    expect(notOfficial('QWOOP', 'Qwoop', '124', official)).toBe('QWOOP')
    expect(notOfficial('USDC', 'Qwoop', '123', official)).toBe('USDC')
    expect(notOfficial('QWOOP', 'Qwoop', null, official)).toBe('QWOOP')
  })
})
