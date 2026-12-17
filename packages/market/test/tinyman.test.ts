import { describe, expect, it } from 'vitest'
import { TINYMAN_DEFAULT_FEE_BPS, decodeTinymanPoolState, tinymanSwapOut } from '../src/tinyman.js'

const enc = (s: string) => new TextEncoder().encode(s)

describe('Tinyman v2 pool state', () => {
  it('reads reserves, pool tokens and fee from algod (bytes) or the indexer (base64) keys', () => {
    const kv = [
      { key: enc('asset_1_id'), value: { uint: 7n } },
      { key: enc('asset_1_reserves'), value: { uint: 5n } },
      { key: enc('asset_2_reserves'), value: { uint: 7 } },
      { key: enc('issued_pool_tokens'), value: { uint: 9n } },
      { key: enc('total_fee_share'), value: { uint: 25n } },
    ]
    expect(decodeTinymanPoolState(kv)).toEqual({ reserveAsset: 5n, reserveAlgo: 7n, issued: 9n, feeBps: 25n })
    expect(decodeTinymanPoolState([{ key: btoa('asset_2_reserves'), value: { uint: 3 } }])).toEqual({ reserveAlgo: 3n })
    expect(decodeTinymanPoolState([{ key: enc('asset_1_reserves'), value: {} }])).toEqual({ reserveAsset: 0n })
    expect(decodeTinymanPoolState(undefined)).toEqual({})
  })

  it('pays a fixed input on the constant product after the fee, rounded up', () => {
    const pool = { reserveAlgo: 1_000_000_000n, reserveAsset: 2_000_000_000n }
    // 1 ALGO in, 0.3% (3,000) kept: 997,000 net
    expect(tinymanSwapOut(pool, true, 1_000_000n, TINYMAN_DEFAULT_FEE_BPS)).toBe((997_000n * 2_000_000_000n) / (1_000_000_000n + 997_000n))
    expect(tinymanSwapOut(pool, false, 1_000_000n, 30n)).toBe((997_000n * 1_000_000_000n) / (2_000_000_000n + 997_000n))
    // the fee is rounded up: 1 unit in pays 1 unit of fee, nothing comes out
    expect(tinymanSwapOut(pool, true, 1n, 30n)).toBe(0n)
    // a pool on another fee pays accordingly
    expect(tinymanSwapOut(pool, true, 1_000_000n, 100n)).toBe((990_000n * 2_000_000_000n) / (1_000_000_000n + 990_000n))
  })
})
