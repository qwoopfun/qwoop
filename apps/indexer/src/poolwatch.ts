import type { QwoopDb } from '@qwoop/db'
import type algosdk from 'algosdk'
import { sql } from 'kysely'

/**
 * The reserve watch. Tinyman v1 / v1.1 pools were drained in the past; Qwoop only uses v2, which has
 * other contracts and no known flaw, but like ours it cannot be patched. So the indexer reads each
 * watched pool's state from the chain and keeps one number, the value behind one LP share:
 *
 *   sqrt(ALGO reserve * token reserve) * 10^12 / pool tokens issued
 *
 * A swap only raises it (the fee stays in the pool); adding or removing liquidity leaves it where it
 * was. A fall means value left the pool without pool tokens being burned: the shape of a drain. A fall
 * of ALERT_DROP_BPS or more is written down as an alert; the API stops building buys into that pool
 * and the site says what was seen. Several pools at once is a Tinyman-wide alarm.
 *
 * It reads the state directly (algod), not the swaps, so a drain through any other call (a flash
 * loan, a liquidity call, something new) shows up too. Each pass looks at a few pools: half the
 * longest unchecked, half those that traded since their last look, so every watched pool is looked
 * at every few minutes without many requests (Nodely's free tier).
 */

export const SHARE_SCALE = 10n ** 12n
/** A fall of the share value this large (2%) is an alert; rounding moves it by far less. */
export const ALERT_DROP_BPS = 200
/** This many pools with an alert in the last hour is a Tinyman-wide alarm. */
export const ALARM_POOLS = 3
/** Pools under this much ALGO are not watched, unless a Qwoop launch graduated into them. */
export const WATCH_MIN_ALGO = 1_000n * 1_000_000n
/** A pool whose state could not be read is not asked again for this long. */
export const FAILED_BACKOFF_MS = 10 * 60_000

/** Integer square root (floor). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError('isqrt of a negative number')
  if (n < 2n) return n
  let x = BigInt(Math.floor(Math.sqrt(Number(n))))
  // Number() loses precision above 2^53: settle with Newton's steps
  for (;;) {
    const y = (x + n / x) >> 1n
    if (y >= x) {
      while (x * x > n) x--
      while ((x + 1n) * (x + 1n) <= n) x++
      return x
    }
    x = y
  }
}

/** The value behind one LP share; 0 for a pool with no pool tokens out. */
export function shareValue(reserveAlgo: bigint, reserveAsset: bigint, issued: bigint): bigint {
  if (issued <= 0n) return 0n
  return (isqrt(reserveAlgo * reserveAsset) * SHARE_SCALE) / issued
}

/** How far `now` is below `peak`, in basis points (0 when not below). */
export function dropBps(peak: bigint, now: bigint): number {
  if (peak <= 0n || now >= peak) return 0
  return Number(((peak - now) * 10_000n) / peak)
}

export interface PoolState {
  readonly reserveAsset: bigint
  readonly reserveAlgo: bigint
  readonly issued: bigint
}

/** A Tinyman v2 pool's reserves and pool tokens from its local state in the Tinyman app, or null. */
export function poolStateOf(keyValue: readonly { key: Uint8Array | string; value: { uint?: bigint | number } }[] | undefined): PoolState | null {
  if (!keyValue) return null
  const v = new Map<string, bigint>()
  for (const kv of keyValue) {
    const key = typeof kv.key === 'string' ? Buffer.from(kv.key, 'base64').toString('latin1') : Buffer.from(kv.key).toString('latin1')
    v.set(key, BigInt(kv.value.uint ?? 0))
  }
  const a1 = v.get('asset_1_reserves')
  const a2 = v.get('asset_2_reserves')
  const issued = v.get('issued_pool_tokens')
  if (a1 === undefined || a2 === undefined || issued === undefined) return null
  return { reserveAsset: a1, reserveAlgo: a2, issued }
}

export interface WatchVerdict {
  readonly share: bigint
  readonly peak: bigint
  readonly alert: { readonly dropBps: number; readonly from: bigint; readonly to: bigint } | null
}

/**
 * What one look means, given the peak kept so far: the new peak, and an alert when the share value
 * fell ALERT_DROP_BPS or more below it. After an alert the peak starts again from the new value, so
 * a second fall is a second alert. A pool emptied of pool tokens starts again from zero.
 */
export function judge(prevPeak: bigint | null, s: PoolState): WatchVerdict {
  const share = shareValue(s.reserveAlgo, s.reserveAsset, s.issued)
  if (prevPeak === null || s.issued === 0n) return { share, peak: share, alert: null }
  const drop = dropBps(prevPeak, share)
  if (drop >= ALERT_DROP_BPS) return { share, peak: share, alert: { dropBps: drop, from: prevPeak, to: share } }
  return { share, peak: share > prevPeak ? share : prevPeak, alert: null }
}

export interface PoolWatchOptions {
  db: QwoopDb
  algod: algosdk.Algodv2
  tinyman: bigint
  /** Pools looked at per pass (default 8). */
  perPass?: number
}

export interface PoolAlert {
  readonly pool: string
  readonly assetId: bigint
  readonly dropBps: number
}

export class PoolWatch {
  constructor(private readonly o: PoolWatchOptions) {}

  /** Pools whose read failed, by when: left alone for FAILED_BACKOFF_MS so they cannot hold the queue. */
  private readonly failed = new Map<string, number>()

  /**
   * The pools due for a look. Watched: a pool with WATCH_MIN_ALGO now, a pool whose last look found
   * that much (a swap that drained it lowers the live reserve before the watch sees the fall, so it
   * must not drop out of the list), and every Qwoop launch's pool. Half of each pass goes to the
   * longest unlooked-at (so a drain through a call that is not a swap is still seen within minutes,
   * however busy the others are), the rest to those that traded since their last look.
   */
  async due(limit: number): Promise<{ pool: string; asset_id: bigint; app_id: bigint; peak: string | null }[]> {
    const now = Date.now()
    for (const [pool, at] of this.failed) if (now - at >= FAILED_BACKOFF_MS) this.failed.delete(pool)
    const skip = [...this.failed.keys()]
    const pick = async (n: number, order: 'oldest' | 'traded', not: string[]) => {
      if (n <= 0) return []
      const r = await sql<{ pool: string; asset_id: bigint; app_id: bigint; peak: string | null }>`
        select p.pool, p.asset_id, p.app_id, w.peak_value::text as peak
        from qwoop.market_pools p
        left join qwoop.market_pool_watch w on w.pool = p.pool
        where p.app_id = ${this.o.tinyman}
          and (coalesce(p.reserve_algo, 0) >= ${WATCH_MIN_ALGO} or coalesce(w.reserve_algo, 0) >= ${WATCH_MIN_ALGO}
               or exists (select 1 from qwoop.launches l where l.asset_id = p.asset_id))
          ${not.length > 0 ? sql`and p.pool not in (${sql.join(not)})` : sql``}
        order by ${order === 'oldest' ? sql`w.checked_at asc nulls first` : sql`(w.pool is null) desc, (p.last_trade_at > w.checked_at) desc nulls last, w.checked_at asc`}
        limit ${n}`.execute(this.o.db)
      return r.rows
    }
    const oldest = await pick(Math.ceil(limit / 2), 'oldest', skip)
    const traded = await pick(limit - oldest.length, 'traded', [...skip, ...oldest.map((p) => p.pool)])
    return [...oldest, ...traded]
  }

  /** One pass: looks at the pools due, writes what it read, returns the alerts it raised. */
  async pass(): Promise<PoolAlert[]> {
    const alerts: PoolAlert[] = []
    for (const p of await this.due(this.o.perPass ?? 8)) {
      let state: PoolState | null
      try {
        const info = await this.o.algod.accountApplicationInformation(p.pool, p.app_id).do()
        state = poolStateOf(info.appLocalState?.keyValue)
      } catch {
        // the pool left the app (closed out) or the node did not answer: looked at again later
        state = null
      }
      if (state === null) {
        this.failed.set(p.pool, Date.now())
        await this.o.db.updateTable('market_pool_watch').set({ checked_at: new Date() }).where('pool', '=', p.pool).execute()
        continue
      }
      this.failed.delete(p.pool)
      const v = judge(p.peak === null ? null : BigInt(p.peak), state)
      const now = new Date()
      const row = {
        checked_at: now,
        reserve_algo: state.reserveAlgo.toString(),
        reserve_asset: state.reserveAsset.toString(),
        issued: state.issued.toString(),
        share_value: v.share.toString(),
        peak_value: v.peak.toString(),
        ...(v.alert ? { alert_at: now, alert_drop_bps: v.alert.dropBps, alert_from: v.alert.from.toString(), alert_to: v.alert.to.toString() } : {}),
      }
      await this.o.db
        .insertInto('market_pool_watch')
        .values({ pool: p.pool, asset_id: p.asset_id, app_id: p.app_id, ...row })
        .onConflict((oc) => oc.column('pool').doUpdateSet(row))
        .execute()
      if (v.alert) alerts.push({ pool: p.pool, assetId: p.asset_id, dropBps: v.alert.dropBps })
    }
    return alerts
  }
}

/** Pools with an alert in the last hour; ALARM_POOLS or more is a Tinyman-wide alarm. */
export async function recentAlerts(db: QwoopDb, now = new Date()): Promise<number> {
  const r = await db
    .selectFrom('market_pool_watch')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('alert_at', '>=', new Date(now.getTime() - 3_600_000))
    .executeTakeFirst()
  return Number(r?.n ?? 0)
}
