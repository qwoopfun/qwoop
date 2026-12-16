import * as C from '@qwoop/curve'
import type { QwoopDb } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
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
 *                                          ASA has a clawback or a freeze address (they reach into the locker)
 *
 * The total locked is the sum of the open locks, but never more than the locker holds of the asset on
 * chain: a clawback can take tokens out of the locker while the locks stay open (security review
 * 16 Dec, finding 4). With a clawback the number cannot be trusted at all (`lockedTrusted: false`),
 * and the share of the supply is never above 100%.
 *   GET /v1/locks/accounts/:address        a wallet's locks, newest first
 */

const P = C.DEFAULT_PARAMS
/** Rows one list returns at most. */
const LIST_MAX = 200
/** Asset parameters read from algod are kept this long (a manager can still set or clear a clawback). */
const ASSET_TTL_MS = 5 * 60_000
const ASSET_CACHE_MAX = 2_000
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

const isNotFound = (e: unknown) => {
  const o = e as { status?: unknown; response?: { status?: unknown } } | null
  return Number(o?.response?.status ?? o?.status) === 404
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
 * What can be called locked: the sum of the open locks, but never more than the locker holds on
 * chain (null when that could not be read) nor than the supply.
 */
export function cappedLocked(recorded: bigint, held: bigint | null, supply: string | null): bigint {
  let v = held !== null && held < recorded ? held : recorded
  if (supply !== null && BigInt(supply) < v) v = BigInt(supply)
  return v
}

export const locksRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const lockerAppId = config.lockerAppId
  const reader = lockerAppId !== undefined ? new LockerReader(algorand, lockerAppId) : null

  const reads = new Map<string, { at: number; body: string; cc: string | undefined }>()
  const readKey = (req: FastifyRequest): string | null => (req.method === 'GET' && reader !== null ? `${app.hub?.version ?? 0}|${req.url}` : null)
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/locks')) return
    const k = readKey(req)
    if (k === null) return
    const c = reads.get(k)
    if (c === undefined || Date.now() - c.at > READ_CACHE_MS) return
    if (c.cc !== undefined) reply.header('cache-control', c.cc)
    reply.header('x-qwoop-cache', 'hit').type('application/json; charset=utf-8').send(c.body)
    return reply
  })
  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.url.startsWith('/v1/locks')) return payload
    const k = readKey(req)
    if (k === null || reply.statusCode !== 200 || typeof payload !== 'string' || reply.getHeader('x-qwoop-cache') === 'hit') return payload
    if (reads.size >= READ_CACHE_MAX) reads.clear()
    const cc = reply.getHeader('cache-control')
    reads.set(k, { at: Date.now(), body: payload, cc: typeof cc === 'string' ? cc : undefined })
    return payload
  })

  const assets = new Map<bigint, { at: number; facts: Promise<AssetFacts> }>()
  /** A Qwoop launch's facts from the database; any other ASA's from algod (kept ASSET_TTL_MS), else from the Terminal's copy. */
  function assetFacts(asset: bigint): Promise<AssetFacts> {
    const hit = assets.get(asset)
    if (hit !== undefined && Date.now() - hit.at < ASSET_TTL_MS) return hit.facts
    const facts = readFacts(db, asset)
    if (assets.size >= ASSET_CACHE_MAX) assets.clear()
    assets.set(asset, { at: Date.now(), facts })
    facts.catch(() => assets.delete(asset))
    return facts
  }

  async function readFacts(q: QwoopDb, asset: bigint): Promise<AssetFacts> {
    const launch = await q.selectFrom('launches').select(['factory_app_id', 'launch_id', 'name', 'unit_name']).where('asset_id', '=', asset).executeTakeFirst()
    if (launch !== undefined) {
      return { name: launch.name, unitName: launch.unit_name, decimals: 6, supply: P.supply.toString(), clawback: false, freeze: false, defaultFrozen: false, qwoop: { factoryAppId: launch.factory_app_id, launchId: launch.launch_id }, known: true }
    }
    try {
      const a = await algorand.client.algod.getAssetByID(asset).do()
      const p = a.params
      if (p === undefined) throw new Error(`asset ${asset} has no parameters`)
      const set = (v: unknown) => v !== undefined && v !== null && String(v) !== '' && String(v) !== algosdk.ALGORAND_ZERO_ADDRESS_STRING
      return { name: p.name ?? null, unitName: p.unitName ?? null, decimals: Number(p.decimals), supply: BigInt(p.total).toString(), clawback: set(p.clawback), freeze: set(p.freeze), defaultFrozen: p.defaultFrozen === true, qwoop: null, known: true }
    } catch (e) {
      const m = await q.selectFrom('market_assets').selectAll().where('asset_id', '=', asset).executeTakeFirst()
      if (m !== undefined && !isNotFound(e)) {
        return { name: m.name, unitName: m.unit_name, decimals: m.decimals, supply: m.total, clawback: m.clawback !== null, freeze: m.freeze !== null, defaultFrozen: m.default_frozen, qwoop: null, known: true }
      }
      if (isNotFound(e)) return { name: null, unitName: null, decimals: null, supply: null, clawback: false, freeze: false, defaultFrozen: false, qwoop: null, known: false }
      throw e
    }
  }

  const holdings = new Map<bigint, { at: number; held: Promise<bigint | null> }>()
  /** The locker's balance of an asset on chain (0 when it never opted in), as read at most `maxAgeMs` ago; null when algod did not answer. */
  function lockerHolds(asset: bigint, locker: string, maxAgeMs: number): Promise<bigint | null> {
    const hit = holdings.get(asset)
    if (hit !== undefined && Date.now() - hit.at < maxAgeMs) return hit.held
    const held = algorand.client.algod
      .accountAssetInformation(locker, Number(asset))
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

  app.get('/locks/assets/:assetId', async (req, reply) => {
    if (reader === null) return disabled(reply)
    const { assetId } = z.object({ assetId: z.coerce.bigint().min(1n).max(2n ** 63n - 1n) }).parse(req.params)
    const q = z.object({ state: z.enum(['open', 'all']).default('open'), limit: z.coerce.number().int().min(1).max(LIST_MAX).default(100) }).parse(req.query)
    const mine = db.selectFrom('locks').where('locker_app_id', '=', reader.appId).where('asset_id', '=', assetId)
    const [facts, total, rows] = await Promise.all([
      assetFacts(assetId),
      mine.select([sql<string>`coalesce(sum(amount), 0)::text`.as('locked'), sql<number>`count(*)::int`.as('n')]).where('withdrawn_at', 'is', null).executeTakeFirstOrThrow(),
      (q.state === 'open' ? mine.where('withdrawn_at', 'is', null) : mine)
        .select(['lock_id', 'owner', 'amount', 'unlock_at', 'created_at', 'withdrawn_at', 'lock_txid', 'extended_txid'])
        .orderBy(sql`withdrawn_at is not null`)
        .orderBy(sql`amount`, 'desc')
        .orderBy('lock_id')
        .limit(q.limit)
        .execute(),
    ])
    const recorded = BigInt(total.locked)
    let held = await lockerHolds(assetId, reader.address, facts.clawback ? HOLDING_CLAWBACK_TTL_MS : HOLDING_TTL_MS)
    if (held !== null && held < recorded) held = await lockerHolds(assetId, reader.address, HOLDING_RECHECK_MS)
    const locked = cappedLocked(recorded, held, facts.supply)
    cache(reply, 5)
    return {
      enabled: true,
      lockerAppId: reader.appId,
      assetId,
      asset: facts,
      // the open locks' sum, capped at what the locker holds on chain and at the supply
      totalLocked: locked.toString(),
      // the open locks' sum as recorded, and the locker's holding on chain (null when algod did not answer)
      recordedLocked: recorded.toString(),
      lockerHolds: held === null ? null : held.toString(),
      // false when a clawback can take the tokens out of the locker: no lock of this asset can be relied on
      lockedTrusted: !facts.clawback,
      openLocks: total.n,
      lockedBps: lockedBps(locked, facts.supply),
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
