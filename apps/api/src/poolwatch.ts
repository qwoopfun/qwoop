import type { QwoopDb } from '@qwoop/db'

/**
 * What the reserve watch (apps/indexer/src/poolwatch.ts) found, as the API uses it: an alert on one
 * pool is shown for ALERT_SHOWN_MS and stops buys into that pool for as long; ALARM_POOLS alerts in
 * the last hour is a Tinyman-wide alarm and stops buys into every pool. Sells are never stopped: a
 * holder can always leave.
 */
export const ALERT_SHOWN_MS = 7 * 86_400_000
export const ALARM_WINDOW_MS = 3_600_000
export const ALARM_POOLS = 3

export interface PoolAlertView {
  readonly at: number
  readonly dropBps: number
}

/** An alert as the site shows it: unix seconds and the fall, or null when none (or too old). */
export function alertView(at: Date | null, dropBps: number | null, now = Date.now()): PoolAlertView | null {
  if (at === null || dropBps === null || now - at.getTime() > ALERT_SHOWN_MS) return null
  return { at: Math.floor(at.getTime() / 1000), dropBps }
}

/** Whether the reserve watch saw enough pools fall in the last hour to hold every buy. */
export async function tinymanAlarm(db: QwoopDb, now = new Date()): Promise<boolean> {
  const r = await db
    .selectFrom('market_pool_watch')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('alert_at', '>=', new Date(now.getTime() - ALARM_WINDOW_MS))
    .executeTakeFirst()
  return Number(r?.n ?? 0) >= ALARM_POOLS
}

/** The alert on one pool, if the watch raised one recently. */
export async function poolAlert(db: QwoopDb, pool: string, now = Date.now()): Promise<PoolAlertView | null> {
  const r = await db.selectFrom('market_pool_watch').select(['alert_at', 'alert_drop_bps']).where('pool', '=', pool).executeTakeFirst()
  return r ? alertView(r.alert_at, r.alert_drop_bps, now) : null
}
