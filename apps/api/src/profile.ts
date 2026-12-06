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
