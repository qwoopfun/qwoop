import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import algosdk from 'algosdk'
import { type RawBuilder, sql } from 'kysely'
import { isCanonicalAddress } from './schemas.js'
import type { Bucket, Range, Resolved } from './stats-period.js'

/**
 * The numbers page's sums, all from the indexed chain tables with the same math as the rest of the
 * API (/v1/platform, the launch pages): a trade is a row of qwoop.trades, a Window's settlement
 * counts as one buy on the curve, creator fees are the trades' creator share plus the creator's
 * share of each LP harvest. Amounts are microAlgo (and base units of $QWOOP for the burn).
 */
export interface Totals {
  launches: number
  graduations: number
  /** Of the launches made in the period, how many have graduated by now, in basis points; null with no launches. */
  graduatedOfLaunchedBps: number | null
  /**
   * The bond rate (7 Dec): of the launches made in the period, how many have filled their curve by now
   * (moved to Tinyman, or full and about to), in basis points; null with no launches.
   */
  bonded: number
  bondedOfLaunchedBps: number | null
  /**
   * How far those launches got: each one's highest curve progress ever (the most ALGO its curve held,
   * of the 40,000 target; 100% once full), averaged, in basis points; null with no launches.
   */
  peakProgressAvgBps: number | null
  /** Of those launches, how many reached half of their curve at some point. */
  reachedHalf: number
  /**
   * Rows of qwoop.trades: buys and sells on the curve and the pool (the creator's first buy at
   * launch is a curve buy), plus one per settled Window.
   */
  trades: number
  /** Wallets that bought, sold or deposited in a Window. */
  traders: number
  /** Of those, the wallets that signed at least once with a native Falcon-1024 account (migration 0011). */
  falconTraders: number
  volume: bigint
  volumeWindow: bigint
  volumeCurve: bigint
  volumePool: bigint
  feesToCreators: bigint
  feesToPlatform: bigint
  sweptToBuyback: bigint
  buybackPokes: number
  buybackSpent: bigint
  /** $QWOOP base units burned by the buyback. */
  qwoopBurned: bigint
  cashbackPaid: bigint
  cashbackClaims: number
  /** Cashback in the roots posted for the weeks that end in the period (the keeper's posting record). */
  cashbackPosted: bigint
  windowDeposits: bigint
  windowDepositors: number
  postQuantum: PostQuantum
}

/** One kind of signature's share: the signed actions, their ALGO and the distinct wallets that signed them. */
export interface SignedShare {
  actions: number
  volume: bigint
  wallets: number
  /** Of those, the swaps built by the Qwoop Terminal (any token) and their ALGO. */
  terminalActions: number
  terminalVolume: bigint
}

/**
 * How the actions made through Qwoop were signed (migrations 0011, 0012): buys and sells on a
 * bonding curve, Window deposits, and swaps built by the Qwoop Terminal (note prefix qwoop/, any
 * token). Each one is the user's own signed transaction, so its signature says the account type:
 *   falcon   a Falcon-1024 signature (pqsig), native or inside a logicsig: a post-quantum account
 *   ed25519  an ordinary Ed25519 account
 *   other    a multisig, a plain logicsig, or a signature the indexer did not see
 * Pool swaps of graduated coins made from other apps are left out: many come through routers
 * whose own app account is the trader, so they say nothing about a wallet's keys.
 */
export interface PostQuantum {
  falcon: SignedShare
  ed25519: SignedShare
  other: SignedShare
  /** Distinct wallets with at least one signed action, whatever the signature. */
  wallets: number
}

const ZERO_SHARE: SignedShare = { actions: 0, volume: 0n, wallets: 0, terminalActions: 0, terminalVolume: 0n }
const zeroPq = (): PostQuantum => ({ falcon: { ...ZERO_SHARE }, ed25519: { ...ZERO_SHARE }, other: { ...ZERO_SHARE }, wallets: 0 })

export interface Series {
  volume: (bigint | null)[]
  trades: (number | null)[]
  launches: (number | null)[]
  graduations: (number | null)[]
}

const ZERO: Totals = {
  launches: 0, graduations: 0, graduatedOfLaunchedBps: null, bonded: 0, bondedOfLaunchedBps: null, peakProgressAvgBps: null, reachedHalf: 0, trades: 0, traders: 0, falconTraders: 0, volume: 0n, volumeWindow: 0n, volumeCurve: 0n, volumePool: 0n,
  feesToCreators: 0n, feesToPlatform: 0n, sweptToBuyback: 0n, buybackPokes: 0, buybackSpent: 0n, qwoopBurned: 0n, cashbackPaid: 0n, cashbackClaims: 0, cashbackPosted: 0n,
  windowDeposits: 0n, windowDepositors: 0, postQuantum: zeroPq(),
}

/** `col` inside [from, until) of range r. */
const inRange = (col: RawBuilder<unknown>, r: Range) => sql<boolean>`(${col} >= ${r.from} and ${col} < ${r.until})`

/** Runs one database read; a limiter decides when. */
export type Run = <T>(fn: () => Promise<T>) => Promise<T>
const direct: Run = (fn) => fn()

/**
 * The queries of one stats answer that may run at once. The API's pool has 5 connections, which
 * sign-in and the transaction routes need too: one answer used to start its 16 queries together.
 */
export const STATS_QUERIES_AT_ONCE = 2

/** At most `n` reads at once, the others wait their turn in order (no queue limit: one answer's own reads). */
export function atMost(n: number): Run {
  let active = 0
  const waiting: (() => void)[] = []
  return async (fn) => {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve))
    else active++
    try {
      return await fn()
    } finally {
      const next = waiting.shift()
      if (next !== undefined) next()
      else active--
    }
  }
}

/**
 * Totals for the current range and the comparison, one scan per table over both ranges (each
 * table is read on its time index), the tables as `run` lets them (in parallel by default).
 */
export async function totals(db: QwoopDb, ranges: readonly Range[], run: Run = direct): Promise<Totals[]> {
  const out = ranges.map(() => ({ ...ZERO, postQuantum: zeroPq() }))
  if (ranges.length === 0) return out
  const any = (col: RawBuilder<unknown>) => sql.join(ranges.map((r) => inRange(col, r)), sql` or `)
  /** One aggregate per range: `<expr> filter (where t in range i) as <name>_<i>`. */
  const per = (agg: (f: RawBuilder<boolean>) => RawBuilder<unknown>, name: string, col: RawBuilder<unknown>) =>
    sql.join(ranges.map((r, i) => sql`${agg(inRange(col, r))} as ${sql.raw(`${name}_${i}`)}`), sql`, `)
  const t = sql`block_time`
  const sum = (expr: string) => (f: RawBuilder<boolean>) => sql`coalesce(sum(${sql.raw(expr)}) filter (where ${f}), 0)::text`
  const count = (f: RawBuilder<boolean>) => sql`(count(*) filter (where ${f}))::int`

  type Row = Record<string, string | number>
  const one = (q: RawBuilder<Row>) => run(async () => (await q.execute(db)).rows[0] ?? {})
  /** The post-quantum split: each kind's aggregates, `<agg>_<kind>_<i>`. */
  const kinds = { falcon: sql`signer = 'pqsig'`, ed25519: sql`signer = 'sig'`, other: sql`coalesce(signer, '') not in ('pqsig', 'sig')` } as const
  const pqAggs = sql.join(
    Object.entries(kinds).map(([k, is]) =>
      sql.join(
        [
          per((f) => sql`(count(*) filter (where ${f} and ${is}))::int`, `n_${k}`, t),
          per((f) => sql`coalesce(sum(amt) filter (where ${f} and ${is}), 0)::text`, `v_${k}`, t),
          per((f) => sql`(count(distinct who) filter (where ${f} and ${is}))::int`, `w_${k}`, t),
          per((f) => sql`(count(*) filter (where ${f} and ${is} and terminal))::int`, `tn_${k}`, t),
          per((f) => sql`coalesce(sum(amt) filter (where ${f} and ${is} and terminal), 0)::text`, `tv_${k}`, t),
        ],
        sql`, `,
      ),
    ),
    sql`, `,
  )
  const [trades, traders, launches, grads, harvests, sweeps, pokes, claims, posted, deposits, pq] = await Promise.all([
    one(sql<Row>`select ${per(count, 'n', t)}, ${per(sum('algo_micro'), 'vol', t)},
        ${per((f) => sql`coalesce(sum(algo_micro) filter (where ${f} and phase = 'window'), 0)::text`, 'vw', t)},
        ${per((f) => sql`coalesce(sum(algo_micro) filter (where ${f} and phase = 'curve'), 0)::text`, 'vc', t)},
        ${per((f) => sql`coalesce(sum(algo_micro) filter (where ${f} and phase = 'pool'), 0)::text`, 'vp', t)},
        ${per(sum('fee_creator'), 'fc', t)}, ${per(sum('fee_platform'), 'fp', t)}
      from qwoop.trades where ${any(t)}`),
    one(sql<Row>`select ${per((f) => sql`(count(distinct who) filter (where ${f}))::int`, 'n', t)},
        ${per((f) => sql`(count(distinct who) filter (where ${f} and signer = 'pqsig'))::int`, 'pq', t)}
      from (select trader as who, block_time, signer from qwoop.trades where trader is not null and (${any(t)})
            union all select depositor, block_time, signer from qwoop.window_deposits where ${any(t)}) w`),
    // each launch's peak: the most its curve held (now or after any trade), or 100% once full
    one(sql<Row>`select ${per(count, 'n', sql`launched_at`)},
        ${per((f) => sql`(count(*) filter (where ${f} and status = 'graduated'))::int`, 'g', sql`launched_at`)},
        ${per((f) => sql`(count(*) filter (where ${f} and status in ('completed', 'graduated')))::int`, 'bd', sql`launched_at`)},
        ${per((f) => sql`coalesce(sum(peak) filter (where ${f}), 0)::text`, 'pk', sql`launched_at`)},
        ${per((f) => sql`(count(*) filter (where ${f} and peak >= 5000))::int`, 'h', sql`launched_at`)}
      from (
        select l.launched_at, l.status,
          case when l.status in ('completed', 'graduated') then 10000
               else least(10000, greatest(coalesce(c.real_algo, 0), coalesce(m.mx, 0)) * 10000 / ${Number(C.DEFAULT_PARAMS.targetAlgo)}::bigint)
          end as peak
        from qwoop.launches l
        left join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id
        left join lateral (
          select max(real_algo_after) as mx from qwoop.trades t
          where t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id and t.phase = 'curve'
        ) m on true
        where ${any(sql`l.launched_at`)}
      ) x`),
    one(sql<Row>`select ${per(count, 'n', t)} from qwoop.graduations where ${any(t)}`),
    one(sql<Row>`select ${per(sum('creator'), 'c', t)}, ${per(sum('platform'), 'p', t)} from qwoop.harvests where ${any(t)}`),
    one(sql<Row>`select ${per(sum('amount'), 'v', t)} from qwoop.platform_sweeps where ${any(t)}`),
    one(sql<Row>`select ${per(count, 'n', t)}, ${per(sum('spent'), 's', t)}, ${per(sum('burned'), 'b', t)} from qwoop.pokes where ${any(t)}`),
    one(sql<Row>`select ${per(count, 'n', t)}, ${per(sum('amount'), 'v', t)} from qwoop.reward_claims where ${any(t)}`),
    one(sql<Row>`select ${per(sum('allocated'), 'v', sql`week_end`)} from qwoop.reward_epochs where state in ('posted', 'live') and (${any(sql`week_end`)})`),
    one(sql<Row>`select ${per(sum('amount'), 'v', t)}, ${per((f) => sql`(count(distinct depositor) filter (where ${f}))::int`, 'n', t)}
      from qwoop.window_deposits where ${any(t)}`),
    // the actions made through Qwoop, each the user's own signed transaction (see PostQuantum)
    one(sql<Row>`select ${pqAggs}, ${per((f) => sql`(count(distinct who) filter (where ${f}))::int`, 'w', t)}
      from (select trader as who, algo_micro as amt, signer, block_time, false as terminal from qwoop.trades
              where phase = 'curve' and trader is not null and (${any(t)})
            union all select depositor, amount, signer, block_time, false from qwoop.window_deposits where ${any(t)}
            union all select trader, algo_micro, signer, block_time, true from qwoop.market_trades where via = 'qwoop' and (${any(t)})) a`),
  ])
  const b = (row: Row, k: string) => BigInt(row[k] ?? 0)
  const n = (row: Row, k: string) => Number(row[k] ?? 0)
  ranges.forEach((_, i) => {
    const o = out[i]!
    o.trades = n(trades, `n_${i}`)
    o.volume = b(trades, `vol_${i}`)
    o.volumeWindow = b(trades, `vw_${i}`)
    o.volumeCurve = b(trades, `vc_${i}`)
    o.volumePool = b(trades, `vp_${i}`)
    o.feesToCreators = b(trades, `fc_${i}`) + b(harvests, `c_${i}`)
    o.feesToPlatform = b(trades, `fp_${i}`) + b(harvests, `p_${i}`)
    o.traders = n(traders, `n_${i}`)
    o.falconTraders = n(traders, `pq_${i}`)
    o.launches = n(launches, `n_${i}`)
    o.graduatedOfLaunchedBps = o.launches > 0 ? Math.round((n(launches, `g_${i}`) * 10_000) / o.launches) : null
    o.bonded = n(launches, `bd_${i}`)
    o.bondedOfLaunchedBps = o.launches > 0 ? Math.round((o.bonded * 10_000) / o.launches) : null
    o.peakProgressAvgBps = o.launches > 0 ? Math.round(n(launches, `pk_${i}`) / o.launches) : null
    o.reachedHalf = n(launches, `h_${i}`)
    o.graduations = n(grads, `n_${i}`)
    o.sweptToBuyback = b(sweeps, `v_${i}`)
    o.buybackPokes = n(pokes, `n_${i}`)
    o.buybackSpent = b(pokes, `s_${i}`)
    o.qwoopBurned = b(pokes, `b_${i}`)
    o.cashbackClaims = n(claims, `n_${i}`)
    o.cashbackPaid = b(claims, `v_${i}`)
    o.cashbackPosted = b(posted, `v_${i}`)
    o.windowDeposits = b(deposits, `v_${i}`)
    o.windowDepositors = n(deposits, `n_${i}`)
    const share = (k: keyof typeof kinds): SignedShare => ({
      actions: n(pq, `n_${k}_${i}`),
      volume: b(pq, `v_${k}_${i}`),
      wallets: n(pq, `w_${k}_${i}`),
      terminalActions: n(pq, `tn_${k}_${i}`),
      terminalVolume: b(pq, `tv_${k}_${i}`),
    })
    o.postQuantum = { falcon: share('falcon'), ed25519: share('ed25519'), other: share('other'), wallets: n(pq, `w_${i}`) }
  })
  return out
}

/** Index of the bucket holding t (buckets are sorted and contiguous), or -1. */
export function bucketIndex(buckets: readonly Bucket[], t: number): number {
  let lo = 0
  let hi = buckets.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const b = buckets[mid]!
    if (t < b.start.getTime()) hi = mid - 1
    else if (t >= b.end.getTime()) lo = mid + 1
    else return mid
  }
  return -1
}

/**
 * The series over `buckets`, from per-day sums (UTC days; every bucket edge is a day edge). A
 * bucket that starts after `until` has no number yet: null, not 0.
 */
export async function series(db: QwoopDb, buckets: readonly Bucket[], until: Date, run: Run = direct): Promise<Series> {
  const out: Series = { volume: [], trades: [], launches: [], graduations: [] }
  if (buckets.length === 0) return out
  const from = buckets[0]!.start
  const to = buckets.at(-1)!.end
  const day = (col: string) => sql.raw(`extract(epoch from date_trunc('day', ${col}, 'UTC'))::bigint * 1000`)
  type DayRow = { d: string; v: string; n: number }
  const [trades, launches, grads] = await Promise.all([
    run(() => sql<DayRow>`select ${day('block_time')} as d, sum(algo_micro)::text as v, count(*)::int as n from qwoop.trades
      where block_time >= ${from} and block_time < ${to} group by 1`.execute(db)),
    run(() => sql<DayRow>`select ${day('launched_at')} as d, '0' as v, count(*)::int as n from qwoop.launches
      where launched_at >= ${from} and launched_at < ${to} group by 1`.execute(db)),
    run(() => sql<DayRow>`select ${day('block_time')} as d, '0' as v, count(*)::int as n from qwoop.graduations
      where block_time >= ${from} and block_time < ${to} group by 1`.execute(db)),
  ])
  const future = (b: Bucket) => b.start.getTime() >= until.getTime()
  out.volume = buckets.map((b) => (future(b) ? null : 0n))
  out.trades = buckets.map((b) => (future(b) ? null : 0))
  out.launches = buckets.map((b) => (future(b) ? null : 0))
  out.graduations = buckets.map((b) => (future(b) ? null : 0))
  const add = (arr: (number | null)[], i: number, v: number) => {
    const cur = arr[i]
    if (i >= 0 && cur !== null && cur !== undefined) arr[i] = cur + v
  }
  for (const r of trades.rows) {
    const i = bucketIndex(buckets, Number(r.d))
    const cur = out.volume[i]
    if (i >= 0 && cur !== null && cur !== undefined) out.volume[i] = cur + BigInt(r.v)
    add(out.trades, i, r.n)
  }
  for (const r of launches.rows) add(out.launches, bucketIndex(buckets, Number(r.d)), r.n)
  for (const r of grads.rows) add(out.graduations, bucketIndex(buckets, Number(r.d)), r.n)
  return out
}

/** The earliest indexed activity: where "all time" starts. */
export async function firstActivity(db: QwoopDb): Promise<Date | null> {
  const r = await sql<{ t: Date | null }>`select least((select min(launched_at) from qwoop.launches), (select min(block_time) from qwoop.trades)) as t`.execute(db)
  return r.rows[0]?.t ?? null
}

export interface StatsBody {
  period: { kind: string; from: Date; to: Date; until: Date; label: string; unit: string }
  compare: { kind: string; from: Date; to: Date; until: Date; label: string } | null
  totals: { current: Totals; compare: Totals | null }
  series: {
    buckets: { start: Date; end: Date }[]
    current: Series
    compareBuckets: { start: Date; end: Date }[]
    compare: Series | null
  }
  generatedAt: Date
}

export async function buildStats(db: QwoopDb, p: Resolved, now: Date, run: Run = atMost(STATS_QUERIES_AT_ONCE)): Promise<StatsBody> {
  const ranges = p.compare ? [p.current, p.compare] : [p.current]
  // the 11 totals and the 3 + 3 series queries share one limiter: at most STATS_QUERIES_AT_ONCE connections
  const [t, cur, cmp] = await Promise.all([
    totals(db, ranges, run),
    series(db, p.buckets, p.current.until, run),
    p.compare ? series(db, p.compareBuckets, p.compare.to.getTime() < now.getTime() ? p.compare.to : now, run) : Promise.resolve(null),
  ])
  return {
    period: { kind: p.kind, from: p.current.from, to: p.current.to, until: p.current.until, label: p.current.label, unit: p.unit },
    compare: p.compare ? { kind: p.compareKind, ...p.compare } : null,
    totals: { current: t[0]!, compare: p.compare ? t[1]! : null },
    series: { buckets: p.buckets, current: cur, compareBuckets: p.compareBuckets, compare: cmp },
    generatedAt: now,
  }
}

// ------------------------------------------------------------------ drill-down

export interface BucketLists {
  from: Date
  to: Date
  launches?: { total: number; items: unknown[] }
  graduations?: { total: number; items: unknown[] }
  trades?: { total: number; items: unknown[] }
}

/** What is behind one bucket: the launches made in it, the graduations, and its largest trades. */
export async function bucketLists(
  db: QwoopDb,
  q: { from: Date; to: Date; list?: 'launches' | 'graduations' | 'trades' | undefined; limit: number; offset: number },
  run: Run = atMost(STATS_QUERIES_AT_ONCE),
): Promise<BucketLists> {
  const want = (k: 'launches' | 'graduations' | 'trades') => q.list === undefined || q.list === k
  const page = sql`limit ${q.limit} offset ${q.offset}`
  type L = { factory_app_id: bigint; launch_id: bigint; asset_id: bigint; name: string; unit_name: string; status: string; at: Date; total: number }
  type T = L & { txid: string; side: string; phase: string; algo_micro: bigint; trader: string | null }
  const [launches, graduations, trades] = await Promise.all([
    want('launches')
      ? run(() => sql<L>`select factory_app_id, launch_id, asset_id, name, unit_name, status, launched_at as at, (count(*) over ())::int as total
          from qwoop.launches where launched_at >= ${q.from} and launched_at < ${q.to}
          order by launched_at desc, factory_app_id desc, launch_id desc ${page}`.execute(db))
      : null,
    want('graduations')
      ? run(() => sql<L>`select l.factory_app_id, l.launch_id, l.asset_id, l.name, l.unit_name, l.status, g.block_time as at, (count(*) over ())::int as total
          from qwoop.graduations g join qwoop.launches l on l.factory_app_id = g.factory_app_id and l.launch_id = g.launch_id
          where g.block_time >= ${q.from} and g.block_time < ${q.to}
          order by g.block_time desc ${page}`.execute(db))
      : null,
    want('trades')
      ? run(() => sql<T>`select t.txid, t.side, t.phase, t.algo_micro, t.trader, t.block_time as at, l.factory_app_id, l.launch_id, l.asset_id, l.name, l.unit_name, l.status,
            (count(*) over ())::int as total
          from qwoop.trades t join qwoop.launches l on l.factory_app_id = t.factory_app_id and l.launch_id = t.launch_id
          where t.block_time >= ${q.from} and t.block_time < ${q.to}
          order by t.algo_micro desc, t.block_time desc, t.txid ${page}`.execute(db))
      : null,
  ])
  const launch = (r: L) => ({ factoryAppId: r.factory_app_id, launchId: r.launch_id, assetId: r.asset_id, name: r.name, ticker: r.unit_name, status: r.status, time: Math.floor(r.at.getTime() / 1000) })
  // count(*) over () is on every row; past the last page there are no rows, so it is counted apart
  const total = async (rows: { total: number }[], table: 'launches' | 'graduations' | 'trades', col: string) =>
    rows[0]?.total ??
    (q.offset === 0 ? 0 : Number((await sql<{ n: number }>`select count(*)::int as n from ${sql.table(`qwoop.${table}`)} where ${sql.ref(col)} >= ${q.from} and ${sql.ref(col)} < ${q.to}`.execute(db)).rows[0]?.n ?? 0))
  const out: BucketLists = { from: q.from, to: q.to }
  if (launches) out.launches = { total: await total(launches.rows, 'launches', 'launched_at'), items: launches.rows.map(launch) }
  if (graduations) out.graduations = { total: await total(graduations.rows, 'graduations', 'block_time'), items: graduations.rows.map(launch) }
  if (trades)
    out.trades = {
      total: await total(trades.rows, 'trades', 'block_time'),
      items: trades.rows.map((r) => ({ ...launch(r), txid: r.txid, side: r.phase === 'window' ? 'window' : r.side, phase: r.phase, algo: r.algo_micro, trader: r.trader })),
    }
  return out
}

// ------------------------------------------------------------------ live chain facts

export interface ChainFacts {
  at: Date
  factories: { appId: bigint; address: string; algo: bigint; minBalance: bigint; online: boolean; stake: bigint; incentiveEligible: boolean; voteLastValid: bigint | null }[]
  /** The ALGO all factories hold together. */
  factoriesTotal: bigint
  buyback: { appId: bigint; address: string; algo: bigint }
  /** `signed`: its latest indexed swap and how that was signed (added by the route from the database; null when none is indexed). */
  treasury: { address: string; algo: bigint; signed?: LastSigned | null } | null
  /** The first rewards app, with `algo` the ALGO of every rewards app together (each factory pays its own); `apps` holds each. */
  rewards: { appId: bigint; address: string; algo: bigint; apps: { appId: bigint; address: string; algo: bigint }[] } | null
  /** QwoopOrders' app account (the open buy orders' ALGO, their boxes and deposits); null when the orders app is not configured. */
  orders: AppBalance | null
  /** QwoopLocker's app account (it locks tokens, never ALGO: its ALGO is its minimum balance); null when not configured. */
  locker: AppBalance | null
}

export interface AppBalance {
  appId: bigint
  address: string
  algo: bigint
}

export interface LastSigned {
  /** sig, pqsig (Falcon-1024), lsig or msig: as migration 0011 records it. */
  signer: string
  txid: string
  at: Date
}

/**
 * The latest swap an address signed itself, from the Terminal's table (every Tinyman v2 and Pact swap, by
 * trader and time on its index): the proof on chain of the account's signature type. An inner
 * transaction's id (`<root>/inner/<n>`) is cut to its root, the one an explorer opens.
 */
export async function lastSigned(db: QwoopDb, address: string): Promise<LastSigned | null> {
  const r = await sql<{ signer: string; txid: string; at: Date }>`select signer, txid, block_time as at from qwoop.market_trades
    where trader = ${address} and signer is not null order by block_time desc limit 1`.execute(db)
  const row = r.rows[0]
  return row ? { signer: row.signer, txid: row.txid.split('/')[0]!, at: row.at } : null
}

/** The treasury address, from QwoopBuyback's global state (key "tr"), where its cut is paid. */
export function treasuryOf(app: algosdk.modelsv2.Application): string | null {
  for (const kv of app.params?.globalState ?? []) {
    if (Buffer.from(kv.key).toString('latin1') !== 'tr') continue
    const bytes = kv.value.bytes
    return bytes.length === 32 ? algosdk.encodeAddress(bytes) : null
  }
  return null
}

/** Balances and consensus status straight from algod, in parallel. */
export async function chainFacts(
  algod: algosdk.Algodv2,
  apps: { factories: readonly bigint[]; buyback: bigint; rewards?: readonly bigint[] | undefined; orders?: bigint | undefined; locker?: bigint | undefined },
): Promise<ChainFacts> {
  const account = (addr: string) => algod.accountInformation(addr).exclude('all').do()
  const appAddr = (id: bigint) => algosdk.getApplicationAddress(id).toString()
  const balance = async (id: bigint): Promise<AppBalance> => ({ appId: id, address: appAddr(id), algo: BigInt((await account(appAddr(id))).amount) })
  const buybackAddr = appAddr(apps.buyback)
  const [factories, buyback, buybackApp, rewards, orders, locker] = await Promise.all([
    Promise.all(apps.factories.map(async (id) => ({ id, a: await account(appAddr(id)) }))),
    account(buybackAddr),
    algod.getApplicationByID(apps.buyback).do(),
    Promise.all((apps.rewards ?? []).map(balance)),
    apps.orders !== undefined ? balance(apps.orders) : null,
    apps.locker !== undefined ? balance(apps.locker) : null,
  ])
  const treasuryAddr = treasuryOf(buybackApp)
  const treasury = treasuryAddr !== null ? await account(treasuryAddr) : null
  const f = factories.map(({ id, a }) => {
    const online = a.status === 'Online'
    return {
      appId: id,
      address: appAddr(id),
      algo: BigInt(a.amount),
      minBalance: BigInt(a.minBalance),
      online,
      stake: online ? BigInt(a.amount) : 0n,
      incentiveEligible: a.incentiveEligible ?? false,
      voteLastValid: a.participation ? BigInt(a.participation.voteLastValid) : null,
    }
  })
  return {
    at: new Date(),
    factories: f,
    factoriesTotal: f.reduce((s, x) => s + x.algo, 0n),
    buyback: { appId: apps.buyback, address: buybackAddr, algo: BigInt(buyback.amount) },
    treasury: treasuryAddr !== null && treasury !== null ? { address: treasuryAddr, algo: BigInt(treasury.amount) } : null,
    rewards: rewards.length > 0 ? { appId: rewards[0]!.appId, address: rewards[0]!.address, algo: rewards.reduce((s, r) => s + r.algo, 0n), apps: rewards } : null,
    orders,
    locker,
  }
}

// ------------------------------------------------------------------ what Qwoop brings to Algorand

/**
 * The network section of /stats (18 Dec): what Qwoop adds to Algorand itself, all time, whatever the
 * filters say. Every figure is either an account balance anyone can read on an explorer or a count
 * over the indexed chain tables, with the method next to it on the page:
 *   wallets         distinct wallets that signed at least one action made through Qwoop: a buy or
 *                   sell on a bonding curve (the creator's first buy at launch included), a Window
 *                   deposit, or a swap built by the Qwoop Terminal (note prefix qwoop/). The same
 *                   actions as the post-quantum split (PostQuantum), over all time
 *   falconWallets   of those, the wallets that signed at least one of them with Falcon-1024 (pqsig)
 *   actions         those actions, one per user-signed transaction; falconActions: signed with Falcon-1024
 *   sponsored       the network fees Qwoop's fee sponsor paid for users' groups (each group's fee is
 *                   carried by one 0 ALGO payment from the sponsor account to itself), from the
 *                   sponsor's own ledger (qwoop.sponsor_ledger, one row per wallet and UTC day). A slot
 *                   is given back when the node refuses the group; a group sent that never confirmed
 *                   stays counted, so this is an upper bound of what landed
 * The team's and the treasury's wallets (`exclude`) are left out of all of them: they are not users.
 */
export interface NetworkUse {
  /** The first counted action; null with none. */
  since: Date | null
  wallets: number
  falconWallets: number
  actions: number
  falconActions: number
  sponsored: { groups: number; fees: bigint }
  /** How many wallets were left out (the team's and the treasury's), counted on the list, not on activity. */
  excludedWallets: number
}

/** A list of Algorand addresses from the environment, comma-separated; a malformed one stops the start. */
export function parseAddressList(raw: string | undefined, name: string): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '')
  for (const a of list) if (!isCanonicalAddress(a)) throw new Error(`${name}: "${a}" is not an Algorand address`)
  return [...new Set(list)]
}

/** The network section's database counts, all time; at most `run` lets them run at once (one by default). */
export async function networkUse(db: QwoopDb, exclude: readonly string[], run: Run = atMost(1)): Promise<NetworkUse> {
  // a parameter, never spliced into the text: an empty list leaves nobody out
  const out = sql`not (${sql.ref('who')} = any(cast(${[...exclude]} as text[])))`
  type ActRow = { n: number; nf: number; w: number; wf: number; since: Date | null }
  type FeeRow = { n: string; f: string }
  const [acts, fees] = await Promise.all([
    run(() =>
      sql<ActRow>`select count(*)::int as n, (count(*) filter (where signer = 'pqsig'))::int as nf,
          count(distinct who)::int as w, (count(distinct who) filter (where signer = 'pqsig'))::int as wf, min(block_time) as since
        from (select trader as who, signer, block_time from qwoop.trades where phase = 'curve' and trader is not null
              union all select depositor, signer, block_time from qwoop.window_deposits
              -- a split swap writes one row per pool leg, all in the user's one group: one action per trader, round, token and side
              union all select distinct on (trader, round, asset_id, side) trader, signer, block_time from qwoop.market_trades where via = 'qwoop') a
        where ${out}`.execute(db),
    ),
    // one row per wallet and day besides the day's totals ('ALL', 'IP:', 'NT:' rows): the wallets' rows add up to 'ALL'
    run(() =>
      sql<FeeRow>`select coalesce(sum(txns), 0)::text as n, coalesce(sum(fee_micro), 0)::text as f
        from (select address as who, txns, fee_micro from qwoop.sponsor_ledger where address ~ '^[A-Z2-7]{58}$') l
        where ${out}`.execute(db),
    ),
  ])
  const a = acts.rows[0]
  const f = fees.rows[0]
  return {
    since: a?.since ?? null,
    wallets: a?.w ?? 0,
    falconWallets: a?.wf ?? 0,
    actions: a?.n ?? 0,
    falconActions: a?.nf ?? 0,
    sponsored: { groups: Number(f?.n ?? 0), fees: BigInt(f?.f ?? 0) },
    excludedWallets: new Set(exclude).size,
  }
}

/** One app account that holds ALGO for Qwoop, by what it is for. */
export interface HeldPart {
  kind: 'curves' | 'orders' | 'buyback' | 'cashback' | 'locker'
  appId: bigint
  address: string
  algo: bigint
}

export interface NetworkSection {
  /** When the balances were read from the node. */
  at: Date
  /** ALGO online in consensus: the factories' app accounts that are online (each one's whole balance is its stake). */
  online: { stake: bigint; accounts: { appId: bigint; address: string; stake: bigint; incentiveEligible: boolean; voteLastValid: bigint | null }[] }
  /** The ALGO balance of every Qwoop app account, by part; `total` is their sum (an explorer shows each balance). */
  held: { total: bigint; parts: HeldPart[] }
  use: NetworkUse
  /** The fee sponsor's account (public: /v1/status names it too), where its fees show; null without a sponsor. */
  sponsor: string | null
}

/** The network section from the live chain facts and the database counts. */
export function networkSection(facts: ChainFacts, use: NetworkUse, sponsor: string | null = null): NetworkSection {
  const online = facts.factories.filter((f) => f.online)
  const parts: HeldPart[] = [
    ...facts.factories.map((f) => ({ kind: 'curves' as const, appId: f.appId, address: f.address, algo: f.algo })),
    ...(facts.orders ? [{ kind: 'orders' as const, ...facts.orders }] : []),
    { kind: 'buyback', ...facts.buyback },
    ...(facts.rewards?.apps ?? []).map((r) => ({ kind: 'cashback' as const, ...r })),
    ...(facts.locker ? [{ kind: 'locker' as const, ...facts.locker }] : []),
  ]
  return {
    at: facts.at,
    online: {
      stake: online.reduce((s, f) => s + f.stake, 0n),
      accounts: online.map((f) => ({ appId: f.appId, address: f.address, stake: f.stake, incentiveEligible: f.incentiveEligible, voteLastValid: f.voteLastValid })),
    },
    held: { total: parts.reduce((s, p) => s + p.algo, 0n), parts },
    use,
    sponsor,
  }
}
