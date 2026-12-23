import type { MarketToken } from './api'
import { ALGOD } from './nodes'

/**
 * The Terminal for every Algorand token (/market, /m/<asset>): the list's state in the URL, and the
 * arithmetic the trade box needs. Prices come from the API as ALGO per whole token; amounts of a
 * token are in its base units, whatever its decimals (0 to 19), so nothing here assumes 6.
 */

export const MARKET_SORTS = ['trending', 'volume', 'new', 'gainers', 'liquidity', 'mcap'] as const
export type MarketSort = (typeof MARKET_SORTS)[number]
export const SORT_LABEL: Record<MarketSort, string> = {
  trending: 'Trending',
  volume: 'Volume',
  new: 'New pairs',
  gainers: 'Gainers',
  liquidity: 'Liquidity',
  mcap: 'Market cap',
}
export const SORT_HINT: Record<MarketSort, string> = {
  trending: 'Most wallets trading it in the last 24 hours',
  volume: 'Most ALGO traded in the last 24 hours',
  new: 'Newest first trade on Tinyman',
  gainers: 'Biggest price rise in the last 24 hours',
  liquidity: 'Most ALGO in the pool',
  mcap: 'Biggest market cap: price x the supply in circulation',
}

/** `watchlist`: the tokens the signed-in wallet saved (from /v1/me/market-watchlist), any pool size. */
export type MarketKind = 'all' | 'memes' | 'watchlist'
/** Pools with less ALGO than this are hidden unless the filter says otherwise (the API's default too). */
/** Circle's USDC on mainnet: its pool gives the USD price of ALGO. */
export const MAINNET_USDC = '31566704'

/**
 * A token's 24 h change in dollars, from its change in ALGO and USDC's change in ALGO (the ALGO
 * price of a dollar). A token flat in ALGO while ALGO fell 5% is down 5% in dollars, and USDC
 * itself comes out flat. null when either change is unknown.
 */
export function usdChangeBps(algoBps: number | null, usdcAlgoBps: number | null): number | null {
  if (algoBps === null || usdcAlgoBps === null || usdcAlgoBps <= -10_000) return null
  return Math.round(((1 + algoBps / 10_000) / (1 + usdcAlgoBps / 10_000) - 1) * 10_000)
}

export const MIN_LIQUIDITY_CHOICES = [0, 100, 1_000, 10_000] as const
export const DEFAULT_MIN_LIQUIDITY = 100

export interface MarketQuery {
  readonly sort: MarketSort
  readonly kind: MarketKind
  readonly q: string
  readonly min: number
  /** The currency of the money columns: dollars (from the USDC pool) or ALGO. */
  readonly cur: 'usd' | 'algo'
}

export const DEFAULT_MARKET_QUERY: MarketQuery = { sort: 'trending', kind: 'all', q: '', min: DEFAULT_MIN_LIQUIDITY, cur: 'usd' }

/** The list's state from the URL; anything unknown falls back to the default. */
export function parseMarketQuery(get: (k: string) => string | null): MarketQuery {
  const sort = get('sort')
  const kind = get('kind')
  const min = Number(get('min'))
  const q = (get('q') ?? '').trim().slice(0, 64)
  return {
    sort: (MARKET_SORTS as readonly string[]).includes(sort ?? '') ? (sort as MarketSort) : DEFAULT_MARKET_QUERY.sort,
    kind: kind === 'memes' || kind === 'watchlist' ? kind : 'all',
    q,
    min: (MIN_LIQUIDITY_CHOICES as readonly number[]).includes(min) && get('min') !== null ? min : DEFAULT_MIN_LIQUIDITY,
    cur: get('in') === 'algo' ? 'algo' : 'usd',
  }
}

/** The page's URL for a state: defaults are left out, so the plain /market is the default list. */
export function marketHref(q: MarketQuery): string {
  const p = new URLSearchParams()
  if (q.sort !== DEFAULT_MARKET_QUERY.sort) p.set('sort', q.sort)
  if (q.kind !== DEFAULT_MARKET_QUERY.kind) p.set('kind', q.kind)
  if (q.q !== '') p.set('q', q.q)
  if (q.min !== DEFAULT_MIN_LIQUIDITY) p.set('min', String(q.min))
  if (q.cur !== DEFAULT_MARKET_QUERY.cur) p.set('in', q.cur)
  const s = p.toString()
  return s ? `/market?${s}` : '/market'
}

/** The API's query string for a state. */
export function marketApiQuery(q: MarketQuery, limit = 100): string {
  const p = new URLSearchParams({ sort: q.sort, kind: q.kind, minLiquidity: String(q.min), limit: String(limit) })
  if (q.q !== '') p.set('q', q.q)
  return p.toString()
}

/**
 * The API's query string for the watchlist: the saved IDs, every pool size, in the chosen order
 * (the API takes up to 200 IDs a request, as many as a watchlist holds).
 */
export function watchlistApiQuery(q: MarketQuery, ids: readonly string[]): string {
  const p = new URLSearchParams({ sort: q.sort, kind: 'all', minLiquidity: '0', limit: '200', ids: ids.slice(0, 200).join(',') })
  if (q.q !== '') p.set('q', q.q)
  return p.toString()
}

/** A typed amount in base units of a token with `decimals` decimals, exactly; 0n when empty or malformed. */
export function toBase(v: string, decimals: number): bigint {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v.trim())
  if (!m || (!m[1] && !m[2])) return 0n
  const d = BigInt(decimals)
  return BigInt(m[1] || '0') * 10n ** d + BigInt((m[2] ?? '').padEnd(decimals, '0').slice(0, decimals) || '0')
}

/** Base units as a plain decimal string, no float on the way (for the amount field). */
export function fromBase(b: bigint, decimals: number): string {
  if (decimals === 0) return b.toString()
  const d = 10n ** BigInt(decimals)
  const frac = (b % d).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac ? `${b / d}.${frac}` : (b / d).toString()
}

/** Base units as a number of whole tokens, for display only. */
export const wholeTokens = (b: bigint | string | null, decimals: number | null): number => (b === null ? 0 : Number(BigInt(b)) / 10 ** (decimals ?? 0))

/** Tinyman v2's fee on the input of a swap, in bps (its pools' total_fee_share). */
export const TINYMAN_FEE_BPS = 30n
/** The Terminal fee Qwoop adds on every swap it builds (apps/api DEFAULT_TERMINAL_FEE_BPS). */
export const TERMINAL_FEE_BPS = 100n

/** The day the Terminal started reading trades from the chain: a pool with none since says so. */
export const READING_SINCE = '5 Dec 2026'

/** Under this much ALGO in the pool (one side) a small trade moves the price a lot: said next to the price. The Terminal trades from here up (txGuard's MIN_POOL_ALGO_MICRO). */
const THIN_POOL_ALGO = 50

/** The ALGO in a pool too thin for a market cap, or null for any other pool. */
export function thinPool(t: Pick<MarketToken, 'reserveAlgo'>): number | null {
  if (t.reserveAlgo === null) return null
  const algo = Number(t.reserveAlgo) / 1e6
  return algo > 0 && algo < THIN_POOL_ALGO ? algo : null
}

/** Why a token has no market cap, in words. */
export function capWhy(t: Pick<MarketToken, 'price' | 'marketCapHidden'>): string {
  if (t.price === null) return 'No price yet'
  if (t.marketCapHidden === 'thin_pool') return `Less than ${THIN_POOL_ALGO} ALGO in the pool: a small trade moves the price too much for a market cap to mean anything`
  if (t.marketCapHidden === 'beyond_pool') return 'The pool holds less than 1/10,000 of it: price x supply is not what the token could be sold for'
  return "The reserve address's balance is being read: back in a few minutes"
}

/**
 * About what a fixed-input swap on a Tinyman v2 pool pays out: the pool's fee comes off the input,
 * then the constant product. An estimate for the trade box; the API's simulation of the real group
 * gives the number the minimum output is set from.
 */
export function tinymanOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps = TINYMAN_FEE_BPS): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n
  const fee = (amountIn * feeBps + 9_999n) / 10_000n
  const swap = amountIn - fee
  if (swap <= 0n) return 0n
  return (reserveOut * swap) / (reserveIn + swap)
}

/** A buy through the Terminal: the fee comes out of the ALGO given, the pool swaps the rest. */
export function estimateBuy(algoIn: bigint, t: Pick<MarketToken, 'reserveAlgo' | 'reserveAsset'>): { fee: bigint; out: bigint } {
  const fee = (algoIn * TERMINAL_FEE_BPS) / 10_000n
  const out = tinymanOut(algoIn - fee, BigInt(t.reserveAlgo ?? '0'), BigInt(t.reserveAsset ?? '0'))
  return { fee, out }
}

/** A sell through the Terminal: the pool pays ALGO out, the fee is a share of it. */
export function estimateSell(tokensIn: bigint, t: Pick<MarketToken, 'reserveAlgo' | 'reserveAsset'>): { fee: bigint; out: bigint } {
  const gross = tinymanOut(tokensIn, BigInt(t.reserveAsset ?? '0'), BigInt(t.reserveAlgo ?? '0'))
  const fee = (gross * TERMINAL_FEE_BPS) / 10_000n
  return { fee, out: gross - fee }
}

/**
 * A graduated launch's pool buy through the Terminal, when only a pool estimate for some input is
 * at hand (the launch page asks the API): the fee comes off the ALGO given, the pool swaps the rest.
 */
export function poolBuyInput(algoIn: bigint): { fee: bigint; swapIn: bigint } {
  const fee = algoIn > 0n ? (algoIn * TERMINAL_FEE_BPS) / 10_000n : 0n
  return { fee, swapIn: algoIn - fee }
}

/** A graduated launch's pool sell through the Terminal: the fee is a share of the ALGO the pool pays out. */
export function poolSellNet(grossOut: bigint): { fee: bigint; out: bigint } {
  const fee = grossOut > 0n ? (grossOut * TERMINAL_FEE_BPS) / 10_000n : 0n
  return { fee, out: grossOut - fee }
}

/**
 * A Tinyman v2 pool's own swap fee (its total_fee_share, in bps) from the public node, for the trade
 * panel's text: most pools take 0.36%, not the 0.3% they start with. Plain fetch, no SDK on the page;
 * null when the node cannot say (the panel then names no number).
 */
export async function readTinymanFeeBps(network: string, tinyman: bigint, pool: string, assetId: bigint): Promise<bigint | null> {
  const base = ALGOD[network]
  if (!base) return null
  try {
    const r = await fetch(`${base}/v2/accounts/${pool}/applications/${tinyman}`, { cache: 'no-store' })
    if (!r.ok) return null
    const j = (await r.json()) as { 'app-local-state'?: { 'key-value'?: { key: string; value: { uint?: number } }[] } }
    const m = new Map((j['app-local-state']?.['key-value'] ?? []).map((e) => [atob(e.key), BigInt(e.value.uint ?? 0)] as const))
    if (m.get('asset_1_id') !== assetId || (m.get('asset_2_id') ?? 0n) !== 0n) return null
    return m.get('total_fee_share') ?? null
  } catch {
    return null
  }
}

/** A fee in bps as the panel writes it: 36 -> "0.36%", 30 -> "0.3%". */
export const bpsText = (bps: bigint): string => `${Number(bps) / 100}%`

/**
 * A split Terminal trade's route as the trade panel shows it (routing v2): each pool's share of what
 * goes into the pools, in whole percent ("60% Tinyman · 40% Pact"); null when the trade is not split.
 */
export function routeText(route: { tinymanIn: string; pactIn: string } | undefined): string | null {
  if (route === undefined) return null
  const t = BigInt(route.tinymanIn)
  const p = BigInt(route.pactIn)
  if (t <= 0n || p <= 0n) return null
  const tPct = Number((t * 100n + (t + p) / 2n) / (t + p))
  return `${tPct}% Tinyman · ${100 - tPct}% Pact`
}

/** How far a trade moves the price, in bps (from the pool's price before to the price it pays). */
export function priceImpactBps(amountIn: bigint, reserveIn: bigint): number {
  if (amountIn <= 0n || reserveIn <= 0n) return 0
  return Number((amountIn * 10_000n) / (reserveIn + amountIn))
}

/** The token's short name: its ticker, else its name, else its asset id. */
export function tokenLabel(t: Pick<MarketToken, 'unitName' | 'name' | 'assetId'>): string {
  return t.unitName?.trim() || t.name?.trim() || `#${t.assetId}`
}

/**
 * The facts a buyer of an outside token should see before the price, worst first. Each one is read
 * from the asset's parameters on chain; none of them is a verdict on the token.
 */
export function tokenWarnings(f: MarketToken['flags']): { code: 'unknown' | 'clawback' | 'freeze' | 'manager'; short: string; long: string }[] {
  const out: ReturnType<typeof tokenWarnings> = []
  if (!f.known) out.push({ code: 'unknown', short: 'Not read yet', long: 'The asset parameters have not been read yet: decimals and roles are unknown for a minute.' })
  if (f.clawback) out.push({ code: 'clawback', short: 'Clawback', long: 'A clawback address is set: it can take tokens out of any wallet, yours included.' })
  if (f.freeze) out.push({ code: 'freeze', short: 'Freeze', long: 'A freeze address is set (or the asset starts frozen): it can stop any wallet from moving the token.' })
  // on Algorand an empty clawback or freeze can never be set again: a manager can only move roles that exist
  if (f.manager)
    out.push({
      code: 'manager',
      short: 'Manager',
      long:
        f.clawback || f.freeze
          ? 'A manager address is set: it can hand the clawback or freeze role to another address, and change the reserve address.'
          : 'A manager address is set: it can change the reserve address (some tokens keep their logo and metadata there) and hand the role on. It cannot add a clawback or a freeze: once empty, those stay empty permanently.',
    })
  return out
}

/** Lora, the AlgoKit explorer, for the asset, the pool and the transactions. */
export function explorer(network: 'mainnet' | 'testnet' | 'localnet', kind: 'asset' | 'account' | 'transaction', id: string): string {
  return `https://lora.algokit.io/${network}/${kind}/${encodeURIComponent(id)}`
}
