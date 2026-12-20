import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import { type SafetyReport, launchPrice, safetyReport } from '@qwoop/market'
import algosdk from 'algosdk'
import { type RawBuilder, sql } from 'kysely'
import { type LaunchRef, launchKey } from './launch.js'

const P = C.DEFAULT_PARAMS

/** The sorts of the launch feed. */
export const SORTS = ['new', 'trending', 'mcap', 'window', 'graduating', 'graduated', 'last_trade'] as const
export type Sort = (typeof SORTS)[number]

/** The coins table's intervals: each has its own change, volume, traders and txns. */
export const INTERVALS = ['5m', '1h', '6h', '24h'] as const
export type Interval = (typeof INTERVALS)[number]
/** The sparkline of each interval: candles of this span over the interval (old to new). */
const SPARK: Record<Interval, { span: string; every: string; points: number }> = {
  '5m': { span: '1m', every: '5 minutes', points: 5 },
  '1h': { span: '5m', every: '1 hour', points: 12 },
  '6h': { span: '15m', every: '6 hours', points: 24 },
  '24h': { span: '1h', every: '24 hours', points: 24 },
}

interface SummaryRow {
  factory_app_id: bigint
  launch_id: bigint
  asset_id: bigint
  name: string
  unit_name: string
  url: string
  image_cid: string | null
  creator: string
  status: string
  launched_at: Date
  launch_round: bigint
  creator_deposit: bigint
  creator_buy_tokens: bigint | null
  graduated_round: bigint | null
  pool_address: string | null
  real_algo: bigint
  token_reserve: bigint
  price: string
  market_cap: string
  volume_micro: bigint
  trades: number
  window_total: bigint
  window_depositors: number
  last_trade_at: Date | null
  creator_fees: bigint
  liquidity_fund: bigint
  volume_24h: bigint
  volume_1h: bigint
  price_24h_ago: string | null
  holders: bigint
  spark: string[] | null
  ath_market_cap: string | null
  vol_5m: bigint
  vol_1h: bigint
  vol_6h: bigint
  vol_24h: bigint
  txns_5m: number
  txns_1h: number
  txns_6h: number
  txns_24h: number
  traders_5m: number
  traders_1h: number
  traders_6h: number
  traders_24h: number
  p_5m: string | null
  p_1h: string | null
  p_6h: string | null
  completed_at: Date | null
}

/** One interval of the coins table. Volume in microAlgo; change in basis points. */
export interface IntervalStats {
  /** Price change over the interval (or since launch, if younger), in basis points. */
  changeBps: number
  volume: bigint
  /** Distinct wallets that traded (the Window settlement has no trader of its own). */
  traders: number
  /** Price-moving events: curve trades, pool swaps and the Window settlement. */
  txns: number
}

/** One launch as the feed and the token page show it. Amounts in micro units (strings in JSON). */
export interface LaunchSummary {
  /** The QwoopFactory that holds the launch: launch ids restart at 0 on every factory. */
  factoryAppId: bigint
  launchId: bigint
  assetId: bigint
  name: string
  ticker: string
  /** The ASA url: the image (ipfs://<cid>) the creator set at launch. */
  url: string
  creator: string
  /**
   * The creator's first buy, gross microAlgo (0: none). From factory 1.1 it executes in the launch
   * call, before the Window, from the start price (at most 2% of the supply, locked until graduation);
   * on older factories it was the creator's Window deposit.
   */
  creatorBuy: bigint
  /** Tokens the first buy at launch got (locked until graduation); null without one, and on older factories. */
  creatorBuyTokens: bigint | null
  status: string
  launchedAt: number
  launchRound: bigint
  /** The Window closes at this round (deposits only before it). */
  windowEndsRound: bigint
  /** ALGO per whole token, decimal string. */
  price: string
  /** ALGO, decimal string. */
  marketCap: string
  /** 0..10000 of the way to graduation. */
  progressBps: number
  realAlgo: bigint
  tokenReserve: bigint
  volume: bigint
  volume24h: bigint
  volume1h: bigint
  /** Price change over 24 hours (or since launch), in basis points. */
  change24hBps: number
  trades: number
  holders: number
  windowTotal: bigint
  windowDepositors: number
  lastTradeAt: number | null
  creatorFees: bigint
  liquidityFund: bigint
  poolAddress: string | null
  graduatedRound: bigint | null
  /** Closes over the sparkline's interval, old to new (ALGO per token): hourly over 24 hours unless asked otherwise. */
  spark: string[]
  /** The interval the spark covers. */
  sparkInterval: Interval
  /** Highest market cap ever traded (ALGO, decimal string, from the candles' highs); null before the first trade. */
  athMarketCap: string | null
  /** A complete curve that never graduated: when sells reopen (unix seconds). Null otherwise. */
  exitOpensAt: number | null
  /** Change, volume, traders and txns over the last 5 minutes, hour, 6 hours and 24 hours. */
  stats: Record<Interval, IntervalStats>
}

/** A launch's volume over the last day and the last hour, from its 5 minute candles (l is the launch). */
const VOLUMES = sql`select sum(volume_micro) as vol24, sum(volume_micro) filter (where start_at >= now() - interval '1 hour') as vol1h
      from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = '5m' and start_at >= now() - interval '24 hours'`

/**
 * The last price before an interval starts, in the same pass as the interval sums: the largest
 * (round, offset, event) among the trades before it, carrying its price. max() keeps one row in
 * memory where array_agg(... order by ...)[1] sorted every trade of the day three times. Numbers in
 * a numeric array compare as numbers, so the order is the trades' order; the price comes back with
 * the scale it was stored with, so its text is the same as price_after::text.
 */
const lastPriceBefore = (cut: RawBuilder<unknown>) =>
  sql`(max(array[t.round::numeric, t.intra_round_offset::numeric, t.event_index::numeric, t.price_after]) filter (where t.block_time < ${cut}))[4]::text`

/**
 * The summary of every launch in FROM. `pageVolumes`: the trending page already summed each launch's
 * 5 minute candles of the last day to sort by them; its rows carry them (page.volume_24h,
 * page.volume_1h) and the candles are not read again.
 */
function summarySql(spark: Interval = '24h', pageVolumes = false) {
  const sp = SPARK[spark]
  const supply = (P.supply / 1_000_000n).toString()
  return sql`
    select l.factory_app_id, l.launch_id, l.asset_id, l.name, l.unit_name, l.url, l.image_cid, l.creator, l.status, l.launched_at, l.launch_round,
      l.graduated_round, l.pool_address, l.creator_deposit,
      -- the creator's first buy at launch is the trade logged by the launch transaction itself
      (select t.tokens from qwoop.trades t where t.txid = l.launch_txid and t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id
        order by t.event_index limit 1) as creator_buy_tokens, c.real_algo, c.token_reserve, c.price::text as price,
      (c.price * ${(P.supply / 1_000_000n).toString()}::numeric)::text as market_cap, c.volume_micro, c.trades, c.window_total,
      c.window_depositors, c.last_trade_at, c.creator_fees, c.liquidity_fund,
      -- the block time of the trade that filled the curve: the exit opens 30 days after it
      (select t.block_time from qwoop.trades t where t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id and t.round = l.completed_round
        order by t.intra_round_offset desc, t.event_index desc limit 1) as completed_at,
      ${pageVolumes ? sql`page.volume_24h` : sql`coalesce(v.vol24, 0)::bigint`} as volume_24h, ${pageVolumes ? sql`page.volume_1h` : sql`coalesce(v.vol1h, 0)::bigint`} as volume_1h,
      p.close::text as price_24h_ago,
      (select count(*) from qwoop.holders h where h.factory_app_id = l.factory_app_id and h.launch_id = l.launch_id and h.kind = 'wallet'
         and h.balance + h.balance_asa + h.locked > 0) as holders,
      (select array_agg(s.close::text order by s.start_at) from (
         select close, start_at from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = ${sp.span}
           and start_at >= now() - ${sp.every}::interval order by start_at desc limit ${sp.points}) s) as spark,
      (select max(high) * ${supply}::numeric from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = '1d')::text as ath_market_cap,
      coalesce(s.vol_5m, 0)::bigint as vol_5m, coalesce(s.vol_1h, 0)::bigint as vol_1h, coalesce(s.vol_6h, 0)::bigint as vol_6h, coalesce(s.vol_24h, 0)::bigint as vol_24h,
      coalesce(s.txns_5m, 0)::int as txns_5m, coalesce(s.txns_1h, 0)::int as txns_1h, coalesce(s.txns_6h, 0)::int as txns_6h, coalesce(s.txns_24h, 0)::int as txns_24h,
      coalesce(s.traders_5m, 0)::int as traders_5m, coalesce(s.traders_1h, 0)::int as traders_1h, coalesce(s.traders_6h, 0)::int as traders_6h, coalesce(s.traders_24h, 0)::int as traders_24h,
      s.p_5m, s.p_1h, s.p_6h
    from qwoop.launches l
    join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id
    ${pageVolumes ? sql`` : sql`left join lateral (${VOLUMES}) v on true`}
    left join lateral (
      select close from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = '1h' and start_at <= now() - interval '24 hours'
      order by start_at desc limit 1
    ) p on true
    -- the coins table: one pass over the last 24 hours of trades gives every interval's numbers,
    -- and the last price before each interval starts (the base of its change)
    left join lateral (
      select
        sum(t.algo_micro) filter (where t.block_time >= now() - interval '5 minutes') as vol_5m,
        sum(t.algo_micro) filter (where t.block_time >= now() - interval '1 hour') as vol_1h,
        sum(t.algo_micro) filter (where t.block_time >= now() - interval '6 hours') as vol_6h,
        sum(t.algo_micro) as vol_24h,
        count(*) filter (where t.block_time >= now() - interval '5 minutes') as txns_5m,
        count(*) filter (where t.block_time >= now() - interval '1 hour') as txns_1h,
        count(*) filter (where t.block_time >= now() - interval '6 hours') as txns_6h,
        count(*) as txns_24h,
        count(distinct t.trader) filter (where t.block_time >= now() - interval '5 minutes') as traders_5m,
        count(distinct t.trader) filter (where t.block_time >= now() - interval '1 hour') as traders_1h,
        count(distinct t.trader) filter (where t.block_time >= now() - interval '6 hours') as traders_6h,
        count(distinct t.trader) as traders_24h,
        ${lastPriceBefore(sql`now() - interval '5 minutes'`)} as p_5m,
        ${lastPriceBefore(sql`now() - interval '1 hour'`)} as p_1h,
        ${lastPriceBefore(sql`now() - interval '6 hours'`)} as p_6h
      from qwoop.trades t where t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id and t.block_time >= now() - interval '24 hours'
    ) s on true`
}

/**
 * When sells reopen on a complete curve that never graduated (unix seconds), or null.
 * The contract counts from Global.latestTimestamp at completion, the previous block's time, which
 * is never later than the block time stored here: this date is at most one block late, never early.
 */
export function exitOpensAt(status: string, completedAt: Date | null): number | null {
  if (status !== 'completed' || completedAt === null) return null
  return Math.floor(completedAt.getTime() / 1000) + Number(C.EXIT_DELAY_SECONDS)
}

/** Basis points from one price to another (0 when there is no base). */
const bpsChange = (before: number, now: number) => (before > 0 ? Math.round((now / before - 1) * 10_000) : 0)

export function toSummary(r: SummaryRow, sparkInterval: Interval = '24h'): LaunchSummary {
  const done = r.status === 'completed' || r.status === 'graduated'
  const progress = done ? 10_000 : Number(C.progressBps(P, { realAlgo: r.real_algo, tokenReserve: r.token_reserve }))
  const before = r.price_24h_ago !== null ? Number(r.price_24h_ago) : launchPrice()
  // in the Window the curve has not traded, except for the creator's first buy at launch, which moved it
  const now = Number(r.price)
  // no trade between 24 hours ago and the interval's start: the price then was the price 24 hours ago
  const base = (p: string | null) => (p !== null ? Number(p) : before)
  const ath = r.ath_market_cap !== null && r.status !== 'window' ? (Number(r.ath_market_cap) >= Number(r.market_cap) ? r.ath_market_cap : r.market_cap) : null
  return {
    factoryAppId: r.factory_app_id,
    launchId: r.launch_id,
    assetId: r.asset_id,
    name: r.name,
    ticker: r.unit_name,
    url: r.url,
    creator: r.creator,
    creatorBuy: r.creator_deposit,
    creatorBuyTokens: r.creator_buy_tokens,
    status: r.status,
    launchedAt: Math.floor(r.launched_at.getTime() / 1000),
    launchRound: r.launch_round,
    windowEndsRound: r.launch_round + C.WINDOW_ROUNDS,
    price: r.price,
    marketCap: r.market_cap,
    progressBps: Math.min(10_000, progress),
    realAlgo: r.real_algo,
    tokenReserve: r.token_reserve,
    volume: r.volume_micro,
    volume24h: r.volume_24h,
    volume1h: r.volume_1h,
    change24hBps: bpsChange(before, now),
    trades: r.trades,
    holders: Number(r.holders),
    windowTotal: r.window_total,
    windowDepositors: r.window_depositors,
    lastTradeAt: r.last_trade_at ? Math.floor(r.last_trade_at.getTime() / 1000) : null,
    creatorFees: r.creator_fees,
    liquidityFund: r.liquidity_fund,
    poolAddress: r.pool_address,
    graduatedRound: r.graduated_round,
    spark: r.spark ?? [],
    sparkInterval,
    athMarketCap: ath,
    exitOpensAt: exitOpensAt(r.status, r.completed_at),
    stats: {
      '5m': { changeBps: bpsChange(base(r.p_5m), now), volume: r.vol_5m, traders: r.traders_5m, txns: r.txns_5m },
      '1h': { changeBps: bpsChange(base(r.p_1h), now), volume: r.vol_1h, traders: r.traders_1h, txns: r.txns_1h },
      '6h': { changeBps: bpsChange(base(r.p_6h), now), volume: r.vol_6h, traders: r.traders_6h, txns: r.txns_6h },
      '24h': { changeBps: bpsChange(before, now), volume: r.vol_24h, traders: r.traders_24h, txns: r.txns_24h },
    },
  }
}

export async function listLaunches(
  db: QwoopDb,
  o: {
    sort: Sort
    limit: number
    offset: number
    q?: string | undefined
    creator?: string | undefined
    spark?: Interval | undefined
    socials?: boolean | undefined
    /** Only these launches (a watchlist): the filter runs in SQL, so the page holds exactly them. */
    only?: readonly LaunchRef[] | undefined
  },
): Promise<LaunchSummary[]> {
  const where: ReturnType<typeof sql>[] = []
  if (o.only !== undefined) {
    if (o.only.length === 0) return []
    const factories = o.only.map((k) => k.factory.toString())
    const ids = o.only.map((k) => k.launchId.toString())
    where.push(sql`(l.factory_app_id, l.launch_id) in (select * from unnest(${factories}::bigint[], ${ids}::bigint[]))`)
  }
  if (o.sort === 'window') where.push(sql`l.status = 'window'`)
  if (o.sort === 'graduating') where.push(sql`l.status in ('curve', 'completed')`)
  if (o.sort === 'graduated') where.push(sql`l.status = 'graduated'`)
  if (o.q !== undefined && o.q !== '') {
    const like = `%${o.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    where.push(sql`(l.name ilike ${like} or l.unit_name ilike ${like} or l.asset_id::text = ${o.q})`)
  }
  if (o.creator !== undefined) where.push(sql`l.creator = ${o.creator}`)
  // only tokens whose creator set a website or a social (by a wallet that is not banned)
  if (o.socials)
    where.push(sql`exists (select 1 from qwoop.token_links tl left join qwoop.accounts ac on ac.address = tl.updated_by
      where tl.asset_id = l.asset_id and ac.banned_at is null and coalesce(tl.website, tl.x, tl.telegram, tl.discord) is not null)`)
  const sortOrder = {
    new: sql`l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    trending: sql`volume_1h desc, volume_24h desc, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    // a token in its Window has no traded price yet: it sorts by the launch price like the others
    mcap: sql`c.price desc, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    window: sql`l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    graduating: sql`c.real_algo desc, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    graduated: sql`l.graduated_round desc nulls last, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    last_trade: sql`c.last_trade_at desc nulls last, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
  }[o.sort]
  // a search for a ticker several tokens share (A5, 7 Dec): the exact matches first, the one furthest
  // along its curve first among them, then the sort's own order
  const q = o.q !== undefined && o.q !== '' ? o.q.toUpperCase() : null
  const order = q !== null ? sql`(upper(l.unit_name) = ${q}) desc, (case when upper(l.unit_name) = ${q} then c.real_algo end) desc nulls last, ${sortOrder}` : sortOrder
  const filter = where.length > 0 ? sql`where ${sql.join(where, sql` and `)}` : sql``
  const spark = o.spark ?? '24h'
  // the page is picked first, from launches and curves alone (trending adds its two volumes), and
  // only its rows get the summary's per-launch reads (holders, spark, ATH, the 24 h trades): those
  // used to run for every launch before the limit. Same order inside and out, ending on the unique
  // (factory, launch id), so the page and its order are what one query gave.
  // trending sorts by the two volumes: the page sums them for every launch, and its rows keep them for
  // the summary, which used to sum the same candles again for the page's launches
  const trending = o.sort === 'trending'
  const vols = trending
    ? sql`, coalesce(v.vol24, 0)::bigint as volume_24h, coalesce(v.vol1h, 0)::bigint as volume_1h from qwoop.launches l
          join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id
          left join lateral (${VOLUMES}) v on true`
    : sql` from qwoop.launches l join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id`
  const r = await sql<SummaryRow>`with page as (
      select l.factory_app_id as pf, l.launch_id as pl${vols} ${filter} order by ${order} limit ${o.limit} offset ${o.offset}
    )
    ${summarySql(spark, trending)} join page on page.pf = l.factory_app_id and page.pl = l.launch_id order by ${order}`.execute(db)
  return r.rows.map((row) => toSummary(row, spark))
}

export async function getLaunch(db: QwoopDb, k: LaunchRef): Promise<LaunchSummary | undefined> {
  const r = await sql<SummaryRow>`${summarySql()} where l.factory_app_id = ${k.factory} and l.launch_id = ${k.launchId}`.execute(db)
  return r.rows[0] ? toSummary(r.rows[0]) : undefined
}

/**
 * The safety report of each launch, for the feed and the token page alike: the top 10 wallets, the
 * creator's share and the creator's launches in 24 hours, read in two queries for the whole list (only
 * the ten largest holdings and the creator's row of each launch). A wallet's holding counts the tokens
 * it keeps in the Qwoop Locker (locks not withdrawn yet, `lockerAppId`), so locking cannot hide a
 * holding from the score (Jeremy on TG, 20 Dec). The funding graph is not indexed yet, so no bundle
 * signal can fire. Keyed by launchKey(factory, launch id).
 */
export async function safetyForLaunches(
  db: QwoopDb,
  launches: readonly Pick<LaunchSummary, 'factoryAppId' | 'launchId' | 'creator' | 'assetId'>[],
  /** The Qwoop Locker; undefined only where there is none (then no lock is counted). Required, so no caller forgets it. */
  lockerAppId: bigint | undefined,
): Promise<Map<string, SafetyReport>> {
  const out = new Map<string, SafetyReport>()
  if (launches.length === 0) return out
  const factories = launches.map((l) => l.factoryAppId.toString())
  const ids = launches.map((l) => l.launchId.toString())
  const assets = launches.map((l) => l.assetId.toString())
  const creatorOf = launches.map((l) => l.creator)
  const creators = [...new Set(creatorOf)]
  const lockerAddress = lockerAppId === undefined ? null : algosdk.getApplicationAddress(lockerAppId).toString()
  const [rows, counts] = await Promise.all([
    // each launch's wallets with their open Locker locks added (a lock is still its owner's holding,
    // also once its date has passed and until it is withdrawn); the Locker's own account and the
    // other app accounts are not wallets (kind 'app'/'pool'/'burn' in qwoop.holders) and an app that
    // locked tokens is not counted as a wallet either
    sql<{ factory_app_id: string; launch_id: string; address: string; free: string; locked: string; rn: number }>`
      with k as (
        select distinct * from unnest(${factories}::bigint[], ${ids}::bigint[], ${assets}::bigint[], ${creatorOf}::text[]) as k(factory_app_id, launch_id, asset_id, creator)
      ),
      h as (
        select h.factory_app_id, h.launch_id, h.address, h.balance + h.balance_asa as free, h.locked
        from qwoop.holders h join k using (factory_app_id, launch_id)
        where h.kind = 'wallet' and (h.balance + h.balance_asa > 0 or h.locked > 0)
          ${lockerAddress === null ? sql`` : sql`and h.address <> ${lockerAddress}`}
      ),
      lk as (
        select k.factory_app_id, k.launch_id, x.owner as address, sum(x.amount) as in_locker
        from qwoop.locks x join k on k.asset_id = x.asset_id
        where ${lockerAppId === undefined ? sql`false` : sql`x.locker_app_id = ${lockerAppId} and x.owner <> ${lockerAddress}`}
          and x.withdrawn_at is null and x.amount > 0
          and not exists (select 1 from qwoop.holders o where o.factory_app_id = k.factory_app_id and o.launch_id = k.launch_id and o.address = x.owner and o.kind <> 'wallet')
        group by 1, 2, 3
      ),
      t as (
        select coalesce(h.factory_app_id, lk.factory_app_id) as factory_app_id, coalesce(h.launch_id, lk.launch_id) as launch_id,
          coalesce(h.address, lk.address) as address, coalesce(h.free, 0)::numeric + coalesce(lk.in_locker, 0)::numeric as free, coalesce(h.locked, 0) as locked
        from h full join lk on lk.factory_app_id = h.factory_app_id and lk.launch_id = h.launch_id and lk.address = h.address
      )
      select t.factory_app_id::text, t.launch_id::text, t.address, t.free::text, t.locked::text, t.rn::int from (
        select t.*, row_number() over (partition by t.factory_app_id, t.launch_id order by t.free desc, t.address) as rn from t
      ) t join k using (factory_app_id, launch_id) where t.rn <= 10 or t.address = k.creator`.execute(db),
    sql<{ creator: string; n: number }>`
      select creator, count(*)::int as n from qwoop.launches
      where creator = any(${creators}::text[]) and launched_at >= now() - interval '24 hours' group by creator`.execute(db),
  ])
  const perCreator = new Map(counts.rows.map((r) => [r.creator, r.n]))
  const byLaunch = new Map<string, typeof rows.rows>()
  for (const r of rows.rows) {
    const k = launchKey(BigInt(r.factory_app_id), BigInt(r.launch_id))
    byLaunch.set(k, [...(byLaunch.get(k) ?? []), r])
  }
  for (const l of launches) {
    const balances = new Map<string, bigint>()
    let creatorLocked = 0n
    for (const h of byLaunch.get(launchKey(l.factoryAppId, l.launchId)) ?? []) {
      const free = BigInt(h.free)
      if (free > 0n) balances.set(h.address, free)
      if (h.address === l.creator) creatorLocked += BigInt(h.locked)
    }
    out.set(launchKey(l.factoryAppId, l.launchId), safetyReport({ supply: P.supply, balances, creator: l.creator, creatorLocked, fundedBy: new Map(), creatorLaunches24h: perCreator.get(l.creator) ?? 0 }))
  }
  return out
}

/** The launch that created an ASA (token pages are addressed by the ASA id, unique on the whole chain). */
export async function launchOfAsset(db: QwoopDb, assetId: bigint): Promise<LaunchRef | undefined> {
  const row = await db.selectFrom('launches').select(['factory_app_id', 'launch_id']).where('asset_id', '=', assetId).executeTakeFirst()
  return row ? { factory: row.factory_app_id, launchId: row.launch_id } : undefined
}
