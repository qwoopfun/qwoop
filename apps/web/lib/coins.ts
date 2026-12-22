/**
 * The coins table (/coins): tabs, intervals and per-interval numbers, from the demo's events or the
 * API's launch summaries. Pure: no React, so the tests and the static build share it.
 */

import * as C from '@qwoop/curve'
import { curvePrint, launchPrice, marketCapAlgo } from '@qwoop/market'
import { type LaunchSummary, type TokenLinks, micro } from './api'
import { DEMO_NOW, type DemoToken } from './demo'
import type { LaunchRef } from './launch'
import { summaryView } from './live'
import { notOfficial } from './reserved'
import { type TokenView, tokenView } from './view'

export const INTERVALS = ['5m', '1h', '6h', '24h'] as const
export type Interval = (typeof INTERVALS)[number]
export const INTERVAL_SECONDS: Record<Interval, number> = { '5m': 300, '1h': 3_600, '6h': 21_600, '24h': 86_400 }
export const DEFAULT_INTERVAL: Interval = '24h'

export const TABS = {
  trending: 'Trending',
  top: 'Top',
  new: 'New',
  window: 'Window',
  graduating: 'Graduating',
  graduated: 'Graduated',
  lasttrade: 'Last trade',
} as const
export type Tab = keyof typeof TABS
export type CoinsLayout = 'table' | 'grid'

/** Which API list feeds each tab (the API sorts each one, so its first 100 are the right 100). */
export const TAB_SOURCE: Record<Tab, string> = { trending: 'trending', top: 'mcap', new: 'new', window: 'window', graduating: 'graduating', graduated: 'graduated', lasttrade: 'last_trade' }

/** The table's sortable columns (?by=), on top of the tab's own order. */
export const COLUMNS = { mc: 'Market cap', chg: 'Change', ath: 'ATH', age: 'Age', vol: 'Volume', trd: 'Traders', txn: 'Txns' } as const
export type Column = keyof typeof COLUMNS
export type SortDir = 'asc' | 'desc'
/** The first click on a column: biggest first, except Age, where the youngest comes first. */
export const FIRST_DIR: Record<Column, SortDir> = { mc: 'desc', chg: 'desc', ath: 'desc', age: 'asc', vol: 'desc', trd: 'desc', txn: 'desc' }

export interface CoinsQuery {
  readonly tab: Tab
  readonly iv: Interval
  readonly view: CoinsLayout
  /** A column sort inside the tab; null keeps the tab's order. */
  readonly by?: Column | null
  readonly dir?: SortDir
  /** A search by name, ticker or asset ID ('' or missing: none). */
  readonly q?: string
}

/** The page's state lives in the URL: ?sort=, ?iv=, ?view=, ?by=, ?dir=, ?q= (defaults left out). */
export function parseCoinsQuery(get: (k: string) => string | null): CoinsQuery {
  const sort = get('sort')
  const iv = get('iv')
  const by = get('by')
  const col = by !== null && Object.hasOwn(COLUMNS, by) ? (by as Column) : null
  const dir = get('dir')
  const q = (get('q') ?? '').trim().slice(0, 64)
  return {
    ...(q !== '' ? { q } : {}),
    tab: sort !== null && Object.hasOwn(TABS, sort) ? (sort as Tab) : 'trending',
    iv: iv !== null && (INTERVALS as readonly string[]).includes(iv) ? (iv as Interval) : DEFAULT_INTERVAL,
    view: get('view') === 'grid' ? 'grid' : 'table',
    by: col,
    dir: col === null ? 'desc' : dir === 'asc' || dir === 'desc' ? dir : FIRST_DIR[col],
  }
}

export function coinsHref(q: CoinsQuery): string {
  const p = new URLSearchParams()
  if (q.tab !== 'trending') p.set('sort', q.tab)
  if (q.iv !== DEFAULT_INTERVAL) p.set('iv', q.iv)
  if (q.view !== 'table') p.set('view', q.view)
  if (q.by) {
    p.set('by', q.by)
    if (q.dir && q.dir !== FIRST_DIR[q.by]) p.set('dir', q.dir)
  }
  if (q.q) p.set('q', q.q)
  const s = p.toString()
  return s ? `/coins?${s}` : '/coins'
}

/** Where a click on a column header goes: the same column flips, another one starts at its first direction. */
export function columnHref(q: CoinsQuery, col: Column): string {
  const dir: SortDir = q.by === col ? (q.dir === 'asc' ? 'desc' : 'asc') : FIRST_DIR[col]
  return coinsHref({ ...q, by: col, dir })
}

/** One interval: volume in ALGO, change in percent. */
export interface IntervalStats {
  readonly changePct: number
  readonly volume: number
  readonly traders: number
  readonly txns: number
}

export interface CoinRow {
  readonly t: TokenView
  /** The launch on chain, factory and launch id (null in the demo, where nothing is on chain). */
  readonly launch: LaunchRef | null
  /** 'completed': the curve is full and waits a few blocks for its graduation; no trading meanwhile. */
  readonly status: LaunchSummary['status']
  /** Per interval; null when the API is older than the coins table and does not send them. */
  readonly stats: Readonly<Record<Interval, IntervalStats>> | null
  /** Highest market cap ever traded (ALGO); null before the first trade. */
  readonly ath: number | null
  /** Prices over the interval asked for, old to new; the first point is the price when it started. */
  readonly spark: readonly number[]
  readonly lastTradeAt: number | null
  /** The creator's website and socials (live rows, API from 7 Dec). */
  readonly links?: TokenLinks | null
}

// ---------------------------------------------------------------- demo

/** Every interval's numbers and sparkline for one demo launch, measured at DEMO_NOW. */
export function demoCoinRow(d: DemoToken, iv: Interval): CoinRow {
  // the table needs none of the token page's lists: they stay out of the page's HTML
  const t: TokenView = { ...tokenView(d), prints: [], recentTrades: [], topHolders: [] }
  const prints: { time: number; price: number; algo: number; trader: string | null }[] = []
  for (const { time, event: e } of d.events) {
    // the creator's first buy, at launch before the Window, is a buy on the curve like any other
    if (e.name === 'CreatorBought') prints.push({ time, price: curvePrint(e, time).price, algo: micro(e.algo.toString()), trader: e.creator })
    if (e.name === 'WindowSettled') prints.push({ time, price: curvePrint(e, time).price, algo: micro(e.algoSpent.toString()), trader: null })
    if (e.name === 'Traded') prints.push({ time, price: curvePrint(e, time).price, algo: micro(e.algo.toString()), trader: e.trader })
  }
  const now = t.price
  const stats = {} as Record<Interval, IntervalStats>
  for (const k of INTERVALS) {
    const from = DEMO_NOW - INTERVAL_SECONDS[k]
    const inside = prints.filter((p) => p.time >= from)
    const before = [...prints].reverse().find((p) => p.time < from)?.price ?? launchPrice()
    stats[k] = {
      changePct: before > 0 ? (now / before - 1) * 100 : 0,
      volume: inside.reduce((s, p) => s + p.algo, 0),
      traders: new Set(inside.map((p) => p.trader).filter((x) => x !== null)).size,
      txns: inside.length,
    }
  }
  const from = DEMO_NOW - INTERVAL_SECONDS[iv]
  const start = [...prints].reverse().find((p) => p.time < from)?.price ?? launchPrice()
  const spark = t.stage === 'window' ? [] : [start, ...thin(prints.filter((p) => p.time >= from).map((p) => p.price), 48), now]
  const high = prints.reduce((m, p) => Math.max(m, p.price), 0)
  return {
    t,
    launch: null,
    status: t.stage === 'window' ? 'window' : t.stage === 'graduated' ? 'graduated' : 'curve',
    stats,
    // no ATH while the Window is open: the only print then is the creator's first buy
    ath: t.stage !== 'window' && prints.length > 0 ? Math.max(marketCapAlgo(high), t.marketCap) : null,
    spark,
    lastTradeAt: prints.length > 0 ? prints[prints.length - 1]!.time : null,
  }
}

/** At most n points, evenly picked (the last one kept), so a busy hour still draws as one line. */
function thin(xs: readonly number[], n: number): number[] {
  if (xs.length <= n) return [...xs]
  const step = xs.length / n
  return Array.from({ length: n }, (_, i) => xs[Math.min(xs.length - 1, Math.round((i + 1) * step) - 1)]!)
}

// ---------------------------------------------------------------- live

/** One API launch summary as a row; the sparkline is the interval the list was asked for. */
export function liveCoinRow(l: LaunchSummary, round: bigint | null): CoinRow {
  const t = summaryView(l, round)
  const iv = l.sparkInterval ?? '24h'
  const stats = l.stats
    ? (Object.fromEntries(INTERVALS.map((k) => [k, { changePct: l.stats![k].changeBps / 100, volume: micro(l.stats![k].volume), traders: l.stats![k].traders, txns: l.stats![k].txns }])) as Record<Interval, IntervalStats>)
    : null
  const now = t.price
  // the price when the interval started, from its change (the API sends closes inside it)
  const change = stats ? stats[iv].changePct : iv === '24h' ? t.change24h : 0
  const start = now / (1 + change / 100)
  return {
    t,
    launch: { factoryAppId: l.factoryAppId, launchId: l.launchId },
    status: l.status,
    stats,
    ath: l.athMarketCap != null ? Number(l.athMarketCap) : null,
    spark: t.stage === 'window' ? [] : [start, ...l.spark.map(Number), now],
    lastTradeAt: l.lastTradeAt,
    links: l.links ?? null,
  }
}

// ---------------------------------------------------------------- the tabs

/** Rows of a tab, in its order (the API already sorted; the demo and the interval sort here). */
export function tabRows(rows: readonly CoinRow[], tab: Tab, iv: Interval): CoinRow[] {
  const vol = (r: CoinRow) => r.stats?.[iv].volume ?? (iv === '24h' ? r.t.volume24h : 0)
  const txns = (r: CoinRow) => r.stats?.[iv].txns ?? 0
  switch (tab) {
    case 'trending':
      return [...rows].sort((a, b) => vol(b) - vol(a) || txns(b) - txns(a) || b.t.launchTime - a.t.launchTime)
    case 'top':
      return [...rows].sort((a, b) => b.t.marketCap - a.t.marketCap)
    case 'new':
      return [...rows].sort((a, b) => b.t.launchTime - a.t.launchTime)
    case 'window':
      return rows.filter((r) => r.status === 'window').sort((a, b) => a.t.windowSecondsLeft - b.t.windowSecondsLeft)
    case 'graduating':
      return rows.filter((r) => r.status === 'curve' || r.status === 'completed').sort((a, b) => b.t.progress - a.t.progress)
    case 'graduated':
      return rows.filter((r) => r.status === 'graduated')
    case 'lasttrade':
      return rows.filter((r) => r.lastTradeAt !== null).sort((a, b) => (b.lastTradeAt ?? 0) - (a.lastTradeAt ?? 0))
  }
}

/** The number a column shows for a row over the interval (null: it shows a reason instead of a number). */
export function columnValue(r: CoinRow, col: Column, iv: Interval): number | null {
  const inWindow = r.status === 'window'
  const s = r.stats?.[iv] ?? null
  switch (col) {
    case 'mc':
      return r.t.marketCap
    case 'chg':
      return inWindow || !s ? null : s.changePct
    case 'ath':
      return r.ath
    case 'age':
      // a later launch is younger: sorting on minus the launch time sorts on the age
      return -r.t.launchTime
    case 'vol':
      return inWindow ? r.t.windowAlgo : s ? s.volume : null
    case 'trd':
      return inWindow ? r.t.windowDepositors : s ? s.traders : null
    case 'txn':
      return inWindow || !s ? null : s.txns
  }
}

/** A tab's rows sorted on one column; rows without a number go last either way, ties keep the tab's order. */
export function sortByColumn(rows: readonly CoinRow[], col: Column | null | undefined, dir: SortDir | undefined, iv: Interval): CoinRow[] {
  if (!col) return [...rows]
  const sign = (dir ?? FIRST_DIR[col]) === 'asc' ? 1 : -1
  return rows
    .map((r, i) => ({ r, i, v: columnValue(r, col, iv) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1
      return (a.v - b.v) * sign || a.i - b.i
    })
    .map((x) => x.r)
}

// ---------------------------------------------------------------- quick buy

export const QUICKBUY_KEY = 'qwoop.quickbuy.v1'
export const QUICKBUY_DEFAULT = '10'
/** The largest quick buy the field accepts, in ALGO: a typo should not become a whale buy. */
export const QUICKBUY_MAX = 100_000

/** A typed ALGO amount as microAlgo, or null when it is not a positive amount with up to 6 decimals. */
export function parseAlgo(s: string): bigint | null {
  const v = s.trim()
  if (!/^\d{0,9}(\.\d{0,6})?$/.test(v) || v === '' || v === '.') return null
  const [w = '0', f = ''] = v.split('.')
  const m = BigInt(w || '0') * 1_000_000n + BigInt((f + '000000').slice(0, 6))
  if (m <= 0n || m > BigInt(QUICKBUY_MAX) * 1_000_000n) return null
  return m
}

/** Why a quick buy cannot go out for this row (null: it can). */
export function quickBuyBlocked(r: CoinRow, amount: bigint | null): string | null {
  if (amount === null) return 'Set a quick buy amount first'
  if (r.status === 'completed') return 'Graduating to Tinyman: trading resumes in a few blocks'
  if (r.status === 'window') {
    if (r.t.windowSecondsLeft <= 0) return 'The Window is closing'
    if (amount < C.MIN_WINDOW_DEPOSIT) return `The Window takes at least ${Number(C.MIN_WINDOW_DEPOSIT) / 1e6} ALGO`
    const cap = C.windowWalletCap(C.DEFAULT_PARAMS, C.DEFAULT_FEES)
    if (amount > cap) return `Above the Window cap of ${Number(cap) / 1e6} ALGO per wallet`
  }
  return null
}

// ---------------------------------------------------------------- next to bond

/** Below this, no coin is shown as "next to bond": a coin at 2% is not close to anything. */
export const NEXT_TO_BOND_MIN_PCT = 10

/**
 * The home's "Next to bond" (7 Dec): the coin on its curve with the most progress, at least minPct,
 * never one whose name or ticker copies a well-known token. Attention spread over many coins at once
 * fills none of them; one coin in front gives the next buyer one place to go. Null when none qualifies.
 */
export function nextToBond(rows: readonly CoinRow[], minPct = NEXT_TO_BOND_MIN_PCT): CoinRow | null {
  let best: CoinRow | null = null
  for (const r of rows) {
    if (r.status !== 'curve' || r.t.progress < minPct) continue
    if (notOfficial(r.t.ticker, r.t.name, r.t.asset, undefined, { creator: r.t.creator, factoryAppId: r.t.factoryAppId }) !== null) continue
    if (best === null || BigInt(r.t.curve.realAlgo) > BigInt(best.t.curve.realAlgo)) best = r
  }
  return best
}

/** The ALGO still to come in before the curve completes, in whole ALGO, rounded up. */
export function algoToBond(r: CoinRow, p: C.CurveParams = C.DEFAULT_PARAMS): number {
  const left = p.targetAlgo - BigInt(r.t.curve.realAlgo)
  return left <= 0n ? 0 : Number((left + 999_999n) / 1_000_000n)
}

/**
 * The coins somebody traded in the interval (or whose Window is open), and the quiet rest, each in the
 * order given. A row without interval numbers counts as active: nothing is known against it.
 */
export function splitQuiet(rows: readonly CoinRow[], iv: Interval): { active: CoinRow[]; quiet: CoinRow[] } {
  const active: CoinRow[] = []
  const quiet: CoinRow[] = []
  for (const r of rows) (r.status !== 'window' && r.stats !== null && r.stats[iv].txns === 0 ? quiet : active).push(r)
  return { active, quiet }
}
