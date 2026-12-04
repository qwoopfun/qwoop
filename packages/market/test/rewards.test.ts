import { describe, expect, it } from 'vitest'
import { addShares, addressPublicKey, allocateEpoch, buildRewardTree, encodeAddress, verifyRewardProof } from '../src/index.js'

const addr = (n: number) => {
  const pk = new Uint8Array(32)
  new DataView(pk.buffer).setUint32(0, n + 1)
  pk[31] = n % 251
  return encodeAddress(pk)
}

describe('allocateEpoch', () => {
  it('splits a small budget pro rata to the platform fee each trader paid', () => {
    const fees = new Map([
      [addr(1), 3_000_000n],
      [addr(2), 1_000_000n],
    ])
    const a = allocateEpoch(1_000_000n, fees)
    expect(a.shares.get(addr(1))).toBe(750_000n)
    expect(a.shares.get(addr(2))).toBe(250_000n)
    expect(a.allocated).toBe(1_000_000n)
    expect(a.toBuyback).toBe(0n)
  })

  it('caps everyone at half their fee and sends the rest to the buyback', () => {
    const fees = new Map([
      [addr(1), 3_000_000n],
      [addr(2), 1_000_000n],
    ])
    const a = allocateEpoch(10_000_000n, fees)
    expect(a.shares.get(addr(1))).toBe(1_500_000n)
    expect(a.shares.get(addr(2))).toBe(500_000n)
    expect(a.toBuyback).toBe(8_000_000n)
    expect(a.allocated + a.toBuyback).toBe(10_000_000n)
  })

  it('never hands out more than the budget, and wash trading always loses', () => {
    for (let n = 1; n < 40; n++) {
      const fees = new Map(Array.from({ length: n }, (_, i) => [addr(i), BigInt(1 + ((i * 7919) % 5000)) * 1_000n] as const))
      for (const budget of [0n, 1n, 999n, 123_456n, 50_000_000n]) {
        const a = allocateEpoch(budget, fees)
        expect(a.allocated + a.toBuyback).toBeLessThanOrEqual(budget)
        for (const [who, share] of a.shares) {
          // a platform fee of f costs a self-trader at least 0.4/0.3 f in fees; the cashback is at most f / 2
          const f = fees.get(who) as bigint
          expect(share * 2n).toBeLessThanOrEqual(f)
          expect(share * 3n).toBeLessThan((f * 4n) / 1n)
        }
      }
    }
  })

  it('adds a week onto the running totals', () => {
    const t = addShares(new Map([[addr(1), 5n]]), new Map([[addr(1), 2n], [addr(2), 3n]]))
    expect([t.get(addr(1)), t.get(addr(2))]).toEqual([7n, 3n])
  })
})

describe('buildRewardTree', () => {
  it('reads an address back to its public key and refuses a bad checksum', () => {
    const a = addr(5)
    expect(encodeAddress(addressPublicKey(a))).toBe(a)
    expect(() => addressPublicKey(`${a.slice(0, 57)}${a[57] === 'A' ? 'B' : 'A'}`)).toThrow()
  })

  it('proves every leaf, for any size, and nothing else', () => {
    for (const n of [1, 2, 3, 4, 5, 7, 8, 9, 31, 64, 100]) {
      const totals = new Map(Array.from({ length: n }, (_, i) => [addr(i), BigInt(1_000 + i * 17)] as const))
      const tree = buildRewardTree(totals)
      expect(tree.sum).toBe([...totals.values()].reduce((s, v) => s + v, 0n))
      for (const [who, total] of totals) {
        const proof = tree.proof(who)
        expect(verifyRewardProof(tree.root, who, total, proof)).toBe(true)
        expect(verifyRewardProof(tree.root, who, total + 1n, proof)).toBe(false)
        if (n > 1) expect(verifyRewardProof(tree.root, addr(n + 7), total, proof)).toBe(false)
      }
    }
  })

  it('gives the same root whatever order the list comes in', () => {
    const entries = Array.from({ length: 20 }, (_, i) => [addr(i), BigInt(i + 1)] as const)
    expect(buildRewardTree(new Map(entries)).root).toEqual(buildRewardTree(new Map([...entries].reverse())).root)
  })
})
