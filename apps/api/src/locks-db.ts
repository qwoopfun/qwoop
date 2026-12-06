import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'

/**
 * Reads of qwoop.locks (QwoopLocker's time-locks, written by the indexer). Kept apart from the
 * routes so the positions route (routes/public.ts) can add a wallet's locked tokens without
 * importing the locks routes.
 */

/** A wallet's tokens in open locks, per Qwoop launch (locks of other ASAs are not positions). */
export interface LockedLaunchPosition {
  factory_app_id: bigint
  launch_id: bigint
  asset_id: bigint
  name: string
  unit_name: string
  status: string
  price: string
  /** Base units in this wallet's open locks of the launch's token. */
  locked: bigint
}

export async function lockedLaunchPositions(db: QwoopDb, lockerAppId: bigint, owner: string): Promise<LockedLaunchPosition[]> {
  const rows = await db
    .selectFrom('locks')
    .innerJoin('launches', 'launches.asset_id', 'locks.asset_id')
    .innerJoin('curves', (j) => j.onRef('curves.factory_app_id', '=', 'launches.factory_app_id').onRef('curves.launch_id', '=', 'launches.launch_id'))
    .select([
      'launches.factory_app_id', 'launches.launch_id', 'launches.asset_id', 'launches.name', 'launches.unit_name', 'launches.status',
      sql<string>`curves.price::text`.as('price'),
      // a launch's supply fits in bigint (1B tokens, 6 decimals), so the sum does too
      sql<string>`sum(locks.amount)::text`.as('locked'),
    ])
    .where('locks.locker_app_id', '=', lockerAppId)
    .where('locks.owner', '=', owner)
    .where('locks.withdrawn_at', 'is', null)
    .groupBy(['launches.factory_app_id', 'launches.launch_id', 'launches.asset_id', 'launches.name', 'launches.unit_name', 'launches.status', 'curves.price'])
    .execute()
  return rows.map((r) => ({ ...r, locked: BigInt(r.locked) }))
}

/**
 * The positions of a wallet with its locker tokens added: `locked` counts both the creator's tokens
 * locked in the curve and the wallet's open locks in the locker (`lockerLocked`, also on its own). A
 * token whose every unit is in the locker still shows, with 0 on the curve and in the wallet.
 */
export function withLocker<P extends { factoryAppId: bigint; launchId: bigint; locked: bigint }>(
  positions: P[],
  inLocker: LockedLaunchPosition[],
  fresh: (l: LockedLaunchPosition) => P,
): (P & { lockerLocked: bigint })[] {
  const byLaunch = new Map(inLocker.map((l) => [`${l.factory_app_id}:${l.launch_id}`, l]))
  const out = positions.map((p) => {
    const l = byLaunch.get(`${p.factoryAppId}:${p.launchId}`)
    byLaunch.delete(`${p.factoryAppId}:${p.launchId}`)
    const lockerLocked = l?.locked ?? 0n
    return { ...p, locked: p.locked + lockerLocked, lockerLocked }
  })
  for (const l of byLaunch.values()) out.push({ ...fresh(l), locked: l.locked, lockerLocked: l.locked })
  return out
}
