import { API, NETWORK } from './api'
import { fmtAlgo, fmtPct } from './format'

/**
 * The numbers page (/stats): the API's answer (GET /v1/stats, /v1/stats/bucket), the filters in
 * the URL, and the words and figures the page shows. Every number comes from the API; nothing
 * here estimates. Amounts arrive as decimal strings of microAlgo.
 */

export type PeriodKind = 'week' | 'month' | 'quarter' | 'year' | 'ytd' | 'all' | 'custom'
export type CompareKind = 'previous' | 'yoy' | 'none'
export type Unit = 'day' | 'week' | 'month'
type Micro = string

export const PERIOD_LABEL: Record<Exclude<PeriodKind, 'custom'>, string> = { week: 'Week', month: 'Month', quarter: 'Quarter', year: 'Year', ytd: 'YTD', all: 'All' }
export const PERIODS = Object.keys(PERIOD_LABEL) as Exclude<PeriodKind, 'custom'>[]
export const COMPARE_LABEL: Record<CompareKind, string> = { previous: 'Previous period', yoy: 'Same period last year', none: 'None' }
const COMPARES = Object.keys(COMPARE_LABEL) as CompareKind[]

export interface Totals {
  launches: number
  graduations: number
  graduatedOfLaunchedBps: number | null
  /** The bond rate (absent from an API before 7 Dec): of the period's launches, how many filled their curve. */
  bonded?: number
  bondedOfLaunchedBps?: number | null
  /** Their highest curve progress ever, averaged (basis points). */
  peakProgressAvgBps?: number | null
  /** How many of them reached half of their curve. */
  reachedHalf?: number
  trades: number
  traders: number
  /** Wallets that signed with a native Falcon-1024 account (absent from an older API). */
  falconTraders?: number
  volume: Micro
  volumeWindow: Micro
  volumeCurve: Micro
  volumePool: Micro
  feesToCreators: Micro
  feesToPlatform: Micro
  sweptToBuyback: Micro
  buybackPokes: number
  buybackSpent: Micro
  /** $QWOOP base units. */
  qwoopBurned: string
  cashbackPaid: Micro
  cashbackClaims: number
  cashbackPosted: Micro
  windowDeposits: Micro
  windowDepositors: number
  /** How the actions made through Qwoop were signed (absent from an API before 18 Dec). */
  postQuantum?: PostQuantum
}

/** One kind of signature's share of the actions made through Qwoop. */
export interface SignedShare {
  actions: number
  volume: Micro
  wallets: number
  /** Of those, the swaps built by the Qwoop Terminal. */
  terminalActions: number
  terminalVolume: Micro
}

/**
 * Curve buys and sells, Window deposits and the Terminal's swaps, split by the signature of each
 * one's own transaction: Falcon-1024 (pqsig), Ed25519, or other (multisig, logicsig, not seen).
 */
export interface PostQuantum {
  falcon: SignedShare
  ed25519: SignedShare
  other: SignedShare
  /** Distinct wallets with at least one signed action. */
  wallets: number
}

export interface Series {
  volume: (Micro | null)[]
  trades: (number | null)[]
  launches: (number | null)[]
  graduations: (number | null)[]
}

export interface Bucket {
  start: string
  end: string
}

export interface ChainFacts {
  at: string
  factories: { appId: string; address: string; algo: Micro; minBalance: Micro; online: boolean; stake: Micro; incentiveEligible: boolean; voteLastValid: string | null }[]
  factoriesTotal: Micro
  buyback: { appId: string; address: string; algo: Micro }
  /** `signed`: its latest indexed swap and its signature (absent from an older API, null with none). */
  treasury: { address: string; algo: Micro; signed?: { signer: string; txid: string; at: string } | null } | null
  /** `algo` is every rewards app together; `apps` (absent on an older API) holds each. */
  rewards: { appId: string; address: string; algo: Micro; apps?: { appId: string; address: string; algo: Micro }[] } | null
  /** QwoopOrders' and QwoopLocker's app accounts (absent from an API before 18 Dec; null when not configured). */
  orders?: { appId: string; address: string; algo: Micro } | null
  locker?: { appId: string; address: string; algo: Micro } | null
}

/** What the wallets that used Qwoop did, all time, the team's and the treasury's wallets left out (the API's NetworkUse). */
export interface NetworkUse {
  since: string | null
  wallets: number
  falconWallets: number
  actions: number
  falconActions: number
  /** The network fees Qwoop's fee sponsor paid for users' groups, from its ledger. */
  sponsored: { groups: number; fees: Micro }
  excludedWallets: number
}

export type HeldKind = 'curves' | 'orders' | 'buyback' | 'cashback' | 'locker'

/** What Qwoop brings to Algorand: all time and live, not affected by the filters (the API's NetworkSection). */
export interface NetworkSection {
  at: string
  online: { stake: Micro; accounts: { appId: string; address: string; stake: Micro; incentiveEligible: boolean; voteLastValid: string | null }[] }
  held: { total: Micro; parts: { kind: HeldKind; appId: string; address: string; algo: Micro }[] }
  use: NetworkUse
  sponsor: string | null
}

export interface StatsResponse {
  period: { kind: PeriodKind; from: string; to: string; until: string; label: string; unit: Unit }
  compare: { kind: CompareKind; from: string; to: string; until: string; label: string } | null
  totals: { current: Totals; compare: Totals | null }
  series: { buckets: Bucket[]; current: Series; compareBuckets: Bucket[]; compare: Series | null }
  generatedAt: string
  chain: ChainFacts | null
  chainUnavailable?: string
  /** Absent from an API before 18 Dec; null while the node or the counts do not answer. */
  network?: NetworkSection | null
  apps: { factories: string[]; buyback: string; rewards: string | null; tinyman: string; orders?: string; locker?: string }
}

export type ListKind = 'launches' | 'graduations' | 'trades'
export interface BucketItem {
  factoryAppId: string
  launchId: string
  assetId: string
  name: string
  ticker: string
  status: string
  time: number
  txid?: string
  side?: 'buy' | 'sell' | 'window'
  phase?: string
  algo?: Micro
  trader?: string | null
}
export interface BucketList {
  total: number
  items: BucketItem[]
}

// ------------------------------------------------------------------ the URL

export interface StatsQuery {
  period: PeriodKind
  compare: CompareKind
  /** A custom range: both days as YYYY-MM-DD, `to` included. */
  from?: string
  to?: string
}

export const DEFAULT_QUERY: StatsQuery = { period: 'month', compare: 'previous' }
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
/** The earliest day the API takes for a custom range. */
export const EARLIEST_DAY = '2026-01-01'

/** The filters from the URL; anything unknown falls back to the default. */
export function parseStatsQuery(get: (k: string) => string | null): StatsQuery {
  const c = get('compare')
  const compare = COMPARES.find((k) => k === c) ?? 'previous'
  const from = get('from')
  const to = get('to')
  if (from !== null && to !== null && DAY_RE.test(from) && DAY_RE.test(to) && from <= to && from >= EARLIEST_DAY) return { period: 'custom', compare, from, to }
  const p = get('period')
  const period = PERIODS.find((k) => k === p) ?? 'month'
  // all time has nothing before it
  return { period, compare: period === 'all' ? 'none' : compare }
}

/** The page's own query string: only what differs from the default. */
export function statsSearch(q: StatsQuery): string {
  const p = new URLSearchParams()
  if (q.period === 'custom' && q.from && q.to) {
    p.set('from', q.from)
    p.set('to', q.to)
  } else if (q.period !== 'month') p.set('period', q.period)
  if (q.compare !== 'previous' && q.period !== 'all') p.set('compare', q.compare)
  return p.toString()
}

export const statsHref = (q: StatsQuery): string => {
  const s = statsSearch(q)
  return s ? `/stats?${s}` : '/stats'
}

/** How many filters differ from the default (the "Filters (n)" button, the Reset link). */
export function changedCount(q: StatsQuery): number {
  return (q.period !== 'month' ? 1 : 0) + (q.compare !== 'previous' && q.period !== 'all' ? 1 : 0)
}

function apiSearch(q: StatsQuery): string {
  const p = new URLSearchParams()
  if (q.period === 'custom' && q.from && q.to) {
    p.set('from', q.from)
    p.set('to', q.to)
  } else p.set('period', q.period)
  p.set('compare', q.compare)
  return p.toString()
}

// ------------------------------------------------------------------ fetching

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(`${API}${path}`, { signal: signal ?? null, headers: { accept: 'application/json' } })
  if (!r.ok) {
    const body = (await r.json().catch(() => null)) as { issues?: { message: string }[] } | null
    throw new Error(body?.issues?.[0]?.message ?? `The API answered ${r.status}.`)
  }
  return (await r.json()) as T
}

export const fetchStats = (q: StatsQuery, signal?: AbortSignal) => getJson<StatsResponse>(`/v1/stats?${apiSearch(q)}`, signal)

export function fetchBucket(range: { from: string; to: string }, list: ListKind, offset: number, signal?: AbortSignal, limit = 10) {
  const p = new URLSearchParams({ from: range.from, to: range.to, list, limit: String(limit), offset: String(offset) })
  return getJson<{ from: string; to: string } & Partial<Record<ListKind, BucketList>>>(`/v1/stats/bucket?${p}`, signal)
}

/** The drill-down covers at most 400 days: a longer range is cut to its last 400. */
export function drillRange(from: string, until: string): { from: string; to: string } {
  const max = 400 * 86_400_000
  const end = new Date(until).getTime()
  return { from: new Date(Math.max(new Date(from).getTime(), end - max)).toISOString(), to: new Date(end).toISOString() }
}

// ------------------------------------------------------------------ numbers in words

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
export const fmtInt = (n: number) => int.format(n)
export const algoOf = (m: Micro) => Number(BigInt(m)) / 1e6
export const fmtMicro = (m: Micro) => `${fmtAlgo(algoOf(m))} ALGO`
/** $QWOOP has 6 decimals, like every token launched on Qwoop. */
export const fmtQwoop = (base: string) => `${fmtAlgo(Number(BigInt(base)) / 1e6)} $QWOOP`

/** A microAlgo string as exact ALGO with up to 6 decimals (for the CSV files). */
export function microText(m: Micro): string {
  const v = BigInt(m)
  const neg = v < 0n
  const a = neg ? -v : v
  const frac = (a % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${a / 1_000_000n}${frac ? `.${frac}` : ''}`
}

/** Change in percent, or null when there is nothing to compare with (the comparison is zero). */
export function pctChange(cur: number, prev: number): number | null {
  if (prev === 0) return null
  return ((cur - prev) / prev) * 100
}

/** The comparison in words: "+18% vs Nov 1 – Nov 4, 2026", "none in October 2026", or null with no comparison. */
export function changeWords(cur: number, prev: number | null, label: string | null): { text: string; tone: 'up' | 'dn' | 'mut' } | null {
  if (prev === null || label === null) return null
  if (prev === 0) return { text: cur === 0 ? `none in ${label} either` : `none in ${label}`, tone: cur === 0 ? 'mut' : 'up' }
  const p = pctChange(cur, prev)!
  if (Math.abs(p) < 0.05) return { text: `level with ${label}`, tone: 'mut' }
  // a fall that rounds to -100% while something is left
  if (cur > 0 && p <= -99.5) return { text: `under 1% of ${label}`, tone: 'dn' }
  return { text: `${fmtPct(p)} vs ${label}`, tone: p > 0 ? 'up' : 'dn' }
}

// ------------------------------------------------------------------ post-quantum

/** Falcon-1024's share of the actions, their ALGO and the wallets, in basis points (null with nothing to share). */
export function falconShare(pq: PostQuantum): { actionsBps: number | null; volumeBps: number | null; walletsBps: number | null } {
  const actions = pq.falcon.actions + pq.ed25519.actions + pq.other.actions
  const volume = BigInt(pq.falcon.volume) + BigInt(pq.ed25519.volume) + BigInt(pq.other.volume)
  const bps = (part: number, whole: number) => (whole > 0 ? Math.round((part * 10_000) / whole) : null)
  return {
    actionsBps: bps(pq.falcon.actions, actions),
    volumeBps: volume > 0n ? Number((BigInt(pq.falcon.volume) * 10_000n + volume / 2n) / volume) : null,
    walletsBps: bps(pq.falcon.wallets, pq.wallets),
  }
}

// ------------------------------------------------------------------ dates

const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DAY = 86_400_000
const fmtDay = (d: Date, year = true) => `${SHORT[d.getUTCMonth()]} ${d.getUTCDate()}${year ? `, ${d.getUTCFullYear()}` : ''}`
/** A day in UTC, "Dec 5, 2026". */
export const fmtDate = (iso: string) => fmtDay(new Date(iso))

/** A bucket's full name: "Dec 3, 2026", "Nov 30 – Dec 6, 2026", "December 2026". */
export function bucketLabel(b: Bucket, unit: Unit): string {
  const s = new Date(b.start)
  const e = new Date(b.end)
  const last = new Date(e.getTime() - DAY)
  if (unit === 'day' || last.getTime() <= s.getTime()) return fmtDay(s)
  const wholeMonth = s.getUTCDate() === 1 && e.getUTCDate() === 1 && (e.getUTCMonth() - s.getUTCMonth() + 12) % 12 === 1
  if (unit === 'month' && wholeMonth) return `${LONG[s.getUTCMonth()]} ${s.getUTCFullYear()}`
  return `${fmtDay(s, s.getUTCFullYear() !== last.getUTCFullYear())} – ${fmtDay(last)}`
}

/** A bucket's tick on the time axis: "Dec 3", "Nov 30", "Dec" (the year at January). */
export function axisLabel(b: Bucket, unit: Unit): string {
  const s = new Date(b.start)
  if (unit === 'month') return s.getUTCMonth() === 0 ? `Jan ${s.getUTCFullYear()}` : SHORT[s.getUTCMonth()]!
  return fmtDay(s, false)
}

/** "Dec 4, 2026, 15:02 UTC" */
export function fmtStamp(iso: string): string {
  const d = new Date(iso)
  return `${fmtDay(d)}, ${d.toISOString().slice(11, 16)} UTC`
}

// ------------------------------------------------------------------ the charts

export type Metric = 'volume' | 'trades' | 'launches' | 'graduations'
export const METRIC_KEYS: Metric[] = ['volume', 'trades', 'launches', 'graduations']

export const METRICS: Record<Metric, { name: string; axis: string; unit: 'ALGO' | 'count'; list: ListKind; none: string; how: string[] }> = {
  volume: {
    name: 'Volume',
    axis: 'Volume (ALGO)',
    unit: 'ALGO',
    list: 'trades',
    none: 'No volume',
    how: [
      'The ALGO of every trade on Qwoop: buys and sells on the bonding curve, swaps in the Tinyman pool after a coin graduates (from any app), and each settled Window counted once, as one buy for the ALGO it spent.',
      'Fees are included in the amount, as the wallet paid it. Refunds of a Window are not volume.',
    ],
  },
  trades: {
    name: 'Trades',
    axis: 'Trades (count)',
    unit: 'count',
    list: 'trades',
    none: 'No trades',
    how: ['One per buy or sell on the curve, one per swap in a pool, and one per settled Window (its depositors share a single buy). Window deposits are not trades; they show under Window deposits.'],
  },
  launches: {
    name: 'Launches',
    axis: 'Launches (count)',
    unit: 'count',
    list: 'launches',
    none: 'No launches',
    how: ['Every coin created through a Qwoop factory, counted at the block of its launch transaction. Every factory version is counted.'],
  },
  graduations: {
    name: 'Graduations',
    axis: 'Graduations (count)',
    unit: 'count',
    list: 'graduations',
    none: 'No graduations',
    how: ['A coin graduates when its curve completes and the liquidity moves to a Tinyman pool, where the LP tokens stay locked. Counted at the block of the graduation.'],
  },
}

/** What every chart's explanation ends with. */
export const HOW_COMMON =
  'Buckets are UTC days, Monday-to-Sunday weeks or calendar months. The comparison covers the same stretch of its own period: on the 4th of a month, it is the 1st to the 4th of the month before, so a period that has just begun is not compared with a whole one. Days still to come have no bar.'

/** One of each, for "1 graduation". */
const ONE: Record<Metric, string> = { volume: 'Volume', trades: 'Trade', launches: 'Launch', graduations: 'Graduation' }

export function totalOf(t: Totals, m: Metric): number {
  return m === 'volume' ? algoOf(t.volume) : t[m]
}

export interface ChartRow {
  /** The time-axis tick and the full name of the current bucket (or the comparison's, past the end). */
  axis: string
  bucket: Bucket | null
  label: string | null
  cur: number | null
  /** The exact value (microAlgo or a count), for the table and the CSV. */
  curRaw: string | null
  cmpBucket: Bucket | null
  cmpLabel: string | null
  cmp: number | null
  cmpRaw: string | null
}

const valueOf = (s: Series, m: Metric, i: number): { v: number | null; raw: string | null } => {
  const x = s[m][i]
  if (x === null || x === undefined) return { v: null, raw: null }
  return m === 'volume' ? { v: algoOf(x as Micro), raw: microText(x as Micro) } : { v: x as number, raw: String(x) }
}

/** The chart's rows, old to new; the comparison lines up with the current period by bucket index. */
export function chartRows(d: StatsResponse, m: Metric): ChartRow[] {
  const { buckets, compareBuckets, current, compare } = d.series
  const n = Math.max(buckets.length, compare ? compareBuckets.length : 0)
  const unit = d.period.unit
  return Array.from({ length: n }, (_, i) => {
    const b = buckets[i] ?? null
    const cb = compare ? (compareBuckets[i] ?? null) : null
    const c = b ? valueOf(current, m, i) : { v: null, raw: null }
    const p = compare && cb ? valueOf(compare, m, i) : { v: null, raw: null }
    return {
      axis: b ? axisLabel(b, unit) : cb ? axisLabel(cb, unit) : '',
      bucket: b,
      label: b ? bucketLabel(b, unit) : null,
      cur: c.v,
      curRaw: c.raw,
      cmpBucket: cb,
      cmpLabel: cb ? bucketLabel(cb, unit) : null,
      cmp: p.v,
      cmpRaw: p.raw,
    }
  })
}

export const fmtMetric = (m: Metric, v: number) => (METRICS[m].unit === 'ALGO' ? `${fmtAlgo(v)} ALGO` : fmtInt(v))

/** The chart's title says what the data says: "Volume up 40% vs November 2026". */
export function chartTitle(d: StatsResponse, m: Metric): string {
  const meta = METRICS[m]
  const cur = totalOf(d.totals.current, m)
  const running = new Date(d.period.until).getTime() < new Date(d.period.to).getTime()
  if (cur === 0) return `${meta.none}${running ? ' yet' : ''} in ${d.period.label}`
  const prevT = d.totals.compare
  if (prevT === null || d.compare === null) {
    const rows = chartRows(d, m).filter((r) => r.cur !== null && r.cur > 0)
    const top = rows.reduce<ChartRow | null>((a, r) => (a === null || (r.cur ?? 0) > (a.cur ?? 0) ? r : a), null)
    const total = m === 'volume' ? `${fmtAlgo(cur)} ALGO of volume` : `${fmtInt(cur)} ${(cur === 1 ? ONE[m] : meta.name).toLowerCase()}`
    return rows.length > 1 && top ? `${total}, most on ${top.label}` : `${total} in ${d.period.label}`
  }
  const prev = totalOf(prevT, m)
  if (prev === 0) return `${meta.name}: ${fmtMetric(m, cur)}, none in ${d.compare.label}`
  const p = pctChange(cur, prev)!
  if (Math.abs(p) < 0.05) return `${meta.name} level with ${d.compare.label}`
  if (p <= -99.5) return `${meta.name} under 1% of ${d.compare.label}`
  return `${meta.name} ${p > 0 ? 'up' : 'down'} ${fmtPct(Math.abs(p)).replace('+', '')} vs ${d.compare.label}`
}

// ------------------------------------------------------------------ files

/** RFC 4180 CSV: quotes where needed, CRLF line ends. */
export function toCsv(rows: readonly (readonly (string | number | null)[])[]): string {
  const cell = (v: string | number | null) => {
    const s = v === null ? '' : String(v)
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n'
}

export function chartCsv(d: StatsResponse, m: Metric): string {
  const unit = METRICS[m].unit === 'ALGO' ? 'algo' : 'count'
  const head = ['bucket_start_utc', 'bucket_end_utc', `${m}_${unit}`]
  if (d.compare) head.push('compare_bucket_start_utc', 'compare_bucket_end_utc', `compare_${m}_${unit}`)
  const rows = chartRows(d, m).map((r) => {
    const out: (string | null)[] = [r.bucket?.start ?? null, r.bucket?.end ?? null, r.curRaw]
    if (d.compare) out.push(r.cmpBucket?.start ?? null, r.cmpBucket?.end ?? null, r.cmpRaw)
    return out
  })
  return toCsv([head, ...rows])
}

export function download(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export const fileStem = (d: StatsResponse, m: Metric) => `qwoop-${m}-${d.period.from.slice(0, 10)}-to-${new Date(new Date(d.period.to).getTime() - DAY).toISOString().slice(0, 10)}`

// ------------------------------------------------------------------ verifiability

/** An app on a public explorer (allo.info on mainnet); null on LocalNet, which has none. */
export function appLink(id: string): string | null {
  if (NETWORK === 'mainnet') return `https://allo.info/application/${id}`
  if (NETWORK === 'testnet') return `https://lora.algokit.io/testnet/application/${id}`
  return null
}

export function accountLink(address: string): string | null {
  if (NETWORK === 'mainnet') return `https://allo.info/account/${address}`
  if (NETWORK === 'testnet') return `https://lora.algokit.io/testnet/account/${address}`
  return null
}

/**
 * The contract that keeps the factory online in consensus: a Valar delegation (18 Dec, 120 days, to
 * round 71,695,874), where the node runner holds only participation keys. Mainnet only; on chain its
 * del_beneficiary is the factory's account. Shown only while a factory is online.
 */
export const CONSENSUS_DELEGATION: { appId: string; runner: string } | null = NETWORK === 'mainnet' ? { appId: '3816773459', runner: 'Valar' } : null

/** Part of a whole in basis points, or null with no whole. */
export const shareBps = (part: number, whole: number): number | null => (whole > 0 ? Math.round((part * 10_000) / whole) : null)

/** The indexer's source, which computes every number on the page. */
export const INDEXER_SOURCE = 'https://github.com/qwoopfun/qwoop/tree/main/apps/indexer'

/** /v1/stats/users (src/kpi.ts in the API): who uses Qwoop over time, the team's and the treasury's wallets left out. */
export interface UsersResponse {
  asOf: string
  dau: number
  wau: number
  mau: number
  allTime: number
  stickinessBps: number | null
  /** The complete UTC days the stickiness is over (30, fewer while Qwoop is younger). */
  stickinessDays: number
  days: { day: string; active: number; new: number; returning: number }[]
  cohorts: { week: string; size: number; active: number[] }[]
}

export const fetchUsers = (signal?: AbortSignal) => getJson<UsersResponse>('/v1/stats/users', signal)

/**
 * One cohort row as shown: each later week's returning wallets as a share of the cohort (basis points,
 * null for an empty cohort), the first week left out (it is the cohort itself, 100%).
 */
export function cohortShares(c: { size: number; active: readonly number[] }): (number | null)[] {
  return c.active.slice(1).map((n) => shareBps(n, c.size))
}

/** The busiest day's active wallets (0 when none). */
export const dayPeak = (days: readonly { active: number }[]): number => Math.max(0, ...days.map((d) => d.active))

/** The daily bars' scale: the busiest day, at least 1 so an empty month draws flat bars (never shown as a number). */
export const dayScale = (days: readonly { active: number }[]): number => Math.max(1, dayPeak(days))

/** The daily chart in words, for screen readers: the span, the busiest day and the new wallets in it. */
export function daysSummary(days: readonly { day: string; active: number; new: number }[]): string {
  if (days.length === 0) return 'No days to show.'
  if (dayPeak(days) === 0) return `No active wallets from ${days[0]!.day} to ${days[days.length - 1]!.day}.`
  const top = days.reduce((a, b) => (b.active > a.active ? b : a))
  const fresh = days.reduce((s, d) => s + d.new, 0)
  return `Active wallets per day from ${days[0]!.day} to ${days[days.length - 1]!.day}: the busiest day was ${top.day} with ${fmtInt(top.active)}; ${fmtInt(fresh)} ${fresh === 1 ? 'wallet was' : 'wallets were'} new in these days. The last day is today, still filling.`
}
