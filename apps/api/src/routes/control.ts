import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { uint } from '../schemas.js'
import { cache } from './public.js'

/**
 * Who controls an asset, over time (the indexer's src/assetwatch.ts, migrations/0039_asset_changes):
 *
 *   GET /v1/assets/:assetId/control   the four addresses now, and every change since the asset was made
 *   GET /v1/control/changes           the latest changes over every asset the Terminal lists
 *   GET /v1/control/uses              the assets whose freeze or clawback was used, the latest use first
 *
 * Chain facts, each with its transaction; no score. `complete` false: the asset's history is still
 * being read, so the list may be partial. An address that is null can never be set again.
 *
 * `used` (src/assetuse.ts, migrations/0040_asset_uses) is what was done with the freeze and the clawback:
 * how many times, on how many wallets, how many are frozen now, the latest uses. `byContract` are the ones
 * a program made by its own rules, inside a call; the rest the address signed itself. The chain does not
 * say why, so neither do we. null: the asset never had either address.
 */
interface Row {
  asset_id: string
  round: string
  intra: number
  step: number
  field: string
  old: string | null
  new: string | null
  txid: string
  sender: string
  block_time: Date
}
const change = (r: Row) => ({ field: r.field, from: r.old, to: r.new, final: r.field === 'destroyed' || r.new === null, round: Number(r.round), time: r.block_time.toISOString(), txid: r.txid, sender: r.sender })
const MAX_CHANGES = 200

export interface UseRow {
  read_at: Date
  complete: boolean
  freezes: string
  freezes_contract: string
  unfreezes: string
  unfreezes_contract: string
  clawbacks: string
  clawbacks_contract: string
  clawed_back: string
  first_at: Date | null
  last_at: Date | null
  wallets_frozen: string
  wallets_frozen_now: string
}
const NOT_READ = { complete: false, readAt: null, freezes: 0, unfreezes: 0, clawbacks: 0, byContract: { freezes: 0, unfreezes: 0, clawbacks: 0 }, clawedBack: '0', walletsFrozen: 0, walletsFrozenNow: 0, first: null, last: null }
export const used = (r: UseRow | undefined) =>
  r === undefined
    ? NOT_READ
    : {
        complete: r.complete,
        readAt: r.read_at.toISOString(),
        freezes: Number(r.freezes),
        unfreezes: Number(r.unfreezes),
        clawbacks: Number(r.clawbacks),
        byContract: { freezes: Number(r.freezes_contract), unfreezes: Number(r.unfreezes_contract), clawbacks: Number(r.clawbacks_contract) },
        // base units, all clawbacks together
        clawedBack: r.clawed_back,
        walletsFrozen: Number(r.wallets_frozen),
        walletsFrozenNow: Number(r.wallets_frozen_now),
        first: r.first_at?.toISOString() ?? null,
        last: r.last_at?.toISOString() ?? null,
      }
export const USE_COLUMNS = sql`u.read_at, u.complete, u.freezes::text, u.freezes_contract::text, u.unfreezes::text, u.unfreezes_contract::text, u.clawbacks::text, u.clawbacks_contract::text, u.clawed_back::text, u.first_at, u.last_at,
  (select count(*) from qwoop.market_asset_wallets w where w.asset_id = u.asset_id and w.ever_frozen)::text as wallets_frozen,
  (select count(*) from qwoop.market_asset_wallets w where w.asset_id = u.asset_id and w.frozen)::text as wallets_frozen_now`

export const controlRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps

  app.get('/assets/:assetId/control', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    const a = await db.selectFrom('market_assets').select(['creator', 'manager', 'reserve', 'freeze', 'clawback', 'default_frozen', 'deleted', 'history_at']).where('asset_id', '=', assetId).executeTakeFirst()
    if (a === undefined) return reply.code(404).header('cache-control', 'no-store').send({ error: 'not_found' })
    const r = await sql<Row>`
      select asset_id::text, round::text, intra, step, field, old, new, txid, sender, block_time from qwoop.market_asset_changes
      where asset_id = ${assetId} order by round desc, intra desc, step desc, field limit ${MAX_CHANGES + 1}`.execute(db)
    const had = a.freeze !== null || a.clawback !== null || r.rows.some((x) => x.field === 'freeze' || x.field === 'clawback')
    const [use, latest] = had
      ? await Promise.all([
          sql<UseRow>`select ${USE_COLUMNS} from qwoop.market_asset_use u where u.asset_id = ${assetId}`.execute(db),
          sql<{ kind: string; wallet: string; receiver: string | null; amount: string | null; contract: boolean; sender: string; txid: string; round: string; block_time: Date }>`
            select kind, wallet, receiver, amount::text, contract, sender, txid, round::text, block_time from qwoop.market_asset_use_log
            where asset_id = ${assetId} order by round desc, intra desc, step desc limit 20`.execute(db),
        ])
      : [null, null]
    cache(reply, 30)
    return {
      assetId: assetId.toString(),
      now: { creator: a.creator, manager: a.manager, reserve: a.reserve, freeze: a.freeze, clawback: a.clawback, defaultFrozen: a.default_frozen, destroyed: a.deleted },
      complete: a.history_at !== null && r.rows.length <= MAX_CHANGES,
      changes: r.rows.slice(0, MAX_CHANGES).map(change),
      used:
        use === null
          ? null
          : {
              ...used(use.rows[0]),
              latest: latest!.rows.map((x) => ({ kind: x.kind, wallet: x.wallet, to: x.receiver, amount: x.amount, byContract: x.contract, round: Number(x.round), time: x.block_time.toISOString(), txid: x.txid, sender: x.sender })),
            },
    }
  })

  app.get('/control/changes', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), beforeRound: uint.optional() }).parse(req.query)
    const r = await sql<Row & { name: string; unit_name: string; hidden: boolean }>`
      select c.asset_id::text, c.round::text, c.intra, c.step, c.field, c.old, c.new, c.txid, c.sender, c.block_time, a.name, a.unit_name
      from qwoop.market_asset_changes c join qwoop.market_assets a on a.asset_id = c.asset_id
      where ${q.beforeRound !== undefined ? sql`c.round < ${q.beforeRound}` : sql`true`}
        and not exists (select 1 from (
          select m.action from qwoop.moderation m where m.target = 'launch' and m.target_id = c.asset_id::text and m.action in ('hide', 'unhide') order by m.created_at desc limit 1
        ) last where last.action = 'hide')
      order by c.round desc, c.intra desc, c.step desc, c.field limit ${q.limit}`.execute(db)
    cache(reply, 15)
    return { changes: r.rows.map((x) => ({ assetId: x.asset_id, name: x.name, unitName: x.unit_name, ...change(x) })) }
  })

  app.get('/control/uses', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query)
    const r = await sql<UseRow & { asset_id: string; name: string; unit_name: string; decimals: number; default_frozen: boolean; can_freeze: boolean; can_claw: boolean }>`
      select ${USE_COLUMNS}, a.asset_id::text, a.name, a.unit_name, a.decimals, a.default_frozen, a.freeze is not null as can_freeze, a.clawback is not null as can_claw
      from qwoop.market_asset_use u join qwoop.market_assets a on a.asset_id = u.asset_id
      where u.last_at is not null
        and not exists (select 1 from (
          select m.action from qwoop.moderation m where m.target = 'launch' and m.target_id = a.asset_id::text and m.action in ('hide', 'unhide') order by m.created_at desc limit 1
        ) last where last.action = 'hide')
      order by u.last_at desc, u.asset_id limit ${q.limit}`.execute(db)
    cache(reply, 60)
    return { assets: r.rows.map((x) => ({ assetId: x.asset_id, name: x.name, unitName: x.unit_name, decimals: x.decimals, now: { freeze: x.can_freeze, clawback: x.can_claw, defaultFrozen: x.default_frozen }, used: used(x) })) }
  })
}
