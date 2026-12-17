import { API, ApiError, type Micro, NETWORK, humanError } from './api'
import { ALGOD } from './nodes'

/**
 * QwoopLocker in the browser: anyone can lock tokens they hold until a date, and nobody (not the
 * owner, not Qwoop) can take them out before it. The contract is immutable and has no admin. The
 * site shows it only when the build names the locker (NEXT_PUBLIC_QWOOP_LOCKER_APP_ID): the guard
 * (lib/lockerGuard.ts) checks every locker group against that id, never against the API's word.
 */

const id = (v: string | undefined): bigint | null => {
  const t = v?.trim()
  return t !== undefined && /^\d{1,20}$/.test(t) && BigInt(t) > 0n ? BigInt(t) : null
}

/** The locker's app id, baked into the build (a literal name: Next.js inlines only those). */
export const LOCKER_APP: bigint | null = id(process.env.NEXT_PUBLIC_QWOOP_LOCKER_APP_ID)
export const LOCKER_ON = LOCKER_APP !== null

/** The transaction builder's locker methods (apps/api/src/locker.ts). */
export const LOCKER_METHODS = ['lock', 'withdrawLock', 'extendLock'] as const
export type LockerMethod = (typeof LOCKER_METHODS)[number]
export const isLockerMethod = (m: string): m is LockerMethod => (LOCKER_METHODS as readonly string[]).includes(m)

export interface LockerConfig {
  enabled: boolean
  appId?: string
  address?: string
  /** The longest lock the API builds, in seconds (10 years less an hour of margin). */
  maxLockSeconds?: string
  minLockSeconds?: string
  /** The lock's storage deposit, returned with the tokens. */
  lockBoxMbr?: Micro
  /** Paid once per token, on its first lock: the locker's own holding of it. It stays with the locker. */
  optInCost?: Micro
}

export interface AssetLockRow {
  lockId: string
  owner: string
  amount: string
  unlockAt: number
  createdAt: number
  withdrawnAt: number | null
  txid: string
  extended: boolean
}

export interface AssetLocks {
  enabled: boolean
  lockerAppId?: string
  assetId?: string
  asset?: {
    name: string | null
    unitName: string | null
    decimals: number | null
    supply: string | null
    clawback: boolean
    freeze: boolean
    defaultFrozen: boolean
    qwoop: { factoryAppId: string; launchId: string } | null
    known: boolean
  }
  /** The active locks' sum, capped at the locker's holding on chain; null when the API could not read that holding. */
  totalLocked?: string | null
  recordedLocked?: string
  lockerHolds?: string | null
  /** False when the asset is unknown, has a clawback, or its holding could not be checked. */
  lockedTrusted?: boolean
  /** Every lock not withdrawn yet: the active ones and the expired ones. */
  openLocks?: number
  /** Locks whose date is still ahead: the only ones counted as locked. */
  activeLocks?: number
  /** Locks past their date, not withdrawn yet: they can leave at any moment. */
  expiredLocks?: number
  expiredLocked?: string
  /** The active locks' share of the supply; null when the total could not be checked. */
  lockedBps?: number | null
  locks?: AssetLockRow[]
}

export interface AccountLockRow {
  lockId: string
  assetId: string
  amount: string
  name: string | null
  ticker: string | null
  decimals: number | null
  qwoop: { factoryAppId: string; launchId: string } | null
  unlockAt: number
  createdAt: number
  withdrawnAt: number | null
  txid: string
}

export interface AccountLocks {
  enabled: boolean
  address?: string
  locks?: AccountLockRow[]
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(`${API}${path}`, { cache: 'no-cache' })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? humanError(body.error ?? 'error'))
  return body as T
}

export const lockerApi = {
  config: () => get<LockerConfig>('/v1/locks/config'),
  asset: (asset: string, all = false) => get<AssetLocks>(`/v1/locks/assets/${encodeURIComponent(asset)}${all ? '?state=all' : ''}`),
  account: (address: string) => get<AccountLocks>(`/v1/locks/accounts/${encodeURIComponent(address)}`),
}

/** The protocol's deposits today, shown before the API's own numbers arrive. */
export const DEFAULT_LOCK_BOX_MBR = 31_700n
export const DEFAULT_OPT_IN_COST = 109_300n

export const DAY = 86_400

/** A lock's length: a fixed number of days, or calendar months (6 months, 1 year). */
export interface Preset {
  label: string
  days?: number
  months?: number
}

export const LOCK_PRESETS: readonly Preset[] = [
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: '6 months', months: 6 },
  { label: '1 year', months: 12 },
]

/** `from` (unix seconds) moved on by a preset, in UTC (a month keeps its day of the month where it can). */
export function addPreset(from: number, p: Preset): number {
  if (p.days !== undefined) return from + p.days * DAY
  const d = new Date(from * 1000)
  const day = d.getUTCDate()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth() + (p.months ?? 0))
  // 31 Aug + 6 months is 28/29 Feb, not 3 Mar
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  d.setUTCDate(Math.min(day, last))
  return Math.floor(d.getTime() / 1000)
}

/** A `datetime-local` value (the browser's own time zone) as unix seconds, or null. */
export function fromLocalInput(v: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return null
  const t = new Date(v).getTime()
  return Number.isFinite(t) ? Math.floor(t / 1000) : null
}

/** Unix seconds as a `datetime-local` value in the browser's time zone. */
export function toLocalInput(t: number): string {
  const d = new Date(t * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

/** "6 Dec 2027, 14:05 UTC". */
export function fmtUnlock(t: number): string {
  return `${new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`
}

/** "in 3 days", "in 5 months", "now" for a time ahead of `now`. */
export function fmtUntil(t: number, now: number): string {
  const s = t - now
  if (s <= 0) return 'unlocked'
  if (s < 3_600) return `in ${Math.max(1, Math.round(s / 60))} min`
  if (s < 2 * DAY) return `in ${Math.round(s / 3_600)} h`
  if (s < 60 * DAY) return `in ${Math.round(s / DAY)} days`
  if (s < 730 * DAY) return `in ${Math.round(s / (30.44 * DAY))} months`
  return `in ${(s / (365.25 * DAY)).toFixed(1)} years`
}

/** A typed amount ("12.5") in base units of an ASA with `decimals`; 0 when it is not a number or has too many decimals. */
export function toBase(v: string, decimals: number): bigint {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v.trim())
  if (!m || (!m[1] && !m[2])) return 0n
  const frac = m[2] ?? ''
  if (frac.replace(/0+$/, '').length > decimals) return 0n
  return BigInt(m[1] || '0') * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0').slice(0, decimals) || '0')
}

/** Base units as a plain decimal string ("12.5"), all the digits kept. */
export function fromBase(v: bigint, decimals: number): string {
  if (decimals === 0) return v.toString()
  const s = 10n ** BigInt(decimals)
  const frac = (v % s).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac ? `${v / s}.${frac}` : (v / s).toString()
}

/** Base units as a number of whole tokens, for display only. */
export const tokens = (v: string | bigint, decimals: number | null): number => Number(v) / 10 ** (decimals ?? 0)

/**
 * The `amount` of algod's account-asset answer, read from the raw JSON text: an ASA's holding can
 * reach 2^64 - 1, and JSON.parse would round anything above 2^53 (a lock of "all" would then be off).
 * null when the answer has no holding; undefined when it cannot be read.
 */
export function holdingAmount(text: string): bigint | null | undefined {
  let b: unknown
  try {
    b = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof b !== 'object' || b === null) return undefined
  const h = (b as Record<string, unknown>)['asset-holding']
  if (h === undefined) return null
  if (typeof h !== 'object' || h === null) return undefined
  // a node that leaves zero values out: no amount is 0
  if (!('amount' in h)) return 0n
  // the holding object is flat: its amount, exactly as the node wrote it
  const m = /"asset-holding"\s*:\s*\{[^{}]*?"amount"\s*:\s*"?(\d{1,20})"?\s*[,}]/.exec(text)
  if (m === null) return undefined
  const v = BigInt(m[1]!)
  return v < 2n ** 64n ? v : undefined
}

/**
 * The wallet's holding of an ASA, read from the public node (not the API), in base units; null when
 * the wallet holds none (not opted in) and undefined when it cannot be read (LocalNet has no public node).
 */
export async function readHolding(address: string, asset: string): Promise<bigint | null | undefined> {
  const base = ALGOD[NETWORK]
  if (!base) return undefined
  try {
    const r = await fetch(`${base}/v2/accounts/${address}/assets/${asset}`, { cache: 'no-store' })
    if (r.status === 404) return null
    if (!r.ok) return undefined
    return holdingAmount(await r.text())
  } catch {
    return undefined
  }
}

/** An ASA as its parameters on chain hold them: what the lock form and the locks headline rely on. */
export interface ChainAssetFacts {
  decimals: number
  clawback: boolean
  freeze: boolean
  /** New holdings start frozen. QwoopLocker v2 refuses such a token, as it refuses one with a clawback. */
  defaultFrozen: boolean
}

const ZERO_ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

/**
 * The token's decimals, whether it has a clawback or freeze address and whether it is frozen by
 * default, from the public node (never the API: a lock's amount is typed in whole tokens and becomes
 * base units with these decimals). null when the ASA is gone (algod answers 404); undefined when there
 * is no public node (LocalNet) or it did not answer.
 */
export async function readAssetFacts(asset: string): Promise<ChainAssetFacts | null | undefined> {
  const base = ALGOD[NETWORK]
  if (!base || !/^\d{1,20}$/.test(asset)) return undefined
  try {
    const r = await fetch(`${base}/v2/assets/${asset}`, { cache: 'no-store' })
    if (r.status === 404) return null
    if (!r.ok) return undefined
    const b = (await r.json()) as { params?: { decimals?: number; clawback?: string; freeze?: string; 'default-frozen'?: boolean } }
    const d = b.params?.decimals
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 19) return undefined
    const set = (a?: string) => typeof a === 'string' && a !== '' && a !== ZERO_ADDRESS
    return { decimals: d, clawback: set(b.params?.clawback), freeze: set(b.params?.freeze), defaultFrozen: b.params?.['default-frozen'] === true }
  } catch {
    return undefined
  }
}

/** The contract's and the builder's messages about locks, said plainly (useTx passes unknown ones through as they are). */
export function humanLocker(m: string): string {
  const words: [RegExp, string][] = [
    [/still locked/i, 'Still locked. Nobody can withdraw it before the unlock date, not you and not Qwoop.'],
    [/only the owner/i, 'Only the wallet that made this lock can do that.'],
    [/only later/i, 'A lock can only be extended to a later date, never shortened.'],
    [/unlock time must be in the future/i, 'The unlock date must be in the future.'],
    [/more than 10 years ahead/i, 'The unlock date can be at most 10 years from now.'],
    [/nothing to lock/i, 'Enter an amount to lock.'],
    [/unknown lock/i, 'This lock does not exist, or it was already withdrawn.'],
    [/clawback address: refused/i, 'The locker does not accept tokens with a clawback address: their creator could take locked tokens back out.'],
    [/frozen by default: refused/i, 'The locker does not accept tokens that are frozen by default.'],
    [/frozen/i, 'This token is frozen in one of the accounts involved, so it cannot move right now.'],
    [/locker_disabled/i, 'Token locks are not switched on here yet.'],
  ]
  return words.find(([r]) => r.test(m))?.[1] ?? m
}
