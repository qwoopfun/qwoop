/**
 * Calls, follows, likes, the leaderboard and the wallet session: the API's social endpoints
 * (apps/api/src/routes/calls.ts, leaderboard.ts, auth.ts). Every write rides on the session cookie,
 * so every call here sends credentials.
 */
import { API, ApiError, type Micro, humanError } from './api'
import { type LaunchRef, factoryParam } from './launch'

export type CallTab = 'all' | 'following' | 'top'
export type Period = '24h' | '1w' | '1m' | 'all'
export type LeaderKind = 'traders' | 'creators'

/** The writer's position on the coin, from indexed trades. Amounts in microAlgo / base units. */
export interface CallPosition {
  tokens: Micro
  value: Micro
  costBasis: Micro
  spent: Micro
  received: Micro
  profit: Micro | null
  profitBps: number | null
  /** Valued at the last indexed price: shown as "est.". */
  estimate: boolean
  reason: 'window_open' | 'no_indexed_buys' | 'no_position' | null
  note: string | null
  pendingDeposit: Micro
}

export interface CallItem {
  id: string
  author: string
  body: string
  time: number
  likes: number
  liked: boolean | null
  following: boolean | null
  mine: boolean
  launch: { factoryAppId: string; launchId: string; assetId: string; ticker: string; name: string; url: string; imageCid: string | null; status: string }
  price: string
  /** ALGO, decimal string. */
  marketCap: string
  /** The market cap at the last trade before the call; null when nobody had traded yet. */
  calledMarketCap?: string | null
  position: CallPosition | null
}

export interface LeaderRow {
  rank: number
  address: string
  profit: Micro
  volume: Micro
  trades: number
  top: { factoryAppId: string; launchId: string; assetId: string; ticker: string; name: string; imageCid?: string | null }[]
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { credentials: 'include', ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? socialError(body.error ?? 'error'))
  return body as T
}

function socialError(code: string): string {
  const words: Record<string, string> = {
    sign_in_required: 'Sign in with your wallet first.',
    not_holding: 'Buy first, then post a call.',
    call_not_found: 'This call is gone.',
    nonce_invalid: 'The sign-in expired. Try again.',
    signature_invalid: 'The wallet signed with another account. Try again.',
    sign_in_txn_mismatch: 'The wallet changed the sign-in. Nothing was signed in.',
    signed_txn_invalid: "The wallet sent back a sign-in the site can't read. Try again, or open qwoop.fun in Pera's own browser.",
    invalid_request: "The wallet's answer did not reach the site whole. Try again, or open qwoop.fun in Pera's own browser.",
    watchlist_full: 'Your watchlist is full (200 tokens). Remove some on the Market first.',
    account_type_unsupported: 'Sign in with a standard or a Falcon account; multisig sign-in comes later. Trading works with every account.',
  }
  if (words[code] !== undefined) return words[code]
  // the code goes with the generic message only, so a screenshot tells us what happened
  const h = humanError(code)
  return h === humanError('') ? `${h} (${code})` : h
}

/** What a watchlist import did: saved now, saved before, left out (the list was full), not on the Terminal. */
export interface MarketWatchAdd {
  added: string[]
  already: string[]
  full: string[]
  unknown: string[]
  total: number
  max: number
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })

export const social = {
  /** One coin's calls when `launch` is given: `?launchId=&factory=` (launch ids repeat across factories). */
  calls: (o: { tab: CallTab; launch?: LaunchRef; author?: string; cursor?: string; limit?: number }) => {
    const q = new URLSearchParams({ tab: o.tab, limit: String(o.limit ?? 20) })
    if (o.launch) {
      q.set('launchId', o.launch.launchId)
      if (o.launch.factoryAppId) q.set('factory', o.launch.factoryAppId)
    }
    // one writer's calls (a profile page)
    if (o.author) q.set('author', o.author)
    if (o.cursor) q.set('cursor', o.cursor)
    return call<{ calls: CallItem[]; next: string | null }>(`/v1/calls?${q}`)
  },
  post: (launch: LaunchRef, body: string) => call<{ call: CallItem | null }>('/v1/me/calls', post({ launchId: launch.launchId, factoryAppId: launch.factoryAppId, body })),
  remove: (id: string) => call<{ ok: true }>(`/v1/me/calls/${id}`, { method: 'DELETE' }),
  like: (id: string, on: boolean) => call<{ liked: boolean; likes: number }>(`/v1/me/calls/${id}/like`, { method: on ? 'POST' : 'DELETE' }),
  follow: (address: string, on: boolean) => call<{ following: boolean }>(`/v1/me/follows/${address}`, { method: on ? 'POST' : 'DELETE' }),
  /** The wallets the signed-in wallet follows (at most 1,000). */
  following: () => call<{ following: string[] }>('/v1/me/follows'),
  /** A report on a post (its id), a thesis (its txid) or a launch (its asset id: launch ids repeat across factories). */
  report: (target: 'post' | 'thesis' | 'launch', targetId: string, reason: string) => call<{ id: string }>('/v1/me/reports', post({ target, targetId, reason })),
  /** Add a launch to the signed-in wallet's watchlist, or take it off. */
  watch: (launch: LaunchRef, on: boolean) => {
    const q = factoryParam(launch)
    return call<{ ok: true }>(`/v1/me/watchlist/${encodeURIComponent(launch.launchId)}${q ? `?${q}` : ''}`, { method: on ? 'PUT' : 'DELETE' })
  },
  /** The Terminal tokens (any Algorand asset) the signed-in wallet saved, newest first. */
  marketWatchlist: () => call<{ assetIds: string[]; max: number }>('/v1/me/market-watchlist'),
  /** Save up to 100 asset IDs at once; IDs with no pool and no Qwoop launch come back in `unknown`. */
  marketWatchAdd: (assetIds: readonly string[]) => call<MarketWatchAdd>('/v1/me/market-watchlist', { method: 'PUT', body: JSON.stringify({ assetIds }) }),
  marketUnwatch: (assetId: string) => call<{ ok: true }>(`/v1/me/market-watchlist/${encodeURIComponent(assetId)}`, { method: 'DELETE' }),
  leaderboard: (kind: LeaderKind, period: Period, limit = 50) => call<{ rows: LeaderRow[]; basis: string }>(`/v1/leaderboard?kind=${kind}&period=${period}&limit=${limit}`),
  session: () => call<{ address: string | null }>('/v1/auth/session'),
  nonce: (address: string) => call<{ nonce: string; txn: string }>('/v1/auth/nonce', post({ address })),
  verify: (nonce: string, signedTxn: string) => call<{ address: string }>('/v1/auth/verify', post({ nonce, signedTxn })),
  logout: () => call<{ ok: true }>('/v1/auth/logout', post({})),
}

export const CALL_MAX = 280
