import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PactPool } from '@qwoop/market'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { pactSwapsIn, pactTradeOf } from '../src/pact.js'
import { searchAppJson } from '../src/scan.js'

// a real sell of 20 USDC on Pact pool 3662410374, round 67600005 (mainnet, read on 7 Dec 2026)
const root = algosdk.parseJSON(readFileSync(join(import.meta.dirname, 'fixtures', 'pact-swap.json'), 'utf8'), { intDecoding: algosdk.IntDecoding.BIGINT })
const POOL: PactPool = { app: 3662410374n, asset: 31566704n, swapFeeBps: 36n, managerFeeBps: 0n, reserveAlgo: 1n, reserveAsset: 1n }

describe('pactSwapsIn', () => {
  it('finds the swap, its event and its reserves', () => {
    const [s, ...rest] = pactSwapsIn(root)
    expect(rest).toEqual([])
    expect(s).toMatchObject({ txid: root.id, app: 3662410374n, assetIn: 31566704n, amountIn: 20_000_000n, assetOut: 0n, amountOut: 201_742_173n, reserveAlgo: 599_938_016_903n, reserveAsset: 59_281_585_920n })
  })
  it('names a swap inside another call by its place in the tree', () => {
    const wrapped = { id: 'ROOT', sender: 'X', 'tx-type': 'appl', 'application-transaction': { 'application-id': 1n }, 'inner-txns': [{ sender: 'Y', 'tx-type': 'pay' }, { ...root, id: undefined }] }
    expect(pactSwapsIn(wrapped).map((s) => s.txid)).toEqual(['ROOT/inner/2'])
  })
})

describe('pactTradeOf', () => {
  const at = { round: 67600005n, offset: 25, time: new Date(0), signer: 'sig' as const }
  it('makes a sell of the token', () => {
    const t = pactTradeOf(pactSwapsIn(root)[0]!, POOL, at)!
    expect(t).toMatchObject({ amm: 'pact', side: 'sell', asset_id: 31566704n, algo_micro: 201_742_173n, tokens: 20_000_000n, pool: algosdk.getApplicationAddress(3662410374n).toString(), via: 'extern' })
  })
  it('refuses a swap of another token than the pool says', () => {
    expect(pactTradeOf(pactSwapsIn(root)[0]!, { ...POOL, asset: 1n }, at)).toBeNull()
  })
})

describe('the vault search (scan.ts searchAppJson)', () => {
  /**
   * A fake indexer: `perRound` vault transactions in each round, served in pages of 1000 (`short`:
   * pages of 990, as when the indexer folds inner rows into their root), each page from a node at
   * `rounds[page]` (the last repeats).
   */
  function fake(perRound: number, o: { short?: boolean; rounds?: number[] } = {}) {
    const calls: Array<[bigint, bigint]> = []
    let requests = 0
    const size = o.short ? 990 : 1000
    const indexer = {
      searchForTransactions: () => ({
        applicationID: () => ({
          minRound: (from: bigint) => ({
            maxRound: (to: bigint) => ({
              limit: () => {
                calls.push([from, to])
                let page = 0
                const q = {
                  nextToken: (t: string) => ((page = Number(t)), q),
                  doRaw: async () => {
                    requests++
                    const total = Number(to - from + 1n) * perRound
                    const n = Math.max(0, Math.min(size, total - page * size))
                    const rounds = o.rounds ?? [1_000]
                    const body = { 'current-round': rounds[Math.min(page, rounds.length - 1)], transactions: Array.from({ length: n }, () => ({ sender: 'X', 'tx-type': 'appl' })), ...(n > 0 ? { 'next-token': String(page + 1) } : {}) }
                    return new TextEncoder().encode(JSON.stringify(body))
                  },
                }
                return q
              },
            }),
          }),
        }),
      }),
    } as unknown as algosdk.Indexer
    return { indexer, calls, requests: () => requests }
  }

  it('reads every page of a range that fits, and the empty page that ends it', async () => {
    const f = fake(10)
    const s = await searchAppJson(f.indexer, 1n, 1n, 300n, 50)
    expect(s.items.length).toBe(3000)
    expect(s.complete).toBe(true)
    expect(f.requests()).toBe(4)
  })

  it('keeps reading after a page shorter than the limit while the indexer gives a next token', async () => {
    // 2,000 transactions in pages of 990: the old reader stopped after the first page and lost 1,010
    const f = fake(10, { short: true })
    expect((await searchAppJson(f.indexer, 1n, 1n, 200n, 50)).items.length).toBe(2000)
  })

  it('reports the lowest current-round of its pages', async () => {
    const f = fake(10, { rounds: [1_005, 998, 1_002] })
    expect((await searchAppJson(f.indexer, 1n, 1n, 300n, 50)).upTo).toBe(998n)
  })

  it('says it is incomplete instead of throwing when a range is busier than the page cap', async () => {
    const f = fake(1000)
    expect((await searchAppJson(f.indexer, 1n, 1n, 300n, 50)).complete).toBe(false)
    const one = await searchAppJson(f.indexer, 1n, 7n, 7n, 50)
    expect([one.items.length, one.complete]).toEqual([1000, true])
  })
})
