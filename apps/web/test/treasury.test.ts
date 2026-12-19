import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { type IdxTxn, ledgerOf, totalsOf } from '../lib/treasury'
import { TREASURY } from '../lib/opsGroup'

// every transaction the treasury signed up to 19 Dec 2026, as the public indexer returned them
const SENT = JSON.parse(readFileSync(new URL('./fixtures/treasury-sent-2026-12-19.json', import.meta.url), 'utf8')) as IdxTxn[]

describe('the treasury ledger, from the chain', () => {
  const moves = ledgerOf(SENT)
  const t = totalsOf(moves)

  it('sums the 8 Dec buys: 14 swaps, 7,162 ALGO into the pool for 15.85M $QWOOP, plus Pera fees', () => {
    expect(moves.filter((m) => m.kind === 'buy')).toHaveLength(14)
    expect(t.boughtAlgo).toBe(7_162_000_000n)
    expect(t.boughtQwoop).toBe(15_853_226_107_902n)
    expect(t.swapFees).toBe(71_620_000n)
  })

  it('names the competition prizes and the launch fee sent back', () => {
    expect(t.prizes).toBe(1_500_000_000n)
    expect(t.feeBacks).toBe(10_000_000n)
    expect(moves.filter((m) => m.kind === 'prize').map((m) => m.title).sort()).toEqual(['Competition prize, $FLOOP creator', 'Competition prize, $POQ creator'])
  })

  it('reads the liquidity add and the lock, with the date the lock opens', () => {
    const add = moves.find((m) => m.kind === 'liquidity')
    expect(add?.algoOut).toBe('1000000000')
    expect(add?.assetsOut['3802719869']).toBe('1790528518305')
    expect(add?.assetsIn['3802723409']).toBe('40412903523')
    const lock = moves.find((m) => m.kind === 'lock')
    expect(lock?.assetsOut['3802723409']).toBe('40412903523')
    expect(lock?.until).toBe(1_829_120_011)
    expect(new Date((lock?.until ?? 0) * 1000).toISOString().slice(0, 10)).toBe('2027-12-18')
  })

  it('puts the Valar groups and the NFD under their names, and leaves nothing unnamed', () => {
    expect(moves.filter((m) => m.kind === 'consensus')).toHaveLength(2)
    expect(moves.some((m) => m.title === 'Bought the name qwoop.algo (NFD)')).toBe(true)
    expect(moves.filter((m) => m.kind === 'other')).toEqual([])
  })

  it('lists newest first and links each group by a transaction id', () => {
    for (let i = 1; i < moves.length; i++) expect(moves[i - 1]!.round).toBeGreaterThanOrEqual(moves[i]!.round)
    for (const m of moves) expect(m.txid).toMatch(/^[A-Z2-7]{52}$/)
  })

  it('ignores transactions the treasury did not sign', () => {
    const foreign: IdxTxn = { id: 'X'.repeat(52), 'tx-type': 'pay', sender: 'A'.repeat(58), 'round-time': 1, 'confirmed-round': 1, 'payment-transaction': { amount: 5, receiver: TREASURY } }
    expect(ledgerOf([foreign])).toEqual([])
  })

  it('shows an unknown payment as "Sent ALGO" with its address, never as a guess', () => {
    const to = 'B'.repeat(58)
    const pay: IdxTxn = { id: 'Y'.repeat(52), 'tx-type': 'pay', sender: TREASURY, 'round-time': 2, 'confirmed-round': 2, 'payment-transaction': { amount: 1_000_000, receiver: to } }
    expect(ledgerOf([pay])).toMatchObject([{ kind: 'other', title: 'Sent ALGO', to, algoOut: '1000000' }])
  })
})
