import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import type { RewardsSet } from '../rewards.js'
import { address } from './public.js'

/**
 * The traders' cashback (docs/RULES.md §6d), read only:
 *   GET /v1/rewards                  an app's totals and its recent weeks, and every app served
 *   GET /v1/rewards/weeks/:week      a week's published list, byte for byte (sha256 = dataHash on chain)
 *   GET /v1/rewards/:address         what an address earned over every app, what one claim pays now
 * Each factory pays its own rewards app (QwoopRewards, then QwoopRewardsV2): the first two take
 * ?app=<id>, the first app by default. Without a rewards app configured, every route answers { enabled: false }.
 */
const appQuery = z.object({ app: z.coerce.bigint().min(1n).max(2n ** 64n - 1n).optional() })
export const rewardsRoutes =
  (rewards: RewardsSet | undefined): FastifyPluginAsync =>
  async (app) => {
    app.get('/rewards', async (req, reply) => {
      if (!rewards) return { enabled: false }
      const one = rewards.of(appQuery.parse(req.query).app)
      if (one === undefined) return reply.code(404).send({ error: 'rewards_app_not_found' })
      reply.header('cache-control', 'public, max-age=30')
      return { enabled: true, ...(await one.summary()), apps: rewards.appIds }
    })

    app.get('/rewards/weeks/:week', async (req, reply) => {
      const { week } = z.object({ week: z.string().regex(/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?Z)?$/, 'a Monday, YYYY-MM-DD') }).parse(req.params)
      if (!rewards) return reply.code(404).send({ error: 'rewards_disabled' })
      const one = rewards.of(appQuery.parse(req.query).app)
      if (one === undefined) return reply.code(404).send({ error: 'rewards_app_not_found' })
      const at = new Date(week.length === 10 ? `${week}T00:00:00Z` : week)
      // 2026-13-45 matches the pattern but is no date: a bad request, not a server error
      if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== week.slice(0, 10)) return reply.code(400).send({ error: 'bad_request', message: 'a Monday, YYYY-MM-DD' })
      const list = await one.list(at)
      if (list === null) return reply.code(404).send({ error: 'week_not_found' })
      // a posted list never changes: its hash is on chain
      reply.header('cache-control', 'public, max-age=3600').type('application/json; charset=utf-8')
      return reply.send(list)
    })

    // each answer reads a box from the node, uncached: its own tighter limit keeps one client from
    // spending the API's node quota (sign-in and trading need it)
    app.get('/rewards/:address', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
      const params = z.object({ address }).parse(req.params)
      if (!rewards) return { enabled: false }
      reply.header('cache-control', 'no-store')
      return { enabled: true, ...(await rewards.view(params.address)) }
    })
  }
