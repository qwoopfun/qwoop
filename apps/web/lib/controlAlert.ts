import type { FeedChange } from './api'
import { changeText } from './controlUse'
import { ALGOD } from './nodes'

/**
 * Which tokens in a wallet changed who controls them, worked out in the browser: the wallet is read from
 * a public node and compared here with the API's public feed of changes, not sent to the API to be compared.
 *
 * The reserve address is left out: it holds no power over anyone's tokens. A change the wallet signed
 * itself is left out of the note (it knows), never out of the list.
 */
export const DAY_MS = 86_400_000
/** How far back the corner note looks, and the list on "Your tokens". */
export const NOTE_DAYS = 30
export const LIST_DAYS = 365
/** What the feed gives at once (its own maximum). */
export const FEED_MAX = 100

export interface TokenChange {
  assetId: string
  name: string
  unitName: string
  /** The latest change, and the id its note is remembered by once closed. */
  time: string
  id: string
  /** Latest first. */
  changes: { key: string; time: string; txid: string; text: string }[]
}

/** The feed since `since`, one entry for each asset, the latest first. `not`: a wallet whose own changes do not count. */
export function byToken(feed: readonly FeedChange[], since: number, not?: string): TokenChange[] {
  const out = new Map<string, TokenChange>()
  for (const c of feed) {
    if (c.field === 'reserve' || Date.parse(c.time) < since || (not !== undefined && c.sender === not)) continue
    let t = out.get(c.assetId)
    if (t === undefined) out.set(c.assetId, (t = { assetId: c.assetId, name: c.name, unitName: c.unitName, time: c.time, id: `${c.assetId}.${c.round}`, changes: [] }))
    t.changes.push({ key: `${c.txid}.${c.field}.${c.to ?? ''}`, time: c.time, txid: c.txid, text: changeText(c) })
  }
  return [...out.values()]
}

/** From when the feed is whole: a full page stops at its oldest entry, and earlier changes may exist. */
export function coveredFrom(feed: readonly FeedChange[], since: number): number {
  const last = feed.length >= FEED_MAX ? feed.at(-1) : undefined
  return last === undefined ? since : Math.max(since, Date.parse(last.time))
}

/** What a wallet holds a balance of: asset id → frozen in it. Throws when the node does not answer. */
export async function readHeld(network: string, address: string, signal?: AbortSignal): Promise<Map<string, boolean>> {
  const node = ALGOD[network]
  if (node === undefined) throw new Error('no public node for this network')
  const r = await fetch(`${node}/v2/accounts/${address}?format=json`, { cache: 'no-store', ...(signal ? { signal } : {}) })
  // an address the chain has never seen holds nothing
  if (r.status === 404) return new Map()
  if (!r.ok) throw new Error(`node ${r.status}`)
  return heldOf(await r.json())
}

export function heldOf(account: unknown): Map<string, boolean> {
  const list = (account as { assets?: { 'asset-id': number; amount: number; 'is-frozen'?: boolean }[] } | null)?.assets ?? []
  return new Map(list.filter((a) => a.amount > 0).map((a) => [String(a['asset-id']), a['is-frozen'] === true]))
}

/** An asset's names from the node, for one frozen in the wallet that the feed does not name. */
export async function readName(network: string, assetId: string, signal?: AbortSignal): Promise<string> {
  const node = ALGOD[network]
  try {
    const r = await fetch(`${node}/v2/assets/${assetId}`, signal ? { signal } : {})
    if (r.ok) {
      const p = ((await r.json()) as { params?: { name?: string; 'unit-name'?: string } }).params
      return p?.['unit-name']?.trim() || p?.name?.trim() || `#${assetId}`
    }
  } catch {
    // the id says enough
  }
  return `#${assetId}`
}

export const labelOf = (t: Pick<TokenChange, 'assetId' | 'name' | 'unitName'>) => t.unitName.trim() || t.name.trim() || `#${t.assetId}`
