import { type LaunchRef, factoryParam } from './launch'
import type { VestingTerms } from './vesting'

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
  /** The creator's website and socials, on the lists (API from 7 Dec); null when none are set. */
  links?: TokenLinks | null
}

/** A token's links, set by its creator (GET/PUT /v1/tokens/:assetId/links): cleaned by the API, null when not set. */
export interface TokenLinks {
  /** An https URL. */
  website: string | null
  /** An X handle, without the @. */
  x: string | null
  /** A public Telegram username, without the @. */
  telegram: string | null
  /** A Discord invite, https://discord.gg/<code>. */
  discord: string | null
}

export interface LaunchDetail {
  /** The indexer's round when this was read (API from 7 Dec): the Window countdown needs no /v1/status call. */
  indexedRound?: string | null
  launch: LaunchSummary
  /** The version of the factory that holds the launch, found from its code on chain ('1.1', '2'); null when the API does not say. */
  factoryVersion?: string | null
  /** The creator's links (API from 6 Dec). */
  links?: TokenLinks | null
  window: {
    /** qwoop-factory/2: how the Window shares vest; null: they do not (1.1). */
    vesting?: VestingTerms | null
    endsRound: string; total: Micro; depositors: number; walletCap: Micro; settlement: { round: string; deposits: Micro; algoSpent: Micro; tokens: Micro; refund: Micro; price: string | null } | null }
  graduation: { round: string; pool: string; lpAsset: string; lpLocked: Micro; poolAlgo: Micro; poolTokens: Micro; lockedTokens: Micro; caller: string } | null
  safety: { score: number; level: 'ok' | 'caution' | 'warning'; signals: { code: 'bundle' | 'top10' | 'creator' | 'serialLauncher'; value: number; level: 'ok' | 'caution' | 'warning' }[]; bundleKnown: boolean }
}

/** GET /v1/platform, the part the site reads: the factories served and the version each runs. */
export interface PlatformInfo {
  apps: { factory: string; factories: string[]; factoryVersions?: Record<string, string | null> }
  /** The buyback's totals: treasuryCut is the µALGO it paid the treasury (its fixed 20%). */
  buyback?: { treasuryCut?: Micro }
}

/** One row of a wallet's history on its profile: a curve or pool trade, or a Window deposit. */
export interface AccountTrade {
  txid: string
  round: string
  time: number
  side: 'buy' | 'sell' | 'window'
  phase: 'window' | 'curve' | 'pool'
  algo: Micro
  tokens: Micro
  price: string | null
  launch: { factoryAppId: string; launchId: string; assetId: string; name: string; ticker: string; imageCid: string | null }
}

export interface TradeRow {
  txid: string
  /** The event's index in its transaction: with the txid, one trade. */
  eventIndex?: number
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
  /** Tokens of this holder in the Qwoop Locker, included in `total`. */
  inLocker?: Micro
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

/**
 * What a position cost and made, from the indexed trades and Window claims (apps/api/src/social.ts):
 * spent / bought is the average buy price; profit = value + received - spent, realised and unrealised
 * together, valued at the last indexed price (an estimate). null on an API from before 7 Dec, and for
 * a position with tokens in QwoopLocker.
 */
export interface PositionPnl {
  spent: Micro
  received: Micro
  /** Tokens got through trades and Window shares (base units). */
  bought: Micro
  value: Micro
  profit: Micro | null
  profitBps: number | null
  /** Set when part of the position arrived by transfer (no known cost). */
  note: string | null
}

/** One confirmed buy, as indexed, with the buyer's referral code (GET /v1/trades/:txid): the share card. */
export interface BuyOfTx {
  txid: string
  trader: string
  factoryAppId: string
  launchId: string
  assetId: string
  name: string
  ticker: string
  imageCid: string | null
  /** microALGO paid. */
  algo: Micro
  /** Tokens got, base units. */
  tokens: Micro
  phase: 'curve' | 'pool'
  round: string
  time: string
  refCode: string
}

/** One trade on the home's live tape (GET /v1/trades/recent): a launch's buy, sell or Window deposit, or a Terminal swap through Qwoop. */
export interface RecentTrade {
  source: 'qwoop' | 'terminal'
  txid: string
  eventIndex: number
  round: string
  time: number
  trader: string
  side: 'buy' | 'sell' | 'window'
  /** microALGO in (buy, deposit) or out (sell). */
  algo: Micro
  assetId: string
  name: string
  ticker: string
  imageCid: string | null
  /** A Terminal token's logo path on the API, or null. */
  logo: string | null
  launchId: string | null
  factoryAppId: string | null
}

export interface Positions {
  address: string
  positions: { factoryAppId: string; launchId: string; assetId: string; name: string; ticker: string; status: string; inApp: Micro; wallet: Micro; locked: Micro; price: string; claimable: Micro; lockerLocked?: Micro; pnl?: PositionPnl | null }[]
  windowDeposits: { factoryAppId: string; launchId: string; assetId: string; name: string; status: string; deposited: Micro; claimable: boolean }[]
}

/**
 * A wallet's public profile numbers (GET /v1/accounts/:address/summary, apps/api/src/profile.ts).
 * pnl: the leaderboard's estimate per period; null when the address made no trade in that period.
 */
export type FollowKind = 'followers' | 'following'

export interface AccountSummary {
  address: string
  trades: number
  volume: Micro
  launches: number
  graduated: number
  calls: number
  followers: number
  following: number
  firstSeen: number | null
  pnl: Record<'24h' | '1w' | '1m' | 'all', { profit: Micro; trades: number } | null>
  basis: string
}

/** A creator's launches and fees (GET /v1/creators/:address); amounts in microALGO. */
export interface CreatorView {
  address: string
  launches: LaunchSummary[]
  graduated: number
  feesEarned: Micro
  feesClaimed: Micro
  feesClaimable: Micro
}

/** The fee rebate of one address (GET /v1/rewards/:address); amounts in microALGO. */
/** An address's Terminal referrals (apps/api/src/routes/referrals.ts). */
export interface ReferralView {
  address: string
  /** Null until the wallet has a link: it is made by api.myReferralCode() once the wallet signed in (the read never makes one). */
  code: string | null
  levels: { level: number; shareBps: number; traders: number; earnedMicro: Micro; trades: number }[]
  earnedMicro: Micro
  recent: { txid: string; level: number; trader: string; amountMicro: Micro; round: string; at: string }[]
}

export interface RewardsView {
  enabled: boolean
  address?: string
  live?: { week: string | null; total: Micro; claimed: Micro; payout: Micro; firstClaim: boolean; proof: string | null; sponsorEligible: boolean }
  pending?: { week: string; total: Micro; share: Micro; liveAt: string } | null
  history?: { week: string; weekEnd: string; state: string; feePaid: Micro; share: Micro; total: Micro }[]
  rules?: { sponsoredFrom: Micro | null; boxDeposit: Micro; capBps: Micro }
  /** Each rewards app's part, oldest first (each factory pays its own); absent on an older API. */
  apps?: { appId: string; week: string | null; total: Micro; payout: Micro }[]
}

export interface Status {
  indexedRound: string | null
  chainRound: string | null
  lagRounds: number | null
  /** Seconds since the indexer last reported in (absent on an older API). */
  heartbeatAgeSeconds?: number | null
  sponsor: { enabled: boolean; spentTodayMicro?: Micro; budgetMicro?: Micro; balanceMicro?: Micro; reason?: string }
  /** The incident switch: what the API refuses to build right now (absent on an older API). */
  paused?: { methods: string[]; sponsor: boolean }
  /** The reserve watch: several Tinyman pools lost value in the last hour; buys into Tinyman are held. */
  tinymanAlarm?: boolean
  /** The public commit the API runs (absent on an older API, or one built outside Railway). */
  release?: { api?: string }
}

export interface TxQuote {
  quoteId: string
  expiresAt: number
  lastValidRound: string
  txns: string[]
  signIndexes: number[]
  sponsored: boolean
  /** Why the fee is not sponsored: sponsor_not_configured, sponsor_paused or sponsor_low_balance (the user pays it). */
  reason?: string
  feeMicro: Micro
  userFeeMicro: Micro
  expectedOut: Micro | null
  minOut: Micro | null
  /** The Terminal fee (1%) in this group, microALGO; null when there is none (absent on an older API). */
  terminalFeeMicro?: Micro | null
  /** A first limit order on a token: what it pays for the orders contract's opt-in to it (0.1 ALGO); absent otherwise. */
  contractOptInMicro?: Micro
  /** The author of the call this trader liked, paid part of the Terminal fee in this group (absent: none). */
  callAuthor?: string
  /** That author's part of the Terminal fee, microALGO. */
  callAuthorMicro?: Micro
  /** True when this trader pays the lower Terminal fee ($QWOOP holders); the site says "discounted fees" only. */
  feeDiscount?: boolean
  /** A Terminal trade split across the token's Tinyman and Pact pools (routing v2): what goes into each, microALGO on a buy, base units on a sell; absent otherwise. */
  route?: { tinymanIn: Micro; pactIn: Micro }
}

/**
 * A token on the Terminal (GET /v1/market/tokens): any ASA with a funded Tinyman v2 or Pact pool against ALGO,
 * launched on Qwoop or anywhere else. Price in ALGO per whole token; amounts of the token in base
 * units (with its decimals); ALGO amounts in micro, except the 24-hour volume (whole ALGO).
 */
export interface MarketToken {
  assetId: string
  pool: string
  name: string | null
  unitName: string | null
  decimals: number | null
  total: string | null
  url: string | null
  creator: string | null
  price: string | null
  change24hBps: number | null
  liquidityAlgo: Micro | null
  reserveAlgo: Micro | null
  reserveAsset: string | null
  volume24hAlgo: string
  /** Price x the supply in circulation (total minus the reserve address's tokens), in ALGO; null while unknown, absent on an older API. */
  marketCapAlgo?: string | null
  /** Why there is no market cap (API from 23 Dec): under 50 ALGO in the pool, or a cap over 10,000 times the pool's ALGO. */
  marketCapHidden?: 'thin_pool' | 'beyond_pool' | null
  trades24h: number
  traders24h: number
  /** The first trade the Terminal saw; null: none yet, or a pool older than its first read of every pool. */
  firstTradeAt: number | null
  /** Null: no trade since the Terminal started reading the chain (5 Dec 2026). */
  lastTradeAt: number | null
  /** When the pool's reserves were last read, with a trade or on their own (API from 23 Dec). */
  reservesReadAt?: number
  /** Facts from the asset's parameters, not verdicts: who can still take, freeze or reconfigure it. */
  flags: { clawback: boolean; freeze: boolean; manager: boolean; known: boolean }
  /** Launched on Qwoop: its own page is /t/<asset>. */
  qwoop: { launchId: string; factoryAppId: string } | null
  /** The API's copy of its logo (a path on the API), or null when none was found. */
  logo?: string | null
  /** In Tinyman's asset list: verified by Tinyman / Pera. */
  verified?: boolean
  /** The reserve watch: the value behind each pool share fell (unix seconds, basis points); buys paused. */
  poolAlert?: { at: number; dropBps: number } | null
  /** The creator's links, on the single-token read only (API from 6 Dec). */
  links?: TokenLinks | null
  /** The venue the Terminal trades it on (API from 7 Dec): its Tinyman v2 pool, or a Pact V2 pool when it has none. */
  amm?: 'tinyman' | 'pact'
  /** That Pact pool's app id. */
  pactPool?: string | null
}

/** The biggest holders of a Terminal token (GET /v1/market/tokens/:id/holders). */
export interface MarketHolders {
  decimals: number | null
  /** The list saw every holder (a token with at most a hundred). */
  complete: boolean
  /** The ten biggest wallets (their Locker and unclaimed tokens counted; never the pool, the reserve, burns or Qwoop contracts), in basis points of the supply outside the reserve. */
  top10Bps: number
  /** The locks could not be read as of the chain list's round: what the Locker and the launch contract hold is added to top10Bps for now. */
  stale?: boolean
  /** the shares are of the supply outside the reserve (the reserve holds some of it) */
  outsideReserve: boolean
  /** bps: share of the supply outside the reserve (null on the reserve's own row) */
  /** `locked`: the part of `amount` in the Qwoop Locker; `inApp`: the part its launch's factory keeps unclaimed (both still the owner's). */
  holders: { address: string; amount: string; locked?: string; inApp?: string; bps: number | null; label: 'pool' | 'creator' | 'reserve' | 'burn' | 'contract' | 'locker' | 'orders' | null }[]
}

export interface MarketTrade {
  txid: string
  round: string
  time: number
  trader: string
  side: 'buy' | 'sell'
  algo: Micro
  tokens: string
  price: string
  via: 'qwoop' | 'extern'
}

/** One change of who controls an asset (GET /v1/assets/<id>/control). */
export interface ControlChange {
  field: 'manager' | 'reserve' | 'freeze' | 'clawback' | 'destroyed'
  from: string | null
  /** null: dropped for good (or the asset destroyed). */
  to: string | null
  final: boolean
  round: number
  time: string
  txid: string
  sender: string
}
export interface AssetControl {
  assetId: string
  now: { creator: string | null; manager: string | null; reserve: string | null; freeze: string | null; clawback: string | null; defaultFrozen: boolean; destroyed: boolean }
  complete: boolean
  changes: ControlChange[]
  /** What was done with the freeze and the clawback; null: it never had either (absent: an API from before 22 Dec). */
  used?: AssetUsed | null
}
/** A change in the feed over every asset the Terminal lists (GET /v1/control/changes), latest first. */
export interface FeedChange extends ControlChange {
  assetId: string
  name: string
  unitName: string
}
export interface AssetUsed {
  complete: boolean
  readAt: string | null
  freezes: number
  unfreezes: number
  clawbacks: number
  /** Of those, made by a program inside a call. */
  byContract: { freezes: number; unfreezes: number; clawbacks: number }
  /** Base units. */
  clawedBack: string
  walletsFrozen: number
  walletsFrozenNow: number
  first: string | null
  last: string | null
  latest?: { kind: 'freeze' | 'unfreeze' | 'clawback'; wallet: string; to: string | null; amount: string | null; byContract: boolean; round: number; time: string; txid: string; sender: string }[]
}

export interface MarketCandle {
  t: number
  o: string
  h: string
  l: string
  c: string
  v: Micro
  buys: number
  sells: number
}

/** A launch with a given ticker (GET /v1/tickers/:ticker, from 7 Dec): tickers are not unique. */
export interface TickerLaunch {
  factoryAppId: string
  launchId: string
  assetId: string
  name: string
  ticker: string
  creator: string
  status: LaunchSummary['status']
  progressBps: number
  launchedAt: number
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
    falcon_rebuild: 'This is a Falcon account. Build it again.',
    launch_raced: 'Another token launched at the same moment. Nothing was sent; build it again.',
    chain_moved: 'The chain changed while you were signing. Nothing was sent; build it again.',
    not_falcon: 'This quote was built for a Falcon account. Build it again.',
    min_out_too_low: 'The minimum you would get back is more than 50% under the expected amount. Raise it, or leave it out.',
    fund_wallet_first: 'Fund this wallet with at least 1 ALGO first.',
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

/**
 * Live data in the browser skips the HTTP cache: the API marks it public for 2-5 s (for a CDN), and a
 * reload right after a WebSocket event or a poll would otherwise get the browser's copy from a block or
 * two ago. Server renders pass `revalidate` instead and keep Next's data cache.
 */
const fresh = { cache: 'no-cache' } as const
const cached = (revalidate?: number) => (revalidate !== undefined ? { next: { revalidate } } : fresh)

export const api = {
  status: (signal?: AbortSignal) => call<Status>('/v1/status', signal ? { ...fresh, signal } : fresh),
  /** `socials`: only tokens whose creator set a website or a social. `q`: name, ticker or asset ID. */
  launches: (sort: string, limit = 60, spark?: string, socials = false, q?: string) =>
    call<{ launches: LaunchSummary[]; indexedRound?: string | null }>(
      `/v1/launches?sort=${encodeURIComponent(sort)}&limit=${limit}${spark ? `&spark=${encodeURIComponent(spark)}` : ''}${socials ? '&socials=1' : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`,
      fresh,
    ),
  /** The launch behind an ASA (asset ids are unique across factories). */
  launchOfAsset: (asset: string, revalidate?: number) => call<LaunchRef>(`/v1/assets/${asset}`, cached(revalidate)),
  launch: (r: LaunchRef, revalidate?: number) => call<LaunchDetail>(launchPath(r), cached(revalidate)),
  trades: (r: LaunchRef, limit = 60) => call<{ trades: TradeRow[] }>(launchPath(r, '/trades', `limit=${limit}`), fresh),
  /** The newest trades made on Qwoop, for the home's live tape. */
  recentTrades: (limit = 12) => call<{ trades: RecentTrade[] }>(`/v1/trades/recent?limit=${limit}`, fresh),
  /** `from`: only the candles that start at or after it (unix seconds), to top up a chart already loaded. */
  candles: (r: LaunchRef, span = '1m', limit = 1500, from?: number) => call<{ candles: Candle[] }>(launchPath(r, '/candles', `span=${span}&limit=${limit}${from !== undefined ? `&from=${from}` : ''}`), fresh),
  holders: (r: LaunchRef) => call<{ holders: HolderRow[] }>(launchPath(r, '/holders', 'limit=100'), fresh),
  theses: (r: LaunchRef, minAlgo = '10000000') => call<{ theses: Thesis[] }>(launchPath(r, '/theses', `minAlgo=${minAlgo}&limit=20`), fresh),
  positions: (address: string) => call<Positions>(`/v1/accounts/${address}/positions`, fresh),
  platform: (signal?: AbortSignal) => call<PlatformInfo>('/v1/platform', signal ? { ...fresh, signal } : fresh),
  profile: (address: string) => call<AccountSummary>(`/v1/accounts/${address}/summary`),
  /** Who follows the wallet, or whom it follows, latest first; `next` pages on. */
  follows: (address: string, kind: FollowKind, before?: string) =>
    call<{ kind: FollowKind; accounts: { address: string; at: number }[]; next: string | null }>(`/v1/accounts/${address}/follows?kind=${kind}&limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`, fresh),
  buyOfTx: (txid: string, revalidate?: number) => call<BuyOfTx>(`/v1/trades/${encodeURIComponent(txid)}`, cached(revalidate)),
  accountTrades: (address: string, before?: string, limit = 30) => call<{ trades: AccountTrade[]; next: string | null }>(`/v1/accounts/${address}/trades?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`, fresh),
  creator: (address: string) => call<CreatorView>(`/v1/creators/${address}`),
  rewards: (address: string) => call<RewardsView>(`/v1/rewards/${address}`),
  referrals: (address: string) => call<ReferralView>(`/v1/referrals/${address}`),
  /** The signed-in wallet's link code, made on its first call (the session cookie). */
  myReferralCode: () => call<{ address: string; code: string }>('/v1/referrals/code', { method: 'POST', credentials: 'include' }),
  referralCode: (code: string) => call<{ code: string; address: string }>(`/v1/referrals/code/${encodeURIComponent(code)}`),
  poolQuote: (r: LaunchRef, side: 'buy' | 'sell', amount: string, signal?: AbortSignal) =>
    call<{ amountOut?: Micro; tokensOut?: Micro; algoOut?: Micro }>(
      `/v1/quote?${[`launchId=${encodeURIComponent(r.launchId)}`, factoryParam(r), `side=${side}`, `amount=${amount}`].filter(Boolean).join('&')}`,
      signal ? { ...fresh, signal } : fresh,
    ),
  marketTokens: (q: string, revalidate?: number) => call<{ tokens: MarketToken[]; algoUsd?: number | null; alarm?: boolean }>(`/v1/market/tokens${q ? `?${q}` : ''}`, cached(revalidate)),
  marketToken: (asset: string, revalidate?: number) => call<{ token: MarketToken; algoUsd?: number | null; alarm?: boolean }>(`/v1/market/tokens/${encodeURIComponent(asset)}`, cached(revalidate)),
  marketTrades: (asset: string, limit = 50) => call<{ trades: MarketTrade[] }>(`/v1/market/tokens/${encodeURIComponent(asset)}/trades?limit=${limit}`, fresh),
  marketHolders: (asset: string) => call<MarketHolders>(`/v1/market/tokens/${encodeURIComponent(asset)}/holders`, fresh),
  marketCandles: (asset: string, span: string, limit = 500) => call<{ candles: MarketCandle[] }>(`/v1/market/tokens/${encodeURIComponent(asset)}/candles?span=${encodeURIComponent(span)}&limit=${limit}`, fresh),
  /** Who controls the asset: its four addresses now and every change since it was made. */
  assetControl: (asset: string, signal?: AbortSignal) => call<AssetControl>(`/v1/assets/${encodeURIComponent(asset)}/control`, signal ? { ...fresh, signal } : fresh),
  /** The latest changes of who controls a listed asset, over all of them. */
  controlChanges: (limit = 100, signal?: AbortSignal) => call<{ changes: FeedChange[] }>(`/v1/control/changes?limit=${limit}`, signal ? { ...fresh, signal } : fresh),
  /** Every launch with this ticker, oldest first. */
  ticker: (ticker: string, signal?: AbortSignal) => call<{ ticker: string; launches: TickerLaunch[] }>(`/v1/tickers/${encodeURIComponent(ticker)}`, signal ? { ...fresh, signal } : fresh),
  build: (method: string, body: Record<string, unknown>) => call<TxQuote>(`/v1/tx/${method}`, { method: 'POST', body: JSON.stringify(body), credentials: 'include' }),
  submit: (quoteId: string, signed: string[]) => call<TxResult>('/v1/tx/submit', { method: 'POST', body: JSON.stringify({ quoteId, signed }), credentials: 'include' }),
  /** Funding from other chains through SideShift (apps/api/src/routes/fund.ts). */
  fundOptions: () => call<FundOptions>('/v1/fund/options', fresh),
  fundPair: (from: string, to: FundTo, signal?: AbortSignal) => call<FundPair>(`/v1/fund/pair?from=${encodeURIComponent(from)}&to=${to}`, signal ? { ...fresh, signal } : fresh),
  fundShift: (body: { from: string; to: FundTo; settleAddress: string; refundAddress: string }) => call<FundShift>('/v1/fund/shifts', { method: 'POST', body: JSON.stringify(body) }),
  fundShiftStatus: (id: string) => call<FundShift>(`/v1/fund/shifts/${encodeURIComponent(id)}`, fresh),
}

export type FundTo = 'algo' | 'usdc'
export interface FundOptions {
  enabled: boolean
  permitted: boolean
  deposits: { key: string; coin: string; network: string; label: string }[]
}
export interface FundPair {
  min: string
  max: string
  rate: string
}
export interface FundShift {
  id: string
  status: string
  depositCoin: string
  depositNetwork: string
  depositAddress: string | null
  depositMemo: string | null
  depositMin: string | null
  depositMax: string | null
  depositAmount: string | null
  settleCoin: string
  settleAddress: string
  settleAmount: string | null
  settleHash: string | null
  refundAddress: string | null
  expiresAt: string
  averageShiftSeconds: string | null
}

/** The WebSocket URL of the API. */
export const WS_URL = API.replace(/^http/, 'ws') + '/v1/ws'

export const micro = (v: Micro | null | undefined): number => (v == null ? 0 : Number(v) / 1e6)

/** The indexer's round sent with a list or a launch; an API from before 7 Dec does not send it, so /v1/status. */
export async function roundOf(r: { indexedRound?: string | null }): Promise<bigint | null> {
  const v = r.indexedRound !== undefined ? r.indexedRound : (await api.status()).indexedRound
  return v !== null ? BigInt(v) : null
}
