import { describe, expect, it } from 'vitest'
import { notOfficial, officialFor } from '../lib/reserved'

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

  it('knows the real assets of each network, and only there', () => {
    const main = officialFor('mainnet')
    expect(main.USDC).toBe('31566704')
    expect(main.goBTC).toBe('386192725')
    expect(notOfficial('USDC', 'USD Coin', '31566704', main)).toBeNull()
    expect(notOfficial('USDC', 'USD Coin', '10458941', main)).toBe('USDC')
    const test = officialFor('testnet')
    expect(notOfficial('USDC', 'USDC', '10458941', test)).toBeNull()
    expect(notOfficial('USDC', 'USDC', '31566704', test)).toBe('USDC')
    expect(officialFor('localnet')).toEqual({})
    expect(officialFor('mainnet', '999').QWOOP).toBe('999')
  })
})
