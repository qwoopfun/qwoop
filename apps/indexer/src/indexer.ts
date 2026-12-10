import { getSubscribedTransactions } from '@algorandfoundation/algokit-subscriber'
import type { NamedTransactionFilter } from '@algorandfoundation/algokit-subscriber/types/subscription'
import type { QwoopDb } from '@qwoop/db'
import type algosdk from 'algosdk'
import { Applier } from './apply.js'
import { type AppIds, decodeEvents, isTinymanSwap } from './events.js'

export interface IndexerOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  indexer: algosdk.Indexer
  apps: AppIds
  /** The round the oldest factory was created in: nothing before it can concern us (one watermark for all factories). */
  startRound: bigint
  /** Rounds per indexer catch-up request (backfill in pieces). */
  maxIndexerRoundsToSync?: number
  /** Watermark row in qwoop.indexer_state; one per deployment. */
  name?: string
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
}

export interface SyncResult {
  from: bigint
  to: bigint
  events: number
}

/**
 * One pass: from the stored watermark to the indexer's tip, everything through the indexer
 * (maxRoundsToSync 0: no block is ever fetched from algod). The events and the new watermark are
 * written in one database transaction, so a crash at any point either keeps the whole batch or
 * none of it, and the next pass starts from the last committed watermark. Algorand has no reorgs:
 * a round in a block is final. Each pass also reads the last few rounds before the watermark
 * again (rescanRounds), in case a lagging node left their events out the first time.
 */
export class QwoopIndexer {
  private readonly applier = new Applier()
  private readonly name: string
  private blockTimeAt = 0

  constructor(private readonly o: IndexerOptions) {
    this.name = o.name ?? 'main'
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

  /** Old outbox rows: the WebSocket only reads the last seconds of it. */
  async pruneOutbox(olderThanHours = 24): Promise<bigint> {
    const r = await this.o.db.deleteFrom('outbox').where('created_at', '<', new Date(Date.now() - olderThanHours * 3_600_000)).executeTakeFirst()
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

  async syncOnce(): Promise<SyncResult> {
    const watermark = await this.watermark()
    const tip = await this.tip()
    if (tip <= watermark) return { from: watermark, to: watermark, events: 0 }
    // the tail is read again: events a lagging node missed last time are applied now (idempotent)
    const floor = this.o.startRound - 1n
    const rescan = BigInt(Math.max(0, this.o.rescanRounds ?? 8))
    const from = watermark - rescan > floor ? watermark - rescan : floor
    // One filter per app: the subscriber passes `application-id` to the indexer only for a single
    // id, and a list would make it page through every transaction of every round. Every factory is
    // read in the same pass, so their events land in one transaction with the one watermark.
    const { factories, buyback, buybackV2, tinyman, rewards, rewardsV2, locker } = this.o.apps
    const filters: NamedTransactionFilter[] = [
      ...factories.map((appId) => ({ name: `factory:${appId}`, filter: { appId } })),
      { name: 'buyback', filter: { appId: buyback } },
    ]
    if (buybackV2 !== undefined) filters.push({ name: 'buyback-v2', filter: { appId: buybackV2 } })
    if (rewards !== undefined) filters.push({ name: 'rewards', filter: { appId: rewards } })
    if (rewardsV2 !== undefined) filters.push({ name: 'rewards-v2', filter: { appId: rewardsV2 } })
    if (locker !== undefined) filters.push({ name: 'locker', filter: { appId: locker } })
    // every Tinyman swap in the range (the indexer cannot filter by pool); the applier keeps ours
    if (tinyman !== undefined) filters.push({ name: 'pools', filter: { appId: tinyman, customFilter: (t) => isTinymanSwap(t.applicationTransaction?.applicationArgs) } })
    const r = await getSubscribedTransactions(
      {
        filters,
        watermark: from < watermark ? from : watermark,
        currentRound: tip,
        syncBehaviour: 'catchup-with-indexer',
        maxRoundsToSync: 0,
        maxIndexerRoundsToSync: this.o.maxIndexerRoundsToSync ?? 5_000,
      },
      this.o.algod,
      this.o.indexer,
    )
    const events = decodeEvents(r.subscribedTransactions, this.o.apps)
    // the block time of the new watermark, for whoever must know the indexer has passed a moment
    // (the weekly cashback); read at most every blockTimeEveryMs, never blocking the sync
    let stamp: { block_round: bigint; block_time: Date } | null = null
    if (Date.now() - this.blockTimeAt >= (this.o.blockTimeEveryMs ?? 30_000)) {
      const t = await this.blockTime(r.newWatermark)
      if (t !== null) {
        stamp = { block_round: r.newWatermark, block_time: t }
        this.blockTimeAt = Date.now()
      }
    }
    const write = () => this.o.db.transaction().execute(async (trx) => {
      // the row lock serialises two indexers pointed at the same database by mistake
      const current = await trx.selectFrom('indexer_state').select('last_round').where('name', '=', this.name).forUpdate().executeTakeFirst()
      if ((current?.last_round ?? this.o.startRound - 1n) !== watermark) throw new Error('watermark moved during the sync: another indexer is running')
      await this.applier.apply(trx, events)
      await trx
        .insertInto('indexer_state')
        .values({ name: this.name, last_round: r.newWatermark, updated_at: new Date(), heartbeat_at: new Date(), ...stamp })
        .onConflict((oc) => oc.column('name').doUpdateSet({ last_round: r.newWatermark, updated_at: new Date(), heartbeat_at: new Date(), ...stamp }))
        .execute()
    })
    // only a batch with events can mark holders due; a bare watermark move never waits for a snapshot
    await (events.length > 0 && this.o.applyLock !== undefined ? this.o.applyLock(write) : write())
    // the count is of what is new: the tail read again was applied before
    return { from: watermark + 1n, to: r.newWatermark, events: events.filter((e) => e.round > watermark).length }
  }

  /** Re-reads the whole history: the chain tables are derived data. */
  async rebuild(): Promise<void> {
    await this.o.db.transaction().execute(async (trx) => {
      for (const t of ['locks', 'theses', 'buyback_harvests', 'pokes', 'platform_sweeps', 'creator_claims', 'token_claims', 'harvests', 'graduations', 'holders', 'candles', 'trades', 'window_claims', 'window_settlements', 'window_deposits', 'curves', 'risk_scores', 'keeper_jobs', 'launches'] as const) {
        await trx.deleteFrom(t).execute()
      }
      await trx.deleteFrom('indexer_state').where('name', '=', this.name).execute()
    })
  }
}
