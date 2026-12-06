import * as C from '@qwoop/curve'
import algosdk from 'algosdk'

/**
 * Reads straight from a public algod node, not from the Qwoop API: the browser uses these numbers to
 * check the minimum output of a trade the API built, so they must not come from the same place as the
 * group they check. Nodely's free endpoints need no token (and are in the CSP's connect-src).
 */
export const ALGOD: Readonly<Record<string, string>> = {
  mainnet: 'https://mainnet-api.4160.nodely.dev',
  testnet: 'https://testnet-api.4160.nodely.dev',
}

/** The genesis hash of each public network: a group for another network is refused before signing. */
export const GENESIS: Readonly<Record<string, string>> = {
  mainnet: 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
  testnet: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
}

export class ChainUnreadable extends Error {}

async function get(network: string, path: string): Promise<unknown> {
  const base = ALGOD[network]
  if (!base) throw new ChainUnreadable(`no public node for ${network}`)
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 6_000)
  try {
    const r = await fetch(base + path, { signal: ctrl.signal, cache: 'no-store' })
    if (!r.ok) throw new ChainUnreadable(`algod ${r.status}`)
    return await r.json()
  } catch (e) {
    throw e instanceof ChainUnreadable ? e : new ChainUnreadable((e as Error).message)
  } finally {
    clearTimeout(t)
  }
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const u64 = (b: Uint8Array, at: number) => algosdk.bytesToBigInt(b.subarray(at, at + 8))

/** The part of a launch's curve box the browser needs (ARC-4 CurveData, see the factory's ARC-56). */
export interface ChainCurve {
  readonly asset: bigint
  /** Who called launch(): the factory records the caller, so only the team's key can make a launch with the team as creator. */
  readonly creator: string
  readonly settled: boolean
  readonly realAlgo: bigint
  readonly tokenReserve: bigint
  /**
   * ALGO deposited in the Window; settling runs it as one buy on the curve as the launch left it
   * (after the creator's first buy, if any; the fresh curve otherwise).
   */
  readonly windowDeposits: bigint
  readonly completed: boolean
  readonly graduated: boolean
}

/**
 * Decodes a CurveData box. Layout (static ARC-4 tuple; the bools stand alone, one byte each):
 * asset 0, creator 8, launchRound 40, settled 48, realAlgo 49, tokenReserve 57, creatorFees 65,
 * liquidityFund 73, creatorLocked 81, windowDeposits 89, windowTokens 97, windowRefund 105,
 * windowClaimed 113, windowRefundPaid 121, completed 129, completedAt 130, lpAsset 138,
 * lpLocked 146, rootK0 154, issued0 162, graduated 170. 171 bytes in all.
 */
export function decodeCurve(v: Uint8Array): ChainCurve {
  if (v.length !== 171) throw new ChainUnreadable(`curve box has ${v.length} bytes, expected 171`)
  return {
    asset: u64(v, 0),
    creator: algosdk.encodeAddress(v.subarray(8, 40)),
    settled: (v[48]! & 0x80) !== 0,
    realAlgo: u64(v, 49),
    tokenReserve: u64(v, 57),
    windowDeposits: u64(v, 89),
    completed: (v[129]! & 0x80) !== 0,
    graduated: (v[170]! & 0x80) !== 0,
  }
}

/**
 * The curve a trade meets. A closed but unsettled Window is settled by the first trade, inside the
 * same call, before the trade itself: the deposits run as one buy on the curve as it stands, i.e.
 * the fresh curve or the curve right after the creator's first buy at launch (the factory's
 * settleInternal; no trade can happen before the Window settles). Nothing can change the deposits
 * once the Window closes, so the price is known.
 */
export function tradeState(c: ChainCurve): C.CurveState {
  const now = { realAlgo: c.realAlgo, tokenReserve: c.tokenReserve }
  if (c.settled || c.windowDeposits === 0n) return now
  return C.settleWindow(C.DEFAULT_PARAMS, C.DEFAULT_FEES, now, c.windowDeposits).next
}

/** A launch's curve, read from the factory's "c" + launch id box. */
export async function readCurve(network: string, factory: bigint, launchId: bigint): Promise<ChainCurve> {
  const name = new Uint8Array(9)
  name[0] = 0x63 // "c"
  name.set(algosdk.bigIntToBytes(launchId, 8), 1)
  const r = (await get(network, `/v2/applications/${factory}/box?name=${encodeURIComponent('b64:' + toB64(name))}`)) as { value?: string }
  if (typeof r.value !== 'string') throw new ChainUnreadable('curve box missing')
  return decodeCurve(b64(r.value))
}

/** An ASA's unit name and name, as its parameters on chain hold them (never the API's copy). */
export async function readAssetLabels(network: string, assetId: bigint): Promise<{ unitName: string; name: string }> {
  const r = (await get(network, `/v2/assets/${assetId}`)) as { params?: { 'unit-name'?: string; name?: string; 'unit-name-b64'?: string; 'name-b64'?: string } }
  const p = r.params
  if (!p) throw new ChainUnreadable('asset params missing')
  // the b64 forms hold the exact bytes (algod leaves the plain ones out when they are not valid UTF-8)
  const text = (b?: string, s?: string) => (b !== undefined ? new TextDecoder().decode(b64(b)) : (s ?? ''))
  return { unitName: text(p['unit-name-b64'], p['unit-name']), name: text(p['name-b64'], p.name) }
}

export interface ChainPool {
  readonly reserveAsset: bigint
  readonly reserveAlgo: bigint
  /** Tinyman's swap fee in bps, as the pool states it. */
  readonly feeBps: bigint
}

/** A Tinyman v2 pool's reserves from its local state (asset 1 is the token, asset 2 is ALGO). */
export function poolFromLocalState(kv: readonly { key: string; value: { uint?: number | bigint } }[], assetId: bigint): ChainPool {
  const m = new Map<string, bigint>()
  for (const e of kv) m.set(new TextDecoder().decode(b64(e.key)), BigInt(e.value.uint ?? 0))
  if (m.get('asset_1_id') !== assetId || (m.get('asset_2_id') ?? 0n) !== 0n) throw new ChainUnreadable('not the (token, ALGO) pool')
  const a = m.get('asset_1_reserves')
  const b = m.get('asset_2_reserves')
  if (a === undefined || b === undefined) throw new ChainUnreadable('pool reserves missing')
  return { reserveAsset: a, reserveAlgo: b, feeBps: m.get('total_fee_share') ?? 30n }
}

export async function readPool(network: string, tinyman: bigint, pool: string, assetId: bigint): Promise<ChainPool> {
  const r = (await get(network, `/v2/accounts/${pool}/applications/${tinyman}`)) as { 'app-local-state'?: { 'key-value'?: { key: string; value: { uint?: number } }[] } }
  const kv = r['app-local-state']?.['key-value']
  if (!kv) throw new ChainUnreadable('pool state missing')
  return poolFromLocalState(kv, assetId)
}
