import { CANDLE_SPANS, type CandleSpan, type MarketTrade, type QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'
import { MARKET_RETENTION } from './market.js'

/**
 * The Terminal's history from before its live start: the candles of the days the live indexer never
 * read, so an old token's chart shows more than the hours since the indexer started.
 *
 * Why not just move the live watermark back: the live writer opens every candle at the pool's
 * current price and only moves prices forward, so an older swap arriving later would get the
 * current price as its open, and the live Terminal would sit hours behind while it caught up. This
 * builds the old candles in memory, in chain order, and writes them once, in one transaction, under
 * the live ones: a bucket both cover keeps the live close and takes the older open, high, low and
 * volume. Trades themselves are not stored (the chart needs candles; the trade list stays live), and
 * only tokens the Terminal already lists get candles. A run is recorded in indexer_state
 * ('market_backfill'), and a second run refuses, so volumes are never counted twice.
 */
export const BACKFILL_STATE = 'market_backfill'

export interface BackfillCandle {
  asset_id: bigint
  span: CandleSpan
  start_at: Date
  open: string
  high: string
  low: string
  close: string
  volume_micro: bigint
  buys: number
  sells: number
  last_round: bigint
  last_offset: number
  last_event: number
}

/** Compares two non-negative decimal strings ("12.5", "0.000031"): -1, 0 or 1. */
export function cmpDec(a: string, b: string): number {
  const [ai = '0', af = ''] = a.split('.')
  const [bi = '0', bf = ''] = b.split('.')
  const ia = ai.replace(/^0+(?=\d)/, '')
  const ib = bi.replace(/^0+(?=\d)/, '')
  if (ia.length !== ib.length) return ia.length < ib.length ? -1 : 1
  if (ia !== ib) return ia < ib ? -1 : 1
  const n = Math.max(af.length, bf.length)
  const fa = af.padEnd(n, '0')
  const fb = bf.padEnd(n, '0')
  return fa === fb ? 0 : fa < fb ? -1 : 1
}

/** Whether a candle of `span` starting at `startAt` is still inside MARKET_RETENTION at `now`. */
export function keptAt(now: Date): (span: CandleSpan, startAt: Date) => boolean {
  return (span, startAt) => {
    const days = MARKET_RETENTION.candleDays[span]
    return days === undefined || startAt.getTime() >= now.getTime() - days * 86_400_000
  }
}

/**
 * Builds the candles of a stream of trades, chunk by chunk in chain order (a chunk is sorted here),
 * for the assets in `assets` only and the spans `keep` accepts, so days of swaps never sit in memory
 * at once. A candle opens at the asset's previous price (the chart stays continuous), its first
 * trade's own price for the very first one, like the live writer.
 */
export class CandleBuilder {
  private readonly prev = new Map<bigint, string>()
  private readonly out = new Map<string, BackfillCandle>()
  private readonly first = new Map<string, { round: bigint; at: Date }>()
  trades = 0

  constructor(
    private readonly assets: ReadonlySet<bigint>,
    private readonly keep: (span: CandleSpan, startAt: Date) => boolean,
  ) {}

  add(chunk: readonly MarketTrade[]): void {
    const sorted = chunk
      .filter((t) => this.assets.has(t.asset_id))
      .sort((a, b) => (a.round !== b.round ? (a.round < b.round ? -1 : 1) : a.intra_round_offset !== b.intra_round_offset ? a.intra_round_offset - b.intra_round_offset : a.event_index - b.event_index))
    const seen = new Set<string>()
    for (const t of sorted) {
      // chunks cover rounds that do not overlap, and the decoder drops a transaction seen twice
      if (seen.has(`${t.txid}|${t.event_index}`)) continue
      seen.add(`${t.txid}|${t.event_index}`)
      this.trades++
      if (!this.first.has(t.pool)) this.first.set(t.pool, { round: t.round, at: t.block_time })
      const p = t.price_after
      const before = this.prev.get(t.asset_id) ?? p
      const secs = Math.floor(t.block_time.getTime() / 1000)
      for (const [span, size] of CANDLE_SPANS) {
        const startAt = new Date(Math.floor(secs / size) * size * 1000)
        if (!this.keep(span, startAt)) continue
        const key = `${t.asset_id}|${span}|${startAt.getTime()}`
        const c = this.out.get(key)
        if (c === undefined) {
          this.out.set(key, {
            asset_id: t.asset_id,
            span,
            start_at: startAt,
            open: before,
            high: cmpDec(before, p) >= 0 ? before : p,
            low: cmpDec(before, p) <= 0 ? before : p,
            close: p,
            volume_micro: t.algo_micro,
            buys: t.side === 'buy' ? 1 : 0,
            sells: t.side === 'sell' ? 1 : 0,
            last_round: t.round,
            last_offset: t.intra_round_offset,
            last_event: t.event_index,
          })
        } else {
          if (cmpDec(p, c.high) > 0) c.high = p
          if (cmpDec(p, c.low) < 0) c.low = p
          c.close = p
          c.volume_micro += t.algo_micro
          if (t.side === 'buy') c.buys++
          else c.sells++
          c.last_round = t.round
          c.last_offset = t.intra_round_offset
          c.last_event = t.event_index
        }
      }
      this.prev.set(t.asset_id, p)
    }
  }

  get size(): number {
    return this.out.size
  }

  candles(): BackfillCandle[] {
    return [...this.out.values()]
  }

  /** The first trade of each pool, for market_pools' first_round and first_trade_at. */
  firsts(): Map<string, { round: bigint; at: Date }> {
    return new Map(this.first)
  }
}

/** The candles of `trades` at once (see CandleBuilder). */
export function backfillCandles(trades: readonly MarketTrade[], assets: ReadonlySet<bigint>, keep: (span: CandleSpan, startAt: Date) => boolean): BackfillCandle[] {
  const b = new CandleBuilder(assets, keep)
  b.add(trades)
  return b.candles()
}

/** Where the live data starts: the oldest live trade's round, null when there is none yet. */
export async function liveStartRound(db: QwoopDb): Promise<bigint | null> {
  const r = await db.selectFrom('market_trades').select((eb) => eb.fn.min('round').as('round')).executeTakeFirst()
  return r?.round === null || r?.round === undefined ? null : BigInt(r.round)
}

/** The assets the Terminal lists (it lists the pools it has a row for). */
export async function listedAssets(db: QwoopDb): Promise<Set<bigint>> {
  const rows = await db.selectFrom('market_pools').select('asset_id').execute()
  return new Set(rows.map((r) => BigInt(r.asset_id)))
}

const BATCH = 1_000

/**
 * Writes the candles under the live ones and moves each pool's first trade back, in one transaction,
 * and records the run. Refuses when a run was recorded before, or when a candle's last trade is not
 * older than `liveStart` (the backfill must end before the live data begins).
 */
export async function writeBackfill(
  db: QwoopDb,
  candles: readonly BackfillCandle[],
  firsts: ReadonlyMap<string, { round: bigint; at: Date }>,
  range: { from: bigint; to: bigint; liveStart: bigint },
): Promise<{ candles: number; pools: number }> {
  if (range.to >= range.liveStart) throw new Error(`the backfill must end before the live start (to ${range.to}, live start ${range.liveStart})`)
  for (const c of candles) if (c.last_round >= range.liveStart) throw new Error(`a candle of asset ${c.asset_id} reaches round ${c.last_round}, inside the live data`)
  return db.transaction().execute(async (trx) => {
    const done = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', BACKFILL_STATE).forUpdate().executeTakeFirst()
    if (done !== undefined) throw new Error(`a backfill already ran (up to round ${done.last_round}): a second one would count volumes twice`)
    for (let i = 0; i < candles.length; i += BATCH) {
      const part = candles.slice(i, i + BATCH)
      await trx
        .insertInto('market_candles')
        .values(
          part.map((c) => ({
            asset_id: c.asset_id,
            span: c.span,
            start_at: c.start_at,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume_micro: c.volume_micro.toString(),
            buys: c.buys,
            sells: c.sells,
            last_round: c.last_round,
            last_offset: c.last_offset,
            last_event: c.last_event,
          })),
        )
        // a bucket the live indexer also wrote: the live row is newer, so its close and last trade stay
        .onConflict((oc) =>
          oc.columns(['asset_id', 'span', 'start_at']).doUpdateSet({
            open: sql`excluded.open`,
            high: sql`greatest(market_candles.high, excluded.high)`,
            low: sql`least(market_candles.low, excluded.low)`,
            volume_micro: sql`market_candles.volume_micro + excluded.volume_micro`,
            buys: sql`market_candles.buys + excluded.buys`,
            sells: sql`market_candles.sells + excluded.sells`,
          }),
        )
        .execute()
    }
    let pools = 0
    for (const [pool, f] of firsts) {
      const r = await trx
        .updateTable('market_pools')
        .set({ first_round: sql`least(first_round, ${f.round})`, first_trade_at: sql`least(first_trade_at, ${f.at})` })
        .where('pool', '=', pool)
        .executeTakeFirst()
      pools += Number(r.numUpdatedRows)
    }
    await trx.insertInto('indexer_state').values({ name: BACKFILL_STATE, last_round: range.to, updated_at: new Date(), heartbeat_at: new Date() }).execute()
    return { candles: candles.length, pools }
  })
}
