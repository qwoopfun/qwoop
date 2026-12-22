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
 *
 * Chain facts, each with its transaction; no score. `complete` false: the asset's history is still
 * being read, so the list may be partial. An address that is null can never be set again.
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

export const controlRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps

  app.get('/assets/:assetId/control', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    const a = await db.selectFrom('market_assets').select(['creator', 'manager', 'reserve', 'freeze', 'clawback', 'default_frozen', 'deleted', 'history_at']).where('asset_id', '=', assetId).executeTakeFirst()
    if (a === undefined) return reply.code(404).header('cache-control', 'no-store').send({ error: 'not_found' })
    const r = await sql<Row>`
      select asset_id::text, round::text, intra, step, field, old, new, txid, sender, block_time from qwoop.market_asset_changes
      where asset_id = ${assetId} order by round desc, intra desc, step desc, field limit ${MAX_CHANGES + 1}`.execute(db)
    cache(reply, 30)
    return {
      assetId: assetId.toString(),
      now: { creator: a.creator, manager: a.manager, reserve: a.reserve, freeze: a.freeze, clawback: a.clawback, defaultFrozen: a.default_frozen, destroyed: a.deleted },
      complete: a.history_at !== null && r.rows.length <= MAX_CHANGES,
      changes: r.rows.slice(0, MAX_CHANGES).map(change),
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
}
