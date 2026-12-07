import { describe, expect, it } from 'vitest'
import { PACT_MAINNET, decodePactSwapped, isPactSwap, pactPoolOf, pactSwapOut, type StateEntry } from '../src/pact.js'

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)))

// pool 3662410374 (ALGO/USDC) on mainnet, read on 7 Dec 2026
const STATE: StateEntry[] = [
  { key: 'asset_a', uint: 0n },
  { key: 'asset_b', uint: 31566704n },
  { key: 'bootstrapped', uint: 1n },
  { key: 'factory', uint: 3656084442n },
  { key: 'i', uint: 0n },
  { key: 'manager_fee_bps', uint: 0n },
  { key: 'must_allowlist', uint: 0n },
  { key: 'protocol_fee_bps', uint: 2500n },
  { key: 'reserve_a', uint: 487235715296n },
  { key: 'reserve_b', uint: 57584474534n },
  { key: 'swap_fee_bps', uint: 36n },
  { key: 'vault', uint: 3656084807n },
  { key: 'weight_a', uint: 5000n },
]

describe('pactSwapOut', () => {
  it('pays what the chain paid on a real sell (round 67600005, 20 USDC in)', () => {
    // reserves before that swap: after it, plus the ALGO out, less the USDC that stayed in the pool
    const p = { swapFeeBps: 36n, managerFeeBps: 0n, reserveAlgo: 599_938_016_903n + 201_742_173n, reserveAsset: 59_281_585_920n - 19_982_000n }
    expect(pactSwapOut(p, false, 20_000_000n)).toBe(201_742_173n)
  })
  it('takes the manager cut off the output', () => {
    const p = { swapFeeBps: 100n, managerFeeBps: 5_000n, reserveAlgo: 1_000_000_000n, reserveAsset: 1_000_000_000n }
    const gross = (1_000_000_000n * 990_000n) / 1_000_990_000n
    expect(pactSwapOut(p, true, 1_000_000n)).toBe(gross - (gross * 50n) / 10_000n)
  })
  it('pays nothing for nothing', () => {
    expect(pactSwapOut({ swapFeeBps: 36n, managerFeeBps: 0n, reserveAlgo: 10n, reserveAsset: 10n }, true, 0n)).toBe(0n)
  })
})

describe('pactPoolOf', () => {
  it('accepts the real pool', () => {
    const r = pactPoolOf(3662410374n, PACT_MAINNET.factoryAddress, STATE)
    expect('pool' in r && r.pool).toEqual({ app: 3662410374n, asset: 31566704n, swapFeeBps: 36n, managerFeeBps: 0n, reserveAlgo: 487235715296n, reserveAsset: 57584474534n })
  })
  const without = (k: string, v?: bigint) => STATE.map((e) => (e.key === k ? { key: k, ...(v !== undefined ? { uint: v } : {}) } : e))
  it.each([
    ['another creator', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', STATE],
    ['another vault', PACT_MAINNET.factoryAddress, without('vault', 1n)],
    ['another factory', PACT_MAINNET.factoryAddress, without('factory', 1n)],
    ['not bootstrapped', PACT_MAINNET.factoryAddress, without('bootstrapped', 0n)],
    ['allowlisted', PACT_MAINNET.factoryAddress, without('must_allowlist', 1n)],
    ['an ASA pair', PACT_MAINNET.factoryAddress, without('asset_a', 31566704n)],
    ['weighted 80/20', PACT_MAINNET.factoryAddress, without('weight_a', 8000n)],
    ['a 3% fee', PACT_MAINNET.factoryAddress, without('swap_fee_bps', 300n)],
  ])('refuses %s', (_, creator, state) => {
    expect('reason' in pactPoolOf(3662410374n, creator, state)).toBe(true)
  })
})

describe('decodePactSwapped', () => {
  it('reads the real event', () => {
    const log = hex('adaa71c93faabcaeacc3f4b2674428dc72ee0a1eda565cbde653669a4c59660468de71760000000001e1ab700000000001312d000000000000000000000000000c06575d')
    const e = decodePactSwapped(log)!
    expect([e.assetIn, e.amountIn, e.assetOut, e.amountOut]).toEqual([31566704n, 20_000_000n, 0n, 201_742_173n])
    expect(decodePactSwapped(log.slice(0, 60))).toBeNull()
  })
  it('knows a swap call', () => {
    expect(isPactSwap([hex('035942b0'), hex('000000000c049346')])).toBe(true)
    expect(isPactSwap([hex('035942b0')])).toBe(false)
  })
})
