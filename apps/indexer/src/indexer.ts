import type { QwoopDb } from '@qwoop/db'
import type algosdk from 'algosdk'
import { Applier } from './apply.js'
import { type AppIds, decodeEvents, isTinymanSwap } from './events.js'
import type { SwapFeed } from './market.js'
import { type AppFilter, capWatermark, merge, scanApps } from './scan.js'

export interface IndexerOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  indexer: algosdk.Indexer
  apps: AppIds
  /** The round the oldest factory was created in: nothing before it can concern us (one watermark for all factories). */
  startRound: bigint
  /** Rounds per indexer catch-up request (backfill in pieces). */
  maxIndexerRoundsToSync?: number
  /** Watermark row in qwoop.indexer_state; one per deployment. The quiet lane's row is `${name}-quiet`. */
  name?: string
  /**
   * Which apps this indexer reads (default 'all'). main.ts splits them in two lanes with their own
   * watermarks: 'launchpad' (the factories, the locker, the Tinyman swaps: what a user waits for
   * after signing), read on every pass, and 'quiet' (the buybacks and the rewards: keeper pokes and
   * reward claims, which only the stats pages show; the claim screens read the chain), read every
   * QWOOP_QUIET_EVERY_S. The quiet lane never passes the launchpad lane's watermark, and starts where
   * the launchpad lane hands it over (see syncOnce), so no round of a quiet app is skipped.
   */
  lane?: 'all' | 'launchpad' | 'quiet'
  /**
   * Rounds to stay behind the tip the health check reports (default 0). Behind a load balancer the
   * search can land on a node a round or two behind the one that answered the health check; the
   * watermark must never pass rounds that node has not seen yet.
   */
  tipLagRounds?: number
  /**
   * Rounds before the watermark read again on every pass (default 8). Behind a load balancer a
   * search can land on a node that has not ingested the last rounds yet and miss their events;
   * reading the tail again picks them up. Applying a round twice changes nothing (apply.ts).
   */
  rescanRounds?: number
  /** The watermark's block time is re-read at most this often (default 30 s): one header read. */
  blockTimeEveryMs?: number
  /**
   * Wraps the write of a batch that has events (main.ts: the lock the holder snapshots take), so a
   * snapshot running in its own loop never straddles the write of a trade. Default: none.
   */
  applyLock?: <T>(fn: () => Promise<T>) => Promise<T>
  /**
   * Receives the Tinyman swaps each pass read (main.ts: the feed the Terminal's MarketIndexer takes
   * them from, so the same swaps are not downloaded twice). Published right after the search, before
   * the database write, so a failing write here never holds the Terminal back. Default: none.
   */
  swapFeed?: SwapFeed
}

export interface SyncResult {
  from: bigint
  to: bigint
  events: number
}

/**
 * One pass: from the stored watermark to the indexer's tip, everything through the indexer's
 * searches (scan.ts: one per app, every page, no block fetched from algod). The events and the new watermark are
 * written in one database transaction, so a crash at any point either keeps the whole batch or
 * none of it, and the next pass starts from the last committed watermark. Algorand has no reorgs:
 * a round in a block is final. Each pass also reads the last few rounds before the watermark
 * again (rescanRounds), in case a lagging node left their events out the first time.
 */
export class QwoopIndexer {
  private readonly applier = new Applier()
  private readonly name: string
  private readonly lane: 'all' | 'launchpad' | 'quiet'
  /** The quiet lane's watermark row (the launchpad lane seeds it, the quiet lane moves it). */
  private readonly quietName: string
  /** The launchpad lane's row: the quiet lane never reads past it. */
  private readonly leadName: string
  private blockTimeAt = 0

  constructor(private readonly o: IndexerOptions) {
    this.lane = o.lane ?? 'all'
    this.leadName = o.name ?? 'main'
    this.quietName = `${this.leadName}-quiet`
    this.name = this.lane === 'quiet' ? this.quietName : this.leadName
    // each pass starts rescanRounds before the watermark and syncs at most maxIndexerRoundsToSync
    // rounds: with no more than the rescan, a pass ends at or before the watermark it started from
    // and the watermark would go back, or never move
    const chunk = o.maxIndexerRoundsToSync ?? 5_000
    const rescan = Math.max(0, o.rescanRounds ?? 8)
    if (!Number.isSafeInteger(chunk) || chunk <= rescan) throw new Error(`maxIndexerRoundsToSync (${chunk}) must be more than rescanRounds (${rescan})`)
  }

  async watermark(): Promise<bigint> {
    const row = await this.o.db.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).executeTakeFirst()
    return row?.last_round ?? this.o.startRound - 1n
  }

  /** The indexer's own tip: never process a round it has not ingested, or it is lost for good. */
  async tip(): Promise<bigint> {
    const h = await this.o.indexer.makeHealthCheck().do()
    const t = BigInt(h.round) - BigInt(this.o.tipLagRounds ?? 0)
    return t > 0n ? t : 0n
  }

  get lag(): number {
    return this.o.tipLagRounds ?? 0
  }

  /**
   * Old outbox rows. The WebSocket reads the last seconds of it and the event stream replays at most
   * 2 hours, so the Terminal's trades (the bulk of it) go after 3 hours and the rest after a day.
   */
  async pruneOutbox(olderThanHours = 24, marketHours = 3): Promise<bigint> {
    const now = Date.now()
    const r = await this.o.db
      .deleteFrom('outbox')
      .where((eb) => eb.or([
        eb('created_at', '<', new Date(now - olderThanHours * 3_600_000)),
        eb.and([eb('topic', 'like', 'market.%'), eb('created_at', '<', new Date(now - marketHours * 3_600_000))]),
      ]))
      .executeTakeFirst()
    return r.numDeletedRows
  }

  /** Written on every pass of the loop, so a monitor can tell a stalled process from a quiet chain. */
  async heartbeat(): Promise<void> {
    await this.o.db.updateTable('indexer_state').set({ heartbeat_at: new Date() }).where('name', '=', this.name).execute()
  }

  /** The timestamp of a block the indexer has, or null when the node cannot answer right now. */
  private async blockTime(round: bigint): Promise<Date | null> {
    try {
      const b = await this.o.indexer.lookupBlock(round).headerOnly(true).do()
      return new Date(Number(b.timestamp) * 1_000)
    } catch {
      try {
        const b = await this.o.algod.block(round).headerOnly(true).do()
        return new Date(Number(b.block.header.timestamp) * 1_000)
      } catch {
        return null
      }
    }
  }

  /** The apps of this lane, one search each (the indexer's application-id takes a single id). */
  private filters(): AppFilter[] {
    const { factories, buyback, buybackV2, tinyman, rewards, rewardsV2, locker } = this.o.apps
    const all: { appId: bigint | undefined; quiet: boolean; test?: AppFilter['test'] }[] = [
      ...factories.map((appId) => ({ appId, quiet: false })),
      { appId: buyback, quiet: true },
      { appId: buybackV2, quiet: true },
      { appId: rewards, quiet: true },
      { appId: rewardsV2, quiet: true },
      { appId: locker, quiet: false },
      // every Tinyman swap in the range (the indexer cannot filter by pool); the applier keeps ours. Last: syncOnce hands its matches to the Terminal
      { appId: tinyman, quiet: false, test: (t) => isTinymanSwap(t.applicationTransaction?.applicationArgs) },
    ]
    const out: AppFilter[] = []
    for (const f of all) {
      if (f.appId === undefined || (this.lane === 'launchpad' && f.quiet) || (this.lane === 'quiet' && !f.quiet)) continue
      out.push(f.test === undefined ? { appId: f.appId } : { appId: f.appId, test: f.test })
    }
    return out
  }

  async syncOnce(): Promise<SyncResult> {
    const own = await this.o.db.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).executeTakeFirst()
    // the quiet lane starts only from the round the launchpad lane handed it (its first write seeds
    // the row with the watermark the old single pass had reached): never from scratch by itself
    if (this.lane === 'quiet' && own === undefined) return { from: this.o.startRound - 1n, to: this.o.startRound - 1n, events: 0 }
    const watermark = own?.last_round ?? this.o.startRound - 1n
    // the quiet lane reads no further than the launchpad lane's watermark: every launch an event
    // there may name is indexed first, and no health check is needed (that watermark was the tip)
    const tip = this.lane === 'quiet'
      ? ((await this.o.db.selectFrom('indexer_state').select('last_round').where('name', '=', this.leadName).executeTakeFirst())?.last_round ?? this.o.startRound - 1n)
      : await this.tip()
    if (tip <= watermark) return { from: watermark, to: watermark, events: 0 }
    // the tail is read again: events a lagging node missed last time are applied now (idempotent)
    const floor = this.o.startRound - 1n
    const rescan = BigInt(Math.max(0, this.o.rescanRounds ?? 8))
    const from = watermark - rescan > floor ? watermark - rescan : floor
    // every app of the lane is read in the same pass, so their events land in one transaction with the one watermark
    const filters = this.filters()
    const tinyman = this.o.apps.tinyman
    // rounds [first, tip], at most maxIndexerRoundsToSync of them
    const first = (from < watermark ? from : watermark) + 1n
    const chunk = BigInt(this.o.maxIndexerRoundsToSync ?? 5_000)
    const synced = tip - first + 1n > chunk ? first + chunk - 1n : tip
    const r = await scanApps(this.o.indexer, filters, first, synced)
    // the Terminal's share: every Tinyman swap of the rounds all the searches had seen
    const swaps = this.lane === 'quiet' || tinyman === undefined ? undefined : r.byFilter[filters.length - 1]
    if (this.o.swapFeed !== undefined && swaps !== undefined) this.o.swapFeed.publish(first, capWatermark(first - 1n, synced, r.upTo), merge([swaps]))
    const only = this.lane === 'all' ? undefined : new Set(filters.map((f) => f.appId))
    const events = decodeEvents(r.txns, this.o.apps, only)
    // never past a round the node behind any search answer had not ingested yet (scan.ts): the
    // rounds held back are read again next pass, and applying them twice changes nothing
    const next = capWatermark(watermark, synced, r.upTo)
    // the block time of the new watermark, for whoever must know the indexer has passed a moment
    // (the weekly cashback); read at most every blockTimeEveryMs, never blocking the sync
    let stamp: { block_round: bigint; block_time: Date } | null = null
    if (this.lane !== 'quiet' && next > watermark && Date.now() - this.blockTimeAt >= (this.o.blockTimeEveryMs ?? 30_000)) {
      const t = await this.blockTime(next)
      if (t !== null) {
        stamp = { block_round: next, block_time: t }
        this.blockTimeAt = Date.now()
      }
    }
    const write = () => this.o.db.transaction().execute(async (trx) => {
      // the row lock serialises two indexers pointed at the same database by mistake
      const current = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirst()
      if ((current?.last_round ?? this.o.startRound - 1n) !== watermark) throw new Error('watermark moved during the sync: another indexer is running')
      await this.applier.apply(trx, events)
      // the launchpad lane hands the quiet apps over at the round every app had been read to
      // (the stored watermark: the single pass of before, or this lane's own first one)
      if (this.lane === 'launchpad') {
        await trx.insertInto('indexer_state').values({ name: this.quietName, last_round: watermark, updated_at: new Date() }).onConflict((oc) => oc.column('name').doNothing()).execute()
      }
      await trx
        .insertInto('indexer_state')
        .values({ name: this.name, last_round: next, updated_at: new Date(), heartbeat_at: new Date(), ...stamp })
        .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: next, updated_at: new Date(), heartbeat_at: new Date(), ...stamp }))
        .execute()
    })
    // only a batch with events can mark holders due; a bare watermark move never waits for a snapshot
    await (events.length > 0 && this.o.applyLock !== undefined ? this.o.applyLock(write) : write())
    // the count is of what is new: the tail read again was applied before
    return { from: watermark + 1n, to: next, events: events.filter((e) => e.round > watermark).length }
  }

  /** Re-reads the whole history: the chain tables are derived data. */
  async rebuild(): Promise<void> {
    await this.o.db.transaction().execute(async (trx) => {
      for (const t of ['locks', 'theses', 'buyback_harvests', 'pokes', 'platform_sweeps', 'creator_claims', 'token_claims', 'harvests', 'graduations', 'holders', 'candles', 'trades', 'window_claims', 'window_settlements', 'window_deposits', 'curves', 'risk_scores', 'keeper_jobs', 'launches'] as const) {
        await trx.deleteFrom(t).execute()
      }
      // both lanes start again from the start round (the launchpad lane seeds the quiet one)
      await trx.deleteFrom('indexer_state').where('name', 'in', [this.leadName, this.quietName]).execute()
    })
  }
}
