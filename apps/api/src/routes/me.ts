import { randomUUID } from 'node:crypto'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { factoryField, resolveFactory } from '../launch.js'
import { uint } from '../schemas.js'
import { sessionAddress } from '../session.js'
import { listLaunches } from '../views.js'

declare module 'fastify' {
  interface FastifyRequest {
    account: string
  }
}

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

  // a report on a launch names its asset id (launch ids repeat across factories)
  app.post('/reports', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req) => {
    const body = z.object({ target: z.enum(['thesis', 'post', 'launch']), targetId: z.string().min(1).max(100), reason: z.string().trim().min(1).max(500) }).parse(req.body)
    const id = randomUUID()
    await db.insertInto('reports').values({ id, target: body.target, target_id: body.targetId, reporter: req.account, reason: body.reason }).execute()
    return { id }
  })
}
