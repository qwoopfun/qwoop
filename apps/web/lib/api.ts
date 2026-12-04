import { type LaunchRef, factoryParam } from './launch'

/**
 * The Qwoop API (apps/api). Set NEXT_PUBLIC_QWOOP_API to its origin (https://api.qwoop.fun) to run
 * the site on chain data; without it the site shows the demo tokens. The URL is public by design:
 * the API holds no secret a browser could take, and every write needs a wallet signature.
 */
export const API = (process.env.NEXT_PUBLIC_QWOOP_API ?? '').replace(/\/$/, '')
export const LIVE = API !== ''
export const NETWORK = (process.env.NEXT_PUBLIC_QWOOP_NETWORK ?? 'testnet') as 'mainnet' | 'testnet' | 'localnet'


/** Amounts arrive as decimal strings (micro units exceed 2^53). */
export type Micro = string

export interface LaunchSummary {
  /** The QwoopFactory that holds the launch: launch ids restart at 0 on every factory. */
  factoryAppId: string
  launchId: string
  assetId: string
  name: string
  ticker: string
  url: string
  creator: string
  status: 'window' | 'curve' | 'completed' | 'graduated'
  launchedAt: number
  launchRound: string
  windowEndsRound: string
  price: string
  marketCap: string
  progressBps: number
  realAlgo: Micro
  tokenReserve: Micro
  volume: Micro
  volume24h: Micro
  volume1h: Micro
  change24hBps: number
  trades: number
  holders: number
  windowTotal: Micro
  windowDepositors: number
  lastTradeAt: number | null
  creatorFees: Micro
  liquidityFund: Micro
  poolAddress: string | null
  graduatedRound: string | null
  spark: string[]
  /** The feed's safety score (top 10, creator share, serial launches); null on single-launch reads. */
  safety?: { score: number; level: 'ok' | 'caution' | 'warning' } | null
  /** The coins table (API from 4 Dec): the interval `spark` covers, the ATH market cap (ALGO), per-interval numbers. */
  sparkInterval?: '5m' | '1h' | '6h' | '24h'
  athMarketCap?: string | null
  /** A complete curve that never graduated: when sells reopen (unix seconds). */
  exitOpensAt?: number | null
  stats?: Record<'5m' | '1h' | '6h' | '24h', { changeBps: number; volume: Micro; traders: number; txns: number }>
}

export interface LaunchDetail {
  launch: LaunchSummary
  window: { endsRound: string; total: Micro; depositors: number; walletCap: Micro; settlement: { round: string; deposits: Micro; algoSpent: Micro; tokens: Micro; refund: Micro; price: string | null } | null }
  graduation: { round: string; pool: string; lpAsset: string; lpLocked: Micro; poolAlgo: Micro; poolTokens: Micro; lockedTokens: Micro; caller: string } | null
  safety: { score: number; level: 'ok' | 'caution' | 'warning'; signals: { code: 'bundle' | 'top10' | 'creator' | 'serialLauncher'; value: number; level: 'ok' | 'caution' | 'warning' }[]; bundleKnown: boolean }
}

export interface TradeRow {
  txid: string
  round: string
  time: number
  trader: string | null
  side: 'buy' | 'sell' | 'window'
  algo: Micro
  tokens: Micro
  price: string
  phase: 'window' | 'curve' | 'pool'
  via: 'qwoop' | 'extern'
}

export interface Candle {
  t: number
  o: string
  h: string
  l: string
  c: string
  v: Micro
}

export interface HolderRow {
  address: string
  kind: 'wallet' | 'pool' | 'burn' | 'app'
  isCreator: boolean
  inApp: Micro
  wallet: Micro
  locked: Micro
  total: Micro
  bps: number
}

export interface Thesis {
  txid: string
  author: string
  kind: 'launch' | 'window' | 'buy' | 'exit'
  body: string
  algo: Micro
  tokens: Micro
  round: string
  time: number
}

export interface Positions {
  address: string
  positions: { factoryAppId: string; launchId: string; assetId: string; name: string; ticker: string; status: string; inApp: Micro; wallet: Micro; locked: Micro; price: string; claimable: Micro }[]
  windowDeposits: { factoryAppId: string; launchId: string; assetId: string; name: string; status: string; deposited: Micro; claimable: boolean }[]
}

/** The fee rebate of one address (GET /v1/rewards/:address); amounts in microALGO. */
export interface RewardsView {
  enabled: boolean
  address?: string
  live?: { week: string | null; total: Micro; claimed: Micro; payout: Micro; firstClaim: boolean; proof: string | null; sponsorEligible: boolean }
  pending?: { week: string; total: Micro; share: Micro; liveAt: string } | null
  history?: { week: string; weekEnd: string; state: string; feePaid: Micro; share: Micro; total: Micro }[]
  rules?: { sponsoredFrom: Micro | null; boxDeposit: Micro; capBps: Micro }
}

export interface Status {
  indexedRound: string | null
  chainRound: string | null
  lagRounds: number | null
  sponsor: { enabled: boolean; spentTodayMicro?: Micro; budgetMicro?: Micro }
  /** The incident switch: what the API refuses to build right now (absent on an older API). */
  paused?: { methods: string[]; sponsor: boolean }
}

export interface TxQuote {
  quoteId: string
  expiresAt: number
  lastValidRound: string
  txns: string[]
  signIndexes: number[]
  sponsored: boolean
  reason?: string
  feeMicro: Micro
  userFeeMicro: Micro
  expectedOut: Micro | null
  minOut: Micro | null
}

export interface TxResult {
  txid: string
  state: 'confirmed' | 'sent'
  round?: string
  result?: Micro | null
  sponsored?: boolean
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit & { next?: { revalidate?: number } }): Promise<T> {
  const r = await fetch(`${API}${path}`, { ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? humanError(body.error ?? 'error'))
  return body as T
}

/** Plain words for the API's error codes (the contract's own messages come through as they are). */
export function humanError(code: string): string {
  const words: Record<string, string> = {
    quote_expired: 'That took more than two minutes. Try again.',
    sponsor_limit: 'The free fee limit was just reached. Try again: you pay the ~0.003 ALGO fee yourself.',
    signed_txn_mismatch: 'The wallet signed something different from what was built. Nothing was sent.',
    launch_not_found: 'This token does not exist.',
    window_open: 'The Window is open: deposit instead.',
    rate_limited: 'Too many requests. Wait a few seconds.',
    busy: 'The server is busy. Try again in a moment.',
  }
  return words[code] ?? 'Something went wrong. Nothing was sent.'
}

/** Why a quote did not arrive, in a few words: the trade panel shows it next to a Retry button. */
export function quoteErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 429) return 'Too many requests. It retries in a few seconds.'
    if (e.status >= 500) return `The Qwoop API is not answering (error ${e.status}).`
    return e.message || `The quote was refused (error ${e.status}).`
  }
  if (e instanceof DOMException && (e.name === 'AbortError' || e.name === 'TimeoutError')) return 'The quote took too long.'
  if (e instanceof Error && e.message === 'empty_quote') return 'The quote came back empty.'
  return "Can't reach the Qwoop API."
}

/** `/v1/launches/<id><rest>?factory=<app id>[&more]`: every per-launch read names the factory. */
export function launchPath(r: LaunchRef, rest = '', more = ''): string {
  const q = [factoryParam(r), more].filter(Boolean).join('&')
  return `/v1/launches/${encodeURIComponent(r.launchId)}${rest}${q ? `?${q}` : ''}`
}

const cached = (revalidate?: number) => (revalidate !== undefined ? { next: { revalidate } } : undefined)

export const api = {
  status: () => call<Status>('/v1/status'),
  launches: (sort: string, limit = 60, spark?: string) => call<{ launches: LaunchSummary[] }>(`/v1/launches?sort=${encodeURIComponent(sort)}&limit=${limit}${spark ? `&spark=${encodeURIComponent(spark)}` : ''}`),
  /** The launch behind an ASA (asset ids are unique across factories). */
  launchOfAsset: (asset: string, revalidate?: number) => call<LaunchRef>(`/v1/assets/${asset}`, cached(revalidate)),
  launch: (r: LaunchRef, revalidate?: number) => call<LaunchDetail>(launchPath(r), cached(revalidate)),
  trades: (r: LaunchRef, limit = 60) => call<{ trades: TradeRow[] }>(launchPath(r, '/trades', `limit=${limit}`)),
  candles: (r: LaunchRef, span = '1m', limit = 1500) => call<{ candles: Candle[] }>(launchPath(r, '/candles', `span=${span}&limit=${limit}`)),
  holders: (r: LaunchRef) => call<{ holders: HolderRow[] }>(launchPath(r, '/holders', 'limit=20')),
  theses: (r: LaunchRef, minAlgo = '10000000') => call<{ theses: Thesis[] }>(launchPath(r, '/theses', `minAlgo=${minAlgo}&limit=20`)),
  positions: (address: string) => call<Positions>(`/v1/accounts/${address}/positions`),
  rewards: (address: string) => call<RewardsView>(`/v1/rewards/${address}`),
  poolQuote: (r: LaunchRef, side: 'buy' | 'sell', amount: string, signal?: AbortSignal) =>
    call<{ amountOut?: Micro; tokensOut?: Micro; algoOut?: Micro }>(
      `/v1/quote?${[`launchId=${encodeURIComponent(r.launchId)}`, factoryParam(r), `side=${side}`, `amount=${amount}`].filter(Boolean).join('&')}`,
      signal ? { signal } : undefined,
    ),
  build: (method: string, body: Record<string, unknown>) => call<TxQuote>(`/v1/tx/${method}`, { method: 'POST', body: JSON.stringify(body), credentials: 'include' }),
  submit: (quoteId: string, signed: string[]) => call<TxResult>('/v1/tx/submit', { method: 'POST', body: JSON.stringify({ quoteId, signed }), credentials: 'include' }),
}

/** The WebSocket URL of the API. */
export const WS_URL = API.replace(/^http/, 'ws') + '/v1/ws'

export const micro = (v: Micro | null | undefined): number => (v == null ? 0 : Number(v) / 1e6)
