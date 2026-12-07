import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'
import { PERIODS, type Period } from './social.js'

/**
 * One address's public profile numbers (GET /v1/accounts/:address/summary), from the indexed chain
 * tables and the calls, for any address, signed in or not. Every read is by the address on an index
 * (trades_trader, launches_creator, posts_author, follows), so it costs a few small lookups.
 */
export interface AccountSummary {
  address: string
  /** Curve and pool trades plus Window deposits. */
  trades: number
  /** ALGO moved by those trades and deposits, microAlgo. */
  volume: bigint
  launches: number
  graduated: number
  /** Calls posted that are still visible (not deleted, not hidden by moderation). */
  calls: number
  followers: number
  following: number
  /** The earliest trade, deposit, launch, call or sign-in, unix seconds; null when never seen. */
  firstSeen: number | null
  /**
   * Profit over each period, by the leaderboard's own rule (src/social.ts, leaderboard()): ALGO from
   * sells minus ALGO on buys and Window shares inside the period, plus tokens held at the end at the
   * last indexed price, minus tokens held at the start at the price before the period. An estimate.
   * null for a period with no trade in it, and for every period when the address is an app, a pool
   * or the BurnVault (the leaderboard does not rank those).
   */
  pnl: Record<Period, { profit: bigint; trades: number } | null>
  basis: string
}

export const PNL_BASIS = 'Profit over the period from indexed trades: sells minus buys, plus what is still held at the last indexed price (est.).'

const START: Record<Period, string> = { '24h': '24 hours', '1w': '7 days', '1m': '30 days', all: '' }

export async function accountSummary(db: QwoopDb, address: string): Promise<AccountSummary> {
  const counts = await sql<{
    trades: number
    volume: bigint
    launches: number
    graduated: number
    calls: number
    followers: number
    following: number
    first_seen: Date | null
    ranked: boolean
  }>`
    with tr as (
      select count(*)::int as n, coalesce(sum(algo_micro), 0)::bigint as vol, min(block_time) as first
      from qwoop.trades where trader = ${address} and phase <> 'window'
    ),
    wd as (
      select count(*)::int as n, coalesce(sum(amount), 0)::bigint as vol, min(block_time) as first
      from qwoop.window_deposits where depositor = ${address}
    ),
    la as (
      select count(*)::int as n, (count(*) filter (where status = 'graduated'))::int as grad, min(launched_at) as first
      from qwoop.launches where creator = ${address}
    ),
    po as (
      select count(*)::int as n, min(p.created_at) as first
      from qwoop.posts p join qwoop.accounts a on a.address = p.author
      where p.author = ${address} and p.parent_id is null and a.banned_at is null
        and not exists (
          select 1 from qwoop.moderation m where m.action = 'hide'
            and ((m.target = 'post' and m.target_id = p.id::text) or (m.target = 'account' and m.target_id = p.author))
            and m.created_at = (select max(m2.created_at) from qwoop.moderation m2
                                where m2.target = m.target and m2.target_id = m.target_id and m2.action in ('hide', 'unhide')))
    )
    select tr.n + wd.n as trades, tr.vol + wd.vol as volume, la.n as launches, la.grad as graduated, po.n as calls,
      (select count(*)::int from qwoop.follows where followee = ${address}) as followers,
      (select count(*)::int from qwoop.follows where follower = ${address}) as following,
      least(tr.first, wd.first, la.first, po.first, (select created_at from qwoop.accounts where address = ${address})) as first_seen,
      not exists (select 1 from qwoop.holders hk where hk.address = ${address} and hk.kind <> 'wallet') as ranked
    from tr, wd, la, po`.execute(db)
  const c = counts.rows[0]!

  const pnl = Object.fromEntries(PERIODS.map((p) => [p, null])) as AccountSummary['pnl']
  if (c.ranked && c.trades > 0) {
    const periods = sql.join(
      PERIODS.map((p) => sql`(${p}::text, ${p === 'all' ? sql`to_timestamp(0)` : sql`now() - ${START[p]}::interval`})`),
      sql`, `,
    )
    const r = await sql<{ period: Period; profit: bigint; trades: number }>`
      with periods(period, start) as (values ${periods}),
      flows as (
        select factory_app_id, launch_id, block_time as t,
          (case when side = 'buy' then -algo_micro else algo_micro end)::numeric as cash,
          (case when side = 'buy' then tokens else -tokens end)::numeric as dtok
        from qwoop.trades where trader = ${address} and phase <> 'window'
        union all
        select c.factory_app_id, c.launch_id, s.block_time, -(c.deposit - c.refund)::numeric, c.tokens::numeric
        from qwoop.window_claims c join qwoop.window_settlements s on s.factory_app_id = c.factory_app_id and s.launch_id = c.launch_id
        where c.holder = ${address}
      ),
      per as (
        select pe.period, pe.start, f.factory_app_id, f.launch_id,
          coalesce(sum(f.cash) filter (where f.t >= pe.start), 0) as cash,
          greatest(coalesce(sum(f.dtok) filter (where f.t < pe.start), 0), 0) as held_start,
          greatest(sum(f.dtok), 0) as held_end,
          count(*) filter (where f.t >= pe.start) as n
        from flows f cross join periods pe
        group by pe.period, pe.start, f.factory_app_id, f.launch_id
        having count(*) filter (where f.t >= pe.start) > 0
      ),
      priced as (
        select per.*, cu.price as p_now,
          coalesce((select tr.price_after from qwoop.trades tr where tr.factory_app_id = per.factory_app_id and tr.launch_id = per.launch_id and tr.block_time < per.start
                    order by tr.block_time desc, tr.round desc, tr.intra_round_offset desc, tr.event_index desc limit 1), 0) as p_start
        from per join qwoop.curves cu on cu.factory_app_id = per.factory_app_id and cu.launch_id = per.launch_id
      )
      select period, floor(sum(cash + held_end * p_now - held_start * p_start))::bigint as profit, sum(n)::int as trades
      from priced group by period`.execute(db)
    for (const row of r.rows) pnl[row.period] = { profit: row.profit, trades: row.trades }
  }

  return {
    address,
    trades: c.trades,
    volume: c.volume,
    launches: c.launches,
    graduated: c.graduated,
    calls: c.calls,
    followers: c.followers,
    following: c.following,
    firstSeen: c.first_seen === null ? null : Math.floor(c.first_seen.getTime() / 1000),
    pnl,
    basis: PNL_BASIS,
  }
}

/** One row of a wallet's history: a curve or pool trade, or a Window deposit. */
export interface AccountTrade {
  txid: string
  round: bigint
  time: number
  side: 'buy' | 'sell' | 'window'
  phase: 'window' | 'curve' | 'pool'
  /** ALGO in (a buy, a deposit) or out (a sell), microAlgo. */
  algo: bigint
  /** Tokens bought or sold, base units; 0 for a deposit (its tokens come at the settlement). */
  tokens: bigint
  /** The price after the trade, ALGO per whole token; null for a deposit. */
  price: string | null
  launch: { factoryAppId: string; launchId: string; assetId: string; name: string; ticker: string; imageCid: string | null }
}

/** A page cursor: the last row's (round, offset in the round, event index), as "round.offset.event". */
const CURSOR = /^(\d{1,20})\.(\d{1,6})\.(\d{1,6})$/
export const isTradeCursor = (v: string) => CURSOR.test(v)

/**
 * One address's trades and Window deposits, newest first (GET /v1/accounts/:address/trades): the same
 * rows the profile counts as "Trades". Both reads go by the address on its index (trades_trader,
 * window_deposits_depositor), so a page costs two small lookups plus the launch labels.
 */
export async function accountTrades(db: QwoopDb, address: string, limit: number, before?: string): Promise<{ trades: AccountTrade[]; next: string | null }> {
  const m = before ? CURSOR.exec(before) : null
  const after = m ? sql`and (x.round, x.off, x.ev) < (${m[1]}::bigint, ${Number(m[2])}::int, ${Number(m[3])}::int)` : sql``
  const r = await sql<{
    txid: string
    round: bigint
    off: number
    ev: number
    block_time: Date
    side: 'buy' | 'sell' | 'window'
    phase: 'window' | 'curve' | 'pool'
    algo: bigint
    tokens: string
    price: string | null
    factory_app_id: string
    launch_id: string
    asset_id: string
    name: string
    unit_name: string
    image_cid: string | null
  }>`
    with x as (
      select txid, round, intra_round_offset as off, event_index as ev, block_time, side::text as side, phase::text as phase,
        algo_micro as algo, tokens, price_after::text as price, factory_app_id, launch_id
      from qwoop.trades where trader = ${address} and phase <> 'window'
      union all
      select txid, round, 0, event_index, block_time, 'window', 'window', amount, 0, null, factory_app_id, launch_id
      from qwoop.window_deposits where depositor = ${address}
    )
    select x.txid, x.round, x.off, x.ev, x.block_time, x.side, x.phase, x.algo, x.tokens::text as tokens, x.price,
      x.factory_app_id::text as factory_app_id, x.launch_id::text as launch_id, l.asset_id::text as asset_id, l.name, l.unit_name, l.image_cid
    from x join qwoop.launches l on l.factory_app_id = x.factory_app_id and l.launch_id = x.launch_id
    where true ${after}
    order by x.round desc, x.off desc, x.ev desc
    limit ${limit + 1}`.execute(db)
  const rows = r.rows.slice(0, limit)
  const last = rows.at(-1)
  return {
    trades: rows.map((t) => ({
      txid: t.txid,
      round: BigInt(t.round),
      time: Math.floor(t.block_time.getTime() / 1000),
      side: t.side,
      phase: t.phase,
      algo: BigInt(t.algo),
      tokens: BigInt(t.tokens),
      price: t.price,
      launch: { factoryAppId: t.factory_app_id, launchId: t.launch_id, assetId: t.asset_id, name: t.name, ticker: t.unit_name, imageCid: t.image_cid },
    })),
    next: r.rows.length > limit && last ? `${last.round}.${last.off}.${last.ev}` : null,
  }
}

/** A confirmed buy on a Qwoop launch (curve or pool), as the share-your-buy card shows it. */
/** A follows page cursor: the last row's follow time in unix microseconds and its address, as "micros.ADDRESS". */
export const FOLLOW_CURSOR = /^(\d{1,17})\.([A-Z2-7]{58})$/

export interface FollowRow {
  address: string
  /** When the follow was made, unix seconds. */
  at: number
}

/**
 * Who follows an address (kind 'followers'), or whom it follows ('following'), latest first. Each
 * read goes by the address on the follows key or its followee index; banned wallets are left out.
 */
export async function accountFollows(db: QwoopDb, address: string, kind: 'followers' | 'following', limit: number, before?: string): Promise<{ accounts: FollowRow[]; next: string | null }> {
  const m = before ? FOLLOW_CURSOR.exec(before) : null
  const mine = kind === 'followers' ? sql`f.followee` : sql`f.follower`
  const other = kind === 'followers' ? sql`f.follower` : sql`f.followee`
  const r = await sql<{ address: string; us: string }>`
    select ${other} as address, floor(extract(epoch from f.created_at) * 1000000)::bigint::text as us
    from qwoop.follows f
    left join qwoop.accounts a on a.address = ${other}
    where ${mine} = ${address} and a.banned_at is null
      ${m ? sql`and (floor(extract(epoch from f.created_at) * 1000000)::bigint, ${other}) < (${m[1]}::bigint, ${m[2]})` : sql``}
    order by f.created_at desc, ${other} desc
    limit ${limit + 1}`.execute(db)
  const rows = r.rows.slice(0, limit)
  const last = rows.at(-1)
  return {
    accounts: rows.map((x) => ({ address: x.address, at: Math.floor(Number(x.us) / 1_000_000) })),
    next: r.rows.length > limit && last ? `${last.us}.${last.address}` : null,
  }
}

export interface BuyOfTx {
  txid: string
  trader: string
  factoryAppId: bigint
  launchId: bigint
  assetId: bigint
  name: string
  ticker: string
  imageCid: string | null
  /** microAlgo paid (the Terminal fee already taken off on a pool buy). */
  algo: bigint
  /** Tokens got, base units (6 decimals). */
  tokens: bigint
  phase: 'curve' | 'pool'
  round: bigint
  time: string
}

/**
 * The buy a transaction made, from the indexed trades: the largest buy event in it (one swap makes
 * one). Window deposits are not buys yet, and sells are not shown off as buys: both read as none.
 */
export async function buyOfTx(db: QwoopDb, txid: string): Promise<BuyOfTx | null> {
  const r = await db
    .selectFrom('trades as t')
    .innerJoin('launches as l', (j) => j.onRef('l.factory_app_id', '=', 't.factory_app_id').onRef('l.launch_id', '=', 't.launch_id'))
    .select(['t.txid', 't.trader', 't.factory_app_id', 't.launch_id', 'l.asset_id', 'l.name', 'l.unit_name', 'l.image_cid', 't.algo_micro', 't.tokens', 't.phase', 't.round', 't.block_time'])
    .where('t.txid', '=', txid)
    .where('t.side', '=', 'buy')
    .where('t.phase', '<>', 'window')
    .where('t.trader', 'is not', null)
    .orderBy('t.algo_micro', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (r === undefined || r.trader === null) return null
  return {
    txid: r.txid,
    trader: r.trader,
    factoryAppId: r.factory_app_id,
    launchId: r.launch_id,
    assetId: r.asset_id,
    name: r.name,
    ticker: r.unit_name,
    imageCid: r.image_cid,
    algo: BigInt(r.algo_micro),
    tokens: BigInt(r.tokens),
    phase: r.phase as 'curve' | 'pool',
    round: BigInt(r.round),
    time: new Date(r.block_time).toISOString(),
  }
}
