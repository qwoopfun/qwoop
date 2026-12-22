import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'
import { launchKey } from './launch.js'

const P = C.DEFAULT_PARAMS
const PRICE_DIGITS = 18
const PRICE_ONE = 10n ** BigInt(PRICE_DIGITS)

/** A numeric price string (ALGO per whole token) as a bigint scaled by 10^18. */
export function scalePrice(price: string): bigint {
  const [int = '0', frac = ''] = price.split('.')
  return BigInt(int + frac.slice(0, PRICE_DIGITS).padEnd(PRICE_DIGITS, '0'))
}

/**
 * Base units times a price in ALGO per whole token is microAlgo: both sides have 6 decimals.
 * Rounded down: a position is never shown above what it is worth.
 */
export function valueMicro(tokens: bigint, price: string): bigint {
  return (tokens * scalePrice(price)) / PRICE_ONE
}

/** The market cap in ALGO, a decimal string: price times the supply in whole tokens. */
export function marketCap(price: string): string {
  const micro = valueMicro(P.supply, price)
  const int = micro / 1_000_000n
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return frac ? `${int}.${frac}` : int.toString()
}

/** Why a position has no profit figure. */
export type NoProfit = 'window_open' | 'no_indexed_buys' | 'no_position'

/**
 * One wallet's position on one launch, from the indexed chain tables only:
 * - tokens: what it holds now (in the app, in the wallet, in the Qwoop Locker) plus its share of a Window it has
 *   not claimed yet;
 * - spent / received: ALGO paid on buys and Window shares (deposit less refund), ALGO got on sells;
 * - value: the tokens bought through trades still held, at the last indexed price. It is an estimate:
 *   selling them would move the price and pay a fee;
 * - profit = value + received - spent, realised and unrealised together.
 * Tokens that arrived by plain transfer have no indexed cost: they are left out of value and profit,
 * and `note` says so.
 */
export interface Position {
  tokens: bigint
  value: bigint
  costBasis: bigint
  /** Tokens got through trades and Window shares (base units): spent / bought is the average buy price. */
  bought: bigint
  spent: bigint
  received: bigint
  profit: bigint | null
  /** profit / spent in basis points; null with profit. */
  profitBps: number | null
  /** Always true today: valued at the last indexed price, not at an executable quote. */
  estimate: boolean
  reason: NoProfit | null
  note: string | null
  /** ALGO deposited in a Window that has not been claimed (or settled) yet. */
  pendingDeposit: bigint
}

interface PositionRow {
  address: string
  factory_app_id: bigint
  launch_id: bigint
  status: string
  price: string
  held: bigint
  spent: bigint
  bought: bigint
  received: bigint
  sold: bigint
  wc_spent: bigint
  wc_tokens: bigint
  pending: bigint
  s_deposits: bigint | null
  s_tokens: bigint | null
  s_refund: bigint | null
}

export const positionKey = (address: string, factory: bigint, launchId: bigint) => `${factory}:${launchId}:${address}`

export function toPosition(r: PositionRow): Position {
  let held = r.held
  let spent = r.spent + r.wc_spent
  let bought = r.bought + r.wc_tokens
  const received = r.received
  const sold = r.sold
  // valued at the last indexed price, never at an executable quote
  const estimate = true
  let note: string | null = null

  if (r.pending > 0n) {
    if (r.s_deposits === null || r.s_tokens === null || r.s_refund === null || r.s_deposits === 0n) {
      // the Window is open: nobody has a price yet
      return { tokens: 0n, value: 0n, costBasis: r.pending, bought: 0n, spent: r.pending, received: 0n, profit: null, profitBps: null, estimate, reason: 'window_open', note: null, pendingDeposit: r.pending }
    }
    // settled but not claimed: the share the claim will pay, by the contract's own rule
    const share = C.windowShare({ tokensOut: r.s_tokens, refund: r.s_refund } as C.BuyQuote, r.s_deposits, r.pending > r.s_deposits ? r.s_deposits : r.pending)
    held += share.tokens
    bought += share.tokens
    spent += r.pending - share.refund
  }

  const traded = bought > sold ? bought - sold : 0n
  const counted = held < traded ? held : traded
  if (held > traded) note = 'Part of this position arrived by transfer: its cost is unknown, so it is left out of the value and the profit.'
  if (spent === 0n) {
    return { tokens: held, value: 0n, costBasis: 0n, bought, spent: 0n, received, profit: null, profitBps: null, estimate, reason: held > 0n ? 'no_indexed_buys' : 'no_position', note, pendingDeposit: 0n }
  }
  const value = valueMicro(counted, r.price)
  const costBasis = bought > 0n ? (spent * counted) / bought : 0n
  const profit = value + received - spent
  return { tokens: held, value, costBasis, bought, spent, received, profit, profitBps: Number((profit * 10_000n) / spent), estimate, reason: null, note, pendingDeposit: 0n }
}

/** Positions for a set of (wallet, launch) pairs, in one query; keyed by positionKey. */
export async function positionsFor(db: QwoopDb, pairs: readonly { address: string; factory: bigint; launchId: bigint }[]): Promise<Map<string, Position>> {
  const out = new Map<string, Position>()
  const uniq = new Map(pairs.map((p) => [positionKey(p.address, p.factory, p.launchId), p]))
  if (uniq.size === 0) return out
  const addrs = [...uniq.values()].map((p) => p.address)
  const factories = [...uniq.values()].map((p) => p.factory.toString())
  const ids = [...uniq.values()].map((p) => p.launchId.toString())
  const r = await sql<PositionRow>`
    with pairs as (select * from unnest(${addrs}::text[], ${factories}::bigint[], ${ids}::bigint[]) as p(address, factory_app_id, launch_id)),
    t as (
      select tr.trader as address, tr.factory_app_id, tr.launch_id,
        coalesce(sum(tr.algo_micro) filter (where tr.side = 'buy'), 0)::bigint as spent,
        coalesce(sum(tr.tokens) filter (where tr.side = 'buy'), 0)::bigint as bought,
        coalesce(sum(tr.algo_micro) filter (where tr.side = 'sell'), 0)::bigint as received,
        coalesce(sum(tr.tokens) filter (where tr.side = 'sell'), 0)::bigint as sold
      from qwoop.trades tr join pairs p on p.address = tr.trader and p.factory_app_id = tr.factory_app_id and p.launch_id = tr.launch_id
      where tr.phase <> 'window'
      group by tr.trader, tr.factory_app_id, tr.launch_id
    ),
    wc as (
      select c.holder as address, c.factory_app_id, c.launch_id, sum(c.deposit - c.refund)::bigint as spent, sum(c.tokens)::bigint as tokens
      from qwoop.window_claims c join pairs p on p.address = c.holder and p.factory_app_id = c.factory_app_id and p.launch_id = c.launch_id
      group by c.holder, c.factory_app_id, c.launch_id
    ),
    wd as (
      select d.depositor as address, d.factory_app_id, d.launch_id, sum(d.amount)::bigint as deposited
      from qwoop.window_deposits d join pairs p on p.address = d.depositor and p.factory_app_id = d.factory_app_id and p.launch_id = d.launch_id
      where not exists (select 1 from qwoop.window_claims c where c.factory_app_id = d.factory_app_id and c.launch_id = d.launch_id and c.holder = d.depositor)
      group by d.depositor, d.factory_app_id, d.launch_id
    )
    select p.address, p.factory_app_id, p.launch_id, l.status, c.price::text as price,
      (coalesce(h.balance + h.balance_asa + h.locked, 0) + coalesce(lk.locked, 0))::bigint as held,
      coalesce(t.spent, 0)::bigint as spent, coalesce(t.bought, 0)::bigint as bought,
      coalesce(t.received, 0)::bigint as received, coalesce(t.sold, 0)::bigint as sold,
      coalesce(wc.spent, 0)::bigint as wc_spent, coalesce(wc.tokens, 0)::bigint as wc_tokens,
      coalesce(wd.deposited, 0)::bigint as pending,
      s.deposits as s_deposits, s.tokens as s_tokens, s.refund as s_refund
    from pairs p
    join qwoop.launches l on l.factory_app_id = p.factory_app_id and l.launch_id = p.launch_id
    join qwoop.curves c on c.factory_app_id = p.factory_app_id and c.launch_id = p.launch_id
    left join qwoop.holders h on h.factory_app_id = p.factory_app_id and h.launch_id = p.launch_id and h.address = p.address
    left join lateral (select sum(k.amount) as locked from qwoop.locks k where k.owner = p.address and k.asset_id = l.asset_id and k.withdrawn_at is null) lk on true
    left join t on t.address = p.address and t.factory_app_id = p.factory_app_id and t.launch_id = p.launch_id
    left join wc on wc.address = p.address and wc.factory_app_id = p.factory_app_id and wc.launch_id = p.launch_id
    left join wd on wd.address = p.address and wd.factory_app_id = p.factory_app_id and wd.launch_id = p.launch_id
    left join qwoop.window_settlements s on s.factory_app_id = p.factory_app_id and s.launch_id = p.launch_id`.execute(db)
  for (const row of r.rows) out.set(positionKey(row.address, row.factory_app_id, row.launch_id), toPosition(row))
  return out
}

/** Whether a wallet may post a call on a launch: it holds the token, or has a deposit in its Window. */
export function hasPosition(p: Position | undefined): boolean {
  return p !== undefined && (p.tokens > 0n || p.pendingDeposit > 0n)
}

// ---------------------------------------------------------------- the leaderboard

export const PERIODS = ['24h', '1w', '1m', 'all'] as const
export type Period = (typeof PERIODS)[number]
const PERIOD_SQL: Record<Period, string> = { '24h': '24 hours', '1w': '7 days', '1m': '30 days', all: '' }

export interface LeaderRow {
  rank: number
  address: string
  /** microAlgo: traders' profit over the period, creators' fees earned over the period. */
  profit: bigint
  volume: bigint
  trades: number
  /** Up to three launches: the largest positions held now (traders), the best earners (creators). */
  /** Up to three tokens, with the token's image (IPFS CID) for its logo; null when it has none. */
  top: { factoryAppId: bigint; launchId: bigint; assetId: bigint; ticker: string; name: string; imageCid: string | null }[]
}

/**
 * Traders ranked by profit over the period, marked to market from indexed trades only:
 *   profit = ALGO from sells − ALGO on buys and Window shares, both inside the period,
 *          + tokens held at the end × the last indexed price
 *          − tokens held at the start × the last traded price before the period.
 * Holdings are counted from trades and Window claims (never below zero), so tokens that arrived by
 * transfer count at zero cost. Qwoop's own apps, the pool and the BurnVault are not ranked.
 * Creators are ranked by the creator fees their launches earned over the period (trades + harvests).
 */
export async function leaderboard(db: QwoopDb, kind: 'traders' | 'creators', period: Period, limit: number): Promise<LeaderRow[]> {
  const start = period === 'all' ? sql`to_timestamp(0)` : sql`now() - ${PERIOD_SQL[period]}::interval`
  type Row = { address: string; profit: bigint; volume: bigint; trades: number; top: string[] | null }
  let rows: Row[]
  if (kind === 'traders') {
    const r = await sql<Row>`
      with flows as (
        select trader as address, factory_app_id, launch_id, block_time as t,
          (case when side = 'buy' then -algo_micro else algo_micro end)::numeric as cash,
          (case when side = 'buy' then tokens else -tokens end)::numeric as dtok,
          algo_micro::numeric as vol
        from qwoop.trades where trader is not null and phase <> 'window'
        union all
        select c.holder, c.factory_app_id, c.launch_id, s.block_time, -(c.deposit - c.refund)::numeric, c.tokens::numeric, (c.deposit - c.refund)::numeric
        from qwoop.window_claims c join qwoop.window_settlements s on s.factory_app_id = c.factory_app_id and s.launch_id = c.launch_id
      ),
      per as (
        select address, factory_app_id, launch_id,
          coalesce(sum(cash) filter (where t >= ${start}), 0) as cash,
          greatest(coalesce(sum(dtok) filter (where t < ${start}), 0), 0) as held_start,
          greatest(sum(dtok), 0) as held_end,
          coalesce(sum(vol) filter (where t >= ${start}), 0) as vol,
          count(*) filter (where t >= ${start}) as n
        from flows group by address, factory_app_id, launch_id
        having count(*) filter (where t >= ${start}) > 0
      ),
      priced as (
        select per.*, cu.price as p_now,
          -- block_time first (it never goes down from one round to the next): one step down trades_launch_block_time
          coalesce((select tr.price_after from qwoop.trades tr where tr.factory_app_id = per.factory_app_id and tr.launch_id = per.launch_id and tr.block_time < ${start}
                    order by tr.block_time desc, tr.round desc, tr.intra_round_offset desc, tr.event_index desc limit 1), 0) as p_start
        from per join qwoop.curves cu on cu.factory_app_id = per.factory_app_id and cu.launch_id = per.launch_id
      ),
      pnl as (
        select address, factory_app_id, launch_id, cash + held_end * p_now - held_start * p_start as pnl, held_end * p_now as value_now, vol, n
        from priced
        where not exists (select 1 from qwoop.holders hk where hk.address = priced.address and hk.kind <> 'wallet')
      )
      select address, floor(sum(pnl))::bigint as profit, floor(sum(vol))::bigint as volume, sum(n)::int as trades,
        ((array_agg(factory_app_id::text || ':' || launch_id::text order by value_now desc) filter (where value_now > 0))[1:3]) as top
      from pnl group by address
      order by profit desc, volume desc, address
      limit ${limit}`.execute(db)
    rows = r.rows
  } else {
    const r = await sql<Row>`
      with fees as (
        select factory_app_id, launch_id, sum(fee) as fee from (
          select factory_app_id, launch_id, fee_creator as fee from qwoop.trades where block_time >= ${start}
          union all
          select factory_app_id, launch_id, creator from qwoop.harvests where block_time >= ${start}
        ) x group by factory_app_id, launch_id
      )
      select l.creator as address, sum(f.fee)::bigint as profit, coalesce(sum(cu.volume_micro), 0)::bigint as volume,
        count(*)::int as trades, ((array_agg(l.factory_app_id::text || ':' || l.launch_id::text order by f.fee desc))[1:3]) as top
      from fees f join qwoop.launches l on l.factory_app_id = f.factory_app_id and l.launch_id = f.launch_id
        join qwoop.curves cu on cu.factory_app_id = f.factory_app_id and cu.launch_id = f.launch_id
      group by l.creator having sum(f.fee) > 0
      order by profit desc, address
      limit ${limit}`.execute(db)
    rows = r.rows
  }
  // top holds launchKey strings: "<factory>:<launch id>"
  const keys = [...new Set(rows.flatMap((r) => r.top ?? []))]
  const info = new Map<string, LeaderRow['top'][number]>()
  if (keys.length > 0) {
    const fs = keys.map((k) => k.split(':')[0]!)
    const ls = keys.map((k) => k.split(':')[1]!)
    const found = await db
      .selectFrom('launches')
      .select(['factory_app_id', 'launch_id', 'asset_id', 'unit_name', 'name', 'image_cid'])
      .where(sql<boolean>`(factory_app_id, launch_id) in (select * from unnest(${fs}::bigint[], ${ls}::bigint[]))`)
      .execute()
    for (const l of found) info.set(launchKey(l.factory_app_id, l.launch_id), { factoryAppId: l.factory_app_id, launchId: l.launch_id, assetId: l.asset_id, ticker: l.unit_name, name: l.name, imageCid: l.image_cid })
  }
  return rows.map((r, i) => ({
    rank: i + 1,
    address: r.address,
    profit: r.profit,
    volume: r.volume,
    trades: r.trades,
    top: (r.top ?? []).flatMap((id) => {
      const x = info.get(id)
      return x ? [x] : []
    }),
  }))
}
