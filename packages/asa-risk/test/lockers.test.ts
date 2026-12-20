import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { decodeQwoopLockBox, decodeVestigeVault, encodeAddress, logicSigAddress, ZERO_ADDRESS } from '../src/lockers.js'

const fx = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/lockers.json', import.meta.url)), 'utf8'))
const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'))
// Vestige's API gives numbers past 2^53 as JSON floats: compare those at float precision
const same = (got: bigint, want: number) => (Math.abs(want) > Number.MAX_SAFE_INTEGER ? Number(got) === want : got === BigInt(want))

describe('addresses', () => {
  it('encodes like algosdk', () => {
    expect(ZERO_ADDRESS).toBe('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ')
    // the LogicSig address of `#pragma version 10; pushint 1; return` (algod /v2/teal/compile)
    expect(logicSigAddress(bytes('CoEBQw=='))).toBe('U3ZXEUNFRSUDPPNFC6U7OBYO4S4AUOEP4RDBI23L2Q5TX3K5LTSVWQOKFM')
    expect(() => encodeAddress(new Uint8Array(31))).toThrow()
  })
})

describe('Qwoop Locker boxes', () => {
  for (const q of fx.qwoop) {
    it(`lock of ${q.expect.owner.slice(0, 6)}`, () => {
      const l = decodeQwoopLockBox(bytes(q.value))!
      expect(l.assetId).toBe(BigInt(q.assetId))
      expect(l.owner).toBe(q.expect.owner)
      expect(l.amount).toBe(BigInt(q.expect.amount))
      expect(l.unlockAt).toBe(BigInt(q.expect.unlockAt))
      // the box keeps the latest block time the call saw; the indexer records the confirming block's time
      expect(Number(BigInt(q.expect.createdAt) - l.createdAt)).toBeGreaterThanOrEqual(0)
      expect(Number(BigInt(q.expect.createdAt) - l.createdAt)).toBeLessThanOrEqual(10)
    })
  }
  it('refuses another length', () => {
    expect(decodeQwoopLockBox(new Uint8Array(63))).toBeNull()
    expect(decodeQwoopLockBox(new Uint8Array(72))).toBeNull()
  })
})

describe('Vestige vaults (both programs, every kind, burns)', () => {
  for (const v of fx.vestige) {
    it(`vault ${v.appId}`, () => {
      const d = decodeVestigeVault(v.approvalSha256, v.globalState)!
      const e = v.expect
      expect(d.assetId).toBe(BigInt(e.asset_id))
      expect(d.kind).toBe(['single', 'interval', 'halving'][e.type])
      expect(same(d.initial, e.initial_amount)).toBe(true)
      expect(same(d.released, e.given_amount)).toBe(true)
      expect(d.amount).toBe(d.initial - d.released)
      expect(same(d.timePerStep, e.time_per_step)).toBe(true)
      if (e.claimer === ZERO_ADDRESS) {
        expect(d).toMatchObject({ burn: true, owner: null, unlockAt: null })
      } else {
        expect(d).toMatchObject({ burn: false, owner: e.claimer })
        expect(same(d.unlockAt!, e.next_release)).toBe(true)
      }
    })
  }

  it('covers both programs, the three kinds and burns', () => {
    const progs = new Set(fx.vestige.map((v: { approvalSha256: string }) => v.approvalSha256))
    expect(progs.size).toBe(2)
    const kinds = new Set(fx.vestige.map((v: { expect: { type: number } }) => v.expect.type))
    expect([...kinds].sort()).toEqual([0, 1, 2])
    expect(fx.vestige.some((v: { expect: { claimer: string } }) => v.expect.claimer === ZERO_ADDRESS)).toBe(true)
  })

  it('refuses an unknown program, a wrong length or an unknown kind', () => {
    const v = fx.vestige[0]
    expect(decodeVestigeVault('00'.repeat(32), v.globalState)).toBeNull()
    expect(decodeVestigeVault(v.approvalSha256, { 'AA==': v.globalState['AA=='] })).toBeNull()
    const other = fx.vestige.find((x: { approvalSha256: string }) => x.approvalSha256 !== v.approvalSha256)
    expect(decodeVestigeVault(v.approvalSha256, other.globalState)).toBeNull()
    const blob = bytes(v.globalState['AQ=='])
    blob[(v.approvalSha256.startsWith('2dd8') ? 152 : 144) - 127] = 9
    expect(decodeVestigeVault(v.approvalSha256, { 'AA==': v.globalState['AA=='], 'AQ==': Buffer.from(blob).toString('base64') })).toBeNull()
  })
})
