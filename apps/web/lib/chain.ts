import * as C from '@qwoop/curve'
import { PACT_MAINNET, type PactPool, pactPoolOf } from '@qwoop/market'
import algosdk from 'algosdk'
import { ALGOD } from './nodes'
import { GroupRefused } from './refused'

// re-exported: the guards and the tests read them from here
export { ALGOD, GENESIS } from './nodes'

export class ChainUnreadable extends Error {
  /** The node's own answer, when it gave one (403: it refuses this network, as past its free daily limit). */
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

/**
 * What to tell the person when something could not be read from the node before a signature. "Try again in a
 * moment" is wrong for a node that refuses their whole network until tomorrow: that one says what helps.
 */
export function chainRefusal(e: unknown, what: string): unknown {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  if (!(e instanceof ChainUnreadable)) return e
  return new GroupRefused(
    e.status === 403
      ? `The public Algorand node is blocking requests from your network right now, most likely because of its free daily limit. ${cap(what)} could not be checked, and nothing was sent. Switch networks, such as to mobile data, or try again later.`
      : `${cap(what)} could not be read from the chain. Nothing was sent. Try again in a moment.`,
  )
}

async function get(network: string, path: string, o: { missingIsNull?: boolean } = {}): Promise<unknown> {
  const base = ALGOD[network]
  if (!base) throw new ChainUnreadable(`no public node for ${network}`)
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 6_000)
  try {
    const r = await fetch(base + path, { signal: ctrl.signal, cache: 'no-store' })
    // a box that is not there (algod answers 404) is an answer, not a failure, when the caller says so
    if (r.status === 404 && o.missingIsNull === true) return null
    if (!r.ok) throw new ChainUnreadable(`algod ${r.status}`, r.status)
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

/**
 * The factory versions whose curve box the browser reads. Their CurveData differ only at the end:
 * qwoop-factory/2 adds settledAt and windowReleased after graduated, so each layout has its own size
 * and the size tells them apart (the box comes from the chain, never from the API).
 */
export type CurveLayout = '1.1' | '2'
export const CURVE_BOX_BYTES: Readonly<Record<CurveLayout, number>> = { '1.1': 171, '2': 187 }

/** The part of a launch's curve box the browser needs (ARC-4 CurveData, see the factory's ARC-56). */
export interface ChainCurve {
  /** The layout the box has: the version of the factory that holds the launch. */
  readonly layout: CurveLayout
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
  /** Tokens the Window's one buy got when it settled (0 before), owed pro rata to the depositors. */
  readonly windowTokens: bigint
  readonly completed: boolean
  readonly graduated: boolean
  /** qwoop-factory/2: block timestamp of the Window's settlement, when its shares start vesting (0 before); null on 1.1. */
  readonly settledAt: bigint | null
  /** qwoop-factory/2: Window tokens released so far (sold on the curve or claimed); null on 1.1. */
  readonly windowReleased: bigint | null
}

/**
 * Decodes a CurveData box. Layout (static ARC-4 tuple; the bools stand alone, one byte each):
 * asset 0, creator 8, launchRound 40, settled 48, realAlgo 49, tokenReserve 57, creatorFees 65,
 * liquidityFund 73, creatorLocked 81, windowDeposits 89, windowTokens 97, windowRefund 105,
 * windowClaimed 113, windowRefundPaid 121, completed 129, completedAt 130, lpAsset 138,
 * lpLocked 146, rootK0 154, issued0 162, graduated 170: 171 bytes on qwoop-factory/1.1. On
 * qwoop-factory/2 the same, then settledAt 171 and windowReleased 179: 187 bytes. `layout`, when
 * the caller knows the factory's version, must match the size; otherwise the size picks it.
 */
export function decodeCurve(v: Uint8Array, layout?: CurveLayout): ChainCurve {
  const found = (Object.keys(CURVE_BOX_BYTES) as CurveLayout[]).find((k) => CURVE_BOX_BYTES[k] === v.length)
  if (found === undefined || (layout !== undefined && layout !== found)) {
    throw new ChainUnreadable(`curve box has ${v.length} bytes, expected ${layout !== undefined ? CURVE_BOX_BYTES[layout] : Object.values(CURVE_BOX_BYTES).join(' or ')}`)
  }
  const v2 = found === '2'
  return {
    layout: found,
    asset: u64(v, 0),
    creator: algosdk.encodeAddress(v.subarray(8, 40)),
    settled: (v[48]! & 0x80) !== 0,
    realAlgo: u64(v, 49),
    tokenReserve: u64(v, 57),
    windowDeposits: u64(v, 89),
    windowTokens: u64(v, 97),
    completed: (v[129]! & 0x80) !== 0,
    graduated: (v[170]! & 0x80) !== 0,
    settledAt: v2 ? u64(v, 171) : null,
    windowReleased: v2 ? u64(v, 179) : null,
  }
}

/** One depositor's Window share box on qwoop-factory/2 (WindowShareBox: deposit, released, opened; 17 bytes). */
export interface ChainWindowShare {
  readonly deposit: bigint
  readonly released: bigint
  /** The share was opened (its refund paid, WindowClaimed emitted). */
  readonly opened: boolean
}

export function decodeWindowShare(v: Uint8Array): ChainWindowShare {
  if (v.length !== 17) throw new ChainUnreadable(`window share box has ${v.length} bytes, expected 17`)
  return { deposit: u64(v, 0), released: u64(v, 8), opened: (v[16]! & 0x80) !== 0 }
}

/**
 * A depositor's Window share on a qwoop-factory/2 launch, from the factory's "d" + launch id + address
 * box; null when there is none (never deposited, or every token of the share has left).
 */
export async function readWindowShare(network: string, factory: bigint, launchId: bigint, holder: string): Promise<ChainWindowShare | null> {
  const name = new Uint8Array(41)
  name[0] = 0x64 // "d"
  name.set(algosdk.bigIntToBytes(launchId, 8), 1)
  name.set(algosdk.decodeAddress(holder).publicKey, 9)
  const r = (await get(network, `/v2/applications/${factory}/box?name=${encodeURIComponent('b64:' + toB64(name))}`, { missingIsNull: true })) as { value?: string } | null
  if (r === null) return null
  if (typeof r.value !== 'string') throw new ChainUnreadable('window share box unreadable')
  return decodeWindowShare(b64(r.value))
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

/**
 * An ASA's decimals, as its parameters on chain hold them (never the API's copy). An amount typed in
 * whole tokens becomes base units with them: a wrong count would move 10^k times what was typed.
 */
export async function readAssetDecimals(network: string, assetId: bigint): Promise<number> {
  const r = (await get(network, `/v2/assets/${assetId}`)) as { params?: { decimals?: number } }
  const d = r.params?.decimals
  if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 19) throw new ChainUnreadable('asset decimals missing')
  return d
}

/** A QwoopLocker lock as its box on chain holds it (the contract's LockRecord, 64 bytes). */
export interface ChainLock {
  readonly owner: string
  readonly asset: bigint
  readonly amount: bigint
  readonly unlockAt: bigint
}

/**
 * Lock `lockId` of the locker `locker`, from its box on the public node (never the API); null when the
 * box is not there (never made, or withdrawn). Any other failure is ChainUnreadable.
 */
export async function readLockBox(network: string, locker: bigint, lockId: bigint): Promise<ChainLock | null> {
  const name = new Uint8Array(9)
  name[0] = 0x6c // "l"
  name.set(algosdk.bigIntToBytes(lockId, 8), 1)
  const r = (await get(network, `/v2/applications/${locker}/box?name=${encodeURIComponent('b64:' + toB64(name))}`, { missingIsNull: true })) as { value?: string } | null
  if (r === null) return null
  if (typeof r.value !== 'string') throw new ChainUnreadable('lock box missing')
  const v = b64(r.value)
  if (v.length !== 64) throw new ChainUnreadable(`lock box has ${v.length} bytes, expected 64`)
  return { owner: algosdk.encodeAddress(v.subarray(0, 32)), asset: u64(v, 32), amount: u64(v, 40), unlockAt: u64(v, 48) }
}

/**
 * Whether `address` holds the ASA (is opted in to it), from the public node: algod answers 404 when
 * it does not. Any other failure is ChainUnreadable.
 */
export async function readOptedIn(network: string, address: string, assetId: bigint): Promise<boolean> {
  return (await get(network, `/v2/accounts/${address}/assets/${assetId}`, { missingIsNull: true })) !== null
}

export interface ChainPool {
  readonly reserveAsset: bigint
  readonly reserveAlgo: bigint
  /** Tinyman's swap fee in bps, as the pool states it. */
  readonly feeBps: bigint
}

/**
 * The current round, as a public node sees it (/v2/status, last-round): the guard checks a group's
 * validity window against it (lib/guard.ts checkValidity), so it never comes from the API.
 */
export async function readRound(network: string): Promise<bigint> {
  const r = (await get(network, '/v2/status')) as { 'last-round'?: unknown }
  const v = r['last-round']
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new ChainUnreadable('last round missing')
  return BigInt(v)
}

/**
 * A Tinyman v2 pool's reserves from its local state (asset 1 is the token, asset 2 is ALGO). A key
 * whose value is 0 is left out of local state: a pool that is bootstrapped but holds no liquidity
 * (or was emptied) has no reserve keys, so once the pair is right a missing reserve reads 0, never
 * "unreadable" (that would stop every trade of the token, Pact included, on such a pool).
 */
export function poolFromLocalState(kv: readonly { key: string; value: { uint?: number | bigint } }[], assetId: bigint): ChainPool {
  const m = new Map<string, bigint>()
  for (const e of kv) m.set(new TextDecoder().decode(b64(e.key)), BigInt(e.value.uint ?? 0))
  if (m.get('asset_1_id') !== assetId || (m.get('asset_2_id') ?? 0n) !== 0n) throw new ChainUnreadable('not the (token, ALGO) pool')
  return { reserveAsset: m.get('asset_1_reserves') ?? 0n, reserveAlgo: m.get('asset_2_reserves') ?? 0n, feeBps: m.get('total_fee_share') ?? 30n }
}

export async function readPool(network: string, tinyman: bigint, pool: string, assetId: bigint): Promise<ChainPool> {
  const p = await readPoolOrNull(network, tinyman, pool, assetId)
  if (p === null) throw new ChainUnreadable('pool state missing')
  return p
}

/**
 * The same, or null when the pool account never opted in to Tinyman (algod answers 404): the token
 * has no Tinyman v2 pool. Any other failure is ChainUnreadable, never null.
 */
export async function readPoolOrNull(network: string, tinyman: bigint, pool: string, assetId: bigint): Promise<ChainPool | null> {
  const r = (await get(network, `/v2/accounts/${pool}/applications/${tinyman}`, { missingIsNull: true })) as { 'app-local-state'?: { 'key-value'?: { key: string; value: { uint?: number } }[] } } | null
  if (r === null) return null
  const kv = r['app-local-state']?.['key-value']
  if (!kv) throw new ChainUnreadable('pool state missing')
  return poolFromLocalState(kv, assetId)
}

/**
 * A Pact V2 pool app as it is on chain now, checked to be Pact's own pool of (ALGO, `assetId`)
 * (packages/market pactPoolOf: creator, factory, vault, pair, 50/50, fee), or ChainUnreadable.
 */
export async function readPactPool(network: string, app: bigint, assetId: bigint): Promise<PactPool> {
  const r = (await get(network, `/v2/applications/${app}`)) as { params?: { creator?: string; 'global-state'?: { key: string; value: { type: number; uint?: number } }[] } }
  const p = r.params
  if (p?.creator === undefined) throw new ChainUnreadable('pact pool missing')
  const state = (p['global-state'] ?? []).map((e) => ({ key: new TextDecoder().decode(b64(e.key)), ...(e.value.type === 2 ? { uint: BigInt(e.value.uint ?? 0) } : {}) }))
  const c = pactPoolOf(app, p.creator, state, PACT_MAINNET)
  if ('reason' in c) throw new GroupRefused(`This trade goes through an app that is not a Pact pool Qwoop trades on (${c.reason}). Nothing was sent.`)
  if (c.pool.asset !== assetId) throw new GroupRefused('This trade goes through the Pact pool of another token than the one you picked. Nothing was sent.')
  return c.pool
}
