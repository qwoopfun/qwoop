import { ReadFailed } from '@qwoop/asa-risk'
import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'

/** What the Locker and a launch's factory keep for their owners at one round (custodyAt). */
export interface CustodyRead {
  /** Qwoop's indexer had reached the round in the snapshot read. */
  caughtUp: boolean
  /** The last round Qwoop's indexer had read, in that snapshot. */
  indexedRound: bigint
  /** The Locker has ever held a lock on the asset, open or withdrawn, as far as the indexer has read. */
  everLocked: boolean
  /** A Window or curve trade changed the launch's in-app tokens after the round. */
  moved: boolean
  /** Open Locker locks by owner. */
  locks: Map<string, bigint>
  /** For a Qwoop launch: what its factory kept for each owner (curve tokens not claimed yet, the creator's launch lock). */
  unclaimed: Map<string, bigint>
}

export interface LockerRef {
  lockerAppId: bigint | undefined
  /** The Locker's application address (its own rows are never an owner). */
  lockerAddress: string | null
}

/**
 * What the Locker and (for a Qwoop launch) its factory kept for each owner at `round`, all read in one
 * database snapshot: locks made by then and not withdrawn by then, and each owner's in-app tokens
 * now with the claims made after `round` added back. `caughtUp` says Qwoop's indexer had reached
 * `round` in that snapshot; `moved` that a Window or curve trade changed in-app tokens after it.
 */
export const custodyAt = (db: QwoopDb, o: LockerRef, assetId: bigint, launch: { factory: bigint; launchId: bigint } | null, round: bigint): Promise<CustodyRead> =>
  db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const indexed = (await trx.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirst())?.last_round ?? 0n
      const everLocked =
        o.lockerAppId !== undefined && (await trx.selectFrom('locks').select('asset_id').where('locker_app_id', '=', o.lockerAppId).where('asset_id', '=', assetId).limit(1).executeTakeFirst()) !== undefined
      const locks =
        o.lockerAppId === undefined
          ? []
          : await trx
              .selectFrom('locks')
              .select(['owner', sql<string>`sum(amount)::text`.as('amount')])
              .where('locker_app_id', '=', o.lockerAppId)
              .where('asset_id', '=', assetId)
              .where('lock_round', '<=', round)
              // not withdrawn, or withdrawn only after that round
              .where((eb) => eb.or([eb('withdrawn_at', 'is', null), eb('withdraw_round', '>', round)]))
              .where('owner', '!=', o.lockerAddress ?? '')
              .where('amount', '>', '0')
              .groupBy('owner')
              // the biggest locks: enough for any top list, bounded however many small locks there are
              .orderBy(sql`sum(amount)`, 'desc')
              .limit(500)
              .execute()
      let unclaimed: { address: string; amount: string }[] = []
      let moved = false
      if (launch !== null) {
        const { factory, launchId } = launch
        unclaimed = (
          await sql<{ address: string; amount: string }>`
            with now as (
              select address, balance + locked as amount from qwoop.holders
              where factory_app_id = ${factory} and launch_id = ${launchId} and kind = 'wallet' and balance + locked > 0
            ),
            later as (
              select holder as address, sum(amount) as amount from qwoop.token_claims
              where factory_app_id = ${factory} and launch_id = ${launchId} and round > ${round} group by holder
            )
            select address, (coalesce(now.amount, 0) + coalesce(later.amount, 0))::text as amount
            from now full join later using (address)
            order by coalesce(now.amount, 0) + coalesce(later.amount, 0) desc, address limit 500`.execute(trx)
        ).rows
        // a Window or curve trade moves in-app tokens too (only before graduation; rare on the Terminal)
        moved =
          (
            await sql<{ x: number }>`
              select 1 as x from qwoop.trades where factory_app_id = ${factory} and launch_id = ${launchId} and round > ${round} and phase <> 'pool'
              union all
              select 1 from qwoop.window_claims where factory_app_id = ${factory} and launch_id = ${launchId} and round > ${round}
              limit 1`.execute(trx)
          ).rows.length > 0
      }
      return {
        caughtUp: indexed >= round,
        indexedRound: indexed,
        everLocked,
        moved,
        locks: new Map(locks.map((x) => [x.owner, BigInt(x.amount)])),
        unclaimed: new Map(unclaimed.map((x) => [x.address, BigInt(x.amount)])),
      }
    })

/** One custodian as the risk scanner takes it (packages/asa-risk ChainReader.getCustody). */
export interface ScanCustodian {
  locker: string
  owners: Map<string, bigint>
  source: string
}

/** Shown with the facts custody feeds: the owners come from Qwoop's database, not from algod. */
export const CUSTODY_SOURCE = "Qwoop's indexer"

export interface ScanCustodyDeps {
  /** The Qwoop launch of an asset (factory and launch id), or null for any other token. */
  launchOf(assetId: bigint): Promise<{ factory: bigint; launchId: bigint } | null>
  readAt(assetId: bigint, launch: { factory: bigint; launchId: bigint } | null, round: bigint): Promise<CustodyRead>
  lockerAddress: string | null
  factoryAddress(factory: bigint): string
  /**
   * How long, and how many times, to wait for Qwoop's indexer to reach the round when it is one round
   * behind (a round is ~2.8 s). The scan reads the chain meanwhile, so a short wait costs it little;
   * further behind than one round it does not wait at all.
   */
  waitMs?: number
  tries?: number
}

/**
 * The risk scanner's getCustody over Qwoop's database: the Locker's open locks and, for a Qwoop launch,
 * what its factory keeps for each buyer, as of the round the scanner read the holder list at. When the
 * database cannot answer for that round (Qwoop's indexer is behind it, or the launch's in-app tokens
 * moved after it) it throws ReadFailed, and the scanner marks the facts that needed it partial.
 * A launch's factory is always listed, empty or not: its tokens beyond those owners are the curve's
 * unsold reserve, which belongs to no one.
 */
export function scanCustody(d: ScanCustodyDeps): (assetId: bigint, round: bigint) => Promise<ScanCustodian[]> {
  return async (assetId, round) => {
    const launch = await d.launchOf(assetId)
    let read = await d.readAt(assetId, launch, round)
    // no launch and never a lock: nothing to wait for. A lock made in rounds not indexed yet would
    // show as Locker tokens whose owner is not said, never as anyone's twice
    if (launch === null && !read.everLocked) return []
    for (let i = 0; !read.caughtUp && read.indexedRound + 1n >= round && i < (d.tries ?? 1); i++) {
      await new Promise((ok) => setTimeout(ok, d.waitMs ?? 600))
      read = await d.readAt(assetId, launch, round)
    }
    if (!read.caughtUp) throw new ReadFailed(`Qwoop's indexer has not reached round ${round}`)
    if (read.moved) throw new ReadFailed(`the launch's in-app tokens moved after round ${round}`)
    const out: ScanCustodian[] = []
    if (d.lockerAddress !== null && read.locks.size > 0) out.push({ locker: d.lockerAddress, owners: read.locks, source: CUSTODY_SOURCE })
    if (launch !== null) out.push({ locker: d.factoryAddress(launch.factory), owners: read.unclaimed, source: CUSTODY_SOURCE })
    return out
  }
}
