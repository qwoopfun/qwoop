import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'

/**
 * A token's supply split the way listing sites ask for it (GET /v1/supply/:assetId, and the
 * circulating supply of the Vestige-compatible API). Read from our database only: no node request.
 *
 *   total        the ASA's total (a Qwoop launch: always 1,000,000,000 tokens, 6 decimals)
 *   burned       tokens in the BurnVault, the app with no way out that the buyback sends $QWOOP to
 *                (holders of kind 'burn'); only known for Qwoop launches: null for any other ASA,
 *                whose burns we do not follow
 *   locked       tokens in active QwoopLocker locks (not withdrawn, unlock date still ahead), capped at
 *                the total; 0 for an ASA with a clawback (its locks cannot be trusted, and QwoopLocker
 *                v2 refuses one), and 0 when no locker is configured. Plus, for a Qwoop launch before
 *                graduation, the creator's first buy, locked in the curve until graduation
 *   reserve      what the ASA's reserve address holds (by convention the supply not issued yet, as
 *                on the Terminal's market cap); 0 without a reserve address; null while unread
 *   unsold       a Qwoop launch before graduation: tokens the curve has not sold yet (they sit in
 *                the factory); 0 after graduation and for any other ASA
 *   circulating  total - burned - locked - reserve - unsold, never below 0; null while the reserve
 *                balance is unread
 *
 * All amounts are base units (bigint); `decimals` turns them into whole tokens.
 */

const QWOOP_SUPPLY = C.DEFAULT_PARAMS.supply
const QWOOP_DECIMALS = 6

export interface Supply {
  assetId: bigint
  decimals: number
  total: bigint
  burned: bigint | null
  locked: bigint
  /** False when the ASA has a clawback: its locks are left out of `locked`. */
  lockedTrusted: boolean
  reserve: bigint | null
  unsold: bigint
  circulating: bigint | null
  /** A Qwoop launch (its status), or null for any other ASA. */
  qwoop: { factoryAppId: bigint; launchId: bigint; status: string } | null
}

/** The parts read from the database for one asset, before the arithmetic. */
export interface SupplyRow {
  asset_id: bigint
  decimals: number
  total: string
  launch_id: bigint | null
  factory_app_id: bigint | null
  status: string | null
  has_reserve: boolean
  reserve_balance: string | null
  has_clawback: boolean
  burned: string | null
  curve_locked: string | null
  token_reserve: string | null
  locker_locked: string | null
}

/** The arithmetic of a supply, from its parts (pure; tested on its own). */
export function supplyFromRow(r: SupplyRow): Supply {
  const total = BigInt(r.total)
  const qwoop = r.launch_id !== null && r.factory_app_id !== null
  const graduated = r.status === 'graduated'
  const burned = qwoop ? BigInt(r.burned ?? '0') : null
  const lockerLocked = r.has_clawback ? 0n : BigInt(r.locker_locked ?? '0')
  const curveLocked = qwoop && !graduated ? BigInt(r.curve_locked ?? '0') : 0n
  let locked = lockerLocked + curveLocked
  if (locked > total) locked = total
  const reserve = !r.has_reserve ? 0n : r.reserve_balance === null ? null : BigInt(r.reserve_balance)
  const unsold = qwoop && !graduated ? BigInt(r.token_reserve ?? '0') : 0n
  let circulating: bigint | null = null
  if (reserve !== null) {
    const c = total - (burned ?? 0n) - locked - reserve - unsold
    circulating = c > 0n ? c : 0n
  }
  return {
    assetId: r.asset_id,
    decimals: r.decimals,
    total,
    burned,
    locked,
    lockedTrusted: !r.has_clawback,
    reserve,
    unsold,
    circulating,
    qwoop: qwoop ? { factoryAppId: r.factory_app_id!, launchId: r.launch_id!, status: r.status ?? 'curve' } : null,
  }
}

/**
 * The supply of each asset in `assetIds` (at most a few hundred per call) that we know: a Qwoop
 * launch, or an ASA the Terminal has read. Unknown ids are absent from the map (keyed by the id as text).
 */
export async function readSupplies(db: QwoopDb, assetIds: readonly bigint[], lockerAppId: bigint | undefined): Promise<Map<string, Supply>> {
  const out = new Map<string, Supply>()
  if (assetIds.length === 0) return out
  const ids = [...new Set(assetIds.map(String))]
  const r = await sql<SupplyRow>`
    with ids as (select unnest(${ids}::bigint[]) as asset_id),
    known as (
      select i.asset_id,
        coalesce(case when l.launch_id is not null then ${QWOOP_DECIMALS}::int end, a.decimals::int) as decimals,
        coalesce(case when l.launch_id is not null then ${QWOOP_SUPPLY.toString()}::numeric end, a.total)::text as total,
        l.launch_id, l.factory_app_id, l.status,
        -- a Qwoop launch's ASA has no reserve, freeze, clawback or manager (the factory creates it so)
        (l.launch_id is null and a.reserve is not null) as has_reserve,
        a.reserve_balance::text as reserve_balance,
        (l.launch_id is null and a.clawback is not null) as has_clawback
      from ids i
      left join qwoop.launches l on l.asset_id = i.asset_id
      left join qwoop.market_assets a on a.asset_id = i.asset_id and not a.deleted
      where l.launch_id is not null or a.asset_id is not null
    )
    select k.*,
      (select sum(h.balance + h.balance_asa + h.locked)::text from qwoop.holders h
        where h.factory_app_id = k.factory_app_id and h.launch_id = k.launch_id and h.kind = 'burn') as burned,
      (select sum(h.locked)::text from qwoop.holders h
        where h.factory_app_id = k.factory_app_id and h.launch_id = k.launch_id) as curve_locked,
      (select c.token_reserve::text from qwoop.curves c
        where c.factory_app_id = k.factory_app_id and c.launch_id = k.launch_id) as token_reserve,
      ${
        lockerAppId === undefined
          ? sql`null::text`
          : sql`(select sum(x.amount)::text from qwoop.locks x
              where x.locker_app_id = ${lockerAppId} and x.asset_id = k.asset_id and x.withdrawn_at is null and x.unlock_at > now())`
      } as locker_locked
    from known k
    where k.decimals is not null and k.total is not null`.execute(db)
  for (const row of r.rows) out.set(row.asset_id.toString(), supplyFromRow(row))
  return out
}

/** Base units as whole tokens, a plain decimal string without trailing zeros ("1234.5", "0", "7"). */
export function wholeUnits(v: bigint, decimals: number): string {
  const neg = v < 0n
  const a = neg ? -v : v
  if (decimals === 0) return `${neg ? '-' : ''}${a}`
  const s = a.toString().padStart(decimals + 1, '0')
  const int = s.slice(0, s.length - decimals)
  const frac = s.slice(s.length - decimals).replace(/0+$/, '')
  return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`
}
