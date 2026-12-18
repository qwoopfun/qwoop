import type { FastifyPluginAsync } from 'fastify'
import { makeMemo } from '../cache.js'
import { type ChainFacts, type NetworkSection, type NetworkUse, buildStats, bucketLists, chainFacts, firstActivity, lastSigned, networkSection, networkUse, type StatsBody } from '../stats.js'
import { bucketQuery, resolvePeriod, statsQuery } from '../stats-period.js'
import { TEAM_WALLETS } from './profiles.js'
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
/** The network section's all-time counts: computed at most this often, whoever asks (two queries, one at a time). */
const NETWORK_TTL_MS = 5 * 60_000

/**
 * GET /v1/stats?period=week|month|quarter|year|ytd|all&compare=previous|yoy|none (or from/to as
 * YYYY-MM-DD): totals for the period and its comparison, the series by bucket, and the live chain
 * facts (balances, not affected by the period; the treasury with how its latest swap was signed).
 * The answer also carries `network`, what Qwoop brings to Algorand (all time, not affected by the
 * period): the ALGO online in consensus and held by Qwoop's apps (from the live chain facts), the
 * wallets that used Qwoop, how many signed with Falcon-1024, and the network fees the sponsor paid,
 * the team's and the treasury's wallets left out; null while the node or the counts do not answer.
 * GET /v1/stats/bucket?from=<iso>&to=<iso>[&list=launches|graduations|trades][&limit&offset]: the
 * launches, graduations and largest trades behind one bucket.
 * How every number is computed: src/stats.ts.
 */
export const statsRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const apps = {
    factories: config.factoryAppIds,
    buyback: config.buybackAppId,
    rewards: [config.rewardsAppId, config.rewardsV2AppId].filter((a): a is bigint => a !== undefined),
    orders: config.ordersAppId,
    locker: config.lockerAppId,
  }
  /** The team's wallets known from the configuration; the treasury is added from the chain facts. */
  const teamWallets = [...(config.statsExclude ?? []), ...(config.govTeam ?? []), ...TEAM_WALLETS]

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

  // the network section's counts, one build per exclusion list and NETWORK_TTL_MS (the list changes only
  // with the treasury); a failed build is not kept, and the answer goes out without the section
  const networkMemo = makeMemo(4)
  const network = async (facts: ChainFacts | null): Promise<NetworkSection | null> => {
    // without the facts the treasury is unknown (it would count as a user) and so is the stake: no section
    if (facts === null) return null
    const exclude = [...new Set([...teamWallets, ...(facts.treasury ? [facts.treasury.address] : [])])].sort()
    const use = await networkMemo<NetworkUse>(exclude.join(','), NETWORK_TTL_MS, () => heavy(() => networkUse(db, exclude))).catch((e: unknown) => {
      app.log.warn({ err: e }, 'stats: network counts failed')
      return null
    })
    return use === null ? null : networkSection(facts, use, app.deps.sponsor?.address ?? null)
  }

  app.get('/stats', STATS_RATE, async (req, reply) => {
    const q = statsQuery.parse(req.query)
    const stats = memo<StatsBody>(JSON.stringify(q), MEMO_MS, () => {
      const now = new Date()
      return heavy(() => firstActivity(db).then((first) => buildStats(db, resolvePeriod(q, now, first), now)))
    })
    const facts = liveFacts()
    const [body, f, net] = await Promise.all([stats, facts, facts.then(network)])
    cache(reply, 60)
    return {
      ...body,
      chain: f,
      ...(f === null ? { chainUnavailable: 'The node did not answer; the balances show again on the next load.' } : {}),
      network: net,
      apps: {
        factories: config.factoryAppIds,
        buyback: config.buybackAppId,
        rewards: config.rewardsAppId ?? null,
        ...(config.rewardsV2AppId !== undefined ? { rewardsV2: config.rewardsV2AppId } : {}),
        tinyman: config.tinymanAppId,
        ...(config.ordersAppId !== undefined ? { orders: config.ordersAppId } : {}),
        ...(config.lockerAppId !== undefined ? { locker: config.lockerAppId } : {}),
      },
    }
  })

  app.get('/stats/bucket', STATS_RATE, async (req, reply) => {
    const q = bucketQuery.parse(req.query)
    cache(reply, 60)
    return heavy(() => bucketLists(db, q))
  })
}
