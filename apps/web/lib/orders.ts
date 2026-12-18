import { API, ApiError, type Micro, humanError } from './api'
import { tinymanOut } from './market'

/**
 * Limit orders (QwoopOrders, qwoop-orders/2) in the browser. An order holds what it sells (ALGO for
 * a buy, the token for a sell) in the contract until anyone fills it at its limit or better on the
 * token's Tinyman v2 pool, its owner cancels it, or it expires. The contract is immutable and has no
 * admin. The site shows limit orders only when the build names the app
 * (NEXT_PUBLIC_QWOOP_ORDERS_APP_ID): the guard (lib/ordersGuard.ts) checks every order group against
 * that id, never against the API's word.
 */

const id = (v: string | undefined): bigint | null => {
  const t = v?.trim()
  return t !== undefined && /^\d{1,20}$/.test(t) && BigInt(t) > 0n ? BigInt(t) : null
}

/** The orders app id, baked into the build (a literal name: Next.js inlines only those). */
export const ORDERS_APP: bigint | null = id(process.env.NEXT_PUBLIC_QWOOP_ORDERS_APP_ID)
export const ORDERS_ON = ORDERS_APP !== null

/** The transaction builder's order methods (apps/api/src/orders.ts). */
export const ORDERS_METHODS = ['placeOrder', 'cancelOrder'] as const
export type OrdersMethod = (typeof ORDERS_METHODS)[number]
export const isOrdersMethod = (m: string): m is OrdersMethod => (ORDERS_METHODS as readonly string[]).includes(m)

export type OrderSide = 'buy' | 'sell'

export interface OrdersConfig {
  enabled: boolean
  appId?: string
  address?: string
  /** Paid with every order on top of a buy's ALGO: the order's storage (refunded at the end) and the execution deposit. */
  placeCost?: Micro
  /** Paid once per token, by the first order on it: the contract's holding of the token (qwoop-orders/2). */
  optInCost?: Micro
  boxMbr?: Micro
  execDeposit?: Micro
  feeBps?: string
  minOrderAlgo?: Micro
  maxOrderSeconds?: string
}

export interface AccountOrderRow {
  orderId: string
  side: OrderSide
  assetId: string
  /** microALGO for a buy, base units of the token for a sell. */
  amountIn: string
  /** Base units of the token for a buy, microALGO (after the fee) for a sell. */
  minOut: string
  expiresAt: number
  createdAt: number
  name: string | null
  ticker: string | null
  decimals: number | null
  qwoop: boolean
}

export interface AccountOrders {
  enabled: boolean
  address?: string
  orders?: AccountOrderRow[]
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(`${API}${path}`, { cache: 'no-cache' })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? humanError(body.error ?? 'error'))
  return body as T
}

export const ordersApi = {
  config: () => get<OrdersConfig>('/v1/orders/config'),
  account: (address: string, asset?: string) => get<AccountOrders>(`/v1/orders/accounts/${encodeURIComponent(address)}${asset !== undefined ? `?asset=${encodeURIComponent(asset)}` : ''}`),
}

/**
 * What every order pays on top of a buy's ALGO (all of a sell's payment): the contract's placeCost(),
 * its box MBR (38,100) plus the execution deposit (10,000). A constant of the immutable contract
 * (qwoop-orders/2, as /1); the guard asks for exactly this, never the API's word.
 */
export const PLACE_COST = 48_100n
/**
 * What the first order on a token pays on top, once: the contract's optInCost(), an asset holding's
 * minimum balance (0.1 ALGO), for the contract to hold the token. It stays in the contract for good
 * (an app cannot leave a token): the cost of opening the token to limit orders, for everyone after.
 * qwoop-orders/2 has no reserve to pay it from; the guard asks for exactly this, never the API's word.
 */
export const OPT_IN_COST = 100_000n
export const DEFAULT_BOX_MBR = 38_100n
export const EXEC_DEPOSIT = 10_000n
export const ORDER_FEE_BPS = 100n
export const MIN_ORDER_ALGO = 1_000_000n
/** Tinyman v2's starting swap fee, 0.3%: the "fills around" estimate's fallback when the pool's own fee is not known. */
const TINYMAN_FEE_BPS = 30n

export const DAY = 86_400

/** How long an order stays open. 30 days is the contract's cap: the preset keeps two hours of margin under it. */
export const EXPIRY_PRESETS: readonly { label: string; seconds: number }[] = [
  { label: '1 day', seconds: DAY },
  { label: '7 days', seconds: 7 * DAY },
  { label: '30 days', seconds: 30 * DAY - 2 * 3_600 },
]
/** 7 days: long enough for a price to come back, short enough that a forgotten buy does not fill weeks later into a rug. */
export const DEFAULT_EXPIRY = 1

/** The most decimals a typed price may have: more is refused, never cut (a cut price is not the one typed). */
export const PRICE_MAX_DECIMALS = 18
/**
 * The smallest market price (ALGO per whole token) the order form works with. Below it the price field
 * could not show the market price to 6 significant digits within PRICE_MAX_DECIMALS, so a preset would
 * be a rounded price; limit orders are refused there instead.
 */
export const MIN_LIMIT_PRICE = 1e-12

/** True when a typed price has more decimals than PRICE_MAX_DECIMALS. */
export function priceTooLong(v: string): boolean {
  const m = /\.(\d*)$/.exec(v.trim())
  return m !== null && m[1]!.length > PRICE_MAX_DECIMALS
}

/** A positive decimal ("0.00012"; "1.5e-7" and more than 18 decimals are refused) as an exact fraction num/den, or null. */
export function parsePrice(v: string): { num: bigint; den: bigint } | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v.trim())
  if (!m || (!m[1] && !m[2])) return null
  const frac = m[2] ?? ''
  if (frac.length > PRICE_MAX_DECIMALS) return null
  const num = BigInt((m[1] || '0') + frac)
  const den = 10n ** BigInt(frac.length)
  return num > 0n ? { num, den } : null
}

/**
 * A price as a plain decimal string with 6 significant digits, for the price field (no exponent, no
 * grouping); '' for a price under MIN_LIMIT_PRICE. What it returns is what parsePrice reads back, to
 * the digit: the field never shows one price and uses another.
 */
export function plainPrice(v: number): string {
  if (!Number.isFinite(v) || v < MIN_LIMIT_PRICE) return ''
  // v >= 1e-12: at most 17 decimals, inside PRICE_MAX_DECIMALS
  const digits = Math.max(0, Math.min(PRICE_MAX_DECIMALS, 5 - Math.floor(Math.log10(v))))
  return v.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

/** A Tinyman v2 pool's reserves and fee, as lib/chain.ts reads them from the chain. */
export interface OrderPool {
  readonly reserveAlgo: bigint
  readonly reserveAsset: bigint
  readonly feeBps: bigint
}

/**
 * What a fill of `amountIn` would give the owner on the pool as it is now, worked out the way
 * QwoopOrders.fill() does: a buy pays the 1% fee (floored) out of its ALGO and swaps the rest for
 * tokens; a sell swaps its tokens and the fee (floored) comes off the ALGO out. 0 for an empty pool.
 */
export function fillQuote(side: OrderSide, amountIn: bigint, pool: OrderPool): bigint {
  if (side === 'buy') return tinymanOut(amountIn - (amountIn * ORDER_FEE_BPS) / 10_000n, pool.reserveAlgo, pool.reserveAsset, pool.feeBps)
  const gross = tinymanOut(amountIn, pool.reserveAsset, pool.reserveAlgo, pool.feeBps)
  return gross - (gross * ORDER_FEE_BPS) / 10_000n
}

/** The pool's own price now, in ALGO per whole token (fees left out), or null for an empty pool. */
export function poolPrice(pool: OrderPool, decimals: number): number | null {
  if (pool.reserveAlgo <= 0n || pool.reserveAsset <= 0n) return null
  return Number(pool.reserveAlgo) / 1e6 / (Number(pool.reserveAsset) / 10 ** decimals)
}

/**
 * An order the pool could fill now must give at least 99% of the pool's quote: the slippage of a
 * Market swap. Without this, a limit priced through the market (a typo, a stale price) only asks for
 * its own minimum, and a bot can sandwich the fill down to it.
 */
export const IMMEDIATE_KEEP_BPS = 9_900n
/**
 * The guard reads the pool again a moment after the form did: it lets the pool move this much (0.5%)
 * in between before it refuses, so an honest order is not refused for a block's trading.
 */
export const GUARD_SLACK_BPS = 50n

/**
 * The minimum out that is signed: the user's own, raised to 99% of the pool's quote when the price
 * typed is through the market. An ordinary resting limit (minimum above the quote) is unchanged.
 */
export function protectMinOut(userMinOut: bigint, quote: bigint): { minOut: bigint; clamped: boolean } {
  const floor = (quote * IMMEDIATE_KEEP_BPS) / 10_000n
  return userMinOut < floor ? { minOut: floor, clamped: true } : { minOut: userMinOut, clamped: false }
}

/** The least minimum out the guard lets through against a quote it read itself: 99% of it, less GUARD_SLACK_BPS. */
export function guardMinOutFloor(quote: bigint): bigint {
  return (quote * (IMMEDIATE_KEEP_BPS - GUARD_SLACK_BPS)) / 10_000n
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b

/**
 * A buy's minimum out: the tokens (base units) `algoIn` buys at `price` ALGO per whole token, the 1%
 * fee included in the price. Rounded up, so the order never fills above the price typed.
 */
export function buyMinOut(algoIn: bigint, price: { num: bigint; den: bigint }, decimals: number): bigint {
  return ceilDiv(algoIn * price.den * 10n ** BigInt(decimals), price.num * 1_000_000n)
}

/** A sell's minimum out: the microALGO, after the 1% fee, that `tokensIn` brings at `price`. Rounded up. */
export function sellMinOut(tokensIn: bigint, price: { num: bigint; den: bigint }, decimals: number): bigint {
  return ceilDiv(tokensIn * price.num * 1_000_000n, 10n ** BigInt(decimals) * price.den)
}

/** An order's own price, in ALGO per whole token (the fee included), for display. */
export function orderPrice(o: Pick<AccountOrderRow, 'side' | 'amountIn' | 'minOut'>, decimals: number): number {
  const algo = Number(o.side === 'buy' ? o.amountIn : o.minOut) / 1e6
  const toks = Number(o.side === 'buy' ? o.minOut : o.amountIn) / 10 ** decimals
  return toks > 0 ? algo / toks : 0
}

/**
 * About where the pool's own price must be for the order to fill: under a buy's price by the 1% fee
 * and the pool's own swap fee (its total_fee_share, read from the chain; most pools take 0.36%, not
 * the 0.3% they start with), above a sell's by the same. The order's own price impact comes on top.
 */
export function fillsAround(side: OrderSide, price: number, poolFeeBps: bigint = TINYMAN_FEE_BPS): number {
  const keep = (Number(10_000n - ORDER_FEE_BPS) / 10_000) * (Number(10_000n - poolFeeBps) / 10_000)
  return side === 'buy' ? price * keep : price / keep
}

/** "in 6 days", "in 5 h", "expired". */
export function fmtLeft(t: number, now: number): string {
  const s = t - now
  if (s <= 0) return 'expired'
  if (s < 3_600) return `${Math.max(1, Math.round(s / 60))} min left`
  if (s < 2 * DAY) return `${Math.round(s / 3_600)} h left`
  return `${Math.round(s / DAY)} days left`
}

/** "16 Dec, 14:05 UTC". */
export function fmtWhen(t: number): string {
  return `${new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`
}

/** The contract's and the builder's messages about orders, said plainly (unknown ones pass through as they are). */
export function humanOrders(m: string): string {
  const words: [RegExp, string][] = [
    [/orders_disabled/i, 'Limit orders are not switched on here yet.'],
    [/only the owner/i, 'Only the wallet that placed this order can cancel it.'],
    [/unknown order/i, 'This order is not open any more: it was filled, cancelled or expired.'],
    [/expiry more than 30 days/i, 'An order can last at most 30 days.'],
    [/expiry must be in the future/i, 'The expiry must be in the future.'],
    [/buy below the minimum/i, 'A limit buy spends at least 1 ALGO.'],
    [/sell below the minimum/i, 'A limit sell must bring at least 1 ALGO.'],
    [/no minimum out/i, 'Enter a price.'],
    [/asset can be frozen|clawback|frozen by default/i, 'Limit sells are off for this token: it has a freeze or clawback address. Limit buys still work.'],
    [/exactly optInCost/i, 'The first order on this token pays 0.1 ALGO for the orders contract to hold it, exactly. Build the order again.'],
    [/already opted in/i, 'Someone just opened this token to limit orders. Build the order again: it no longer pays the 0.1 ALGO.'],
    [/no live Tinyman pool/i, 'This token has no live Tinyman v2 pool for an order to fill on.'],
  ]
  return words.find(([r]) => r.test(m))?.[1] ?? m
}
