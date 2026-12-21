import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAssetId } from '../src/asset-id.js'
import { applicationAddress, VESTIGE_VAULT_LAYOUTS } from '../src/lockers.js'

const dir = join(import.meta.dirname, '..', 'registry')
const read = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>
const HASH = /^[0-9a-f]{64}$/

describe('registry', () => {
  it('application accounts: each address is the one its id derives, with both hashes, once, in order', () => {
    const a = read('application-accounts.json').applications as { appId: string; address: string; approvalSha256: string; clearSha256: string; checkedAtRound: string }[]
    expect(a.length).toBeGreaterThan(0)
    for (const e of a) {
      expect(parseAssetId(e.appId), e.appId).not.toBeNull()
      expect(e.address, e.appId).toBe(applicationAddress(BigInt(e.appId)))
      expect(e.approvalSha256, e.appId).toMatch(HASH)
      expect(e.clearSha256, e.appId).toMatch(HASH)
      expect(e.checkedAtRound, e.appId).toMatch(/^[1-9]\d*$/)
    }
    const ids = a.map((e) => BigInt(e.appId))
    expect(new Set(ids).size).toBe(ids.length)
    expect([...ids].sort((x, y) => (x < y ? -1 : 1))).toEqual(ids)
  })

  it('every JSON file parses and has a version', () => {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) expect(read(f).version, f).toBe(1)
  })

  it('the Vestige archive keeps a claimer for every vault that is not a burn, and none for a burn', () => {
    const v = read('vestige-vaults.json') as { columns: string[]; vaults: [string, string, number | null, string | null, unknown, string | null][] }
    expect(v.columns).toEqual(['appId', 'assetId', 'burn', 'nextRelease', 'kind', 'owner'])
    expect(v.vaults.length).toBeGreaterThan(1000)
    for (const r of v.vaults) {
      if (r[2] === 1) expect(r[5], r[0]).toBeNull()
      else expect(r[5], r[0]).toMatch(/^[A-Z2-7]{58}$/)
    }
  })

  it('every program entry has canonical ids and sha256 hashes for both programs', () => {
    const entries = [
      ...((read('lp-lockers.json').lockers as Record<string, unknown>[]) ?? []),
      ...((read('burn-vaults.json').vaults as Record<string, unknown>[]) ?? []),
      ...((read('dex-factories.json').tokenFactories as Record<string, unknown>[]) ?? []),
      ...((read('dex-factories.json').poolValidators as Record<string, unknown>[]) ?? []),
    ]
    const ids = new Set<string>()
    for (const e of entries) {
      expect(typeof e.id).toBe('string')
      expect(ids.has(e.id as string), `duplicate ${String(e.id)}`).toBe(false)
      ids.add(e.id as string)
      if (e.appId !== null) expect(parseAssetId(String(e.appId)), String(e.id)).not.toBeNull()
      // one program, or several (Vestige vaults run two)
      const programs = (e.programs as { approvalSha256: string }[] | undefined) ?? [{ approvalSha256: e.approvalSha256 as string }]
      expect(programs.length, String(e.id)).toBeGreaterThan(0)
      for (const p of programs) expect(String(p.approvalSha256), String(e.id)).toMatch(HASH)
      expect(String(e.clearSha256), String(e.id)).toMatch(HASH)
    }
  })

  it('the Vestige layouts in the code are the registry\'s', () => {
    const v = (read('lp-lockers.json').lockers as Record<string, unknown>[]).find((l) => l.id === 'vestige-vault')!
    const fromRegistry = Object.fromEntries(
      (v.programs as { approvalSha256: string; stateLength: number; offsets: Record<string, number> }[]).map((p) => [
        p.approvalSha256,
        { length: p.stateLength, initial: p.offsets.initial, released: p.offsets.released, nextRelease: p.offsets.nextRelease, timePerStep: p.offsets.timePerStep, type: p.offsets.kind },
      ]),
    )
    expect(fromRegistry).toEqual(VESTIGE_VAULT_LAYOUTS)
  })

  it('a locker says how its unlock is stored and whether it publishes the owner', () => {
    for (const l of read('lp-lockers.json').lockers as Record<string, unknown>[]) {
      expect(['application_account', 'logicsig_escrow_per_lock']).toContain(l.custody)
      expect(typeof l.ownerPublished).toBe('boolean')
      expect((l.unlock as Record<string, unknown>).storage).toBeTruthy()
    }
  })

  it('known assets: one entry per canonical id', () => {
    const ids = (read('known-assets.json').assets as { assetId: string }[]).map((a) => a.assetId)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
