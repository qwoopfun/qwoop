import { type Expression, type RawBuilder, sql } from 'kysely'
import type { QwoopDb } from './db.js'
import type { Signer } from './schema.js'
import { priceDecimal } from './price.js'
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
 * The event stream's dust floor (Neon I): a swap under 5 ALGO never enters the outbox, so arbitrage and
 * dust do not fill it. A swap older than STREAM_MAX_AGE when it is indexed (a backfill, a catch-up after
 * downtime) is not published either: the stream is for what happens now.
 */
export const STREAM_DUST_MICRO = 5_000_000n
const STREAM_MAX_AGE = sql`interval '15 minutes'`

/** How many times the ALGO of a token's Tinyman pool a Pact pool must hold to be its main pool. */
const TINYMAN_WEIGHT = 10

/** From this much ALGO (micro, one side) Qwoop trades in a pool (apps/api tx.ts MIN_POOL_ALGO_MICRO): a thinner Tinyman pool gets no weight. */
const WEIGHTED_FROM_MICRO = 50_000_000

/**
 * How a token's pools are ranked, `p` and `x` being aliases of qwoop.market_pools: by the ALGO they hold,
 * Tinyman's counted ten times: limit orders, the reserve watch and the charts so far are Tinyman's, so a
 * Pact pool comes first only when the Tinyman one is negligible next to it (or missing), and two pools of
 * about the same size never take turns. A Tinyman pool too thin to trade in counts once, so when the
 * main pool is under that, every pool of the token is. The highest is the token's main pool: its price,
 * its reserves and its chart are the ones shown. (Trades are routed apart, over every pool: apps/api tx.ts.)
 */
export const poolRank = (alias: 'p' | 'x') => rankOf(sql`coalesce(${sql.ref(`${alias}.reserve_algo`)}, 0)::numeric`, sql.ref(`${alias}.amm`))
const rankOf = (algo: RawBuilder<unknown>, amm: Expression<unknown>) =>
  sql`(${algo} * case when ${amm} = 'tinyman' and ${algo} >= ${sql.lit(WEIGHTED_FROM_MICRO)} then ${sql.lit(TINYMAN_WEIGHT)} else 1 end)`

/** Whether the pool in alias `p` is its token's main pool. */
export const MAIN_POOL = sql`not exists (select 1 from qwoop.market_pools x where x.asset_id = p.asset_id and x.pool <> p.pool
  and (${poolRank('x')}, x.pool) > (${poolRank('p')}, p.pool))`

/**
 * Records one market trade in one statement: the trade row, the six candle spans and the pool's
 * running totals. Everything after the insert reads its RETURNING, which is empty for a trade seen
 * before, so a round applied twice changes nothing. A candle opens at the pool's last price (the
 * chart stays continuous), and the pool's price, reserves and close only move forward in
 * (round, offset, event) order, whatever order the rows arrive in; a read of the pool's own state at
 * that round or later (recordPoolReads) is never undone by an older swap. A trade feeds the candles only
 * when its pool is the token's main pool (poolRank), so a chart never mixes two venues. A new swap of at least STREAM_DUST_MICRO, indexed
 * while recent, is also written to the outbox as 'market.trade' (the event stream), in the same
 * statement: nothing is published that was not recorded. Returns whether it was new.
 */
export async function recordMarketTrade(db: QwoopDb, t: MarketTrade): Promise<boolean> {
  const amm = t.amm ?? 'tinyman'
  // this pool as it is after the trade, against the token's other pools
  const held = t.reserve_algo !== null ? sql`${t.reserve_algo}::numeric` : sql`coalesce((select reserve_algo from qwoop.market_pools where pool = ${t.pool}), 0)::numeric`
  const charted = sql`not exists (select 1 from qwoop.market_pools x where x.asset_id = ${t.asset_id} and x.pool <> ${t.pool}
        and (${poolRank('x')}, x.pool::text) > (${rankOf(held, sql`${amm}::text`)}, ${t.pool}::text))`
  const spans = sql.join(CANDLE_SPANS.map(([s, secs]) => sql`(${s}::text, ${secs}::int)`))
  const newer = sql`(excluded.last_round, excluded.last_offset, excluded.last_event) > (p.last_round, p.last_offset, p.last_event)`
  // the state read from the chain already includes a swap of its round or before
  const fresh = sql`(${newer} and excluded.last_round > coalesce(p.reserves_round, 0))`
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
      select coalesce((select price from qwoop.market_pools where pool = ${t.pool} and coalesce(reserves_round, 0) < ${t.round}), ${t.price_after}::numeric) as price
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
        reserve_asset = case when ${fresh} then coalesce(excluded.reserve_asset, p.reserve_asset) else p.reserve_asset end,
        reserve_algo = case when ${fresh} then coalesce(excluded.reserve_algo, p.reserve_algo) else p.reserve_algo end,
        price = case when ${fresh} then excluded.price else p.price end,
        last_trade_at = case when ${newer} then excluded.last_trade_at else p.last_trade_at end,
        last_offset = case when ${newer} then excluded.last_offset else p.last_offset end,
        last_event = case when ${newer} then excluded.last_event else p.last_event end,
        last_round = greatest(p.last_round, excluded.last_round),
        first_round = least(p.first_round, excluded.first_round),
        first_trade_at = least(p.first_trade_at, excluded.first_trade_at),
        trades = p.trades + 1,
        volume_micro = p.volume_micro + excluded.volume_micro
      returning 1
    ), o as (
      insert into qwoop.outbox (topic, payload)
      select 'market.trade', jsonb_build_object(
        'txid', ${t.txid}::text, 'eventIndex', ${t.event_index}::int, 'pool', ${t.pool}::text, 'amm', ${amm}::text,
        'assetId', t.asset_id::text, 'round', t.round::text, 'offset', t.intra_round_offset, 'trader', ${t.trader}::text,
        'side', t.side, 'algo', t.algo_micro::text, 'tokens', ${t.tokens.toString()}::text, 'priceAfter', t.price_after::text,
        'via', ${t.via}::text, 'time', t.block_time)
      from t
      where t.algo_micro >= ${STREAM_DUST_MICRO} and t.block_time > now() - ${STREAM_MAX_AGE}
      returning 1
    )
    select (select count(*) from t)::int as inserted, (select count(*) from c)::int as candles, (select count(*) from p)::int as pools,
      (select count(*) from o)::int as published`.execute(db)
  return (r.rows[0]?.inserted ?? 0) > 0
}

/** A pool's own state, read from the chain. */
export interface PoolRead {
  pool: string
  app_id: bigint
  amm: 'tinyman' | 'pact'
  asset_id: bigint
  reserve_asset: bigint
  reserve_algo: bigint
  /** The round the state was read at: it holds every swap up to it. */
  round: bigint
}

/** A pool with less ALGO than this (1 ALGO) is not listed until it trades: most are emptied pools. */
export const LISTED_MIN_MICRO = 1_000_000n

/**
 * Writes what a read of the pools' own state found. A pool already listed takes the reserves and the price
 * they give, when the read is newer than its last swap (an emptied pool has no price). A pool not listed yet
 * is added when it is funded, with no trade: `first` marks the first full read, whose pools existed before
 * the Terminal knew them. Returns how many pools were added.
 */
export async function recordPoolReads(db: QwoopDb, reads: readonly PoolRead[], o: { first: boolean; at?: Date }): Promise<number> {
  const at = o.at ?? new Date()
  let added = 0
  for (let i = 0; i < reads.length; i += 500) {
    const part = reads.slice(i, i + 500)
    const r = await sql<{ added: boolean }>`
      with r as (
        select * from unnest(${part.map((p) => p.pool)}::text[], ${part.map((p) => p.app_id.toString())}::bigint[], ${part.map((p) => p.amm)}::text[],
          ${part.map((p) => p.asset_id.toString())}::bigint[], ${part.map((p) => p.reserve_asset.toString())}::numeric[], ${part.map((p) => p.reserve_algo.toString())}::bigint[],
          ${part.map((p) => (p.reserve_asset > 0n && p.reserve_algo > 0n ? priceDecimal(p.reserve_algo, p.reserve_asset) : null))}::numeric[], ${part.map((p) => p.round.toString())}::bigint[])
          as r(pool, app_id, amm, asset_id, reserve_asset, reserve_algo, price, round)
      )
      insert into qwoop.market_pools as p (pool, app_id, amm, asset_id, reserve_asset, reserve_algo, price, reserves_round, reserves_read_at, known_before_trade)
      select r.pool, r.app_id, r.amm, r.asset_id, r.reserve_asset, r.reserve_algo, r.price, r.round, ${at}, ${o.first} from r
      where (r.reserve_algo >= ${LISTED_MIN_MICRO} and r.reserve_asset > 0) or exists (select 1 from qwoop.market_pools k where k.pool = r.pool)
      on conflict (pool) do update set
        reserve_asset = excluded.reserve_asset, reserve_algo = excluded.reserve_algo, price = excluded.price,
        reserves_round = excluded.reserves_round, reserves_read_at = excluded.reserves_read_at
        where excluded.reserves_round >= p.last_round and excluded.reserves_round > coalesce(p.reserves_round, 0)
      returning (xmax = 0) as added`.execute(db)
    added += r.rows.filter((x) => x.added).length
  }
  return added
}

/** The assets of the listed pools whose parameters were never read (the enricher's queue): the traded first, then the deepest. */
export async function assetsToFetch(db: QwoopDb, limit = 50, tracked: readonly bigint[] = []): Promise<bigint[]> {
  const rows = await sql<{ asset_id: bigint }>`
    select p.asset_id from qwoop.market_pools p
    left join qwoop.market_assets a on a.asset_id = p.asset_id
    where a.asset_id is null
    group by p.asset_id
    order by max(p.last_trade_at) desc nulls last, max(p.reserve_algo) desc nulls last
    limit ${limit}`.execute(db)
  // assets followed whether or not they have a pool (the real-world ones): after the traded ones
  const ids = rows.rows.map((r) => r.asset_id)
  if (tracked.length === 0) return ids
  const have = new Set((await db.selectFrom('market_assets').select('asset_id').where('asset_id', 'in', [...tracked]).execute()).map((r) => r.asset_id))
  return [...ids, ...tracked.filter((t) => !have.has(t) && !ids.includes(t))].slice(0, limit)
}
