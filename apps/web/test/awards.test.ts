import { describe, expect, it } from 'vitest'
import { AWARDS, awardOf, payoutUrl } from '../lib/awards'

describe('awards', () => {
  it('names each winner by a real asset id, transaction, date and prize', () => {
    const txs = new Set<string>()
    for (const [asset, a] of AWARDS) {
      expect(asset).toMatch(/^[1-9][0-9]{0,19}$/)
      expect(BigInt(asset) < 2n ** 64n).toBe(true)
      expect(a.paidTx).toMatch(/^[A-Z2-7]{52}$/)
      txs.add(a.paidTx)
      expect(new Date(`${a.paidOn}T00:00:00Z`).toISOString().slice(0, 10)).toBe(a.paidOn)
      expect(Number.isSafeInteger(a.prizeAlgo) && a.prizeAlgo > 0).toBe(true)
      for (const s of [a.ticker, a.name, a.contest, a.round, a.category, a.short]) expect(s.trim()).not.toBe('')
      expect(payoutUrl(a)).toBe(`https://allo.info/tx/${a.paidTx}`)
    }
    expect(txs.size).toBe(AWARDS.size)
  })

  it('finds a winner by asset id on its own network only', () => {
    expect(awardOf('3810642789', 'mainnet')?.short).toBe('Best meme')
    expect(awardOf(3802723593n, 'mainnet')?.prizeAlgo).toBe(1000)
    // the same id on testnet is another asset
    expect(awardOf('3810642789', 'testnet')).toBeUndefined()
    // a copy with the same ticker, or a near id, gets nothing
    expect(awardOf('3810642788', 'mainnet')).toBeUndefined()
    expect(awardOf('FLOOP', 'mainnet')).toBeUndefined()
  })

  it('never answers for the names of an object prototype', () => {
    for (const k of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) expect(awardOf(k, 'mainnet')).toBeUndefined()
  })
})
