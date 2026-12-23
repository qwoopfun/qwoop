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
/** Our own candles one aggregated request may read (an interval we do not keep is summed from a finer one). */
export const MAX_BASE_CANDLES = 6_000

/** Vestige's candle interval (seconds) to our candle span. */
export const INTERVAL_SPANS: ReadonlyMap<number, CandleSpan> = new Map([
  [60, '1m'],
  [300, '5m'],
  [900, '15m'],
  [3_600, '1h'],
  [14_400, '4h'],
  [86_400, '1d'],
])

/** The seconds of each span we keep, finest first. */
export const SPAN_SECONDS: readonly (readonly [CandleSpan, number])[] = [...INTERVAL_SPANS].map(([s, span]) => [span, s] as const)

/**
 * The candles to read for a Vestige interval: our own span when we keep it, or else the coarsest span
 * we keep that divides it exactly (1800 from 15m, 604800 from 1d), summed into buckets aligned on the
 * Unix epoch, as Vestige aligned them (its weeks start on Thursdays). An interval no span divides
 * (90 s, 1234 s) is refused: summing would cut a candle in two.
 */
export function candlePlan(interval: number): { span: CandleSpan; spanSeconds: number; aggregate: boolean } | null {
  const exact = INTERVAL_SPANS.get(interval)
  if (exact !== undefined) return { span: exact, spanSeconds: interval, aggregate: false }
  for (let i = SPAN_SECONDS.length - 1; i >= 0; i--) {
    const [span, seconds] = SPAN_SECONDS[i]!
    if (interval > seconds && interval % seconds === 0) return { span, spanSeconds: seconds, aggregate: true }
  }
  return null
}

/** One candle before it goes out: prices in the asked asset, volumes in ALGO and in the token when known. */
export interface RawCandle {
  t: number
  open: number
  high: number
  low: number
  close: number
  /** ALGO traded. */
  volumeAlgo: number
  /** The same volume in the asked asset, at each candle's own rate. */
  volumeDenom: number
}

/** Sums candles of a finer span into buckets of `interval` seconds aligned on the epoch, oldest first. */
export function aggregateCandles(rows: RawCandle[], interval: number): RawCandle[] {
  const out: RawCandle[] = []
  for (const c of rows) {
    const t = Math.floor(c.t / interval) * interval
    const last = out[out.length - 1]
    if (last === undefined || last.t !== t) {
      out.push({ ...c, t })
      continue
    }
    last.high = Math.max(last.high, c.high)
    last.low = Math.min(last.low, c.low)
    last.close = c.close
    // the bucket's volume in the asked asset adds each part at its own rate
    last.volumeAlgo += c.volumeAlgo
    last.volumeDenom += c.volumeDenom
  }
  return out
}

/** The routes we answer, as Vestige names them (the 404 for any other path lists these). */
export const SUPPORTED_ENDPOINTS = [
  'GET /networks',
  'GET /networks/{network_id}',
  'GET /protocols',
  'GET /protocols/{protocol_id}',
  'GET /assets?asset_ids=',
  'GET /assets/price?asset_ids=&denominating_asset_id=',
  'GET /assets/list',
  'GET /assets/search?query=',
  'GET /assets/{asset_id}/candles?interval=&start=&end=',
  'GET /ping',
] as const

/**
 * The DEXes our indexer reads, with the ids Vestige gave them (and Nodely kept): Tinyman v2 is 2,
 * Pact's weighted pools (one vault, a pool app each) are 100, as Nodely numbered them after Vestige.
 * Qwoop's own bonding curves are 200 (Vestige listed rug.ninja's curves as protocol 12; 100-105 are
 * Nodely's): a token there until it graduates to a Tinyman pool.
 */
export const PROTOCOLS = [
  { id: 2, amm: 'tinyman', name: 'Tinyman', version: '2.0', url: 'https://tinyman.org' },
  { id: 100, amm: 'pact', name: 'Pact Weighted', version: '1.0', url: 'https://pact.fi' },
  { id: 200, amm: 'qwoop', name: 'Qwoop', version: '1.0', url: 'https://qwoop.fun' },
] as const
export type Amm = (typeof PROTOCOLS)[number]['amm']

/** ALGO itself as an asset (id 0), as Vestige listed it: first by rank, created with the chain. */
export const ALGO_ASSET = { id: 0n, name: 'Algorand', ticker: 'ALGO', decimals: 6, createdAt: 1_560_211_200 } as const

/**
 * Vestige's label 8 ("blue chip": LSTs, stablecoins, bridged majors), copied from its own list on
 * 18 Dec 2026 (33 assets), and label 9 (the native asset, ALGO). The only labels we give: the others
 * (Vestige's own verification and risk flags) are Vestige's judgement, not ours to guess.
 */
export const LABEL_BLUE_CHIP = 8
export const LABEL_NATIVE = 9
export const BLUE_CHIPS: ReadonlySet<string> = new Set(
  [1134696561n, 2537013734n, 31566704n, 1185173782n, 386192725n, 465865291n, 793124631n, 386195940n, 246516580n, 312769n, 1200094857n, 246519683n, 841126810n, 227855942n, 1058926737n, 672913181n, 3495558025n, 887406851n, 694432641n, 3495722210n, 887648583n, 893309613n, 760037151n, 744665252n, 1105062628n, 684649988n, 2320775407n, 792313023n, 1189552380n, 2400334372n, 320259224n, 2757561n, 1163259470n].map(String),
)
export const KNOWN_LABELS: readonly number[] = [LABEL_BLUE_CHIP, LABEL_NATIVE]
export function labelsOf(id: bigint): number[] {
  if (id === 0n) return [LABEL_NATIVE]
  return BLUE_CHIPS.has(id.toString()) ? [LABEL_BLUE_CHIP] : []
}

/**
 * A price confidence from the pool the price comes from, as three factors (Neon, 22 Dec):
 *  - its depth, r the ALGO side: r / (r + HALF_CONFIDENCE_ALGO), so 100 ALGO gives 0.5, 1,000 ALGO 0.91;
 *  - how old our reading of its reserves is: nothing for a day, then half after two more days. A price
 *    from reserves read now is the price a trade gets now, whenever the last trade was;
 *  - when it last traded: at most a quarter off, for a pool nobody has traded for months (or that we never
 *    saw trade). A soft factor on purpose: a deep quiet pool still sells better than a thin busy one.
 * Never above MAX_CONFIDENCE (one pool's spot price can be moved in one swap); 0 when we have no price.
 * Vestige's own scores ran from 0 to 1 (0.99 for USDC on 18 Dec 2026); the formula is ours.
 */
export const HALF_CONFIDENCE_ALGO = 100
export const MAX_CONFIDENCE = 0.99
const FRESH_READ_HOURS = 24
const HALF_READ_HOURS = 48
const QUIET_FACTOR = 0.75
const QUIET_DAYS = 60
/** Unix seconds: the pool's last trade seen (null: none), the last reading of its reserves, and now. */
export interface PoolAges {
  tradeAt: number | null
  readAt: number
  now: number
}
export function confidenceOf(price: number | null, reserveAlgo: number | null, ages?: PoolAges): number {
  if (price === null || price <= 0 || reserveAlgo === null || reserveAlgo <= 0) return 0
  const depth = reserveAlgo / (reserveAlgo + HALF_CONFIDENCE_ALGO)
  if (ages === undefined) return Math.min(MAX_CONFIDENCE, depth)
  const read = 1 / (1 + Math.max(0, (ages.now - ages.readAt) / 3_600 - FRESH_READ_HOURS) / HALF_READ_HOURS)
  const trade = ages.tradeAt === null ? QUIET_FACTOR : QUIET_FACTOR + (1 - QUIET_FACTOR) * Math.exp(-Math.max(0, ages.now - ages.tradeAt) / 86_400 / QUIET_DAYS)
  return Math.min(MAX_CONFIDENCE, depth * read * trade)
}

/**
 * One asset's price confidence, the same in every route: 1 for ALGO, else confidenceOf over the ALGO
 * side of the pool its price comes from (a pool's tvl counts both sides: half of it; a Qwoop curve
 * holds only ALGO: all of it, and its price is the contract's own at any time, so nothing there ages).
 */
export function assetConfidence(a: Pick<CompatAsset, 'id' | 'amm' | 'priceAlgo' | 'tvlAlgo' | 'lastTradeAt' | 'readAt'>, now = Math.floor(Date.now() / 1000)): number {
  if (a.id === 0n) return 1
  if (a.amm === 'qwoop') return confidenceOf(a.priceAlgo, a.tvlAlgo)
  return confidenceOf(a.priceAlgo, a.tvlAlgo === null ? null : a.tvlAlgo / 2, { tradeAt: a.lastTradeAt, readAt: a.readAt, now })
}

/** ALGO's total supply in whole ALGO, fixed by the protocol (10 billion). */
export const ALGO_TOTAL_WHOLE = 10_000_000_000

/**
 * Fields of Vestige's schemas we always send as null, and why. Our data does not hold them (view
 * counts, Vestige's own confidence score and labels), or their meaning is Vestige's alone.
 */
export const NULL_FIELDS: Readonly<Record<string, string>> = {
  views1h: 'page views: not tracked',
  views1d: 'page views: not tracked',
  burn_lockup: "Vestige's own lockup measure",
  vault_supply: 'Vestige vaults',
  vault_lockup: 'Vestige vaults',
  description: 'not stored',
  replies: 'not stored',
  last_reply_at: 'not stored',
  'created_at (assets launched outside Qwoop)': 'the ASA creation time is not stored',
  'burn_supply (assets launched outside Qwoop)': 'burns are only followed for Qwoop launches',
  'volume (candles, unless volume_in_denominating_asset=true)': 'candles keep the ALGO volume, not the token volume (ALGO, id 0, has it)',
  'circulating_supply and market_cap (ALGO, id 0)': 'the ALGO outside the protocol accounts is not read here (total_supply is the fixed 10 billion)',
}

/**
 * What a filled field means here, where Vestige's meaning was its own: so a client reads our number
 * for what it is.
 */
export const FIELD_NOTES: Readonly<Record<string, string>> = {
  rank: 'position by tvl, deepest first, ALGO first, over the assets this API knows',
  confidence: `r / (r + ${HALF_CONFIDENCE_ALGO}), r the ALGO side of the pool the price comes from (100 ALGO: 0.5, 10,000 ALGO: 0.99), lower as our reading of the reserves gets older than a day, and up to a quarter lower for a pool that has not traded for a long time; at most ${MAX_CONFIDENCE}; 0 when there is no price; 1 for an asset in itself. Not a rating of the token`,
  'confidence (candles)': "the asset's confidence now, as /assets/price gives it, on every candle of the answer: not a per-candle measure",
  total_lockup: 'the asset held by the pool its price comes from, in whole tokens, as Vestige counted pool lockup (ALGO: the ALGO in every pool here)',
  tvl: 'both sides of the pool the price comes from, valued in the asked asset; on a Qwoop curve (protocol 200), the ALGO the curve holds (one side: its tokens are not a deposit)',
  bond_progress: 'Qwoop launches only: 0 to 1, how far the curve is to graduation (1 once it has graduated); null for every other asset',
  labels: `only ${LABEL_BLUE_CHIP} (blue chip, Vestige's own list of 18 Dec 2026) and ${LABEL_NATIVE} (ALGO); include_labels and exclude_labels take only these two`,
  'price (an id we do not price)': 'one row per asked id, as Vestige answered: price 0 and confidence 0. This API knows fewer assets than Vestige did: 0 often means "not indexed here", not "worthless"; check confidence',
  'price1h, price1d, price7d (in USDC)': 'the ALGO price then, at the USD rate then (from the USDC pool)',
}

/** Unsupported Vestige filters on /assets/list: refused, so a bot never takes an unfiltered list for a filtered one. */
export const UNSUPPORTED_LIST_FILTERS = ['created_at__lt', 'created_at__gt'] as const

/** The fields /assets/list and /assets/search sort on (Vestige's names); the default is Vestige's own: id, newest first. */
export const ORDER_FIELDS = ['rank', 'tvl', 'volume1h', 'volume1d', 'volume7d', 'swaps1h', 'swaps1d', 'swaps7d', 'price', 'market_cap', 'fully_diluted_market_cap', 'circulating_supply', 'total_supply', 'id'] as const
export type OrderField = (typeof ORDER_FIELDS)[number]
export const DEFAULT_ORDER: OrderField = 'id'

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
  // Vestige's own answer to too many ids: 406 {"detail": "Too many assets"} (routes/vestige.ts)
  if (out.length > MAX_ASSET_IDS) return bad('asset_ids', 'Too many assets', 'too_many_assets')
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
 * `include_labels` / `exclude_labels`: comma-separated label ids, only the labels we give (8, 9).
 * Any other is refused, both ways: an empty list would read as "none has it", and excluding a label
 * we do not compute (Vestige's 7, unverified) would quietly send back what the client asked to drop.
 */
export function labelParams(q: Record<string, unknown>): { include: number[] | null; exclude: number[] } {
  const list = (name: string): number[] | null => {
    const s = one(q, name)
    if (s === undefined) return null
    const parts = s.split(',').map((x) => x.trim()).filter((x) => x !== '')
    if (parts.length === 0 || parts.length > 20 || parts.some((x) => !/^\d{1,3}$/.test(x))) return bad(name, 'label ids are whole numbers, separated by commas', 'int_parsing')
    return parts.map(Number)
  }
  const include = list('include_labels')
  const exclude = list('exclude_labels') ?? []
  for (const [name, ls] of [['include_labels', include ?? []], ['exclude_labels', exclude]] as const) {
    const unknown = ls.filter((l) => !KNOWN_LABELS.includes(l))
    if (unknown.length > 0) bad(name, `only labels ${KNOWN_LABELS.join(' and ')} are given here (see /): ${unknown.join(', ')} is not`, 'unsupported_label')
  }
  return { include, exclude }
}

/** The protocol a request filters on (`protocol_id`), or null; one we do not index is refused. */
export function protocolParam(q: Record<string, unknown>): Amm | null {
  const id = intParam(q, 'protocol_id', { min: 0, max: 1_000_000 })
  if (id === undefined) return null
  const p = PROTOCOLS.find((x) => x.id === id)
  if (p === undefined) return bad('protocol_id', `protocols indexed here: ${PROTOCOLS.map((x) => `${x.id} (${x.name})`).join(', ')}`, 'unsupported_protocol')
  return p.amm
}

/**
 * One Terminal token as the compatible routes need it: ALGO prices per whole token, ALGO volumes,
 * swap counts and the pool's liquidity, with its supply. Built from our rows (routes/vestige.ts).
 */
export interface CompatAsset {
  /** Position by tvl over every asset here, ALGO first (filled once the universe is sorted). */
  rank: number | null
  /** The DEX of the pool the price comes from (null for ALGO). */
  amm: Amm | null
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
  /** The token held by that pool, in whole tokens. */
  reserveWhole: number | null
  /** A Qwoop launch: 0 to 1 along its curve, 1 once graduated; null for any other asset. */
  bondProgress: number | null
  supply: Supply | null
  /** Absolute URL of the token's image, or null. */
  image: string | null
  /** Unix seconds of the last trade seen; null: none since we started reading the chain. */
  lastTradeAt: number | null
  /** Unix seconds of the last reading of the pool's reserves. */
  readAt: number
}

/** Prices N ago for one token (ALGO per whole token), read for a page of tokens only. */
export interface PricesAgo {
  price1h: number | null
  price1d: number | null
  price7d: number | null
}

/** The asked asset per ALGO 1 hour, 1 day and 7 days ago (1 for ALGO; null when unknown then). */
export interface RatesAgo {
  rate1h: number | null
  rate1d: number | null
  rate7d: number | null
}
export const ALGO_RATES: RatesAgo = { rate1h: 1, rate1d: 1, rate7d: 1 }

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
    case 'rank':
      return a.rank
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
      if (a.id === 0n) return a.priceAlgo === null ? null : a.priceAlgo * ALGO_TOTAL_WHOLE
      return a.priceAlgo === null || !supply ? null : a.priceAlgo * wholeNumber(supply.total, a.decimals)!
    case 'circulating_supply':
      return supply?.circulating == null ? null : wholeNumber(supply.circulating, a.decimals)
    case 'total_supply':
      if (a.id === 0n) return ALGO_TOTAL_WHOLE
      return supply ? wholeNumber(supply.total, a.decimals) : null
    case 'id':
      return Number(a.id)
  }
}

/**
 * Ranks every asset by tvl, deepest first (ties by id), with ALGO (id 0) first: Vestige's rank
 * followed tvl exactly (ALGO 1, xALGO 2, tALGO 3, USDC 4 on 18 Dec 2026).
 */
export function rankAssets(list: CompatAsset[]): CompatAsset[] {
  const sorted = [...list].sort((a, b) => {
    if (a.id === 0n || b.id === 0n) return a.id === 0n ? -1 : 1
    const x = a.tvlAlgo ?? -1
    const y = b.tvlAlgo ?? -1
    if (x !== y) return y - x
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return sorted.map((a, i) => ({ ...a, rank: i + 1 }))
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

/** Vestige's AssetDetailSerializer for one token, in the asked denomination (prices then at the rates then). */
export function assetDetail(a: CompatAsset, ago: PricesAgo, d: Denomination, then: RatesAgo = d.id === 0 ? ALGO_RATES : { rate1h: d.perAlgo, rate1d: d.perAlgo, rate7d: d.perAlgo }) {
  const k = d.perAlgo
  const at = (v: number | null, rate: number | null) => (v === null || rate === null ? null : v * rate)
  const s = a.supply
  const total = a.id === 0n ? ALGO_TOTAL_WHOLE : s ? wholeNumber(s.total, a.decimals) : null
  const circulating = s ? wholeNumber(s.circulating, a.decimals) : null
  const price = times(a.priceAlgo, k)
  return {
    rank: a.rank,
    network_id: ALGORAND_NETWORK_ID,
    id: a.id,
    decimals: a.decimals,
    created_at: a.createdAt,
    name: a.name,
    ticker: a.ticker,
    confidence: assetConfidence(a),
    price,
    price1h: at(ago.price1h, then.rate1h),
    price1d: at(ago.price1d, then.rate1d),
    price7d: at(ago.price7d, then.rate7d),
    volume1h: a.volume1hAlgo * k,
    volume1d: a.volume1dAlgo * k,
    volume7d: a.volume7dAlgo * k,
    swaps1h: a.swaps1h,
    swaps1d: a.swaps1d,
    swaps7d: a.swaps7d,
    views1h: null,
    views1d: null,
    total_lockup: a.reserveWhole,
    total_supply: total,
    circulating_supply: circulating,
    burn_supply: s ? wholeNumber(s.burned, a.decimals) : null,
    burn_lockup: null,
    vault_supply: null,
    vault_lockup: null,
    market_cap: price === null || circulating === null ? null : price * circulating,
    fully_diluted_market_cap: price === null || total === null ? null : price * total,
    tvl: times(a.tvlAlgo, k),
    labels: labelsOf(a.id),
    image: a.image,
    description: null,
    replies: null,
    last_reply_at: null,
    bond_progress: a.bondProgress,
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
  // nothing to write (a 204) or text already written: as it is
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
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
