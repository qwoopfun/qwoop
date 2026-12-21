import { PACT_MAINNET, type PactPool, pactSwapOut, tinymanSwapOut } from '@qwoop/market'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { MIN_POOL_ALGO_MICRO, SPLIT_EXTRA_FEE_MICRO, type TinymanNow, splitVenue, terminalQuote } from '../src/routes/tx.js'

const ALGO = 1_000_000n
const ASSET = 386195940n
const VAULT = PACT_MAINNET.vaultAddress
// goETH on 18 Dec: both pools at 0.36%, the same price (as in split.test.ts)
const tinyman: TinymanNow = { pool: algosdk.generateAccount().addr.toString(), algo: 46_650n * ALGO, token: 46_650n * 1_000n, feeBps: 36n }
const pact = (app: bigint, algo: bigint, token: bigint): PactPool => ({ app, asset: ASSET, swapFeeBps: 36n, managerFeeBps: 0n, reserveAlgo: algo, reserveAsset: token })
const goEthPact = pact(3_689_981_273n, 11_158n * ALGO, 11_158n * 1_000n)
const tmOut = (x: bigint, buy: boolean) => tinymanSwapOut({ reserveAlgo: tinyman.algo, reserveAsset: tinyman.token }, buy, x, tinyman.feeBps)

describe('terminalQuote: what a Terminal trade would give now, by the trade\'s own rules', () => {
  it('a buy on one pool: 1% off the ALGO given, the pool swaps the rest', () => {
    const q = terminalQuote(tinyman, [], VAULT, true, 10n * ALGO, 100n)
    expect(q).toMatchObject({ side: 'buy', venue: 'tinyman', terminalFee: 100_000n, split: null })
    expect(q.out).toBe(tmOut(9_900_000n, true))
    // below the price before the trade, the pool's own 0.36% included
    expect(q.priceImpactBps).toBeGreaterThanOrEqual(36n)
    expect(q.priceImpactBps).toBeLessThan(40n)
  })

  it('a sell on one pool: the pool pays ALGO out, 1% of it is the fee', () => {
    const q = terminalQuote(tinyman, [], VAULT, false, 5_000n, 100n)
    const gross = tmOut(5_000n, false)
    expect(q.terminalFee).toBe((gross * 100n) / 10_000n)
    expect(q.out).toBe(gross - q.terminalFee)
    expect(q.venue).toBe('tinyman')
  })

  it('a large buy splits as the trade would, on what reaches the pools, and pays the sum of both legs', () => {
    const q = terminalQuote(tinyman, [goEthPact], VAULT, true, 1_000n * ALGO, 100n)
    const s = splitVenue(tinyman, [goEthPact], true, 990n * ALGO, SPLIT_EXTRA_FEE_MICRO)!
    expect(q.venue).toBe('split')
    expect(q.split).toEqual({ tinymanIn: s.tinymanIn, pactIn: s.pactIn })
    expect(q.out).toBe(s.out)
    expect(q.split!.tinymanIn + q.split!.pactIn).toBe(990n * ALGO)
  })

  it('the Pact pool alone when it pays more, and Pact left out when Pact is off', () => {
    const cheap = pact(7n, 46_650n * ALGO, 60_000n * 1_000n)
    const q = terminalQuote(tinyman, [cheap], VAULT, true, 10n * ALGO, 100n)
    expect(q.venue).not.toBe('tinyman')
    if (q.venue === 'pact') expect(q.out).toBe(pactSwapOut(cheap, true, 9_900_000n))
    expect(terminalQuote(tinyman, [cheap], null, true, 10n * ALGO, 100n).venue).toBe('tinyman')
  })

  it('refuses what the trade refuses: no pool, a thin pool, a trade that moves the price past the cap', () => {
    expect(() => terminalQuote(null, [], VAULT, true, ALGO, 100n)).toThrow(/no pool/)
    expect(() => terminalQuote({ ...tinyman, algo: MIN_POOL_ALGO_MICRO - 1n }, [], VAULT, true, ALGO, 100n)).toThrow(/too thin/)
    expect(() => terminalQuote(tinyman, [], VAULT, true, 100_000n * ALGO, 100n)).toThrow(/move the price/)
    // an amount that buys nothing is refused like the trade
    expect(() => terminalQuote(tinyman, [], VAULT, true, 50n, 100n)).toThrow()
    expect(() => terminalQuote(tinyman, [], VAULT, true, ALGO, 100n)).not.toThrow()
  })

  it('while buys into the Tinyman pool are paused, a buy neither goes there nor splits; a sell still does', () => {
    expect(() => terminalQuote(tinyman, [], VAULT, true, 10n * ALGO, 100n, true)).toThrow(/paused/)
    const q = terminalQuote(tinyman, [goEthPact], VAULT, true, 1_000n * ALGO, 100n, true)
    expect(q.venue).toBe('pact')
    expect(terminalQuote(tinyman, [], VAULT, false, 5_000n, 100n, true).venue).toBe('tinyman')
  })
})
