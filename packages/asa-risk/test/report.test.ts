import { describe, expect, it } from 'vitest'
import { notApplicable } from '../src/report.js'

describe('notApplicable', () => {
  const base = { destroyed: false, hasPool: true, circulatingZero: false }
  it('a 1/1 NFT is never judged on liquidity, LP, top 10, its creator or its reserve', () => {
    expect([...notApplicable('nft_1of1', base)].sort()).toEqual(['creatorShare', 'liquidity', 'lpLock', 'reserve', 'top10'])
  })
  it('an LP token sends the reader to its pool', () => {
    expect([...notApplicable('lp_token', base)].sort()).toEqual(['liquidity', 'lpLock', 'top10'])
  })
  it('an edition without a pool is not judged on liquidity or LP; with one it is', () => {
    expect([...notApplicable('nft_edition', { ...base, hasPool: false, circulating: 8n })].sort()).toEqual(['liquidity', 'lpLock', 'top10'])
    // past 40 in circulation, even one unit per wallet can stay under 25%: the top 10 is judged
    expect([...notApplicable('nft_edition', { ...base, hasPool: false, circulating: 41n })].sort()).toEqual(['liquidity', 'lpLock'])
    expect([...notApplicable('nft_edition', { ...base, hasPool: false, circulating: 1_000n })].sort()).toEqual(['liquidity', 'lpLock'])
    expect(notApplicable('nft_edition', base).size).toBe(0)
  })
  it('a token without a pool shows the missing pool once, under liquidity', () => {
    expect([...notApplicable('fungible', { ...base, hasPool: false })]).toEqual(['lpLock'])
  })
  it('no circulating supply, no top 10', () => {
    expect([...notApplicable('fungible', { ...base, circulatingZero: true })]).toEqual(['top10'])
  })
  it('a destroyed asset stops after level 1', () => {
    const na = notApplicable('fungible', { ...base, destroyed: true })
    for (const c of ['supply', 'top10', 'liquidity', 'lpLock', 'age']) expect(na.has(c as never)).toBe(true)
    expect(na.has('manager')).toBe(false)
  })
})
