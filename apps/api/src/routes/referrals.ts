import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { REF_LEVEL_BPS, addressOfCode, ensureCode, isRefCode } from '../referrals.js'
import { sessionAddress } from '../session.js'
import { address } from './public.js'

/**
 * GET /v1/referrals/:address   an address's link code (null until it has one), how many traders it
 *                              brought in on each level, and what its levels earned (microAlgo, from
 *                              confirmed groups). A read only: it never creates a code.
 * GET /v1/referrals/code/:code whether a link code is known (the site shows "invited by" before a trade)
 * POST /v1/referrals/code      the signed-in wallet's link code, created on its first call (a session)
 *
 * Who brought whom and what was paid are public on chain anyway (the payments carry qwoop/ref/<level>),
 * so the reads need no session. Creating a code is a write: only for the wallet that signed in, so a
 * scraper walking addresses cannot fill referral_codes (review 16 Dec, package 2).
 */
export const referralsRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps

  app.get('/referrals/code/:code', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { code } = req.params as { code: string }
    reply.header('cache-control', 'public, max-age=300')
    if (!isRefCode(code)) return reply.code(404).send({ error: 'not_found' })
    const a = await addressOfCode(db, code)
    if (a === null) return reply.code(404).send({ error: 'not_found' })
    return { code, address: a }
  })

  app.get('/referrals/:address', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    const code = (await db.selectFrom('referral_codes').select('code').where('address', '=', who).executeTakeFirst())?.code ?? null
    const counts = await sql<{ l1: number; l2: number; l3: number }>`
      with l1 as (select trader from qwoop.referrals where referrer = ${who}),
           l2 as (select r.trader from qwoop.referrals r join l1 on r.referrer = l1.trader),
           l3 as (select r.trader from qwoop.referrals r join l2 on r.referrer = l2.trader)
      select (select count(*)::int from l1) as l1, (select count(*)::int from l2) as l2, (select count(*)::int from l3) as l3`.execute(db)
    const earned = await db
      .selectFrom('referral_payouts')
      .select(['level', sql<string>`sum(amount)::text`.as('total'), sql<number>`count(*)::int`.as('trades')])
      .where('referrer', '=', who)
      .groupBy('level')
      .execute()
    const recent = await db.selectFrom('referral_payouts').select(['txid', 'level', 'trader', 'amount', 'round', 'created_at']).where('referrer', '=', who).orderBy('created_at', 'desc').limit(20).execute()
    const c = counts.rows[0] ?? { l1: 0, l2: 0, l3: 0 }
    const byLevel = [1, 2, 3].map((level) => {
      const e = earned.find((x) => Number(x.level) === level)
      return { level, shareBps: Number(REF_LEVEL_BPS[level - 1]), traders: level === 1 ? c.l1 : level === 2 ? c.l2 : c.l3, earnedMicro: e ? e.total : '0', trades: e ? e.trades : 0 }
    })
    reply.header('cache-control', 'private, max-age=30')
    return {
      address: who,
      code,
      levels: byLevel,
      earnedMicro: byLevel.reduce((t, l) => t + BigInt(l.earnedMicro), 0n).toString(),
      recent: recent.map((r) => ({ txid: r.txid, level: r.level, trader: r.trader, amountMicro: r.amount.toString(), round: r.round.toString(), at: r.created_at })),
    }
  })

  app.post('/referrals/code', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const who = await sessionAddress(db, req)
    if (who === null) return reply.code(401).send({ error: 'sign_in_required' })
    return { address: who, code: await ensureCode(db, who) }
  })
}
