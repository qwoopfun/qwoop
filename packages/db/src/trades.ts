import { sql } from 'kysely'
import type { QwoopDb } from './db.js'
import type { CandleSpan, NewTrade } from './schema.js'

export const CANDLE_SPANS: readonly (readonly [CandleSpan, number])[] = [
  ['1m', 60],
  ['5m', 300],
  ['15m', 900],
  ['1h', 3_600],
  ['4h', 14_400],
  ['1d', 86_400],
]

export type TradeRow = NewTrade & { block_time: Date }

/**
 * Inserts one trade and, only if it was new, folds it into the six candle spans, in one statement.
 * Adding volume is not idempotent, so a round processed twice must not count twice: the candles
 * read from the INSERT ... ON CONFLICT DO NOTHING RETURNING, which is empty for a duplicate.
 * `priceBefore` opens a new candle (the chart stays continuous); `close` only moves forward in
 * (round, offset, event) order. Returns whether the trade was new.
 */
export async function recordTrade(db: QwoopDb, t: TradeRow, priceBefore: string): Promise<boolean> {
  const spans = sql.join(CANDLE_SPANS.map(([s, secs]) => sql`(${s}::text, ${secs}::int)`))
  const r = await sql<{ inserted: number }>`
    with t as (
      insert into qwoop.trades (txid, event_index, factory_app_id, launch_id, round, intra_round_offset, trader, side, algo_micro, tokens,
        fee_creator, fee_platform, fee_liquidity, real_algo_after, token_reserve_after, price_after, phase, via, signer, block_time)
      values (${t.txid}, ${t.event_index}, ${t.factory_app_id}, ${t.launch_id}, ${t.round}, ${t.intra_round_offset}, ${t.trader}, ${t.side},
        ${t.algo_micro}, ${t.tokens}, ${t.fee_creator ?? 0n}, ${t.fee_platform ?? 0n}, ${t.fee_liquidity ?? 0n},
        ${t.real_algo_after ?? null}, ${t.token_reserve_after ?? null}, ${t.price_after}::numeric, ${t.phase},
        ${t.via ?? 'extern'}, ${t.signer ?? null}, ${t.block_time})
      on conflict (txid, event_index) do nothing
      returning factory_app_id, launch_id, block_time, price_after, algo_micro, side, round, intra_round_offset, event_index, phase
    ), s(span, secs) as (values ${spans}), c as (
      insert into qwoop.candles as c (factory_app_id, launch_id, span, start_at, open, high, low, close, volume_micro, buys, sells,
        last_round, last_offset, last_event, phase)
      select t.factory_app_id, t.launch_id, s.span, to_timestamp(floor(extract(epoch from t.block_time) / s.secs) * s.secs),
        ${priceBefore}::numeric, greatest(${priceBefore}::numeric, t.price_after), least(${priceBefore}::numeric, t.price_after),
        t.price_after, t.algo_micro, (t.side = 'buy')::int, (t.side = 'sell')::int,
        t.round, t.intra_round_offset, t.event_index, t.phase
      from t cross join s
      on conflict (factory_app_id, launch_id, span, start_at) do update set
        high = greatest(c.high, excluded.high),
        low = least(c.low, excluded.low),
        close = case when (excluded.last_round, excluded.last_offset, excluded.last_event) > (c.last_round, c.last_offset, c.last_event)
                     then excluded.close else c.close end,
        phase = case when (excluded.last_round, excluded.last_offset, excluded.last_event) > (c.last_round, c.last_offset, c.last_event)
                     then excluded.phase else c.phase end,
        last_round = greatest(c.last_round, excluded.last_round),
        last_offset = case when (excluded.last_round, excluded.last_offset, excluded.last_event) > (c.last_round, c.last_offset, c.last_event)
                     then excluded.last_offset else c.last_offset end,
        last_event = case when (excluded.last_round, excluded.last_offset, excluded.last_event) > (c.last_round, c.last_offset, c.last_event)
                     then excluded.last_event else c.last_event end,
        volume_micro = c.volume_micro + excluded.volume_micro,
        buys = c.buys + excluded.buys,
        sells = c.sells + excluded.sells
      returning 1
    )
    select (select count(*) from t)::int as inserted`.execute(db)
  return (r.rows[0]?.inserted ?? 0) > 0
}
