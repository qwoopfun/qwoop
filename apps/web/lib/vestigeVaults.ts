/**
 * Every Vestige vault, from lib/vestige-vaults.json (read once on mainnet by scripts/vestige-vaults.ts,
 * with the scanner's decoder). Pure functions: the page /vestige/vaults filters and counts with them.
 */
import data from './vestige-vaults.json'

export type VaultKind = 'single' | 'interval' | 'halving'
/** empty: nothing left (checked first, so an unfunded burn vault is not counted as burned); burned: never
 *  released; claimable: the next release has passed (for a stepped vault, at least one step); locked: it has not. */
export type VaultState = 'burned' | 'empty' | 'claimable' | 'locked'

export interface Vault {
  appId: string
  assetId: string
  owner: string | null
  kind: VaultKind
  burn: boolean
  initial: bigint
  released: bigint
  left: bigint
  /** Unix seconds; null for a burn vault. */
  nextRelease: number | null
  timePerStep: number
}

export interface VaultAsset {
  name: string
  unit: string
  decimals: number
}

type Row = [string, string, string | null, number, number, string, string, string | null, string]
const KINDS: VaultKind[] = ['single', 'interval', 'halving']

export const SNAPSHOT = { round: data.round, readAt: data.readAt }

export const VAULTS: Vault[] = (data.vaults as unknown as Row[]).map(([appId, assetId, owner, kind, burn, initial, released, nextRelease, timePerStep]) => {
  const i = BigInt(initial)
  const r = BigInt(released)
  return {
    appId,
    assetId,
    owner,
    kind: KINDS[kind] ?? 'single',
    burn: burn === 1,
    initial: i,
    released: r,
    left: i > r ? i - r : 0n,
    nextRelease: nextRelease === null ? null : Number(nextRelease),
    timePerStep: Number(timePerStep),
  }
})

const ASSETS = data.assets as unknown as Record<string, [string, string, number] | null>

/** The asset a vault holds; null when it was deleted since. */
export function vaultAsset(assetId: string): VaultAsset | null {
  const a = ASSETS[assetId]
  return a ? { name: a[0], unit: a[1], decimals: a[2] } : null
}

export function vaultState(v: Vault, nowSec: number): VaultState {
  if (v.left === 0n) return 'empty'
  if (v.burn) return 'burned'
  return v.nextRelease !== null && v.nextRelease > nowSec ? 'locked' : 'claimable'
}

/** An owner address typed or pasted in any case, upper-cased; null when it is not one. */
export function ownerQuery(q: string): string | null {
  const t = q.trim()
  return /^[A-Z2-7]{58}$/i.test(t) ? t.toUpperCase() : null
}

/** What is left as a whole percent of what the vault was given (null when it was given nothing). */
export function leftPct(v: Vault): number | null {
  return v.initial > 0n ? Number((v.left * 100n) / v.initial) : null
}

/** What is left in the vault, in whole tokens (a number: for display only). */
export function leftTokens(v: Vault): number {
  const d = vaultAsset(v.assetId)?.decimals ?? 0
  return Number(v.left) / 10 ** d
}

export interface VaultQuery {
  /** An asset ID, an application ID, an owner address, or part of a name or ticker. */
  q?: string
  state?: VaultState | 'all'
}

export function filterVaults(vaults: Vault[], query: VaultQuery, nowSec: number): Vault[] {
  const q = (query.q ?? '').trim()
  const state = query.state ?? 'all'
  const lower = q.toLowerCase()
  return vaults.filter((v) => {
    if (state !== 'all' && vaultState(v, nowSec) !== state) return false
    if (!q) return true
    if (/^\d+$/.test(q)) return v.assetId === q || v.appId === q
    if (/^[A-Z2-7]{58}$/i.test(q)) return v.owner === q.toUpperCase()
    const a = vaultAsset(v.assetId)
    return a !== null && (a.name.toLowerCase().includes(lower) || a.unit.toLowerCase().includes(lower))
  })
}

export function countStates(vaults: Vault[], nowSec: number): Record<VaultState, number> {
  const c: Record<VaultState, number> = { burned: 0, empty: 0, claimable: 0, locked: 0 }
  for (const v of vaults) c[vaultState(v, nowSec)]++
  return c
}

/** Vaults still locked whose next release falls within `days`. */
export function unlockingWithin(vaults: Vault[], nowSec: number, days: number): number {
  return vaults.filter((v) => vaultState(v, nowSec) === 'locked' && v.nextRelease! <= nowSec + days * 86_400).length
}

/** Locked first (soonest release first), then claimable, then burned, then empty. */
export function sortVaults(vaults: Vault[], nowSec: number): Vault[] {
  const rank: Record<VaultState, number> = { locked: 0, claimable: 1, burned: 2, empty: 3 }
  return [...vaults].sort((a, b) => {
    const sa = vaultState(a, nowSec)
    const sb = vaultState(b, nowSec)
    if (sa !== sb) return rank[sa] - rank[sb]
    if (sa === 'locked') return a.nextRelease! - b.nextRelease!
    return Number(BigInt(b.appId) - BigInt(a.appId))
  })
}
