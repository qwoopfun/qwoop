import type { AssetUsed, ControlChange } from './api'
import { fmtTokens, shortAddress } from './format'

const n = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString('en-US')} ${v === 1 ? one : many}`
/** When the register was last read: a "never" is only as good as its hour. */
const asOf = (iso: string | null) => (iso === null ? '' : ` as of ${new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`)
export const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
const ROLE = { manager: 'Manager', reserve: 'Reserve', freeze: 'Freeze', clawback: 'Clawback' } as const

/** What one change did, in words. */
export function changeText(c: Pick<ControlChange, 'field' | 'from' | 'to'>): string {
  if (c.field === 'destroyed') return 'Asset destroyed'
  return c.to === null ? `${ROLE[c.field]} permanently removed` : `${ROLE[c.field]} changed from ${shortAddress(c.from ?? '')} to ${shortAddress(c.to)}`
}

/**
 * What was done with an asset's freeze and clawback, in plain words and without a guess at why: one line
 * for each. Empty while it is still being read or when the asset never had either address.
 */
export function useLines(u: AssetUsed | null | undefined, asset: { decimals: number | null; unit: string; defaultFrozen: boolean }): string[] {
  if (u === null || u === undefined || !u.complete) return []
  const out: string[] = []
  if (u.freezes + u.unfreezes + u.clawbacks === 0) return [asset.defaultFrozen ? 'Wallets start frozen, and none has been unfrozen yet. No tokens have been taken back.' : `Never used${asOf(u.readAt)}: no wallet has been frozen and no tokens have been taken back.`]
  if (u.freezes > 0) {
    const who = u.byContract.freezes === u.freezes ? 'A contract has frozen' : 'Its freeze address has frozen'
    const now = u.walletsFrozenNow === 0 ? 'none remain frozen' : u.walletsFrozenNow === u.walletsFrozen ? (u.walletsFrozen === 1 ? 'it remains frozen' : 'all remain frozen') : `${u.walletsFrozenNow.toLocaleString('en-US')} ${u.walletsFrozenNow === 1 ? 'remains' : 'remain'} frozen`
    out.push(`${who} ${n(u.walletsFrozen, 'wallet')} so far; ${now}.`)
  }
  if (asset.defaultFrozen && u.unfreezes > 0) out.push(`Every wallet starts frozen until its freeze address unfreezes it. That has happened ${n(u.unfreezes, 'time')}.`)
  if (u.clawbacks > 0) out.push(`${u.byContract.clawbacks === u.clawbacks ? 'A contract has taken tokens back' : 'Its clawback address has taken tokens back'} ${n(u.clawbacks, 'time')}${asset.decimals === null ? '' : `, totaling ${fmtTokens(Number(u.clawedBack) / 10 ** asset.decimals)} ${asset.unit}`}.`)
  if (u.last !== null) out.push(`Last used ${day(u.last)}. The chain shows what was done, not why.`)
  return out
}
