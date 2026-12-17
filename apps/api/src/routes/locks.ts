import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { isNotFound, isSetAddress } from '../algod.js'
import { registerReadCache } from '../cache.js'
import { assetIdField } from '../schemas.js'
import { CAP_MARGIN_SECONDS, LockerReader, MAX_LOCK_SECONDS, MIN_LOCK_AHEAD_SECONDS, PROTOCOL_COSTS } from '../locker.js'
import { address, cache } from './public.js'

/**
 * Token locks (QwoopLocker), public and read-only: every lock of a token with the share of its
 * supply they hold, and a wallet's own locks. The groups that lock, withdraw and extend are built by
 * the transaction builder (routes/tx.ts, methods lock / withdrawLock / extendLock). Without
 * QWOOP_LOCKER_APP_ID every route here answers { enabled: false }.
 *
 *   GET /v1/locks/config                   the locker's app id, its limits and the exact deposits a lock takes
 *   GET /v1/locks/assets/:assetId          a token's open locks (?state=all adds the withdrawn ones),
 *                                          the total locked and its share of the supply, and whether the
 *                                          ASA has a clawback or a freeze address (they reach into the locker).
 *                                          30 a minute per client. The ASA's facts come from the database
 *                                          (a Qwoop launch, the Terminal's copy); algod is asked only for an
 *                                          ASA with locks the database knows nothing else about, within an
 *                                          hourly budget for all clients (ASSET_MISSES_PER_HOUR): an unknown
 *                                          id with no lock costs no node request (Nodely's daily quota).
 *
 * "Locked" (totalLocked, lockedBps) counts only the active locks: not withdrawn and with the unlock
 * date still ahead. Locks past their date but not withdrawn yet can leave at any moment, so they are
 * reported apart (expiredLocks, expiredLocked) and never in the share of the supply. The total is the
 * active locks' sum, but never more than the locker holds of the asset on chain, nor than the supply
 * (security review 16 Dec, finding 4); when the holding could not be read it is null, never the
 * recorded sum unchecked. `lockedTrusted` is true only for a known asset without a clawback whose
 * holding was checked (or that has no lock at all). QwoopLocker v2 refuses an ASA with a clawback, so
 * a lock of one cannot exist; the flag stays as the API's own guard.
 *   GET /v1/locks/accounts/:address        a wallet's locks, newest first
 */

const P = C.DEFAULT_PARAMS
/** Rows one list returns at most. */
const LIST_MAX = 200
/** Asset parameters read from algod are kept this long (a manager can still set or clear a clawback). */
const ASSET_TTL_MS = 5 * 60_000
const ASSET_CACHE_MAX = 2_000
/**
 * Asset reads from algod (cache misses) allowed per hour, for all clients together. Only an ASA with
 * locks and no copy in the database is read, so the budget is never reached in normal use; past it
 * the asset is reported unknown until the hour moves on.
 */
const ASSET_MISSES_PER_HOUR = 120
/** Reads of one token's locks per minute per client: each one can cost node requests. */
const ASSET_READS_PER_MINUTE = 30
/**
 * The locker's own holding of an asset, read from algod, is kept this long. Without a clawback only a
 * withdrawal (which the locks follow) takes tokens out; with one, anything can, so it is read again
 * sooner. A holding under the recorded locks (a lock the cache has not seen yet) is read again after
 * HOLDING_RECHECK_MS.
 */
const HOLDING_TTL_MS = 60_000
const HOLDING_CLAWBACK_TTL_MS = 5_000
const HOLDING_RECHECK_MS = 5_000
const HOLDING_CACHE_MAX = 2_000
/** One answer per URL and data version, as the token page's other reads (routes/public.ts). */
const READ_CACHE_MS = 2_000
const READ_CACHE_MAX = 1_000

/** What a lock list says about the ASA itself. Facts from its parameters, not a verdict. */
export interface AssetFacts {
  name: string | null
  unitName: string | null
  decimals: number | null
  /** Total supply in base units, as a decimal string (an ASA can hold up to 2^64 - 1); null when unknown. */
  supply: string | null
  /** A clawback address can take tokens out of any account, the locker's included. */
  clawback: boolean
  /** A freeze address can freeze the locker's holding: withdrawals fail until it is unfrozen. */
  freeze: boolean
  defaultFrozen: boolean
  /** A Qwoop launch: no clawback, no freeze, no manager (the factory creates it so). */
  qwoop: { factoryAppId: bigint; launchId: bigint } | null
  /** False when the asset could not be read (deleted, or the node did not answer). */
  known: boolean
}

/** Share of the supply in basis points (0 when the supply is unknown or 0), never above 10,000 (100%). */
export function lockedBps(locked: bigint, supply: string | null): number {
  if (supply === null) return 0
  const s = BigInt(supply)
  if (s <= 0n) return 0
  const bps = (locked * 10_000n) / s
  return Number(bps > 10_000n ? 10_000n : bps)
}

/**
 * What can be called locked: the sum of the active locks, but never more than the locker holds on
 * chain nor than the supply. null when the holding could not be read: an unchecked sum is not shown.
 */
export function cappedLocked(recorded: bigint, held: bigint | null, supply: string | null): bigint | null {
  if (held === null) return null
  let v = held < recorded ? held : recorded
  if (supply !== null && BigInt(supply) < v) v = BigInt(supply)
  return v
}

export const locksRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const lockerAppId = config.lockerAppId
  const reader = lockerAppId !== undefined ? new LockerReader(algorand, lockerAppId) : null

  registerReadCache(app, { ttlMs: READ_CACHE_MS, max: READ_CACHE_MAX, cacheable: (req) => reader !== null && req.url.startsWith('/v1/locks') })

  const assets = new Map<bigint, { at: number; facts: Promise<AssetFacts> }>()
  const assetMisses: number[] = []
  /** Whether one more asset read from algod fits this hour's budget (and counts it). */
  function spendAssetRead(): boolean {
    while (assetMisses.length > 0 && Date.now() - assetMisses[0]! >= 3_600_000) assetMisses.shift()
    if (assetMisses.length >= ASSET_MISSES_PER_HOUR) return false
    assetMisses.push(Date.now())
    return true
  }
  const unknownAsset: AssetFacts = { name: null, unitName: null, decimals: null, supply: null, clawback: false, freeze: false, defaultFrozen: false, qwoop: null, known: false }

  /**
   * A Qwoop launch's facts from the database. Any other ASA: with no lock recorded, the Terminal's copy
   * (or unknown), never algod; with locks, algod (kept ASSET_TTL_MS, within the hourly budget), else
   * the Terminal's copy.
   */
  async function assetFacts(asset: bigint, hasLocks: boolean): Promise<AssetFacts> {
    const launch = await db.selectFrom('launches').select(['factory_app_id', 'launch_id', 'name', 'unit_name']).where('asset_id', '=', asset).executeTakeFirst()
    if (launch !== undefined) {
      return { name: launch.name, unitName: launch.unit_name, decimals: 6, supply: P.supply.toString(), clawback: false, freeze: false, defaultFrozen: false, qwoop: { factoryAppId: launch.factory_app_id, launchId: launch.launch_id }, known: true }
    }
    // nothing locked: nothing to check on chain (the web reads the ASA from a public node itself)
    if (!hasLocks) return (await marketFacts(db, asset)) ?? unknownAsset
    const hit = assets.get(asset)
    if (hit !== undefined && Date.now() - hit.at < ASSET_TTL_MS) return hit.facts
    if (!spendAssetRead()) return (await marketFacts(db, asset)) ?? unknownAsset
    const facts = nodeFacts(db, asset)
    if (assets.size >= ASSET_CACHE_MAX) assets.clear()
    assets.set(asset, { at: Date.now(), facts })
    facts.catch(() => assets.delete(asset))
    return facts
  }

  /** The Terminal's copy of an ASA's parameters (the indexer keeps it), when it has one. */
  async function marketFacts(q: QwoopDb, asset: bigint): Promise<AssetFacts | undefined> {
    const m = await q.selectFrom('market_assets').selectAll().where('asset_id', '=', asset).executeTakeFirst()
    return m === undefined ? undefined : { name: m.name, unitName: m.unit_name, decimals: m.decimals, supply: m.total, clawback: m.clawback !== null, freeze: m.freeze !== null, defaultFrozen: m.default_frozen, qwoop: null, known: true }
  }

  /** The ASA's parameters from algod; when the node does not answer, the Terminal's copy. */
  async function nodeFacts(q: QwoopDb, asset: bigint): Promise<AssetFacts> {
    try {
      const a = await algorand.client.algod.getAssetByID(asset).do()
      const p = a.params
      if (p === undefined) throw new Error(`asset ${asset} has no parameters`)
      return { name: p.name ?? null, unitName: p.unitName ?? null, decimals: Number(p.decimals), supply: BigInt(p.total).toString(), clawback: isSetAddress(p.clawback), freeze: isSetAddress(p.freeze), defaultFrozen: p.defaultFrozen === true, qwoop: null, known: true }
    } catch (e) {
      if (isNotFound(e)) return unknownAsset
      const m = await marketFacts(q, asset)
      if (m !== undefined) return m
      throw e
    }
  }

  const holdings = new Map<bigint, { at: number; held: Promise<bigint | null> }>()
  /** The locker's balance of an asset on chain (0 when it never opted in), as read at most `maxAgeMs` ago; null when algod did not answer. */
  function lockerHolds(asset: bigint, locker: string, maxAgeMs: number): Promise<bigint | null> {
    const hit = holdings.get(asset)
    if (hit !== undefined && Date.now() - hit.at < maxAgeMs) return hit.held
    const held = algorand.client.algod
      .accountAssetInformation(locker, asset)
      .do()
      .then((r) => r.assetHolding?.amount ?? 0n)
      .catch((e: unknown) => {
        if (isNotFound(e)) return 0n
        app.log.warn({ asset: asset.toString(), err: (e as Error).message }, 'locker holding read failed')
        return null
      })
    if (holdings.size >= HOLDING_CACHE_MAX) holdings.clear()
    holdings.set(asset, { at: Date.now(), held })
    // an unanswered read is not kept
    void held.then((h) => {
      if (h === null && holdings.get(asset)?.held === held) holdings.delete(asset)
    })
    return held
  }

  const disabled = (reply: FastifyReply) => {
    cache(reply, 60)
    return { enabled: false }
  }

  app.get('/locks/config', async (_req, reply) => {
    if (reader === null) return disabled(reply)
    // as the contract last returned them to a lock built here, else today's protocol numbers
    const costs = (await reader.knownCosts()) ?? PROTOCOL_COSTS
    cache(reply, 60)
    return {
      enabled: true,
      appId: reader.appId,
      address: reader.address,
      maxLockSeconds: MAX_LOCK_SECONDS - CAP_MARGIN_SECONDS,
      minLockSeconds: MIN_LOCK_AHEAD_SECONDS,
      // the exact payments a lock takes: the lock's box (refunded with the tokens) and, on an ASA's first lock, the locker's holding of it (stays)
      lockBoxMbr: costs.lockBoxMbr,
      optInCost: costs.optInCost,
    }
  })

  // each read can cost node requests (the asset's parameters, the locker's holding): a tighter limit than the API's
  app.get('/locks/assets/:assetId', { config: { rateLimit: { max: ASSET_READS_PER_MINUTE, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (reader === null) return disabled(reply)
    const { assetId } = z.object({ assetId: assetIdField }).parse(req.params)
    const q = z.object({ state: z.enum(['open', 'all']).default('open'), limit: z.coerce.number().int().min(1).max(LIST_MAX).default(100) }).parse(req.query)
    const mine = db.selectFrom('locks').where('locker_app_id', '=', reader.appId).where('asset_id', '=', assetId)
    // the open locks split in two: active (the date still ahead) and expired (past it, not withdrawn yet)
    const active = sql<boolean>`unlock_at > now()`
    // the database first: an ASA nobody ever locked here needs nothing from the node
    const anyLock = await mine.select('lock_id').limit(1).executeTakeFirst()
    const [facts, total, rows] = await Promise.all([
      assetFacts(assetId, anyLock !== undefined),
      mine
        .select([
          sql<string>`coalesce(sum(amount) filter (where ${active}), 0)::text`.as('locked'),
          sql<number>`(count(*) filter (where ${active}))::int`.as('active'),
          sql<string>`coalesce(sum(amount) filter (where not ${active}), 0)::text`.as('expiredLocked'),
          sql<number>`(count(*) filter (where not ${active}))::int`.as('expired'),
        ])
        .where('withdrawn_at', 'is', null)
        .executeTakeFirstOrThrow(),
      (q.state === 'open' ? mine.where('withdrawn_at', 'is', null) : mine)
        .select(['lock_id', 'owner', 'amount', 'unlock_at', 'created_at', 'withdrawn_at', 'lock_txid', 'extended_txid'])
        .orderBy(sql`withdrawn_at is not null`)
        .orderBy(sql`amount`, 'desc')
        .orderBy('lock_id')
        .limit(q.limit)
        .execute(),
    ])
    const recorded = BigInt(total.locked)
    const open = total.active + total.expired
    // no open lock: nothing to check on chain, and nothing is locked
    let held: bigint | null = null
    if (open > 0) {
      held = await lockerHolds(assetId, reader.address, facts.clawback ? HOLDING_CLAWBACK_TTL_MS : HOLDING_TTL_MS)
      if (held !== null && held < recorded) held = await lockerHolds(assetId, reader.address, HOLDING_RECHECK_MS)
    }
    const locked = open === 0 ? 0n : cappedLocked(recorded, held, facts.supply)
    cache(reply, 5)
    return {
      enabled: true,
      lockerAppId: reader.appId,
      assetId,
      asset: facts,
      // the active locks' sum, capped at what the locker holds on chain and at the supply; null when the holding could not be read
      totalLocked: locked === null ? null : locked.toString(),
      // the active locks' sum as recorded, and the locker's holding on chain (null when algod did not answer, or was not asked: no lock)
      recordedLocked: recorded.toString(),
      lockerHolds: held === null ? null : held.toString(),
      // true only for a known asset without a clawback whose holding was checked (or that has no lock)
      lockedTrusted: facts.known && !facts.clawback && (open === 0 || held !== null),
      // every lock not withdrawn yet, the active and the expired ones
      openLocks: open,
      activeLocks: total.active,
      // past their date, not withdrawn yet: they can leave at any moment, so they are not counted as locked
      expiredLocks: total.expired,
      expiredLocked: total.expiredLocked,
      lockedBps: locked === null ? null : lockedBps(locked, facts.supply),
      locks: rows.map((r) => ({
        lockId: r.lock_id, owner: r.owner, amount: r.amount, unlockAt: Math.floor(r.unlock_at.getTime() / 1000), createdAt: Math.floor(r.created_at.getTime() / 1000),
        withdrawnAt: r.withdrawn_at ? Math.floor(r.withdrawn_at.getTime() / 1000) : null, txid: r.lock_txid, extended: r.extended_txid !== null,
      })),
    }
  })

  app.get('/locks/accounts/:address', async (req, reply) => {
    if (reader === null) return disabled(reply)
    const { address: owner } = z.object({ address }).parse(req.params)
    const rows = await db
      .selectFrom('locks')
      .leftJoin('launches', 'launches.asset_id', 'locks.asset_id')
      .leftJoin('market_assets', 'market_assets.asset_id', 'locks.asset_id')
      .select([
        'locks.lock_id', 'locks.asset_id', 'locks.amount', 'locks.unlock_at', 'locks.created_at', 'locks.withdrawn_at', 'locks.lock_txid',
        'launches.factory_app_id', 'launches.launch_id', 'launches.name as launch_name', 'launches.unit_name as launch_ticker',
        'market_assets.name as market_name', 'market_assets.unit_name as market_ticker', 'market_assets.decimals as market_decimals',
      ])
      .where('locks.locker_app_id', '=', reader.appId)
      .where('locks.owner', '=', owner)
      .orderBy(sql`locks.withdrawn_at is not null`)
      .orderBy('locks.created_at', 'desc')
      .orderBy('locks.lock_id', 'desc')
      .limit(LIST_MAX)
      .execute()
    cache(reply, 3)
    return {
      enabled: true,
      lockerAppId: reader.appId,
      address: owner,
      locks: rows.map((r) => ({
        lockId: r.lock_id, assetId: r.asset_id, amount: r.amount,
        name: r.launch_name ?? r.market_name ?? null, ticker: r.launch_ticker ?? r.market_ticker ?? null,
        decimals: r.factory_app_id !== null ? 6 : (r.market_decimals ?? null),
        qwoop: r.factory_app_id !== null && r.launch_id !== null ? { factoryAppId: r.factory_app_id, launchId: r.launch_id } : null,
        unlockAt: Math.floor(r.unlock_at.getTime() / 1000), createdAt: Math.floor(r.created_at.getTime() / 1000),
        withdrawnAt: r.withdrawn_at ? Math.floor(r.withdrawn_at.getTime() / 1000) : null, txid: r.lock_txid,
      })),
    }
  })
}
