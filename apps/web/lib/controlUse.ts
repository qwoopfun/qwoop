import type { AssetUsed, ControlChange } from './api'
import { fmtTokens, shortAddress } from './format'

const n = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString('en-US')} ${v === 1 ? one : many}`
export const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
const ROLE = { manager: 'Manager', reserve: 'Reserve', freeze: 'Freeze', clawback: 'Clawback' } as const

/** What one change did, in words. */
export function changeText(c: Pick<ControlChange, 'field' | 'from' | 'to'>): string {
  if (c.field === 'destroyed') return 'Asset destroyed'
  return c.to === null ? `${ROLE[c.field]} dropped for good` : `${ROLE[c.field]} moved from ${shortAddress(c.from ?? '')} to ${shortAddress(c.to)}`
}

/**
 * What was done with an asset's freeze and clawback, in plain words and without a guess at why: one line
 * for each. Empty while it is still being read or when the asset never had either address.
 */
export function useLines(u: AssetUsed | null | undefined, asset: { decimals: number | null; unit: string; defaultFrozen: boolean }): string[] {
  if (u === null || u === undefined || !u.complete) return []
  const out: string[] = []
  if (u.freezes + u.unfreezes + u.clawbacks === 0) return [asset.defaultFrozen ? 'Wallets start frozen, and none was opened yet. Nothing was ever taken back.' : 'Never used: no wallet was frozen and nothing was taken back.']
  if (u.freezes > 0) {
    const who = u.byContract.freezes === u.freezes ? 'A contract froze' : 'Its freeze address froze'
    const now = u.walletsFrozenNow === 0 ? 'none is frozen now' : u.walletsFrozenNow === u.walletsFrozen ? (u.walletsFrozen === 1 ? 'it still is' : 'all still are') : `${u.walletsFrozenNow.toLocaleString('en-US')} still ${u.walletsFrozenNow === 1 ? 'is' : 'are'}`
    out.push(`${who} ${n(u.walletsFrozen, 'wallet')} so far; ${now}.`)
  }
  if (asset.defaultFrozen && u.unfreezes > 0) out.push(`Every wallet starts frozen until it is opened. That was done ${n(u.unfreezes, 'time')}.`)
  if (u.clawbacks > 0) out.push(`${u.byContract.clawbacks === u.clawbacks ? 'A contract took tokens back' : 'Its clawback address took tokens back'} ${n(u.clawbacks, 'time')}${asset.decimals === null ? '' : `, ${fmtTokens(Number(u.clawedBack) / 10 ** asset.decimals)} ${asset.unit} in all`}.`)
  if (u.last !== null) out.push(`Last used ${day(u.last)}. The chain shows what was done, not why.`)
  return out
}
