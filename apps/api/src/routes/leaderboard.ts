import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { makeMemo } from '../cache.js'
import { type LeaderRow, PERIODS, type Period, leaderboard } from '../social.js'

/**
 * One answer per kind and period is reused for a minute (the CDN keeps it as long again): the traders
 * board reads every indexed trade (about 1 s at 200,000 trades, 5 to 8 s at 2,000,000), and it is an
 * estimate anyway. It is always the top MEMO_ROWS, cut to the `limit` asked: a `limit` in the key
 * would let a client run a fresh scan with every value of it.
 */
const MEMO_MS = 60_000
const MEMO_ROWS = 100

/**
 * GET /v1/leaderboard?kind=traders|creators&period=24h|1w|1m|all
 * Traders by profit over the period (realised + unrealised, marked at the last indexed price), creators
 * by the creator fees their launches earned. How each number is computed: src/social.ts, leaderboard().
 * For creators, `trades` counts the launches that earned in the period.
 */
export const leaderboardRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  const memo = makeMemo()

  app.get('/leaderboard', async (req, reply) => {
    const q = z
      .object({ kind: z.enum(['traders', 'creators']).default('traders'), period: z.enum(PERIODS).default('24h'), limit: z.coerce.number().int().min(1).max(100).default(50) })
      .parse(req.query)
    // a failed read is not remembered
    const rows = (await memo<LeaderRow[]>(`${q.kind}:${q.period}`, MEMO_MS, () => leaderboard(db, q.kind, q.period as Period, MEMO_ROWS))).slice(0, q.limit)
    reply.header('cache-control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120')
    return {
      kind: q.kind,
      period: q.period,
      basis: q.kind === 'traders' ? 'Profit from indexed trades in the period, holdings valued at the last indexed price (est.).' : 'Creator fees earned by the launches in the period.',
      rows,
    }
  })
}
