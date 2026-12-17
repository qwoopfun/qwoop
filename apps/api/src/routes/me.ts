import { randomUUID } from 'node:crypto'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { factoryField, resolveFactory } from '../launch.js'
import { assetIdField, uint } from '../schemas.js'
import { sessionAddress } from '../session.js'
import { listLaunches } from '../views.js'

declare module 'fastify' {
  interface FastifyRequest {
    account: string
  }
}

/** Tokens one wallet may keep on its Terminal watchlist. */
export const MARKET_WATCHLIST_MAX = 200

/** Everything under /v1/me needs a session. */
export const meRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  const factories = app.deps.config.factoryAppIds
  app.decorateRequest('account', '')
  app.addHook('preHandler', async (req: FastifyRequest, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    req.account = who
  })

  app.get('/', async (req) => {
    const a = await db.selectFrom('accounts').select(['address', 'nfd', 'created_at']).where('address', '=', req.account).executeTakeFirstOrThrow()
    return { address: a.address, nfd: a.nfd, since: a.created_at }
  })

  app.get('/watchlist', async (req) => {
    const ids = await db.selectFrom('watchlists').select(['factory_app_id', 'launch_id']).where('address', '=', req.account).orderBy('created_at', 'desc').execute()
    if (ids.length === 0) return { launches: [] }
    // exactly the watched launches (at most 200, the PUT's cap), newest first, however old they are
    const only = ids.map((i) => ({ factory: i.factory_app_id, launchId: i.launch_id }))
    return { launches: await listLaunches(db, { sort: 'new', limit: only.length, offset: 0, only }) }
  })

  const launchParam = z.object({ launchId: uint })
  /** `/watchlist/:launchId?factory=<app id>`; without `factory`, a launch of the current factory. */
  const launchRef = (req: FastifyRequest) => ({
    factory: resolveFactory(factories, z.object({ factory: factoryField }).parse(req.query).factory),
    launchId: launchParam.parse(req.params).launchId,
  })

  app.put('/watchlist/:launchId', async (req, reply) => {
    const { factory, launchId } = launchRef(req)
    const exists = await db.selectFrom('launches').select('launch_id').where('factory_app_id', '=', factory).where('launch_id', '=', launchId).executeTakeFirst()
    if (exists === undefined) return reply.code(404).send({ error: 'launch_not_found' })
    const count = await db.selectFrom('watchlists').select((eb) => eb.fn.countAll<number>().as('n')).where('address', '=', req.account).executeTakeFirstOrThrow()
    if (Number(count.n) >= 200) return reply.code(409).send({ error: 'watchlist_full' })
    await db.insertInto('watchlists').values({ address: req.account, factory_app_id: factory, launch_id: launchId }).onConflict((oc) => oc.columns(['address', 'factory_app_id', 'launch_id']).doNothing()).execute()
    return { ok: true }
  })

  app.delete('/watchlist/:launchId', async (req) => {
    const { factory, launchId } = launchRef(req)
    await db.deleteFrom('watchlists').where('address', '=', req.account).where('factory_app_id', '=', factory).where('launch_id', '=', launchId).execute()
    return { ok: true }
  })

  /**
   * The Terminal watchlist: any token by its asset id (qwoop.market_watchlist), newest first. The site
   * reads the tokens themselves from the public list (GET /v1/market/tokens?ids=...), so this answer
   * holds the ids only.
   */
  app.get('/market-watchlist', async (req) => {
    const rows = await db.selectFrom('market_watchlist').select(['asset_id']).where('address', '=', req.account).orderBy('created_at', 'desc').orderBy('asset_id').limit(MARKET_WATCHLIST_MAX).execute()
    return { assetIds: rows.map((r) => r.asset_id.toString()), max: MARKET_WATCHLIST_MAX }
  })

  // up to 100 ids at once (a pasted Vestige list); only tokens we know, at most MARKET_WATCHLIST_MAX in all
  app.put('/market-watchlist', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({ assetIds: z.array(assetIdField).min(1).max(100) }).parse(req.body)
    const asked = [...new Set(body.assetIds.map(String))]
    // a token the Terminal has a pool for, or a Qwoop launch
    const known = (
      await sql<{ asset_id: string }>`
        select i.asset_id::text as asset_id from unnest(${asked}::bigint[]) as i(asset_id)
        where exists (select 1 from qwoop.market_pools p where p.asset_id = i.asset_id)
           or exists (select 1 from qwoop.launches l where l.asset_id = i.asset_id)`.execute(db)
    ).rows
    const knownIds = new Set(known.map((k) => k.asset_id))
    const add = asked.filter((id) => knownIds.has(id))
    const unknown = asked.filter((id) => !knownIds.has(id))
    const result = await db.transaction().execute(async (trx) => {
      // one writer per wallet at a time, so two imports at once cannot pass the cap together
      await sql`select pg_advisory_xact_lock(hashtext(${`market_watchlist:${req.account}`}))`.execute(trx)
      const have = new Set((await trx.selectFrom('market_watchlist').select('asset_id').where('address', '=', req.account).execute()).map((r) => r.asset_id.toString()))
      const fresh = add.filter((id) => !have.has(id))
      const room = Math.max(0, MARKET_WATCHLIST_MAX - have.size)
      const take = fresh.slice(0, room)
      if (take.length > 0) {
        await trx
          .insertInto('market_watchlist')
          .values(take.map((id) => ({ address: req.account, asset_id: BigInt(id) })))
          .onConflict((oc) => oc.columns(['address', 'asset_id']).doNothing())
          .execute()
      }
      return { added: take, already: add.filter((id) => have.has(id)), full: fresh.slice(room), total: have.size + take.length }
    })
    if (result.added.length === 0 && result.full.length > 0) return reply.code(409).send({ error: 'watchlist_full', ...result, unknown, max: MARKET_WATCHLIST_MAX })
    return { ...result, unknown, max: MARKET_WATCHLIST_MAX }
  })

  app.delete('/market-watchlist/:assetId', async (req) => {
    const { assetId } = z.object({ assetId: assetIdField }).parse(req.params)
    await db.deleteFrom('market_watchlist').where('address', '=', req.account).where('asset_id', '=', assetId).execute()
    return { ok: true }
  })

  // a report on a launch names its asset id (launch ids repeat across factories)
  app.post('/reports', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req) => {
    const body = z.object({ target: z.enum(['thesis', 'post', 'launch']), targetId: z.string().min(1).max(100), reason: z.string().trim().min(1).max(500) }).parse(req.body)
    const id = randomUUID()
    await db.insertInto('reports').values({ id, target: body.target, target_id: body.targetId, reporter: req.account, reason: body.reason }).execute()
    return { id }
  })
}
