import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as C from '@qwoop/curve'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'
import { CURVE_BOX_BYTES, type ChainCurve, decodeCurve } from '../lib/chain'
import { FACTORY_SIGNED_METHODS, MAX_BOX_MBR } from '../lib/guard'
import { VEST_CLOCK_MARGIN_S, freeInApp, shareVesting, vestingWords } from '../lib/vesting'

/** Each factory version's ARC-56, read as data (the site does not bundle the artifacts). */
type Arc56 = { methods: { name: string; args: { type: string }[]; returns: { type: string } }[]; structs: Record<string, { name: string; type: string }[]> }
const artifact = (path: string): Arc56 => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../contracts/smart_contracts/artifacts/${path}`, import.meta.url)), 'utf8')) as Arc56
const V1 = artifact('qwoop_factory/QwoopFactory.arc56.json')
const V2 = artifact('qwoop_factory_v2/QwoopFactoryV2.arc56.json')
const signatures = (a: Arc56) => new Set(a.methods.map((m) => `${m.name}(${m.args.map((x) => x.type).join(',')})${m.returns.type}`))
const SIZE: Record<string, number> = { uint64: 8, address: 32, bool: 1 }
/** Byte offset of each field of a static ARC-4 struct whose bools stand alone (as in CurveData). */
const offsets = (fields: { name: string; type: string }[]) => {
  const m = new Map<string, number>()
  let at = 0
  for (const f of fields) {
    m.set(f.name, at)
    at += SIZE[f.type]!
  }
  return { m, size: at }
}
const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)

describe('every factory version, as the site reads it', () => {
  it('signs the same methods on 1.1 and 2', () => {
    for (const a of [V1, V2]) for (const sig of Object.values(FACTORY_SIGNED_METHODS)) expect(signatures(a).has(sig)).toBe(true)
  })

  it('decodes each version curve box at the offsets of its ARC-56', () => {
    // no adjacent bools in either layout: each takes one byte, so the offsets are a plain sum
    for (const [layout, a] of [['1.1', V1], ['2', V2]] as const) {
      const { m, size } = offsets(a.structs.CurveData!)
      expect(size).toBe(CURVE_BOX_BYTES[layout])
      expect([m.get('asset'), m.get('creator'), m.get('settled'), m.get('realAlgo'), m.get('tokenReserve'), m.get('windowDeposits'), m.get('windowTokens'), m.get('completed'), m.get('graduated')]).toEqual([0, 8, 48, 49, 57, 89, 97, 129, 170])
    }
    const { m } = offsets(V2.structs.CurveData!)
    expect([m.get('settledAt'), m.get('windowReleased')]).toEqual([171, 179])
    expect(offsets(V2.structs.WindowShareBox!).size).toBe(17)
  })

  it('lets a first deposit on 2 pay its bigger deposit box', () => {
    // 2,500 + 400 x (1 + 8 + 32 + 17): the factory's depositBoxMbr
    expect(2_500n + 400n * (1n + 8n + 32n + 17n)).toBeLessThanOrEqual(MAX_BOX_MBR)
  })
})

describe('a Window share on a vesting launch', () => {
  const settledAt = 1_800_000_000
  const curve = (o: Partial<ChainCurve> = {}): ChainCurve => {
    const v = new Uint8Array(187)
    v.set(u64(1_000_000_000n), 89) // windowDeposits: 1,000 ALGO
    v.set(u64(40_000_000_000n), 97) // windowTokens: 40,000 tokens
    v[48] = 0x80
    v.set(u64(BigInt(settledAt)), 171)
    return { ...decodeCurve(v), ...o }
  }
  // a quarter of the Window: 10,000 tokens
  const box = { deposit: 250_000_000n, released: 0n, opened: true }

  it('unlocks 25% at the settlement, the rest linearly, all of it after 48 h', () => {
    const at0 = shareVesting(curve(), box, settledAt)!
    expect(at0.share).toBe(10_000_000_000n)
    expect([at0.vested, at0.available, at0.locked]).toEqual([2_500_000_000n, 2_500_000_000n, 7_500_000_000n])
    expect(at0.endsAt).toBe(settledAt + 172_800)
    const half = shareVesting(curve(), box, settledAt + 86_400)!
    expect(half.vested).toBe(C.windowVested(10_000_000_000n, BigInt(settledAt), BigInt(settledAt + 86_400)))
    expect(half.vested).toBe(6_250_000_000n)
    const end = shareVesting(curve(), box, settledAt + 172_800)!
    expect([end.vested, end.locked]).toEqual([10_000_000_000n, 0n])
    // what was sold or claimed is no longer available
    const sold = shareVesting(curve(), { ...box, released: 3_000_000_000n }, settledAt + 86_400)!
    expect([sold.available, sold.locked]).toEqual([3_250_000_000n, 3_750_000_000n])
    // before the settlement, or on a 1.1 launch, there is nothing to compute
    expect(shareVesting(curve({ settled: false, settledAt: 0n }), box, settledAt)).toBeNull()
    expect(shareVesting(curve({ layout: '1.1', settledAt: null, windowReleased: null }), box, settledAt)).toBeNull()
  })

  it('counts as sellable the balance plus the unlocked part, never the part still locked', () => {
    const v = shareVesting(curve(), { ...box, released: 1_000_000_000n }, settledAt)!
    // the API's inApp: 2,000 bought plus the share still in the factory (10,000 - 1,000 released)
    expect(freeInApp(2_000_000_000n + 9_000_000_000n, v)).toBe(2_000_000_000n + 1_500_000_000n)
    // a share not opened yet is not in inApp: the sell opens it, so its unlocked part counts
    const pending = shareVesting(curve(), { ...box, opened: false }, settledAt)!
    expect(freeInApp(0n, pending)).toBe(2_500_000_000n)
    // no vesting: inApp as it is
    expect(freeInApp(5n, null)).toBe(5n)
    expect(VEST_CLOCK_MARGIN_S).toBeGreaterThan(0)
  })

  it('says it in plain words', () => {
    expect(vestingWords({ instantBps: 2_500, seconds: 172_800 })).toBe('25% unlocks when the Window settles, right after it closes, and the rest unlocks linearly over the next 48 hours')
  })
})
