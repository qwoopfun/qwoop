import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import { type RawBuilder, sql } from 'kysely'
import type { LaunchRef } from '../src/launch.js'
import { REF_LEVEL_BPS } from '../src/referrals.js'
import { type Interval, type Sort, toSummary } from '../src/views.js'

/**
 * The queries package 4 of the 16 Dec backend review rewrote, as they were before it: kept only here,
 * to compare the new ones with (perf-equivalence.db.test.ts) and to time both (EXPLAIN ANALYZE).
 */

// ------------------------------------------------------------------ 1. the launch feed

/** views.ts summarySql and listLaunches before package 4. */
export function oldSummarySql(spark: Interval = '24h') {
  const SPARK: Record<Interval, { span: string; every: string; points: number }> = {
    '5m': { span: '1m', every: '5 minutes', points: 5 },
    '1h': { span: '5m', every: '1 hour', points: 12 },
    '6h': { span: '15m', every: '6 hours', points: 24 },
    '24h': { span: '1h', every: '24 hours', points: 24 },
  }
  const P = C.DEFAULT_PARAMS
  const sp = SPARK[spark]
  const supply = (P.supply / 1_000_000n).toString()
  return sql`
    select l.factory_app_id, l.launch_id, l.asset_id, l.name, l.unit_name, l.url, l.image_cid, l.creator, l.status, l.launched_at, l.launch_round,
      l.graduated_round, l.pool_address, l.creator_deposit,
      (select t.tokens from qwoop.trades t where t.txid = l.launch_txid and t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id
        order by t.event_index limit 1) as creator_buy_tokens, c.real_algo, c.token_reserve, c.price::text as price,
      (c.price * ${(P.supply / 1_000_000n).toString()}::numeric)::text as market_cap, c.volume_micro, c.trades, c.window_total,
      c.window_depositors, c.last_trade_at, c.creator_fees, c.liquidity_fund,
      (select t.block_time from qwoop.trades t where t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id and t.round = l.completed_round
        order by t.intra_round_offset desc, t.event_index desc limit 1) as completed_at,
      coalesce(v.vol24, 0)::bigint as volume_24h, coalesce(v.vol1h, 0)::bigint as volume_1h, p.close::text as price_24h_ago,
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
    left join lateral (
      select sum(volume_micro) as vol24, sum(volume_micro) filter (where start_at >= now() - interval '1 hour') as vol1h
      from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = '5m' and start_at >= now() - interval '24 hours'
    ) v on true
    left join lateral (
      select close from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = '1h' and start_at <= now() - interval '24 hours'
      order by start_at desc limit 1
    ) p on true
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
        (array_agg(t.price_after::text order by t.round desc, t.intra_round_offset desc, t.event_index desc)
          filter (where t.block_time < now() - interval '5 minutes'))[1] as p_5m,
        (array_agg(t.price_after::text order by t.round desc, t.intra_round_offset desc, t.event_index desc)
          filter (where t.block_time < now() - interval '1 hour'))[1] as p_1h,
        (array_agg(t.price_after::text order by t.round desc, t.intra_round_offset desc, t.event_index desc)
          filter (where t.block_time < now() - interval '6 hours'))[1] as p_6h
      from qwoop.trades t where t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id and t.block_time >= now() - interval '24 hours'
    ) s on true`
}

export type ListOpts = { sort: Sort; limit: number; offset: number; q?: string; creator?: string; spark?: Interval; socials?: boolean; only?: readonly LaunchRef[] }

export async function oldListLaunches(db: QwoopDb, o: ListOpts) {
  const where: ReturnType<typeof sql>[] = []
  if (o.only !== undefined) {
    if (o.only.length === 0) return []
    where.push(sql`(l.factory_app_id, l.launch_id) in (select * from unnest(${o.only.map((k) => k.factory.toString())}::bigint[], ${o.only.map((k) => k.launchId.toString())}::bigint[]))`)
  }
  if (o.sort === 'window') where.push(sql`l.status = 'window'`)
  if (o.sort === 'graduating') where.push(sql`l.status in ('curve', 'completed')`)
  if (o.sort === 'graduated') where.push(sql`l.status = 'graduated'`)
  if (o.q !== undefined && o.q !== '') {
    const like = `%${o.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    where.push(sql`(l.name ilike ${like} or l.unit_name ilike ${like} or l.asset_id::text = ${o.q})`)
  }
  if (o.creator !== undefined) where.push(sql`l.creator = ${o.creator}`)
  if (o.socials)
    where.push(sql`exists (select 1 from qwoop.token_links tl left join qwoop.accounts ac on ac.address = tl.updated_by
      where tl.asset_id = l.asset_id and ac.banned_at is null and coalesce(tl.website, tl.x, tl.telegram, tl.discord) is not null)`)
  const sortOrder = {
    new: sql`l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    trending: sql`volume_1h desc, volume_24h desc, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    mcap: sql`c.price desc, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    window: sql`l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    graduating: sql`c.real_algo desc, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    graduated: sql`l.graduated_round desc nulls last, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
    last_trade: sql`c.last_trade_at desc nulls last, l.launch_round desc, l.factory_app_id desc, l.launch_id desc`,
  }[o.sort]
  const q = o.q !== undefined && o.q !== '' ? o.q.toUpperCase() : null
  const order = q !== null ? sql`(upper(l.unit_name) = ${q}) desc, (case when upper(l.unit_name) = ${q} then c.real_algo end) desc nulls last, ${sortOrder}` : sortOrder
  const filter = where.length > 0 ? sql`where ${sql.join(where, sql` and `)}` : sql``
  const spark = o.spark ?? '24h'
  const vols =
    o.sort === 'trending'
      ? sql`, coalesce(v.vol24, 0)::bigint as volume_24h, coalesce(v.vol1h, 0)::bigint as volume_1h from qwoop.launches l
          join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id
          left join lateral (
            select sum(volume_micro) as vol24, sum(volume_micro) filter (where start_at >= now() - interval '1 hour') as vol1h
            from qwoop.candles where factory_app_id = l.factory_app_id and launch_id = l.launch_id and span = '5m' and start_at >= now() - interval '24 hours'
          ) v on true`
      : sql` from qwoop.launches l join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id`
  const r = await sql<Parameters<typeof toSummary>[0]>`with page as (
      select l.factory_app_id as pf, l.launch_id as pl${vols} ${filter} order by ${order} limit ${o.limit} offset ${o.offset}
    )
    ${oldSummarySql(spark)} join page on page.pf = l.factory_app_id and page.pl = l.launch_id order by ${order}`.execute(db)
  return r.rows.map((row) => toSummary(row, spark))
}

// ------------------------------------------------------------------ 2. the Terminal

/** routes/market.ts /creator-trades before package 4. */
export async function oldCreatorTrades(trx: QwoopDb, q: { limit: number; sinceRound?: bigint }) {
  const hiddenAsset = (col: RawBuilder<unknown>) => sql`exists (
    select 1 from (
      select m.action from qwoop.moderation m
      where m.target = 'launch' and m.target_id = ${col}::text and m.action in ('hide', 'unhide')
      order by m.created_at desc limit 1
    ) last where last.action = 'hide')`
  const r = await sql`
    select * from (
      select 'qwoop' as source, t.txid, t.event_index, t.round, t.intra_round_offset, t.block_time, t.trader, t.side, t.phase, t.algo_micro, t.tokens::text as tokens,
        l.asset_id, l.name, l.unit_name, 6 as decimals, ${C.DEFAULT_PARAMS.supply.toString()}::text as supply, l.launch_id, l.factory_app_id,
        (sum(case when t.side = 'buy' then t.tokens else -t.tokens end)
          over (partition by t.factory_app_id, t.launch_id order by t.round, t.intra_round_offset, t.event_index))::text as held_after
      from qwoop.trades t join qwoop.launches l on l.factory_app_id = t.factory_app_id and l.launch_id = t.launch_id
      where t.trader = l.creator and not ${hiddenAsset(sql`l.asset_id`)}
      union all
      select 'terminal', t.txid, t.event_index, t.round, t.intra_round_offset, t.block_time, t.trader, t.side, null, t.algo_micro, t.tokens::text,
        t.asset_id, a.name, a.unit_name, a.decimals, a.total::text, null, null, null
      from qwoop.market_trades t join qwoop.market_assets a on a.asset_id = t.asset_id
      where t.trader = a.creator and coalesce(a.deleted, false) = false
        and not exists (select 1 from qwoop.launches l where l.asset_id = t.asset_id)
        and not ${hiddenAsset(sql`t.asset_id`)}
        and exists (select 1 from qwoop.market_pools mp where mp.asset_id = t.asset_id and mp.reserve_algo >= ${100_000_000n})
    ) x
    ${q.sinceRound !== undefined ? sql`where x.round > ${q.sinceRound}` : sql``}
    order by x.round desc, x.intra_round_offset desc, x.event_index desc
    limit ${q.limit}`.execute(trx)
  return r.rows
}

// ------------------------------------------------------------------ 3. served images

/** images.ts served() before package 4. */
export const oldServed = async (db: QwoopDb, c: string) =>
  (
    await sql`
  select 1 as ok from qwoop.launches l
  where (l.url = ${`ipfs://${c}`} or l.url = ${`ipfs://${c}/`} or l.url = ${`ipfs://ipfs/${c}`} or l.url like ${`https://%/ipfs/${c}`})
    and not exists (
      select 1 from qwoop.moderation m where m.target = 'launch' and m.target_id = l.asset_id::text and m.action = 'hide'
        and m.created_at = (select max(m2.created_at) from qwoop.moderation m2
                            where m2.target = 'launch' and m2.target_id = l.asset_id::text and m2.action in ('hide', 'unhide')))
  union all
  select 1 as ok from qwoop.profiles p join qwoop.accounts a on a.address = p.address
  where p.avatar_cid = ${c} and a.banned_at is null
  limit 1`.execute(db)
  ).rows.length > 0

// ------------------------------------------------------------------ 5. referral chains

/** referrals.ts chainFor before package 4: one query per step. */
export async function oldChainFor(db: QwoopDb, trader: string, code: string | undefined) {
  const referrerOf = async (t: string) => (await db.selectFrom('referrals').select('referrer').where('trader', '=', t).executeTakeFirst())?.referrer ?? null
  let first = await referrerOf(trader)
  let pending: string | null = null
  if (first === null && code !== undefined && /^[a-z2-7]{8}$/.test(code)) {
    const r = (await db.selectFrom('referral_codes').select('address').where('code', '=', code).executeTakeFirst())?.address ?? null
    if (r !== null && r !== trader) {
      first = r
      pending = r
    }
  }
  const levels: string[] = []
  let at = first
  while (at !== null && levels.length < REF_LEVEL_BPS.length) {
    if (at === trader || levels.includes(at)) break
    levels.push(at)
    at = await referrerOf(at)
  }
  if (pending !== null) {
    const seen = new Set(levels)
    for (let step = 0; at !== null && !seen.has(at) && step < 64; step++) {
      if (at === trader) {
        pending = null
        break
      }
      seen.add(at)
      at = await referrerOf(at)
    }
  }
  return { levels, pending }
}
