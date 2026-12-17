import { randomBytes } from 'node:crypto'
import type { CandleSpan } from '@qwoop/db'
import type { Supply } from './supply.js'

/**
 * The Vestige-compatible read API (routes/vestige.ts): Vestige Labs closes its site and its public API
 * (api.vestigelabs.org, v4) on 31 Dec 2026. A bot or a small dApp that read prices, asset lists or
 * candles from it can point its base URL at https://api.qwoop.fun/vestige/v4 and keep its parsing:
 * the routes below answer with the field names and shapes of Vestige's own v4 schemas
 * (AssetSerializer, AssetDetailSerializer, AssetPriceSerializer, AssetCandleSerializer,
 * NetworkSerializer, PaginatedResponse). Everything comes from our own database (the Terminal's
 * indexer); a field we cannot fill honestly is null, never a guess (NULL_FIELDS lists them).
 *
 * This file holds the pure parts: the request parsing, the interval map and the mapping of our rows
 * to Vestige's shapes. Numbers are JSON numbers, as Vestige sends them (compatJson).
 */

/** Algorand mainnet in Vestige's numbering; we serve no other network. */
export const ALGORAND_NETWORK_ID = 0
/** Mainnet USDC: prices "denominated" in it are our ALGO prices times USD per ALGO from the USDC pool. */
export const USDC_ID = 31566704
/** The asset ids one request may name (Vestige's own cap is not documented). */
export const MAX_ASSET_IDS = 100
/** Vestige's page size bounds (limit 1 to 250, default 50). */
export const MAX_LIMIT = 250
export const DEFAULT_LIMIT = 50
/** The deepest offset a list or a search may ask for. */
export const MAX_OFFSET = 10_000
/** Candles one request may return at most: a longer range asks for a narrower one. */
export const MAX_CANDLES = 1_500

/** Vestige's candle interval (seconds) to our candle span. */
export const INTERVAL_SPANS: ReadonlyMap<number, CandleSpan> = new Map([
  [60, '1m'],
  [300, '5m'],
  [900, '15m'],
  [3_600, '1h'],
  [14_400, '4h'],
  [86_400, '1d'],
])

/** The routes we answer, as Vestige names them (the 404 for any other path lists these). */
export const SUPPORTED_ENDPOINTS = [
  'GET /networks',
  'GET /networks/{network_id}',
  'GET /assets?asset_ids=',
  'GET /assets/price?asset_ids=&denominating_asset_id=',
  'GET /assets/list',
  'GET /assets/search?query=',
  'GET /assets/{asset_id}/candles?interval=&start=&end=',
  'GET /ping',
] as const

/**
 * Fields of Vestige's schemas we always send as null, and why. Our data does not hold them (view
 * counts, Vestige's own confidence score and labels), or their meaning is Vestige's alone.
 */
export const NULL_FIELDS: Readonly<Record<string, string>> = {
  rank: "Vestige's own ranking",
  confidence: "Vestige's price confidence score",
  views1h: 'page views: not tracked',
  views1d: 'page views: not tracked',
  total_lockup: "Vestige's own lockup measure",
  burn_lockup: "Vestige's own lockup measure",
  vault_supply: 'Vestige vaults',
  vault_lockup: 'Vestige vaults',
  description: 'not stored',
  replies: 'not stored',
  last_reply_at: 'not stored',
  bond_progress: 'Qwoop launches on their curve are not in this API (read /v1/launches)',
  'created_at (assets launched outside Qwoop)': 'the ASA creation time is not stored',
  'burn_supply (assets launched outside Qwoop)': 'burns are only followed for Qwoop launches',
  'volume (candles, unless volume_in_denominating_asset=true)': 'candles keep the ALGO volume, not the token volume',
}

/** Unsupported Vestige filters on /assets/list: refused, so a bot never takes an unfiltered list for a filtered one. */
export const UNSUPPORTED_LIST_FILTERS = [
  'include_labels', 'exclude_labels', 'rank__lt', 'rank__gt', 'market_cap__lt', 'market_cap__gt',
  'fully_diluted_market_cap__lt', 'fully_diluted_market_cap__gt', 'created_at__lt', 'created_at__gt', 'protocol_id',
] as const

/** The fields /assets/list and /assets/search sort on (Vestige's names). */
export const ORDER_FIELDS = ['tvl', 'volume1h', 'volume1d', 'volume7d', 'swaps1h', 'swaps1d', 'swaps7d', 'price', 'market_cap', 'fully_diluted_market_cap', 'circulating_supply', 'total_supply', 'id'] as const
export type OrderField = (typeof ORDER_FIELDS)[number]
export const DEFAULT_ORDER: OrderField = 'tvl'

/** One FastAPI-style validation issue, as Vestige answered a bad request (HTTP 422). */
export interface Issue {
  loc: (string | number)[]
  msg: string
  type: string
}

export class CompatInputError extends Error {
  constructor(readonly issue: Issue) {
    super(issue.msg)
  }
}

const bad = (loc: string, msg: string, type = 'value_error'): never => {
  throw new CompatInputError({ loc: ['query', loc], msg, type })
}

/** A query value as one string: a repeated parameter or an empty one is refused. */
function one(q: Record<string, unknown>, name: string): string | undefined {
  const v = q[name]
  if (v === undefined) return undefined
  if (typeof v !== 'string') return bad(name, 'give this parameter once')
  return v.trim() === '' ? undefined : v.trim()
}

/** A whole number within bounds (digits only: no sign, no decimals, no exponent). */
export function intParam(q: Record<string, unknown>, name: string, o: { min: number; max: number; def?: number; required?: boolean }): number | undefined {
  const s = one(q, name)
  if (s === undefined) {
    if (o.required) return bad(name, 'field required', 'missing')
    return o.def
  }
  if (!/^\d{1,16}$/.test(s)) return bad(name, 'value is not a valid integer', 'int_parsing')
  const n = Number(s)
  if (n < o.min || n > o.max) return bad(name, `must be between ${o.min} and ${o.max}`, 'less_than_equal')
  return n
}

/** Any network but Algorand mainnet (0) is refused. */
export function networkParam(q: Record<string, unknown>): void {
  const n = intParam(q, 'network_id', { min: 0, max: 1_000_000, def: ALGORAND_NETWORK_ID })
  if (n !== ALGORAND_NETWORK_ID) bad('network_id', 'only network_id=0 (Algorand mainnet) is served here', 'unsupported_network')
}

/** The asset to price in: 0 (ALGO, the default) or USDC; anything else is refused. */
export function denominatingParam(q: Record<string, unknown>): 0 | typeof USDC_ID {
  const d = intParam(q, 'denominating_asset_id', { min: 0, max: Number.MAX_SAFE_INTEGER, def: 0 })
  if (d !== 0 && d !== USDC_ID) bad('denominating_asset_id', `only 0 (ALGO) and ${USDC_ID} (USDC) are supported`, 'unsupported_denominating_asset')
  return d as 0 | typeof USDC_ID
}

/** `asset_ids=1,2,3`: whole numbers, deduplicated in order, at most MAX_ASSET_IDS. */
export function assetIdsParam(q: Record<string, unknown>, required: boolean): bigint[] | undefined {
  const s = one(q, 'asset_ids')
  if (s === undefined) return required ? bad('asset_ids', 'field required', 'missing') : undefined
  const parts = s.split(',').map((x) => x.trim()).filter((x) => x !== '')
  if (parts.length === 0) return bad('asset_ids', 'give at least one asset id')
  const out: bigint[] = []
  const seen = new Set<string>()
  for (const p of parts) {
    if (!/^\d{1,19}$/.test(p)) return bad('asset_ids', 'asset ids are whole numbers, separated by commas', 'int_parsing')
    const id = BigInt(p)
    if (id > 2n ** 63n - 1n) return bad('asset_ids', 'asset id out of range')
    const k = id.toString()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(id)
  }
  if (out.length > MAX_ASSET_IDS) return bad('asset_ids', `at most ${MAX_ASSET_IDS} asset ids per request`)
  return out
}

export function orderParams(q: Record<string, unknown>): { orderBy: OrderField; orderDir: 'asc' | 'desc' } {
  const by = one(q, 'order_by') ?? DEFAULT_ORDER
  if (!(ORDER_FIELDS as readonly string[]).includes(by)) return bad('order_by', `order_by is one of ${ORDER_FIELDS.join(', ')}`)
  const dir = one(q, 'order_dir') ?? 'desc'
  if (dir !== 'asc' && dir !== 'desc') return bad('order_dir', "order_dir is 'asc' or 'desc'", 'string_pattern_mismatch')
  return { orderBy: by as OrderField, orderDir: dir }
}

/** A number filter (`tvl__gt=...`): a plain decimal, or undefined when not given. */
export function numberParam(q: Record<string, unknown>, name: string): number | undefined {
  const s = one(q, name)
  if (s === undefined) return undefined
  if (!/^\d{1,15}(\.\d{1,18})?$/.test(s)) return bad(name, 'value is not a valid number', 'float_parsing')
  return Number(s)
}

export function boolParam(q: Record<string, unknown>, name: string): boolean {
  const s = one(q, name)
  if (s === undefined) return false
  if (/^(true|1)$/i.test(s)) return true
  if (/^(false|0)$/i.test(s)) return false
  return bad(name, 'value is not a valid boolean', 'bool_parsing')
}

/** The list filters we refuse, when a request names one. */
export function refuseUnsupported(q: Record<string, unknown>): void {
  for (const f of UNSUPPORTED_LIST_FILTERS) if (q[f] !== undefined && q[f] !== '') bad(f, `${f} is not supported by Qwoop's Vestige-compatible API`, 'unsupported_filter')
}

/**
 * One Terminal token as the compatible routes need it: ALGO prices per whole token, ALGO volumes,
 * swap counts and the pool's liquidity, with its supply. Built from our rows (routes/vestige.ts).
 */
export interface CompatAsset {
  id: bigint
  name: string | null
  ticker: string | null
  decimals: number
  /** Unix seconds of the launch, for a Qwoop launch; null for other ASAs. */
  createdAt: number | null
  priceAlgo: number | null
  volume1hAlgo: number
  volume1dAlgo: number
  volume7dAlgo: number
  swaps1h: number
  swaps1d: number
  swaps7d: number
  /** Both sides of the pool valued in ALGO (2 x its ALGO reserve). */
  tvlAlgo: number | null
  supply: Supply | null
  /** Absolute URL of the token's image, or null. */
  image: string | null
  lastTradeAt: number
}

/** Prices N ago for one token (ALGO per whole token), read for a page of tokens only. */
export interface PricesAgo {
  price1h: number | null
  price1d: number | null
  price7d: number | null
}

/** ALGO amounts in the asked asset: `usdPerAlgo` for USDC, 1 for ALGO. */
export interface Denomination {
  id: 0 | typeof USDC_ID
  perAlgo: number
}

const times = (v: number | null, k: number): number | null => (v === null ? null : v * k)
/** Whole tokens from base units, as a JSON number (as Vestige sends supplies). */
const wholeNumber = (v: bigint | null, decimals: number): number | null => (v === null ? null : Number(v) / 10 ** decimals)

/** The number an order_by field sorts on (ALGO-denominated: the order is the same in USDC). */
export function orderValue(a: CompatAsset, f: OrderField): number | null {
  const supply = a.supply
  switch (f) {
    case 'tvl':
      return a.tvlAlgo
    case 'volume1h':
      return a.volume1hAlgo
    case 'volume1d':
      return a.volume1dAlgo
    case 'volume7d':
      return a.volume7dAlgo
    case 'swaps1h':
      return a.swaps1h
    case 'swaps1d':
      return a.swaps1d
    case 'swaps7d':
      return a.swaps7d
    case 'price':
      return a.priceAlgo
    case 'market_cap':
      return a.priceAlgo === null || supply?.circulating == null ? null : a.priceAlgo * wholeNumber(supply.circulating, a.decimals)!
    case 'fully_diluted_market_cap':
      return a.priceAlgo === null || !supply ? null : a.priceAlgo * wholeNumber(supply.total, a.decimals)!
    case 'circulating_supply':
      return supply?.circulating == null ? null : wholeNumber(supply.circulating, a.decimals)
    case 'total_supply':
      return supply ? wholeNumber(supply.total, a.decimals) : null
    case 'id':
      return Number(a.id)
  }
}

/** Sorts by `f`, nulls last whatever the direction, then by asset id. */
export function sortAssets(list: CompatAsset[], f: OrderField, dir: 'asc' | 'desc'): CompatAsset[] {
  const sign = dir === 'asc' ? 1 : -1
  return [...list].sort((a, b) => {
    const x = orderValue(a, f)
    const y = orderValue(b, f)
    if (x === null && y === null) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    if (x === null) return 1
    if (y === null) return -1
    if (x !== y) return (x - y) * sign
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/** Vestige's AssetDetailSerializer for one token, in the asked denomination. */
export function assetDetail(a: CompatAsset, ago: PricesAgo, d: Denomination) {
  const k = d.perAlgo
  const s = a.supply
  const total = s ? wholeNumber(s.total, a.decimals) : null
  const circulating = s ? wholeNumber(s.circulating, a.decimals) : null
  const price = times(a.priceAlgo, k)
  return {
    rank: null,
    network_id: ALGORAND_NETWORK_ID,
    id: a.id,
    decimals: a.decimals,
    created_at: a.createdAt,
    name: a.name,
    ticker: a.ticker,
    confidence: null,
    price,
    price1h: times(ago.price1h, k),
    price1d: times(ago.price1d, k),
    price7d: times(ago.price7d, k),
    volume1h: a.volume1hAlgo * k,
    volume1d: a.volume1dAlgo * k,
    volume7d: a.volume7dAlgo * k,
    swaps1h: a.swaps1h,
    swaps1d: a.swaps1d,
    swaps7d: a.swaps7d,
    views1h: null,
    views1d: null,
    total_lockup: null,
    total_supply: total,
    circulating_supply: circulating,
    burn_supply: s ? wholeNumber(s.burned, a.decimals) : null,
    burn_lockup: null,
    vault_supply: null,
    vault_lockup: null,
    market_cap: price === null || circulating === null ? null : price * circulating,
    fully_diluted_market_cap: price === null || total === null ? null : price * total,
    tvl: times(a.tvlAlgo, k),
    labels: [] as number[],
    image: a.image,
    description: null,
    replies: null,
    last_reply_at: null,
    bond_progress: null,
  }
}

/** Vestige's PaginatedResponse around a page of AssetDetailSerializer rows. */
export function paginated<T>(results: T[], o: { count: number; limit: number; offset: number; orderBy: string; orderDir: string }) {
  return { count: o.count, results, extra: null, limit: o.limit, offset: o.offset, order_by: o.orderBy, order_dir: o.orderDir }
}

/**
 * JSON with bigint as plain JSON numbers, as Vestige sends ids and raw supplies (a total can pass
 * 2^53; a JavaScript reader rounds it, as it did Vestige's). A marker no string can contain (random
 * per process) stands for each bigint while JSON.stringify runs.
 */
const MARK = `\u0000big${randomBytes(6).toString('hex')}:`
const MARK_RE = new RegExp(`"${MARK.replace('\u0000', '\\\\u0000')}(-?\\d+)"`, 'g')
export function compatJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${MARK}${v.toString()}` : v)).replace(MARK_RE, '$1')
}

/**
 * A raw price (microAlgo per base unit, Postgres numeric text) as ALGO per whole token: the decimal
 * point moves by (decimals - 6) on the digits themselves, so 0.0045 at 8 decimals is exactly 0.45,
 * not 0.44999999999999996.
 */
export function algoPerWhole(raw: string | null, decimals: number): number | null {
  if (raw === null) return null
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim())
  if (m === null) {
    const x = Number(raw) * 10 ** (decimals - 6)
    return Number.isFinite(x) ? x : null
  }
  let int = m[1]!
  let frac = m[2] ?? ''
  const p = decimals - 6
  if (p >= 0) {
    frac = frac.padEnd(p, '0')
    int += frac.slice(0, p)
    frac = frac.slice(p)
  } else {
    int = int.padStart(-p + 1, '0')
    frac = int.slice(int.length + p) + frac
    int = int.slice(0, int.length + p)
  }
  return Number(`${int}.${frac || '0'}`)
}
