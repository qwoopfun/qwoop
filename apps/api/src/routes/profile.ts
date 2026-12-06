import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { accountSummary } from '../profile.js'
import { address, cache } from './public.js'

/**
 * GET /v1/accounts/:address/summary: the numbers on a wallet's public profile (/u/<address> on the
 * site): trades, coins launched, calls, followers, first seen, and the estimated profit per period by
 * the leaderboard's rule. Read only, any address. The lists behind it already have their routes:
 * /v1/accounts/:address/positions, /v1/calls?author=, /v1/creators/:address.
 * Its own limit (30 a minute per client, like the other per-address reads), so nobody walks every
 * address through it; the CDN keeps each answer for 30 seconds.
 */
export const profileRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  app.get('/accounts/:address/summary', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    const summary = await accountSummary(db, who)
    cache(reply, 30)
    return summary
  })
}
