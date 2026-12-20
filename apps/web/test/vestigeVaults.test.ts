import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { countStates, filterVaults, leftPct, ownerQuery, sortVaults, unlockingWithin, type Vault, vaultAsset, vaultState, VAULTS } from '../lib/vestigeVaults'

const vault = (o: Partial<Vault>): Vault => ({ appId: '1', assetId: '31566704', owner: 'A'.repeat(58), kind: 'single', burn: false, initial: 10n, released: 0n, left: 10n, nextRelease: 2_000, timePerStep: 0, ...o })

describe('Vestige vaults', () => {
  it('every vault of the scanner archive is in the snapshot, and only those', () => {
    const archive = JSON.parse(readFileSync(new URL('../../../packages/asa-risk/registry/vestige-vaults.json', import.meta.url), 'utf8')) as { vaults: [string, string][] }
    expect(VAULTS.map((v) => [v.appId, v.assetId])).toEqual(archive.vaults.map((r) => [r[0], r[1]]))
  })

  it('a burn vault has no owner and never releases', () => {
    for (const v of VAULTS.filter((x) => x.burn)) {
      expect(v.owner).toBeNull()
      expect(v.nextRelease).toBeNull()
      expect(vaultState(v, 0)).toBe(v.left === 0n ? 'empty' : 'burned')
    }
  })

  it('an empty burn vault counts as empty, not burned; percent left', () => {
    expect(vaultState(vault({ burn: true, owner: null, nextRelease: null, left: 0n, initial: 0n }), 1_000)).toBe('empty')
    expect(leftPct(vault({ initial: 200n, left: 50n }))).toBe(25)
    expect(leftPct(vault({ initial: 0n, left: 0n }))).toBeNull()
  })

  it('states: burned, empty, claimable after the release time, locked before it', () => {
    expect(vaultState(vault({ burn: true, owner: null, nextRelease: null }), 1_000)).toBe('burned')
    expect(vaultState(vault({ left: 0n, released: 10n }), 1_000)).toBe('empty')
    expect(vaultState(vault({}), 1_999)).toBe('locked')
    expect(vaultState(vault({}), 2_000)).toBe('claimable')
  })

  it('counts add up to every vault', () => {
    const c = countStates(VAULTS, 1_800_000_000)
    expect(c.burned + c.empty + c.claimable + c.locked).toBe(VAULTS.length)
  })

  it('search by asset ID, vault ID, owner address or part of a name', () => {
    const vs = [vault({ appId: '7', assetId: '31566704' }), vault({ appId: '8', assetId: '386192725', owner: 'B'.repeat(58) })]
    expect(filterVaults(vs, { q: '31566704' }, 0).map((v) => v.appId)).toEqual(['7'])
    expect(filterVaults(vs, { q: '8' }, 0).map((v) => v.appId)).toEqual(['8'])
    expect(filterVaults(vs, { q: 'B'.repeat(58) }, 0).map((v) => v.appId)).toEqual(['8'])
    expect(filterVaults(vs, { q: 'b'.repeat(58) }, 0).map((v) => v.appId)).toEqual(['8'])
    expect(ownerQuery(' ' + 'b'.repeat(58) + ' ')).toBe('B'.repeat(58))
    expect(ownerQuery('31566704')).toBeNull()
    const usdc = vaultAsset('31566704')
    if (usdc) expect(filterVaults(vs, { q: usdc.unit.toLowerCase() }, 0).map((v) => v.appId)).toContain('7')
    expect(filterVaults(vs, { q: '', state: 'locked' }, 0)).toHaveLength(2)
    expect(filterVaults(vs, { q: '', state: 'burned' }, 0)).toHaveLength(0)
  })

  it('locked first, soonest release first; unlocking within a window', () => {
    const vs = [vault({ appId: '1', nextRelease: 5_000 }), vault({ appId: '2', burn: true, owner: null, nextRelease: null }), vault({ appId: '3', nextRelease: 3_000 }), vault({ appId: '4', nextRelease: 500 })]
    expect(sortVaults(vs, 1_000).map((v) => v.appId)).toEqual(['3', '1', '4', '2'])
    expect(unlockingWithin(vs, 1_000, 0.03)).toBe(1)
  })
})
