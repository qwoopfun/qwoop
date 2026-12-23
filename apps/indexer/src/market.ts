import { type MarketTrade, type QwoopDb, assetsToFetch, priceDecimal, recordMarketTrade } from '@qwoop/db'
import type algosdk from 'algosdk'
import { decodeSwap, flatten, isTinymanSwap, signerOf } from './events.js'
import { type ChainTxn, capWatermark, matching, merge, searchApp } from './scan.js'

/** The Terminal's default rounds per catch-up request (QWOOP_MARKET_MAX_ROUNDS overrides it in main.ts). */
export const MARKET_MAX_ROUNDS = 300

export interface MarketIndexerOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  indexer: algosdk.Indexer
  /** Tinyman v2: every ASA/ALGO pool on it is read, whoever launched the token. */
  tinyman: bigint
  /** The first round read. Its own watermark: it can start before the launchpad's start round. */
  startRound: bigint
  /**
   * Rounds per indexer catch-up request (default 300). Kept small: a long first catch-up (days of
   * Tinyman swaps) is cut into short passes, so no single write holds a connection for minutes. The
   * Terminal runs in its own loop (main.ts), never holding the launchpad's indexing back.
   */
  maxIndexerRoundsToSync?: number
  /** Watermark row in qwoop.indexer_state (default 'market'). */
  name?: string
  /** Rounds to stay behind the indexer's tip (default 0); see QwoopIndexer. */
  tipLagRounds?: number
  /** Rounds before the watermark read again on every pass (default 8); see QwoopIndexer. */
  rescanRounds?: number
  /**
   * The Tinyman swaps the launchpad's pass already read (main.ts gives both indexers the same feed):
   * the rounds it holds are taken from it, not downloaded a second time. Default: none.
   */
  feed?: SwapFeed
  /** Assets followed whether or not they have a pool (packages/market REAL_ASSETS, mainnet only). Default: none. */
  tracked?: readonly bigint[]
}

const roundOf = (t: ChainTxn): bigint => t.confirmedRound ?? 0n

/**
 * The Tinyman swaps the launchpad's pass just read. QwoopIndexer searches every Tinyman swap (the
 * pools of graduated launches are among them) and the Terminal reads the very same search, so the
 * launchpad hands what it read over here and the Terminal takes the rounds it needs from it instead
 * of downloading them again.
 *
 * Only rounds every page of the launchpad's pass had seen are held (its lowest current-round), so
 * what the Terminal takes is complete. The feed is a hand-over, never a dependency: the Terminal
 * searches by itself whenever the feed does not hold the round it starts from, or has not been fed
 * for freshMs (a launchpad pass that fails before its search publishes nothing). Each indexer keeps
 * its own watermark; a failure of one never stops the other.
 */
export class SwapFeed {
  private from = 0n
  private to = -1n
  private txns: ChainTxn[] = []
  private fedAt = Number.NEGATIVE_INFINITY
  private readonly keep: bigint
  private readonly freshMs: number
  private readonly now: () => number

  constructor(o: { keepRounds?: bigint; freshMs?: number; now?: () => number } = {}) {
    this.keep = o.keepRounds ?? 1_000n
    this.freshMs = o.freshMs ?? 30_000
    this.now = o.now ?? Date.now
  }

  /** The rounds held, [from, to] (empty when to < from). */
  get held(): { from: bigint; to: bigint; txns: number } {
    return { from: this.from, to: this.to, txns: this.txns.length }
  }

  /**
   * A pass read every matching Tinyman transaction of rounds [from, to], all of it complete (`to`
   * is already no further than the pass's lowest current-round). A read that starts inside or right
   * after what is held extends it (it replaces the rounds it read again); any other starts afresh.
   */
  publish(from: bigint, to: bigint, txns: readonly ChainTxn[]): void {
    this.fedAt = this.now()
    if (to < from) return
    const fresh = txns.filter((t) => roundOf(t) >= from && roundOf(t) <= to)
    if (this.to >= this.from && from >= this.from && from <= this.to + 1n) {
      this.txns = [...this.txns.filter((t) => roundOf(t) < from), ...fresh, ...this.txns.filter((t) => roundOf(t) > to)]
      if (to > this.to) this.to = to
    } else {
      this.from = from
      this.to = to
      this.txns = fresh
    }
    // a long catch-up pass is not kept whole: only its last keepRounds
    if (this.to - this.from + 1n > this.keep) this.forget(this.to - this.keep + 1n)
  }

  /** Drops the rounds before `round` (the Terminal has them). */
  forget(round: bigint): void {
    if (round <= this.from) return
    this.from = round
    this.txns = this.txns.filter((t) => roundOf(t) >= round)
  }

  /**
   * The transactions of rounds [from, at most `last`], when the feed is fresh and holds `from`; `to`
   * is the last round given (below `from` when the feed holds nothing past it yet). Null otherwise.
   */
  take(from: bigint, last: bigint): { to: bigint; txns: ChainTxn[] } | null {
    if (this.now() - this.fedAt > this.freshMs) return null
    if (this.to < this.from || from < this.from || from > this.to + 1n) return null
    const to = last < this.to ? last : this.to
    return { to, txns: this.txns.filter((t) => roundOf(t) >= from && roundOf(t) <= to) }
  }
}

/**
 * A swap on an ASA/ALGO pool as a market trade, or null for anything else (an ASA/ASA pair, a swap
 * with nothing moved). Tinyman v2 orders a pair with the larger asset id first, so for an ASA/ALGO
 * pool asset 1 is the token and asset 2 is ALGO (id 0): reserve1 is the token's, reserve2 ALGO's.
 * The price after the swap comes from those reserves; without them, from the swap itself.
 */
export function marketTradeOf(
  tx: ChainTxn,
  at: { txid: string; round: bigint; offset: number; time: Date; signer: MarketTrade['signer'] },
  tinyman: bigint,
): MarketTrade | null {
  const swap = decodeSwap(tx)
  if (swap === null) return null
  const isBuy = swap.inputAsset === 0n && swap.outputAsset !== 0n
  const isSell = swap.outputAsset === 0n && swap.inputAsset !== 0n
  if (!isBuy && !isSell) return null
  const asset = isBuy ? swap.outputAsset : swap.inputAsset
  const algo = isBuy ? swap.inputAmount - swap.change : swap.outputAmount
  const tokens = isBuy ? swap.outputAmount : swap.inputAmount - swap.change
  if (algo <= 0n || tokens <= 0n) return null
  const reserves = swap.reserve1 !== null && swap.reserve2 !== null && swap.reserve1 > 0n && swap.reserve2 > 0n
  const note = tx.note ?? new Uint8Array()
  return {
    txid: at.txid,
    event_index: 0,
    pool: swap.pool,
    app_id: tinyman,
    asset_id: asset,
    round: at.round,
    intra_round_offset: at.offset,
    trader: tx.sender,
    side: isBuy ? 'buy' : 'sell',
    algo_micro: algo,
    tokens,
    price_after: reserves ? priceDecimal(swap.reserve2!, swap.reserve1!) : priceDecimal(algo, tokens),
    reserve_asset: reserves ? swap.reserve1 : null,
    reserve_algo: reserves ? swap.reserve2 : null,
    via: new TextDecoder().decode(note.subarray(0, 6)) === 'qwoop/' ? 'qwoop' : 'extern',
    signer: at.signer,
    block_time: at.time,
  }
}

/** Every market trade in what the Tinyman search matched, deduplicated, in chain order. */
export function decodeMarketTrades(txns: readonly ChainTxn[], tinyman: bigint): MarketTrade[] {
  const seen = new Set<string>()
  const out: MarketTrade[] = []
  for (const top of txns) {
    for (const tx of flatten(top)) {
      if (tx.applicationTransaction?.applicationId !== tinyman || seen.has(tx.id)) continue
      seen.add(tx.id)
      const t = marketTradeOf(
        tx,
        {
          txid: tx.id,
          round: tx.confirmedRound ?? top.confirmedRound ?? 0n,
          offset: tx.intraRoundOffset ?? top.intraRoundOffset ?? 0,
          time: new Date(Number(tx.roundTime ?? top.roundTime ?? 0) * 1000),
          signer: signerOf(top) ?? signerOf(tx),
        },
        tinyman,
      )
      if (t !== null) out.push(t)
    }
  }
  out.sort((a, b) => (a.round !== b.round ? (a.round < b.round ? -1 : 1) : a.intra_round_offset - b.intra_round_offset))
  return out
}

/**
 * The Terminal's indexer: every swap on every Tinyman v2 ASA/ALGO pool, into market_trades,
 * market_candles and market_pools, then the parameters of each asset it has not seen before. Its
 * own watermark (indexer_state 'market') and its own start round, so it can carry days of history
 * and a failure here never holds back the launchpad's indexer. Same rules as QwoopIndexer: the
 * trades and the watermark go in one transaction, a round applied twice changes nothing, and the
 * watermark never passes the lowest current-round of the search's pages (scan.ts). The rounds the
 * launchpad's pass already read come from the SwapFeed, when there is one.
 */
export class MarketIndexer {
  readonly name: string

  constructor(private readonly o: MarketIndexerOptions) {
    this.name = o.name ?? 'market'
  }

  async watermark(): Promise<bigint> {
    const row = await this.o.db.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).executeTakeFirst()
    return row?.last_round ?? this.o.startRound - 1n
  }

  async tip(): Promise<bigint> {
    const h = await this.o.indexer.makeHealthCheck().do()
    const t = BigInt(h.round) - BigInt(this.o.tipLagRounds ?? 0)
    return t > 0n ? t : 0n
  }

  async syncOnce(): Promise<{ from: bigint; to: bigint; trades: number; requests: number }> {
    const watermark = await this.watermark()
    const floor = this.o.startRound - 1n
    const rescan = BigInt(Math.max(0, this.o.rescanRounds ?? 8))
    const from = watermark - rescan > floor ? watermark - rescan : floor
    // rounds [first, synced], at most maxIndexerRoundsToSync of them
    const first = (from < watermark ? from : watermark) + 1n
    const chunk = BigInt(this.o.maxIndexerRoundsToSync ?? MARKET_MAX_ROUNDS)
    let matched: ChainTxn[]
    let next: bigint
    let requests = 0
    const fed = this.o.feed?.take(first, first + chunk - 1n) ?? null
    if (fed !== null) {
      // the launchpad's pass read these rounds: nothing to download (it has read no further yet: wait for it)
      if (fed.to <= watermark) return { from: watermark, to: watermark, trades: 0, requests }
      matched = merge([fed.txns])
      next = fed.to
    } else {
      const tip = await this.tip()
      requests++
      if (tip <= watermark) return { from: watermark, to: watermark, trades: 0, requests }
      const synced = tip - first + 1n > chunk ? first + chunk - 1n : tip
      const s = await searchApp(this.o.indexer, this.o.tinyman, first, synced)
      requests += s.requests
      matched = merge([matching(s.items, { appId: this.o.tinyman, test: (t) => isTinymanSwap(t.applicationTransaction?.applicationArgs) })])
      // never past a round the node behind any page had not ingested yet: those are read again next time
      next = capWatermark(watermark, synced, s.upTo)
    }
    const trades = decodeMarketTrades(matched, this.o.tinyman)
    let added = 0
    await this.o.db.transaction().execute(async (trx) => {
      const current = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirst()
      if ((current?.last_round ?? floor) !== watermark) throw new Error('market watermark moved during the sync: another indexer is running')
      for (const t of trades) if (await recordMarketTrade(trx, t)) added++
      await trx
        .insertInto('indexer_state')
        .values({ name: this.name, last_round: next, updated_at: new Date(), heartbeat_at: new Date() })
        .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: next, updated_at: new Date(), heartbeat_at: new Date() }))
        .execute()
    })
    // the feed keeps only what the next sync reads again (its rescan) or has not read yet
    this.o.feed?.forget(next - rescan + 1n)
    return { from: watermark, to: next, trades: added, requests }
  }

  /**
   * Reads the parameters of assets seen in trades but never fetched (name, decimals, the four role
   * addresses the safety signals read). A destroyed asset is stored as deleted. Returns how many.
   */
  async enrich(limit = 50): Promise<number> {
    let n = 0
    for (const id of await assetsToFetch(this.o.db, limit, this.o.tracked)) {
      let row
      try {
        const a = await this.o.algod.getAssetByID(id).do()
        const p = a.params
        if (p === undefined) continue
        const addr = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v))
        row = {
          asset_id: id,
          name: p.name ?? '',
          unit_name: p.unitName ?? '',
          decimals: Number(p.decimals),
          total: p.total.toString(),
          creator: addr(p.creator),
          manager: addr(p.manager),
          reserve: addr(p.reserve),
          freeze: addr(p.freeze),
          clawback: addr(p.clawback),
          default_frozen: p.defaultFrozen ?? false,
          url: p.url ?? '',
        }
      } catch (e) {
        // only a 404 means the asset is gone; anything else is retried on the next pass
        if ((e as { status?: number }).status !== 404 && !/404|not found/i.test((e as Error).message)) continue
        row = { asset_id: id, decimals: 0, total: '0', creator: null, manager: null, reserve: null, freeze: null, clawback: null, deleted: true }
      }
      await this.o.db.insertInto('market_assets').values(row).onConflict((oc) => oc.column('asset_id').doNothing()).execute()
      n++
    }
    return n
  }

  /**
   * The market cap's supply in circulation: reads what each token's reserve address holds, for the
   * listed tokens never read and the ones traded in the last 7 days (and the tracked assets) whose balance is older than RESERVE_REFRESH_MS, the
   * stalest first. One node call each; an address not opted in holds 0. Returns how many were read.
   */
  async refreshReserves(limit = 25, now = new Date()): Promise<number> {
    const due = await this.o.db
      .selectFrom('market_assets as a')
      .select(['a.asset_id', 'a.reserve'])
      .where('a.reserve', 'is not', null)
      .where('a.deleted', '=', false)
      .where((eb) => eb.or([eb('a.reserve_balance_at', 'is', null), eb('a.reserve_balance_at', '<', new Date(now.getTime() - RESERVE_REFRESH_MS))]))
      .where((eb) => eb.or([...(this.o.tracked?.length ? [eb('a.asset_id', 'in', [...this.o.tracked])] : []), eb.exists(eb.selectFrom('market_pools as p').select('p.pool').whereRef('p.asset_id', '=', 'a.asset_id').where((w) => w.or([w('a.reserve_balance_at', 'is', null), w('p.last_trade_at', '>=', new Date(now.getTime() - 7 * 86_400_000))])))]))
      .orderBy('a.reserve_balance_at', (o) => o.asc().nullsFirst())
      .limit(limit)
      .execute()
    let n = 0
    for (const r of due) {
      let balance: bigint
      try {
        balance = BigInt((await this.o.algod.accountAssetInformation(r.reserve as string, r.asset_id).do()).assetHolding?.amount ?? 0n)
      } catch (e) {
        // not opted in (or the account is gone): it holds none; anything else is retried later
        if ((e as { status?: number }).status !== 404 && !/404|not found|not opted/i.test((e as Error).message)) continue
        balance = 0n
      }
      await this.o.db.updateTable('market_assets').set({ reserve_balance: balance.toString(), reserve_balance_at: now }).where('asset_id', '=', r.asset_id).execute()
      n++
    }
    return n
  }
}

/** How old a reserve balance may get before it is read again (6 hours). */
export const RESERVE_REFRESH_MS = 6 * 3_600_000

/**
 * How long the Terminal keeps its rows. Most Tinyman swaps are arbitrage bots (~70,000 a day on
 * mainnet, 5 Dec 2026), so trades older than a month go; the short candles go sooner, the hourly
 * and daily ones stay (they are what a chart of an old token needs).
 */
export const MARKET_RETENTION = {
  tradesDays: 30,
  candleDays: { '1m': 2, '5m': 7, '15m': 30, '4h': 365 } as Record<string, number>,
}

/** Deletes the rows past MARKET_RETENTION. Returns how many trades and candles went. */
export async function pruneMarket(db: QwoopDb, now = new Date()): Promise<{ trades: bigint; candles: bigint }> {
  const day = 86_400_000
  // a swap made through Qwoop's own Terminal (via 'qwoop') is kept for good: it is our fee history and what
  // /stats counts all-time; only other apps' swaps age out
  const t = await db
    .deleteFrom('market_trades')
    .where('block_time', '<', new Date(now.getTime() - MARKET_RETENTION.tradesDays * day))
    .where('via', '=', 'extern')
    .executeTakeFirst()
  let candles = 0n
  for (const [span, days] of Object.entries(MARKET_RETENTION.candleDays)) {
    const r = await db.deleteFrom('market_candles').where('span', '=', span as never).where('start_at', '<', new Date(now.getTime() - days * day)).executeTakeFirst()
    candles += r.numDeletedRows
  }
  return { trades: t.numDeletedRows, candles }
}

/** The round `days` ago from the tip, at Algorand's ~2.8 s per round: where a fresh Terminal starts. */
export function roundsAgo(tip: bigint, days: number): bigint {
  const back = BigInt(Math.round((days * 86_400) / 2.8))
  return tip > back ? tip - back : 1n
}

