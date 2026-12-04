import type { FastifyPluginAsync } from 'fastify'
import { type ChainFacts, buildStats, bucketLists, chainFacts, firstActivity, type StatsBody } from '../stats.js'
import { bucketQuery, resolvePeriod, statsQuery } from '../stats-period.js'
import { cache } from './public.js'

/** One answer per query is reused this long in the process (the CDN keeps it as long again). */
const MEMO_MS = 60_000
/** Balances and consensus status: read from algod at most this often, whoever asks. */
const CHAIN_TTL_MS = 5 * 60_000

/**
 * GET /v1/stats?period=week|month|quarter|year|ytd|all&compare=previous|yoy|none (or from/to as
 * YYYY-MM-DD): totals for the period and its comparison, the series by bucket, and the live chain
 * facts (balances, not affected by the period).
 * GET /v1/stats/bucket?from=<iso>&to=<iso>[&list=launches|graduations|trades][&limit&offset]: the
 * launches, graduations and largest trades behind one bucket.
 * How every number is computed: src/stats.ts.
 */
export const statsRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const apps = { factories: config.factoryAppIds, buyback: config.buybackAppId, rewards: config.rewardsAppId }

  const memo = new Map<string, { at: number; body: Promise<StatsBody> }>()
  let chain: { at: number; facts: Promise<ChainFacts> } | null = null
  const liveFacts = (): Promise<ChainFacts | null> => {
    if (chain === null || Date.now() - chain.at > CHAIN_TTL_MS) {
      const facts = chainFacts(algorand.client.algod, apps)
      chain = { at: Date.now(), facts }
      // a failed read is not kept: the next request tries again
      facts.catch(() => {
        if (chain?.facts === facts) chain = null
      })
    }
    return chain.facts.catch(() => null)
  }

  app.get('/stats', async (req, reply) => {
    const q = statsQuery.parse(req.query)
    const key = JSON.stringify(q)
    let hit = memo.get(key)
    if (hit === undefined || Date.now() - hit.at > MEMO_MS) {
      const now = new Date()
      const body = firstActivity(db).then((first) => buildStats(db, resolvePeriod(q, now, first), now))
      hit = { at: Date.now(), body }
      memo.set(key, hit)
      if (memo.size > 500) for (const [k, v] of memo) if (Date.now() - v.at > MEMO_MS) memo.delete(k)
      body.catch(() => memo.delete(key))
    }
    const [body, facts] = await Promise.all([hit.body, liveFacts()])
    cache(reply, 60)
    return {
      ...body,
      chain: facts,
      ...(facts === null ? { chainUnavailable: 'The node did not answer; the balances show again on the next load.' } : {}),
      apps: { factories: config.factoryAppIds, buyback: config.buybackAppId, rewards: config.rewardsAppId ?? null, tinyman: config.tinymanAppId },
    }
  })

  app.get('/stats/bucket', async (req, reply) => {
    const q = bucketQuery.parse(req.query)
    cache(reply, 60)
    return bucketLists(db, q)
  })
}
