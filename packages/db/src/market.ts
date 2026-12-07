import { sql } from 'kysely'
import type { QwoopDb } from './db.js'
import type { Signer } from './schema.js'
import { CANDLE_SPANS } from './trades.js'

/** One swap on a Tinyman v2 or Pact V2 ASA/ALGO pool, any token (the Terminal for every Algorand token). */
export interface MarketTrade {
  txid: string
  event_index: number
  pool: string
  app_id: bigint
  /** The venue; absent means Tinyman. */
  amm?: 'tinyman' | 'pact'
  asset_id: bigint
  round: bigint
  intra_round_offset: number
  trader: string
  side: 'buy' | 'sell'
  algo_micro: bigint
  tokens: bigint
  /** Raw price after the swap: microAlgo per base unit, a decimal string. */
  price_after: string
  /** The pool's reserves after the swap, when the chain reported them. */
  reserve_asset: bigint | null
  reserve_algo: bigint | null
  via: 'qwoop' | 'extern'
  signer: Signer | null
  block_time: Date
}

/**
 * Records one market trade in one statement: the trade row, the six candle spans and the pool's
 * running totals. Everything after the insert reads its RETURNING, which is empty for a trade seen
 * before, so a round applied twice changes nothing. A candle opens at the pool's last price (the
 * chart stays continuous), and the pool's price, reserves and close only move forward in
 * (round, offset, event) order, whatever order the rows arrive in. A Pact trade feeds the candles
 * only while the token has no Tinyman pool, so a chart never mixes two venues. Returns whether it was new.
 */
export async function recordMarketTrade(db: QwoopDb, t: MarketTrade): Promise<boolean> {
  const amm = t.amm ?? 'tinyman'
  const charted = amm === 'tinyman' ? sql`true` : sql`not exists (select 1 from qwoop.market_pools x where x.asset_id = ${t.asset_id} and x.amm = 'tinyman')`
  const spans = sql.join(CANDLE_SPANS.map(([s, secs]) => sql`(${s}::text, ${secs}::int)`))
  const newer = sql`(excluded.last_round, excluded.last_offset, excluded.last_event) > (p.last_round, p.last_offset, p.last_event)`
  const newerC = sql`(excluded.last_round, excluded.last_offset, excluded.last_event) > (c.last_round, c.last_offset, c.last_event)`
  const r = await sql<{ inserted: number }>`
    with t as (
      insert into qwoop.market_trades (txid, event_index, pool, asset_id, round, intra_round_offset, trader, side, algo_micro, tokens,
        price_after, via, signer, block_time)
      values (${t.txid}, ${t.event_index}, ${t.pool}, ${t.asset_id}, ${t.round}, ${t.intra_round_offset}, ${t.trader}, ${t.side},
        ${t.algo_micro}, ${t.tokens.toString()}::numeric, ${t.price_after}::numeric, ${t.via}, ${t.signer}, ${t.block_time})
      on conflict (txid, event_index) do nothing
      returning asset_id, block_time, price_after, algo_micro, side, round, intra_round_offset, event_index
    ), before as (
      select coalesce((select price from qwoop.market_pools where pool = ${t.pool}), ${t.price_after}::numeric) as price
    ), s(span, secs) as (values ${spans}), c as (
      insert into qwoop.market_candles as c (asset_id, span, start_at, open, high, low, close, volume_micro, buys, sells,
        last_round, last_offset, last_event)
      select t.asset_id, s.span, to_timestamp(floor(extract(epoch from t.block_time) / s.secs) * s.secs),
        b.price, greatest(b.price, t.price_after), least(b.price, t.price_after), t.price_after,
        t.algo_micro, (t.side = 'buy')::int, (t.side = 'sell')::int, t.round, t.intra_round_offset, t.event_index
      from t cross join s cross join before b
      where ${charted}
      on conflict (asset_id, span, start_at) do update set
        high = greatest(c.high, excluded.high),
        low = least(c.low, excluded.low),
        close = case when ${newerC} then excluded.close else c.close end,
        last_offset = case when ${newerC} then excluded.last_offset else c.last_offset end,
        last_event = case when ${newerC} then excluded.last_event else c.last_event end,
        last_round = greatest(c.last_round, excluded.last_round),
        volume_micro = c.volume_micro + excluded.volume_micro,
        buys = c.buys + excluded.buys,
        sells = c.sells + excluded.sells
      returning 1
    ), p as (
      insert into qwoop.market_pools as p (pool, asset_id, app_id, amm, reserve_asset, reserve_algo, price, trades, volume_micro,
        first_round, first_trade_at, last_round, last_offset, last_event, last_trade_at)
      select ${t.pool}, t.asset_id, ${t.app_id}, ${amm}, ${t.reserve_asset?.toString() ?? null}::numeric, ${t.reserve_algo},
        t.price_after, 1, t.algo_micro, t.round, t.block_time, t.round, t.intra_round_offset, t.event_index, t.block_time
      from t
      on conflict (pool) do update set
        reserve_asset = case when ${newer} then coalesce(excluded.reserve_asset, p.reserve_asset) else p.reserve_asset end,
        reserve_algo = case when ${newer} then coalesce(excluded.reserve_algo, p.reserve_algo) else p.reserve_algo end,
        price = case when ${newer} then excluded.price else p.price end,
        last_trade_at = case when ${newer} then excluded.last_trade_at else p.last_trade_at end,
        last_offset = case when ${newer} then excluded.last_offset else p.last_offset end,
        last_event = case when ${newer} then excluded.last_event else p.last_event end,
        last_round = greatest(p.last_round, excluded.last_round),
        first_round = least(p.first_round, excluded.first_round),
        first_trade_at = least(p.first_trade_at, excluded.first_trade_at),
        trades = p.trades + 1,
        volume_micro = p.volume_micro + excluded.volume_micro
      returning 1
    )
    select (select count(*) from t)::int as inserted, (select count(*) from c)::int as candles, (select count(*) from p)::int as pools`.execute(db)
  return (r.rows[0]?.inserted ?? 0) > 0
}

/** The assets seen in market trades whose parameters were never read (the enricher's queue). */
export async function assetsToFetch(db: QwoopDb, limit = 50): Promise<bigint[]> {
  const rows = await sql<{ asset_id: bigint }>`
    select p.asset_id from qwoop.market_pools p
    left join qwoop.market_assets a on a.asset_id = p.asset_id
    where a.asset_id is null
    group by p.asset_id
    order by max(p.last_trade_at) desc
    limit ${limit}`.execute(db)
  return rows.rows.map((r) => r.asset_id)
}
