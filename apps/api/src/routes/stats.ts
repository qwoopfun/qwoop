import type { FastifyPluginAsync } from 'fastify'
import { makeMemo } from '../cache.js'
import { type ChainFacts, buildStats, bucketLists, chainFacts, firstActivity, lastSigned, type StatsBody } from '../stats.js'
import { bucketQuery, resolvePeriod, statsQuery } from '../stats-period.js'
import { cache } from './public.js'
import { concurrencyLimit } from './tx.js'

/**
 * The stats queries aggregate whole tables, and anyone can ask with any custom range. The API's pool
 * has 5 connections, which sign-in and trades need: one answer is built at a time, its own queries at
 * most STATS_QUERIES_AT_ONCE together (src/stats.ts), so stats never hold more than 2 connections.
 * A few more wait, past that the answer is 503 busy. Each IP gets 20 a minute.
 */
const heavy = concurrencyLimit(1, 4)
const STATS_RATE = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }

/** One answer per query is reused this long in the process (the CDN keeps it as long again). */
const MEMO_MS = 60_000
/** Balances and consensus status: read from algod at most this often, whoever asks. */
const CHAIN_TTL_MS = 5 * 60_000

/**
 * GET /v1/stats?period=week|month|quarter|year|ytd|all&compare=previous|yoy|none (or from/to as
 * YYYY-MM-DD): totals for the period and its comparison, the series by bucket, and the live chain
 * facts (balances, not affected by the period; the treasury with how its latest swap was signed).
 * GET /v1/stats/bucket?from=<iso>&to=<iso>[&list=launches|graduations|trades][&limit&offset]: the
 * launches, graduations and largest trades behind one bucket.
 * How every number is computed: src/stats.ts.
 */
export const statsRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const apps = { factories: config.factoryAppIds, buyback: config.buybackAppId, rewards: [config.rewardsAppId, config.rewardsV2AppId].filter((a): a is bigint => a !== undefined) }

  const memo = makeMemo()
  let chain: { at: number; facts: Promise<ChainFacts> } | null = null
  const liveFacts = (): Promise<ChainFacts | null> => {
    if (chain === null || Date.now() - chain.at > CHAIN_TTL_MS) {
      // the treasury's latest swap says how it signs (a Falcon-1024 account): one indexed read per refresh
      const facts = chainFacts(algorand.client.algod, apps).then(async (f) =>
        f.treasury ? { ...f, treasury: { ...f.treasury, signed: await lastSigned(db, f.treasury.address).catch(() => null) } } : f,
      )
      chain = { at: Date.now(), facts }
      // a failed read is not kept: the next request tries again
      facts.catch(() => {
        if (chain?.facts === facts) chain = null
      })
    }
    return chain.facts.catch(() => null)
  }

  app.get('/stats', STATS_RATE, async (req, reply) => {
    const q = statsQuery.parse(req.query)
    const stats = memo<StatsBody>(JSON.stringify(q), MEMO_MS, () => {
      const now = new Date()
      return heavy(() => firstActivity(db).then((first) => buildStats(db, resolvePeriod(q, now, first), now)))
    })
    const [body, facts] = await Promise.all([stats, liveFacts()])
    cache(reply, 60)
    return {
      ...body,
      chain: facts,
      ...(facts === null ? { chainUnavailable: 'The node did not answer; the balances show again on the next load.' } : {}),
      apps: { factories: config.factoryAppIds, buyback: config.buybackAppId, rewards: config.rewardsAppId ?? null, ...(config.rewardsV2AppId !== undefined ? { rewardsV2: config.rewardsV2AppId } : {}), tinyman: config.tinymanAppId },
    }
  })

  app.get('/stats/bucket', STATS_RATE, async (req, reply) => {
    const q = bucketQuery.parse(req.query)
    cache(reply, 60)
    return heavy(() => bucketLists(db, q))
  })
}
