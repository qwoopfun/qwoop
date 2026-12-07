import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { FOLLOW_CURSOR, accountFollows, accountSummary, accountTrades, buyOfTx, isTradeCursor } from '../profile.js'
import { ensureCode } from '../referrals.js'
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

  /**
   * GET /v1/accounts/:address/follows?kind=followers|following&limit=&before=: who follows the wallet,
   * or whom it follows, latest first (the profile's Followers and Following lists). Wallets the
   * moderation banned are left out. `next` is the cursor of the next page. The CDN keeps a page 15 s.
   */
  app.get('/accounts/:address/follows', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    const q = z
      .object({
        kind: z.enum(['followers', 'following']).default('followers'),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        before: z.string().regex(FOLLOW_CURSOR, 'a cursor from next').optional(),
      })
      .parse(req.query)
    const page = await accountFollows(db, who, q.kind, q.limit, q.before)
    cache(reply, 15)
    return { kind: q.kind, ...page }
  })

  /**
   * GET /v1/trades/:txid: one confirmed buy, as indexed, with its token and the buyer's referral code:
   * the share-your-buy card (qwoop.fun/b/<txid>) is drawn from it, so a card can only show a buy that
   * happened. A buy never changes once indexed: the CDN keeps it for a day; a txid not indexed (yet)
   * answers 404 for a few seconds only, as the indexer is a few seconds behind the chain.
   */
  app.get('/trades/:txid', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { txid } = z.object({ txid: z.string().regex(/^[A-Z2-7]{52}$/) }).parse(req.params)
    const buy = await buyOfTx(db, txid)
    if (buy === null) {
      reply.header('cache-control', 'public, max-age=2, s-maxage=3')
      return reply.code(404).send({ error: 'trade_not_found' })
    }
    const refCode = await ensureCode(db, buy.trader)
    cache(reply, 86_400)
    return { ...buy, refCode }
  })
}
