import { type PactPool, tinymanSwapOut } from '@qwoop/market'
import { describe, expect, it } from 'vitest'
import { type TinymanNow, bestVenue } from '../src/routes/tx.js'

// equal reserves on both venues, so only the fees decide: 1,000 ALGO and 1,000,000 tokens (6 decimals)
const ALGO = 1_000_000_000n
const TOKEN = 1_000_000_000_000n
const VAULT = 'PACTVAULT'
const tinyman = (feeBps: bigint): TinymanNow => ({ pool: 'TINYMANPOOL', algo: ALGO, token: TOKEN, feeBps })
const pact = (swapFeeBps: bigint): PactPool => ({ app: 7n, asset: 42n, swapFeeBps, managerFeeBps: 0n, reserveAlgo: ALGO, reserveAsset: TOKEN })
const buy = 10_000_000n // 10 ALGO

describe('Terminal venue choice', () => {
  it('prices a Tinyman pool at its own total_fee_share: a 1% pool loses to a 0.6% Pact pool', () => {
    const at30 = tinymanSwapOut({ reserveAlgo: ALGO, reserveAsset: TOKEN }, true, buy, 30n)
    const at100 = tinymanSwapOut({ reserveAlgo: ALGO, reserveAsset: TOKEN }, true, buy, 100n)
    const best = bestVenue(tinyman(100n), [pact(60n)], VAULT, true, buy)
    // the old 30 bps assumption would have sent this buy to Tinyman, which really pays less than Pact
    expect(at30).toBeGreaterThan(best.out)
    expect(at100).toBeLessThan(best.out)
    expect(best.pool).toBe(VAULT)
    expect(best.pact?.app).toBe(7n)
  })

  it('a 0.05% Tinyman pool wins over a 0.25% Pact pool', () => {
    const best = bestVenue(tinyman(5n), [pact(25n)], VAULT, true, buy)
    expect(best.pool).toBe('TINYMANPOOL')
    expect(best.pact).toBeUndefined()
    expect(best.out).toBe(tinymanSwapOut({ reserveAlgo: ALGO, reserveAsset: TOKEN }, true, buy, 5n))
    // and a sell goes the same way
    expect(bestVenue(tinyman(5n), [pact(25n)], VAULT, false, 1_000_000_000n).pool).toBe('TINYMANPOOL')
  })

  it('leaves Pact out when it is off, and refuses with the same answers as before', () => {
    expect(bestVenue(tinyman(100n), [pact(60n)], null, true, buy).pool).toBe('TINYMANPOOL')
    expect(() => bestVenue(null, [], null, true, buy)).toThrow('This token has no Tinyman v2 pool with ALGO.')
    expect(() => bestVenue(null, [], VAULT, true, buy)).toThrow('This token has no pool with ALGO on Tinyman v2 or Pact.')
    expect(() => bestVenue({ ...tinyman(30n), algo: 49_000_000n }, [], VAULT, true, buy)).toThrow('too thin')
    expect(() => bestVenue(tinyman(30n), [], VAULT, true, 2_000_000_000n)).toThrow('move the price more than 50%')
  })
})
