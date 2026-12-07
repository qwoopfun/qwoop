import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { accountSummary, accountTrades, isTradeCursor } from '../profile.js'
import { address, cache } from './public.js'

/**
 * GET /v1/accounts/:address/summary: the numbers on a wallet's public profile (/u/<address> on the
 * site): trades, coins launched, calls, followers, first seen, and the estimated profit per period by
 * the leaderboard's rule. Read only, any address. The lists behind it already have their routes:
 * /v1/accounts/:address/positions, /v1/accounts/:address/trades, /v1/calls?author=, /v1/creators/:address.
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

  /**
   * GET /v1/accounts/:address/trades?limit=&before=: the wallet's trades and Window deposits, newest
   * first, with the token of each (the profile's Trades tab). `next` is the cursor of the next page.
   * The same per-client limit as the summary; the CDN keeps each page for 10 seconds.
   */
  app.get('/accounts/:address/trades', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30), before: z.string().refine(isTradeCursor, 'a cursor from next').optional() }).parse(req.query)
    const page = await accountTrades(db, who, q.limit, q.before)
    cache(reply, 10)
    return page
  })
}
