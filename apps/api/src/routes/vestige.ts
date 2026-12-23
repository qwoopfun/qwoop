import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import * as C from '@qwoop/curve'
import { sql } from 'kysely'
import { notHiddenSql } from '../moderation.js'
import { makeMemo } from '../cache.js'
import { MAINNET_GENESIS_HASH } from '../startup.js'
import { readSupplies } from '../supply.js'
import { ipGroup } from '../ip.js'
import {
  ALGORAND_NETWORK_ID,
  ALGO_ASSET,
  type Amm,
  algoPerWhole,
  aggregateCandles,
  candlePlan,
  type CompatAsset,
  CompatInputError,
  assetConfidence,
  confidenceOf,
  DEFAULT_LIMIT,
  type Denomination,
  FIELD_NOTES,
  INTERVAL_SPANS,
  labelParams,
  labelsOf,
  MAX_BASE_CANDLES,
  MAX_CANDLES,
  MAX_LIMIT,
  MAX_OFFSET,
  NULL_FIELDS,
  type PricesAgo,
  PROTOCOLS,
  type RatesAgo,
  ALGO_RATES,
  protocolParam,
  type RawCandle,
  rankAssets,
  SUPPORTED_ENDPOINTS,
  USDC_ID,
  assetDetail,
  assetIdsParam,
  boolParam,
  compatJson,
  denominatingParam,
  intParam,
  networkParam,
  numberParam,
  orderParams,
  orderValue,
  paginated,
  refuseUnsupported,
  sortAssets,
} from '../vestige.js'
import { HIDDEN_SQL, PRIMARY_POOL, USDC_ASSET_ID, USD_POOL_MIN_ALGO } from './market.js'
import { vestigeOpenApi } from '../vestige-openapi.js'

/**
 * The Vestige-compatible read API, registered under /vestige/v4 (src/vestige.ts says why and which
 * fields stay null). Read-only and the same for everyone:
 *   - from our database only: no node request per call (the Terminal's indexer wrote the rows);
 *   - never the session cookie: it is dropped before any handler runs, and no answer depends on who asks;
 *   - open to every origin for GET (the API's CORS), cached at the CDN for a few seconds;
 *   - 120 requests a minute per client (an IPv6 client counts by its /64), as Vestige and Nodely allow.
 * Any other path under /vestige/v4 answers 404 with the list of supported endpoints.
 */

/** Requests a minute per client over all these routes together (one counter, not one per route). */
export const VESTIGE_RATE_PER_MINUTE = 120
/** Of those, the requests a minute per client to the routes no CDN can share (candles, search: each asks its own range or words). */
export const VESTIGE_HEAVY_RATE_PER_MINUTE = 60
/** ALGO's total supply in microAlgo (10 billion ALGO), for /assets?asset_ids=0. */
const ALGO_TOTAL_MICRO = 10_000_000_000_000_000n
/** The whole Terminal as the list and the search read it, built at most once per this long per process. */
const UNIVERSE_TTL_MS = 30_000
/** Prices and assets by id, shared by everyone asking the same ids meanwhile. */
const BY_ID_TTL_MS = 3_000
// as short as the prices it converts, so a price and its rate are read together
const USD_TTL_MS = 3_000
const CACHE_SECONDS = 10

function cache(reply: FastifyReply, seconds = CACHE_SECONDS): void {
  reply.header('cache-control', `public, max-age=${Math.min(seconds, 5)}, s-maxage=${seconds}, stale-while-revalidate=${seconds * 3}`)
}

/**
 * A FastAPI-style 422, as Vestige answered a bad request; too many ids is Vestige's own 406. A price
 * we cannot give right now (no USDC rate) is a 503 that no cache keeps: it passes.
 */
function invalid(reply: FastifyReply, e: CompatInputError) {
  if (e.issue.type === 'price_unavailable') {
    reply.header('cache-control', 'no-store').header('retry-after', '5')
    return reply.code(503).send({ detail: e.issue.msg, error: 'price_unavailable' })
  }
  reply.header('cache-control', 'public, max-age=60, s-maxage=60')
  if (e.issue.type === 'too_many_assets') return reply.code(406).send({ detail: 'Too many assets' })
  return reply.code(422).send({ error: 'invalid_request', detail: [e.issue] })
}

/** The heavy routes (their own, lower limit): candles and search. */
const isHeavy = (url: string) => /\/candles(\?|$)|\/assets\/search(\?|$)/.test(url)

const unixSeconds = (d: Date | null): number | null => (d === null ? null : Math.floor(d.getTime() / 1000))

/** When a pool's reserves were last read: with its last trade, or from its own state. */
const readAt = (r: { last_trade_at: Date | null; reserves_read_at: Date | null }): number => Math.max(unixSeconds(r.last_trade_at) ?? 0, unixSeconds(r.reserves_read_at) ?? 0)

/** Every Qwoop launch's token has 6 decimals (the factory mints 1B with 6). */
const QWOOP_DECIMALS = 6

interface CurveRow {
  asset_id: bigint
  name: string
  unit_name: string
  status: string
  launched_at: Date
  image_cid: string | null
  price: string
  real_algo: bigint
  token_reserve: string
  last_trade_at: Date
  v1h: string | null
  n1h: number | null
  v1d: string | null
  n1d: number | null
  v7d: string | null
  n7d: number | null
}

interface BaseRow {
  asset_id: bigint
  amm: Amm
  reserve_asset: string | null
  name: string | null
  unit_name: string | null
  decimals: number
  price: string | null
  reserve_algo: bigint | null
  last_trade_at: Date | null
  reserves_read_at: Date | null
  launched_at: Date | null
  launch_image: string | null
  has_logo: boolean
  v1h: string | null
  n1h: number | null
  v1d: string | null
  n1d: number | null
  v7d: string | null
  n7d: number | null
}

export const vestigeRoutes: FastifyPluginAsync = async (app) => {
  const { config } = app.deps
  const db = app.deps.publicDb ?? app.deps.db
  // what a request names (ids, a page) goes in `memo`; what everyone shares (the whole universe, the
  // USD rate, the network) in `pinned`, so many different ids cannot push it out
  const memo = makeMemo(1_000)
  const pinned = makeMemo(50)
  const shared = (ms: number) => config.readCacheMs ?? ms
  // the API's own public origin, for the image links; unset: no image links
  const publicUrl = config.publicApiUrl?.replace(/\/$/, '') ?? null
  // as Vestige wrote it
  const stage = config.genesisHash === MAINNET_GENESIS_HASH ? 'Mainnet' : 'Testnet'

  // never read who is asking: the cookie is dropped before any handler (and its answer is the same for everyone)
  app.addHook('onRequest', async (req) => {
    delete req.headers.cookie
    ;(req as FastifyRequest & { cookies: Record<string, string> }).cookies = {}
  })
  // one counter per client for every route here, and a lower one for the heavy routes, on top of the API's own limit
  const limiter = app.createRateLimit({ max: VESTIGE_RATE_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (req) => `vestige:${ipGroup(req.clientIp)}` })
  const heavyLimiter = app.createRateLimit({ max: VESTIGE_HEAVY_RATE_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (req) => `heavy:${ipGroup(req.clientIp)}` })
  // the counter closest to its limit, per request: the one x-ratelimit-* shows (set at onSend, over the
  // API's own wider limit, whose route hook writes its headers after ours)
  const shown = new WeakMap<FastifyRequest, { max: number; remaining: number; reset: number }>()
  app.addHook('onRequest', async (req, reply) => {
    const heavy = isHeavy(req.url)
    for (const [l, max] of heavy ? ([[limiter, VESTIGE_RATE_PER_MINUTE], [heavyLimiter, VESTIGE_HEAVY_RATE_PER_MINUTE]] as const) : ([[limiter, VESTIGE_RATE_PER_MINUTE]] as const)) {
      const r = await l(req)
      if (r.isAllowed) continue
      const seen = shown.get(req)
      if (seen === undefined || r.remaining < seen.remaining) shown.set(req, { max, remaining: r.remaining, reset: r.ttlInSeconds })
      if (!r.isExceeded) continue
      shown.set(req, { max, remaining: 0, reset: r.ttlInSeconds })
      reply.code(429).header('retry-after', String(r.ttlInSeconds)).header('cache-control', 'no-store')
      reply.send({ detail: 'Too Many Requests', error: 'rate_limited', message: `At most ${max} requests a minute per client${max === VESTIGE_HEAVY_RATE_PER_MINUTE ? ' to candles and search' : ''}: try again in ${r.ttlInSeconds} s.` })
      return reply
    }
  })
  // how fresh the data is, on every answer: the round the indexer has read, and how long ago
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-request-id', String(req.id))
    const limit = shown.get(req)
    if (limit !== undefined) reply.header('x-ratelimit-limit', String(limit.max)).header('x-ratelimit-remaining', String(limit.remaining)).header('x-ratelimit-reset', String(limit.reset))
    const s = await network().catch(() => null)
    if (s?.block != null) reply.header('x-qwoop-last-round', String(s.block))
    if (s?.cache_updated_at != null) reply.header('x-qwoop-data-age-seconds', String(Math.max(0, Math.floor(Date.now() / 1000) - s.cache_updated_at)))
    return payload
  })
  // Vestige's JSON: ids and raw amounts as numbers
  app.setReplySerializer((payload) => compatJson(payload))
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof CompatInputError) return invalid(reply, err)
    const status = (err as { statusCode?: number }).statusCode ?? 500
    if (status >= 500) req.log.error(err)
    // a statement past the public pool's time limit: busy, try again
    const busy = /statement timeout|canceling statement/i.test((err as Error).message ?? '')
    if (busy || status >= 500) reply.header('cache-control', 'no-store')
    if (busy) return reply.code(503).header('retry-after', '5').send({ detail: 'Service Unavailable', error: 'busy' })
    return reply.code(status).send({ detail: status === 429 ? 'Too Many Requests' : status >= 500 ? 'Internal Server Error' : (err as Error).message, error: status === 429 ? 'rate_limited' : status >= 500 ? 'internal_error' : (err as Error).message })
  })

  /** USD per ALGO from the deepest USDC pool (as the Terminal's), or null when none is deep enough. */
  const usdPerAlgo = () =>
    pinned('usd', shared(USD_TTL_MS), async () => {
      const r = await sql<{ price: string | null }>`
        select price::text as price from qwoop.market_pools
        where asset_id = ${USDC_ASSET_ID} and reserve_algo >= ${USD_POOL_MIN_ALGO} and price > 0
        order by reserve_algo desc limit 1`.execute(db)
      const p = Number(r.rows[0]?.price ?? 0)
      return p > 0 ? 1 / p : null
    })

  /** The asked denomination, or a 422 when USDC is asked and no USDC pool is deep enough. */
  async function denomination(q: Record<string, unknown>): Promise<Denomination> {
    const id = denominatingParam(q)
    if (id === 0) return { id: 0, perAlgo: 1 }
    const usd = await usdPerAlgo()
    if (usd === null) throw new CompatInputError({ loc: ['query', 'denominating_asset_id'], msg: 'no USDC price right now: ask in ALGO (denominating_asset_id=0)', type: 'price_unavailable' })
    return { id: USDC_ID, perAlgo: usd }
  }

  const imageOf = (r: Pick<BaseRow, 'asset_id' | 'launch_image' | 'has_logo'>): string | null =>
    publicUrl === null ? null : r.launch_image !== null ? `${publicUrl}/v1/img/${r.launch_image}` : r.has_logo ? `${publicUrl}/v1/market/logo/${r.asset_id}` : null

  /**
   * Every Terminal token (one row per asset, its primary pool), with its volumes and swaps of the last
   * hour (5-minute candles), day and week (hourly candles) and its supply. Built at most once per
   * UNIVERSE_TTL_MS per process, however many ask.
   */
  const universe = () =>
    pinned('universe', shared(UNIVERSE_TTL_MS), async (): Promise<CompatAsset[]> => {
      const r = await sql<BaseRow>`
        with week as (
          select asset_id,
            sum(volume_micro) filter (where start_at >= now() - interval '24 hours') as v1d,
            sum(buys + sells) filter (where start_at >= now() - interval '24 hours')::int as n1d,
            sum(volume_micro) as v7d, sum(buys + sells)::int as n7d
          from qwoop.market_candles where span = '1h' and start_at >= now() - interval '7 days'
          group by asset_id
        ), hour as (
          select asset_id, sum(volume_micro) as v1h, sum(buys + sells)::int as n1h
          from qwoop.market_candles where span = '5m' and start_at >= now() - interval '1 hour'
          group by asset_id
        )
        select p.asset_id, p.amm, p.reserve_asset::text as reserve_asset, a.name, a.unit_name, a.decimals, p.price::text as price, p.reserve_algo, p.last_trade_at, p.reserves_read_at,
          l.launched_at, case when hidden.asset_id is null then l.image_cid end as launch_image,
          (hidden.asset_id is null and g.location is not null) as has_logo,
          trim_scale(h.v1h / 1000000)::text as v1h, h.n1h, trim_scale(w.v1d / 1000000)::text as v1d, w.n1d,
          trim_scale(w.v7d / 1000000)::text as v7d, w.n7d
        from qwoop.market_pools p
        join qwoop.market_assets a on a.asset_id = p.asset_id and not a.deleted
        left join qwoop.launches l on l.asset_id = p.asset_id
        left join qwoop.market_logos g on g.asset_id = p.asset_id
        left join week w on w.asset_id = p.asset_id
        left join hour h on h.asset_id = p.asset_id
        left join lateral (${HIDDEN_SQL}) hidden on true
        where ${PRIMARY_POOL}`.execute(db)
      const curve = await curveRows()
      const supplies = await readSupplies(db, [...r.rows.map((x) => x.asset_id), ...curve.map((x) => x.asset_id)], config.lockerAppId)
      const tokens = [...r.rows.map((x) => toAsset(x, supplies.get(x.asset_id.toString()) ?? null)), ...curve.map((x) => curveAsset(x, supplies.get(x.asset_id.toString()) ?? null))]
      return rankAssets([algoAsset(tokens), ...tokens])
    })

  /**
   * The Qwoop launches still on their curve (or in their opening window, or completed and not yet in a
   * pool): no Terminal pool yet, so no other API prices them. A token with a pool is read from the pool
   * (the pool wins, so a token that just graduated is never listed twice); a launch moderation hides is
   * left out. Volumes and swaps from the launch's own candles, as the pools' come from theirs.
   */
  async function curveRows() {
    return (
      await sql<CurveRow>`
        with week as (
          select factory_app_id, launch_id,
            sum(volume_micro) filter (where start_at >= now() - interval '24 hours') as v1d,
            sum(buys + sells) filter (where start_at >= now() - interval '24 hours')::int as n1d,
            sum(volume_micro) as v7d, sum(buys + sells)::int as n7d
          from qwoop.candles where span = '1h' and start_at >= now() - interval '7 days'
          group by factory_app_id, launch_id
        ), hour as (
          select factory_app_id, launch_id, sum(volume_micro) as v1h, sum(buys + sells)::int as n1h
          from qwoop.candles where span = '5m' and start_at >= now() - interval '1 hour'
          group by factory_app_id, launch_id
        )
        select l.asset_id, l.name, l.unit_name, l.status, l.launched_at, l.image_cid, c.price::text as price, c.real_algo, c.token_reserve::text as token_reserve,
          coalesce(c.last_trade_at, l.launched_at) as last_trade_at,
          trim_scale(h.v1h / 1000000)::text as v1h, h.n1h, trim_scale(w.v1d / 1000000)::text as v1d, w.n1d, trim_scale(w.v7d / 1000000)::text as v7d, w.n7d
        from qwoop.launches l
        join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id
        left join week w on w.factory_app_id = l.factory_app_id and w.launch_id = l.launch_id
        left join hour h on h.factory_app_id = l.factory_app_id and h.launch_id = l.launch_id
        where l.status in ('window', 'curve', 'completed')
          and not exists (select 1 from qwoop.market_pools p where p.asset_id = l.asset_id)
          and ${notHiddenSql('launch', sql`l.asset_id::text`)}`.execute(db)
    ).rows
  }

  /** How far a launch is along its curve, 0 to 1 (1 once completed), as the launch pages show it. */
  const progressOf = (status: string, realAlgo: bigint) => (status === 'completed' || status === 'graduated' ? 1 : Number(C.progressBps(C.DEFAULT_PARAMS, { realAlgo, tokenReserve: C.DEFAULT_PARAMS.supply })) / 10_000)

  function curveAsset(x: CurveRow, supply: CompatAsset['supply']): CompatAsset {
    return {
      rank: null,
      amm: 'qwoop',
      id: x.asset_id,
      name: x.name,
      ticker: x.unit_name,
      decimals: QWOOP_DECIMALS,
      createdAt: unixSeconds(x.launched_at),
      priceAlgo: algoPerWhole(x.price, QWOOP_DECIMALS),
      volume1hAlgo: Number(x.v1h ?? 0),
      volume1dAlgo: Number(x.v1d ?? 0),
      volume7dAlgo: Number(x.v7d ?? 0),
      swaps1h: x.n1h ?? 0,
      swaps1d: x.n1d ?? 0,
      swaps7d: x.n7d ?? 0,
      // the ALGO the curve holds: one side, never doubled
      tvlAlgo: Number(x.real_algo) / 1e6,
      reserveWhole: Number(x.token_reserve) / 10 ** QWOOP_DECIMALS,
      bondProgress: progressOf(x.status, x.real_algo),
      supply,
      image: publicUrl === null || x.image_cid === null ? null : `${publicUrl}/v1/img/${x.image_cid}`,
      lastTradeAt: unixSeconds(x.last_trade_at),
      readAt: unixSeconds(x.last_trade_at)!,
    }
  }

  /**
   * ALGO itself (id 0), as Vestige listed it: price 1 in ALGO, its volumes and swaps the sum over
   * every token here (each trade has an ALGO side), its tvl and lockup the ALGO held by those pools.
   */
  function algoAsset(tokens: CompatAsset[]): CompatAsset {
    const sum = (f: (a: CompatAsset) => number | null) => tokens.reduce((t, a) => t + (f(a) ?? 0), 0)
    // the ALGO held: half of a pool's tvl (its ALGO side), all of a curve's (it holds only ALGO)
    const lockup = sum((a) => (a.tvlAlgo === null ? null : a.amm === 'qwoop' ? a.tvlAlgo : a.tvlAlgo / 2))
    const tvl = lockup * 2
    return {
      rank: 1,
      amm: null,
      id: ALGO_ASSET.id,
      name: ALGO_ASSET.name,
      ticker: ALGO_ASSET.ticker,
      decimals: ALGO_ASSET.decimals,
      createdAt: ALGO_ASSET.createdAt,
      priceAlgo: 1,
      volume1hAlgo: sum((a) => a.volume1hAlgo),
      volume1dAlgo: sum((a) => a.volume1dAlgo),
      volume7dAlgo: sum((a) => a.volume7dAlgo),
      swaps1h: sum((a) => a.swaps1h),
      swaps1d: sum((a) => a.swaps1d),
      swaps7d: sum((a) => a.swaps7d),
      tvlAlgo: tvl,
      reserveWhole: lockup,
      bondProgress: null,
      supply: null,
      image: null,
      lastTradeAt: Math.max(0, ...tokens.map((a) => a.lastTradeAt ?? 0)),
      readAt: Math.max(0, ...tokens.map((a) => a.readAt)),
    }
  }

  function toAsset(x: BaseRow, supply: CompatAsset['supply']): CompatAsset {
    return {
      rank: null,
      amm: x.amm,
      id: x.asset_id,
      name: x.name,
      ticker: x.unit_name,
      decimals: x.decimals,
      createdAt: unixSeconds(x.launched_at),
      priceAlgo: algoPerWhole(x.price, x.decimals),
      volume1hAlgo: Number(x.v1h ?? 0),
      volume1dAlgo: Number(x.v1d ?? 0),
      volume7dAlgo: Number(x.v7d ?? 0),
      swaps1h: x.n1h ?? 0,
      swaps1d: x.n1d ?? 0,
      swaps7d: x.n7d ?? 0,
      tvlAlgo: x.reserve_algo === null ? null : (Number(x.reserve_algo) * 2) / 1e6,
      reserveWhole: x.reserve_asset === null ? null : Number(x.reserve_asset) / 10 ** x.decimals,
      // a Qwoop launch in its pool has graduated
      bondProgress: x.launched_at === null ? null : 1,
      supply,
      image: imageOf(x),
      lastTradeAt: unixSeconds(x.last_trade_at),
      readAt: readAt(x),
    }
  }

  /**
   * The price 1 hour, 1 day and 7 days ago of each token on a page: the close of the last candle that
   * ended by then (5-minute candles for the hour, hourly ones for the day and the week), looked up by
   * the candles' primary key. A token with no trade since then still has its current price; one whose
   * last candle before then is older than 30 days gives null.
   */
  async function pricesAgo(page: CompatAsset[]): Promise<Map<string, PricesAgo>> {
    const out = new Map<string, PricesAgo>()
    // ALGO in ALGO is 1 at any time
    for (const a of page) if (a.id === 0n) out.set('0', { price1h: 1, price1d: 1, price7d: 1 })
    page = page.filter((a) => a.id !== 0n)
    if (page.length === 0) return out
    const r = await sql<{ asset_id: bigint; c1h: string | null; c1d: string | null; c7d: string | null }>`
      select i.asset_id,
        (select close::text from qwoop.market_candles c where c.asset_id = i.asset_id and c.span = '5m'
          and c.start_at <= now() - interval '65 minutes' and c.start_at > now() - interval '30 days' order by c.start_at desc limit 1) as c1h,
        (select close::text from qwoop.market_candles c where c.asset_id = i.asset_id and c.span = '1h'
          and c.start_at <= now() - interval '25 hours' and c.start_at > now() - interval '30 days' order by c.start_at desc limit 1) as c1d,
        (select close::text from qwoop.market_candles c where c.asset_id = i.asset_id and c.span = '1h'
          and c.start_at <= now() - interval '169 hours' and c.start_at > now() - interval '30 days' order by c.start_at desc limit 1) as c7d
      from unnest(${page.map((a) => a.id.toString())}::bigint[]) as i(asset_id)`.execute(db)
    const raw = new Map(r.rows.map((x) => [x.asset_id.toString(), x]))
    const now = Math.floor(Date.now() / 1000)
    for (const a of page) {
      const x = raw.get(a.id.toString())
      // no trade since then: the price then is the price now
      const at = (seconds: number, close: string | null | undefined) => ((a.lastTradeAt ?? 0) <= now - seconds ? a.priceAlgo : algoPerWhole(close ?? null, a.decimals))
      out.set(a.id.toString(), { price1h: at(3_600, x?.c1h), price1d: at(86_400, x?.c1d), price7d: at(604_800, x?.c7d) })
    }
    return out
  }

  /**
   * USD per ALGO 1 hour, 1 day and 7 days ago: 1 over USDC's ALGO price then (the close of its last
   * candle by then, as pricesAgo reads the tokens'), so a price then is converted at the rate then.
   */
  const usdRatesAgo = () =>
    pinned('usd-ago', shared(60_000), async (): Promise<RatesAgo> => {
      const r = await sql<{ c1h: string | null; c1d: string | null; c7d: string | null }>`
        select
          (select close::text from qwoop.market_candles where asset_id = ${USDC_ASSET_ID} and span = '5m' and start_at <= now() - interval '65 minutes' and start_at > now() - interval '30 days' order by start_at desc limit 1) as c1h,
          (select close::text from qwoop.market_candles where asset_id = ${USDC_ASSET_ID} and span = '1h' and start_at <= now() - interval '25 hours' and start_at > now() - interval '30 days' order by start_at desc limit 1) as c1d,
          (select close::text from qwoop.market_candles where asset_id = ${USDC_ASSET_ID} and span = '1h' and start_at <= now() - interval '169 hours' and start_at > now() - interval '30 days' order by start_at desc limit 1) as c7d`.execute(db)
      const inv = (c: string | null | undefined) => {
        const x = algoPerWhole(c ?? null, 6)
        return x === null || x <= 0 ? null : 1 / x
      }
      const x = r.rows[0]
      return { rate1h: inv(x?.c1h), rate1d: inv(x?.c1d), rate7d: inv(x?.c7d) }
    })

  async function details(page: CompatAsset[], d: Denomination) {
    // the same page asked again within a few seconds (bots polling the default list) reads the candles once
    const ago = await memo(`ago:${page.map((a) => a.id).join(',')}`, shared(BY_ID_TTL_MS), () => pricesAgo(page))
    const then = d.id === USDC_ID ? await usdRatesAgo() : ALGO_RATES
    return page.map((a) => {
      // ALGO in USDC then is the USD rate then itself
      if (a.id === 0n && d.id === USDC_ID) return assetDetail(a, { price1h: 1, price1d: 1, price7d: 1 }, d, then)
      return assetDetail(a, ago.get(a.id.toString())!, d, then)
    })
  }

  const query = (req: FastifyRequest) => req.query as Record<string, unknown>

  app.get('/ping', async (_req, reply) => {
    reply.header('cache-control', 'no-store')
    return {}
  })

  /** Vestige's NetworkSerializer for Algorand: the round the Terminal's indexer has read, and when. */
  async function network() {
    const s = await pinned('network', shared(2_000), async () =>
      db.selectFrom('indexer_state').select(['last_round', 'updated_at']).where('name', '=', 'market').executeTakeFirst(),
    )
    return {
      id: ALGORAND_NETWORK_ID,
      name: 'Algorand',
      stage,
      block: s?.last_round ?? null,
      // the chain's own round needs a node request: not read here (see /v1/status)
      network_block: null,
      blocks_behind: null,
      cache_updated_at: unixSeconds(s?.updated_at ?? null),
      cache_seconds: CACHE_SECONDS,
    }
  }

  app.get('/networks', async (_req, reply) => {
    cache(reply)
    return [await network()]
  })

  app.get('/networks/:networkId', async (req, reply) => {
    const id = (req.params as { networkId: string }).networkId
    if (!/^\d{1,9}$/.test(id)) return invalid(reply, new CompatInputError({ loc: ['path', 'network_id'], msg: 'value is not a valid integer', type: 'int_parsing' }))
    if (Number(id) !== ALGORAND_NETWORK_ID) return reply.code(404).send({ error: 'network_not_found', detail: 'only network 0 (Algorand mainnet) is served here' })
    cache(reply)
    return network()
  })

  // Vestige's AssetSerializer: the ASA's parameters, for the ids we know (others are left out)
  app.get('/assets', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    const ids = assetIdsParam(q, true)!
    const key = [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).join(',')
    const rows = await memo(`assets:${key}`, shared(BY_ID_TTL_MS), async () =>
      (
        await sql<{ asset_id: bigint; name: string; unit_name: string; decimals: number; total: string; creator: string | null; manager: string | null; reserve: string | null; clawback: string | null; freeze: string | null; url: string; fetched_at: Date; launched_at: Date | null }>`
          select a.asset_id, a.name, a.unit_name, a.decimals, a.total::text as total, a.creator, a.manager, a.reserve, a.clawback, a."freeze", a.url, a.fetched_at, l.launched_at
          from unnest(${ids.map(String)}::bigint[]) with ordinality as i(asset_id, n)
          join qwoop.market_assets a on a.asset_id = i.asset_id and not a.deleted
          left join qwoop.launches l on l.asset_id = i.asset_id
          order by i.n`.execute(db)
      ).rows,
    )
    cache(reply)
    // as Vestige gave it: no creator (an empty string), no url
    const algo: ReturnType<typeof asset> = { network_id: ALGORAND_NETWORK_ID, id: 0n, created_at: ALGO_ASSET.createdAt, updated_at: ALGO_ASSET.createdAt, name: ALGO_ASSET.name, ticker: ALGO_ASSET.ticker, decimals: ALGO_ASSET.decimals, creator: '', manager: null, reserve: null, clawback: null, freeze: null, url: null, total_supply: ALGO_TOTAL_MICRO }
    const known = new Map(rows.map((a) => [a.asset_id.toString(), a]))
    // a Qwoop launch the Terminal has not read yet (on its curve): from the launch itself
    const missing = ids.filter((id) => id !== 0n && !known.has(id.toString()))
    const launched = missing.length === 0 ? [] : (
      await sql<{ asset_id: bigint; name: string; unit_name: string; url: string; launched_at: Date }>`
        select l.asset_id, l.name, l.unit_name, l.url, l.launched_at from qwoop.launches l
        where l.asset_id = any(${missing.map(String)}::bigint[]) and ${notHiddenSql('launch', sql`l.asset_id::text`)}`.execute(db)
    ).rows
    const fromLaunch = new Map(launched.map((l) => [l.asset_id.toString(), {
      network_id: ALGORAND_NETWORK_ID, id: l.asset_id, created_at: unixSeconds(l.launched_at), updated_at: unixSeconds(l.launched_at), name: l.name, ticker: l.unit_name, decimals: QWOOP_DECIMALS,
      // the ASA's own roles are not read here: null, never a guess
      creator: null, manager: null, reserve: null, clawback: null, freeze: null, url: l.url === '' ? null : l.url, total_supply: C.DEFAULT_PARAMS.supply,
    } as ReturnType<typeof asset>]))
    return ids.flatMap((id): ReturnType<typeof asset>[] => {
      if (id === 0n) return [algo]
      const a = known.get(id.toString())
      if (a !== undefined) return [asset(a)]
      const l = fromLaunch.get(id.toString())
      return l === undefined ? [] : [l]
    })
    function asset(a: (typeof rows)[number]) {
      return {
      network_id: ALGORAND_NETWORK_ID,
      id: a.asset_id,
      created_at: unixSeconds(a.launched_at),
      updated_at: unixSeconds(a.fetched_at),
      name: a.name,
      ticker: a.unit_name,
      decimals: a.decimals,
      creator: a.creator,
      manager: a.manager,
      reserve: a.reserve,
      clawback: a.clawback,
      freeze: a.freeze,
      url: a.url,
      // base units, as the ASA holds it
      total_supply: BigInt(a.total),
      } as { network_id: number; id: bigint; created_at: number | null; updated_at: number | null; name: string; ticker: string; decimals: number; creator: string | null; manager: string | null; reserve: string | null; clawback: string | null; freeze: string | null; url: string | null; total_supply: bigint }
    }
  })

  // Vestige's AssetPriceSerializer: the price of each id we know, per whole token, in ALGO or USDC
  app.get('/assets/price', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    const ids = assetIdsParam(q, true)!
    const d = await denomination(q)
    const prices = await memo(`price:${[...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).join(',')}`, shared(BY_ID_TTL_MS), async () =>
      (
        await sql<{ asset_id: bigint; decimals: number; price: string | null; reserve_algo: bigint | null; reserve_asset: string | null; last_trade_at: Date | null; reserves_read_at: Date | null }>`
          select p.asset_id, a.decimals, p.price::text as price, p.reserve_algo, p.reserve_asset::text as reserve_asset, p.last_trade_at, p.reserves_read_at
          from unnest(${ids.map(String)}::bigint[]) as i(asset_id)
          join qwoop.market_pools p on p.asset_id = i.asset_id
          join qwoop.market_assets a on a.asset_id = p.asset_id and not a.deleted
          where ${PRIMARY_POOL} and p.price is not null`.execute(db)
      ).rows,
    )
    const byId = new Map(prices.map((x) => [x.asset_id.toString(), x]))
    // a Qwoop launch on its curve: priced from the curve (the universe holds them, shared for a few seconds)
    const curve = ids.some((id) => id !== 0n && !byId.has(id.toString())) ? new Map((await universe()).filter((a) => a.amm === 'qwoop').map((a) => [a.id.toString(), a])) : new Map<string, CompatAsset>()
    // one row per asked id, in the order asked, as Vestige answered: an id we do not price is 0 with confidence 0
    const out: { network_id: number; asset_id: bigint; denominating_asset_id: number; price: number; confidence: number; total_lockup: number }[] = []
    const row = (id: bigint, price: number, confidence: number, lockup: number) => out.push({ network_id: ALGORAND_NETWORK_ID, asset_id: id, denominating_asset_id: d.id, price, confidence, total_lockup: lockup })
    for (const id of ids) {
      // an asset in itself is exactly 1 (ALGO in ALGO, USDC in USDC)
      if (BigInt(d.id) === id) {
        row(id, 1, 1, id === 0n ? ((await universe()).find((a) => a.id === 0n)?.reserveWhole ?? 0) : 0)
        continue
      }
      // ALGO itself in USDC: USD per ALGO; its lockup the ALGO in every pool here
      if (id === 0n) {
        row(id, d.perAlgo, 1, (await universe()).find((a) => a.id === 0n)?.reserveWhole ?? 0)
        continue
      }
      const onCurve = curve.get(id.toString())
      if (onCurve !== undefined && onCurve.priceAlgo !== null && onCurve.priceAlgo > 0) {
        row(id, onCurve.priceAlgo * d.perAlgo, assetConfidence(onCurve), onCurve.reserveWhole ?? 0)
        continue
      }
      const p = byId.get(id.toString())
      const algo = p ? algoPerWhole(p.price, p.decimals) : null
      if (p === undefined || algo === null || algo <= 0) {
        row(id, 0, 0, 0)
        continue
      }
      const reserveAlgo = p.reserve_algo === null ? null : Number(p.reserve_algo) / 1e6
      row(id, algo * d.perAlgo, confidenceOf(algo, reserveAlgo, { tradeAt: unixSeconds(p.last_trade_at), readAt: readAt(p), now: Math.floor(Date.now() / 1000) }), p.reserve_asset === null ? 0 : Number(p.reserve_asset) / 10 ** p.decimals)
    }
    cache(reply, 5)
    return out
  })

  /** A page of the Terminal's tokens, filtered, sorted and cut as asked, as Vestige's PaginatedResponse. */
  async function page(q: Record<string, unknown>, d: Denomination, filter: (a: CompatAsset) => boolean) {
    const limit = intParam(q, 'limit', { min: 1, max: MAX_LIMIT, def: DEFAULT_LIMIT })!
    const offset = intParam(q, 'offset', { min: 0, max: MAX_OFFSET, def: 0 })!
    const { orderBy, orderDir } = orderParams(q)
    const amm = protocolParam(q)
    const { include, exclude } = labelParams(q)
    const all = (await universe()).filter((a) => {
      if (amm !== null && a.amm !== amm) return false
      const labels = labelsOf(a.id)
      if (include !== null && !include.some((l) => labels.includes(l))) return false
      if (exclude.some((l) => labels.includes(l))) return false
      return filter(a)
    })
    const rows = sortAssets(all, orderBy, orderDir).slice(offset, offset + limit)
    return paginated(await details(rows, d), { count: all.length, limit, offset, orderBy, orderDir })
  }

  app.get('/assets/list', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    refuseUnsupported(q)
    boolParam(q, 'extended') // accepted; the detail rows are the same either way
    const ids = assetIdsParam(q, false)
    const only = ids === undefined ? null : new Set(ids.map(String))
    // the range filters on numbers we hold, in the asked denomination (converted back to ALGO)
    const d = await denomination(q)
    const range = (name: string) => {
      const v = numberParam(q, name)
      return v === undefined ? undefined : v / d.perAlgo
    }
    const [tvlGt, tvlLt, volGt, volLt] = [range('tvl__gt'), range('tvl__lt'), range('volume1d__gt'), range('volume1d__lt')]
    const [mcGt, mcLt, fdGt, fdLt] = [range('market_cap__gt'), range('market_cap__lt'), range('fully_diluted_market_cap__gt'), range('fully_diluted_market_cap__lt')]
    const [rankGt, rankLt] = [numberParam(q, 'rank__gt'), numberParam(q, 'rank__lt')]
    // a bound on a number we do not hold for an asset leaves that asset out
    const within = (v: number | null, gt: number | undefined, lt: number | undefined) => (gt === undefined || (v !== null && v > gt)) && (lt === undefined || (v !== null && v < lt))
    const body = await page(q, d, (a) => {
      if (only !== null && !only.has(a.id.toString())) return false
      if (!within(a.rank, rankGt, rankLt)) return false
      if (!within(orderValue(a, 'market_cap'), mcGt, mcLt)) return false
      if (!within(orderValue(a, 'fully_diluted_market_cap'), fdGt, fdLt)) return false
      if (tvlGt !== undefined && !(a.tvlAlgo !== null && a.tvlAlgo > tvlGt)) return false
      if (tvlLt !== undefined && !(a.tvlAlgo !== null && a.tvlAlgo < tvlLt)) return false
      if (volGt !== undefined && !(a.volume1dAlgo > volGt)) return false
      if (volLt !== undefined && !(a.volume1dAlgo < volLt)) return false
      return true
    })
    cache(reply)
    return body
  })

  app.get('/assets/search', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    if (Array.isArray(q.query)) throw new CompatInputError({ loc: ['query', 'query'], msg: 'give this parameter once', type: 'value_error' })
    const raw = typeof q.query === 'string' ? q.query.trim() : ''
    if (raw === '') throw new CompatInputError({ loc: ['query', 'query'], msg: 'field required', type: 'missing' })
    if (raw.length > 64) throw new CompatInputError({ loc: ['query', 'query'], msg: 'at most 64 characters', type: 'string_too_long' })
    const needle = raw.toLowerCase()
    const d = await denomination(q)
    const byId = /^\d{1,19}$/.test(raw) ? raw.replace(/^0+(?=\d)/, '') : null
    const body = await page(q, d, (a) => (byId !== null && a.id.toString() === byId) || (a.name ?? '').toLowerCase().includes(needle) || (a.ticker ?? '').toLowerCase().includes(needle))
    cache(reply)
    return body
  })

  // Vestige's AssetCandleSerializer: our candles of one token (or of ALGO, id 0), oldest first
  app.get('/assets/:assetId/candles', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    const idText = (req.params as { assetId: string }).assetId
    if (!/^\d{1,19}$/.test(idText) || BigInt(idText) > 2n ** 63n - 1n) throw new CompatInputError({ loc: ['path', 'asset_id'], msg: 'value is not a valid integer', type: 'int_parsing' })
    const assetId = BigInt(idText)
    const interval = intParam(q, 'interval', { min: 1, max: 10_000_000, required: true })!
    const plan = candlePlan(interval)
    if (plan === null) throw new CompatInputError({ loc: ['query', 'interval'], msg: `interval is ${[...INTERVAL_SPANS.keys()].join(', ')} seconds, or a multiple of one of them (1800, 604800, ...)`, type: 'unsupported_interval' })
    const nowS = Math.floor(Date.now() / 1000)
    const start = intParam(q, 'start', { min: 0, max: 4_102_444_800, required: true })!
    const end = intParam(q, 'end', { min: 0, max: 4_102_444_800, def: nowS })!
    if (end <= start) throw new CompatInputError({ loc: ['query', 'end'], msg: 'end must be after start', type: 'value_error' })
    if ((end - start) / interval > MAX_CANDLES || (end - start) / plan.spanSeconds > MAX_BASE_CANDLES) throw new CompatInputError({ loc: ['query', 'start'], msg: `at most ${MAX_CANDLES} candles per request: narrow the range`, type: 'range_too_long' })
    const d = denominatingParam(q)
    const inDenominating = boolParam(q, 'volume_in_denominating_asset')
    const usdc = d === USDC_ID
    const algo = assetId === 0n
    // an asset in itself is 1 (USDC in USDC, ALGO in ALGO): its own candles, flat
    const self = (usdc && assetId === USDC_ASSET_ID) || (!usdc && algo)
    // ALGO's candles are USDC's, turned over: USD per ALGO is 1 over ALGO per USDC
    const source = algo ? USDC_ASSET_ID : assetId
    // a bucket that starts before `start` would be cut: read from the start of the first whole bucket
    const from = Math.floor(start / interval) * interval
    type Row = { start_at: Date; decimals: number; o: string; h: string; l: string; c: string; v: string }
    // the asset the prices come from (USDC's pool for ALGO in USDC): its curve or pool, and its confidence now
    const entry = (await universe()).find((a) => a.id === (algo ? USDC_ASSET_ID : assetId))
    // a Qwoop launch on its curve: its own candles (the launch's), as its pool's would be once it graduates
    const onCurve = !algo && entry?.amm === 'qwoop'
    // Vestige sent a number here; ours is the asset's confidence now, on every candle (FIELD_NOTES)
    const confidence = self ? 1 : entry === undefined ? 0 : assetConfidence(entry)
    const read = (id: bigint, since: Date) =>
      onCurve && id === assetId
        ? sql<Row>`
        select c.start_at, ${QWOOP_DECIMALS}::int as decimals, c.open::text as o, c.high::text as h, c.low::text as l, c.close::text as c, c.volume_micro::text as v
        from qwoop.candles c join qwoop.launches l on l.factory_app_id = c.factory_app_id and l.launch_id = c.launch_id
        where l.asset_id = ${id} and c.span = ${plan.span} and c.start_at >= ${since} and c.start_at < ${new Date(end * 1000)}
        order by c.start_at
        limit ${MAX_BASE_CANDLES}`.execute(db)
        : sql<Row>`
        select c.start_at, a.decimals, c.open::text as o, c.high::text as h, c.low::text as l, c.close::text as c, c.volume_micro::text as v
        from qwoop.market_candles c join qwoop.market_assets a on a.asset_id = c.asset_id and not a.deleted
        where c.asset_id = ${id} and c.span = ${plan.span} and c.start_at >= ${since} and c.start_at < ${new Date(end * 1000)}
        order by c.start_at
        limit ${MAX_BASE_CANDLES}`.execute(db)
    const rows = (await read(source, new Date(from * 1000))).rows
    // a token in USDC: USDC's own candles over the same range (and its last one before), merged in order:
    // each candle is divided by USDC's last close by then
    const rates: { t: number; perAlgo: number }[] = []
    if (usdc && !algo && !self && rows.length > 0) {
      const before = await sql<{ c: string }>`
        select close::text as c from qwoop.market_candles where asset_id = ${USDC_ASSET_ID} and span = ${plan.span} and start_at < ${new Date(from * 1000)}
        order by start_at desc limit 1`.execute(db)
      const inv = (raw: string) => {
        const x = algoPerWhole(raw, 6)
        return x === null || x <= 0 ? null : 1 / x
      }
      const first = before.rows[0] ? inv(before.rows[0].c) : null
      if (first !== null) rates.push({ t: -Infinity, perAlgo: first })
      for (const u of (await read(USDC_ASSET_ID, new Date(from * 1000))).rows) {
        const r = inv(u.c)
        if (r !== null) rates.push({ t: Math.floor(u.start_at.getTime() / 1000), perAlgo: r })
      }
    }
    const base: RawCandle[] = []
    let k = -1
    for (const c of rows) {
      const t = Math.floor(c.start_at.getTime() / 1000)
      const volumeAlgo = Number(c.v) / 1e6
      const whole = (raw: string) => algoPerWhole(raw, c.decimals)
      if (self) {
        base.push({ t, open: 1, high: 1, low: 1, close: 1, volumeAlgo, volumeDenom: algo ? volumeAlgo : volumeAlgo * (1 / (whole(c.c) ?? Number.NaN)) })
        continue
      }
      if (algo) {
        // ALGO in USDC: 1 over USDC's ALGO price (high and low swap places)
        const [o, h, l, cl] = [whole(c.o), whole(c.l), whole(c.h), whole(c.c)]
        if (o === null || h === null || l === null || cl === null || o <= 0 || h <= 0 || l <= 0 || cl <= 0) continue
        base.push({ t, open: 1 / o, high: 1 / h, low: 1 / l, close: 1 / cl, volumeAlgo, volumeDenom: volumeAlgo / cl })
        continue
      }
      let perAlgo: number | null = 1
      if (usdc) {
        while (k + 1 < rates.length && rates[k + 1]!.t <= t) k++
        perAlgo = k >= 0 ? rates[k]!.perAlgo : null
      }
      const [o, h, l, cl] = [whole(c.o), whole(c.h), whole(c.l), whole(c.c)]
      // no rate yet, or a price we cannot read: the candle is left out, never written as 0
      if (perAlgo === null || o === null || h === null || l === null || cl === null) continue
      base.push({ t, open: o * perAlgo, high: h * perAlgo, low: l * perAlgo, close: cl * perAlgo, volumeAlgo, volumeDenom: volumeAlgo * perAlgo })
    }
    const candles = (plan.aggregate ? aggregateCandles(base, interval) : base).filter((c) => c.t >= from)
    const out = candles.slice(0, MAX_CANDLES).map((c) => ({
      network_id: ALGORAND_NETWORK_ID,
      asset_id: assetId,
      interval,
      denominating_asset_id: d,
      timestamp: c.t,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      // the candles keep the ALGO volume: in the denominating asset always, in the token only for ALGO itself
      volume: inDenominating ? c.volumeDenom : algo ? c.volumeAlgo : null,
      confidence,
    }))
    // a range that ended a day ago never changes again
    if (end * 1000 < Date.now() - 86_400_000) reply.header('cache-control', 'public, max-age=3600, s-maxage=86400')
    else cache(reply)
    return out
  })

  /** Vestige's ProtocolSerializer for the DEXes we index: tvl in ALGO, both sides of every pool. */
  const protocols = () =>
    pinned('protocols', shared(UNIVERSE_TTL_MS), async () => {
      const r = await sql<{ amm: Amm; tvl: string | null }>`
        select amm, trim_scale(sum(reserve_algo) * 2 / 1000000)::text as tvl from qwoop.market_pools group by amm`.execute(db)
      const tvl = new Map<string, number>(r.rows.map((x) => [x.amm, Number(x.tvl ?? 0)]))
      // Qwoop's curves: the ALGO they hold (one side)
      tvl.set('qwoop', (await universe()).filter((a) => a.amm === 'qwoop').reduce((t, a) => t + (a.tvlAlgo ?? 0), 0))
      return PROTOCOLS.map((p) => ({ id: p.id, active: true, name: p.name, type: 0, version: p.version, url: p.url, tvl: tvl.get(p.amm) ?? 0 }))
    })

  app.get('/protocols', async (req, reply) => {
    networkParam(query(req))
    cache(reply, 30)
    return protocols()
  })

  app.get('/protocols/:protocolId', async (req, reply) => {
    networkParam(query(req))
    const id = (req.params as { protocolId: string }).protocolId
    if (!/^\d{1,9}$/.test(id)) throw new CompatInputError({ loc: ['path', 'protocol_id'], msg: 'value is not a valid integer', type: 'int_parsing' })
    const p = (await protocols()).find((x) => x.id === Number(id))
    if (p === undefined) return reply.code(404).send({ detail: 'Not Found', error: 'protocol_not_indexed', supported: PROTOCOLS.map((x) => x.id) })
    cache(reply, 30)
    return p
  })

  // the OpenAPI description, for client generators: built once, from the same constants as the routes;
  // its servers are the hosts this API is reached at (a Vestige host's root, and the prefix on the API's own origin)
  const servers = [...(config.vestigeHosts ?? []).map((h) => `https://${h.toLowerCase()}`), ...(publicUrl === null ? [] : [`${publicUrl}/vestige/v4`])]
  const openApi = JSON.stringify(vestigeOpenApi({ servers, ratePerMinute: VESTIGE_RATE_PER_MINUTE, heavyPerMinute: VESTIGE_HEAVY_RATE_PER_MINUTE }))
  app.get('/openapi.json', async (_req, reply) => {
    cache(reply, 3_600)
    // already JSON: sent as it is, past the reply serializer
    return reply.type('application/json; charset=utf-8').serializer((x: unknown) => x as string).send(openApi)
  })

  // What this API is, for a developer who opens the base URL
  app.get('/', async (_req, reply) => {
    cache(reply, 3_600)
    return {
      name: "Qwoop's Vestige-compatible API (read-only)",
      docs: 'https://qwoop.fun/docs/vestige',
      openapi: servers.length === 0 ? null : `${servers[0]}/openapi.json`,
      supported: SUPPORTED_ENDPOINTS,
      protocols: PROTOCOLS.map((p) => ({ id: p.id, name: p.name })),
      rate_limit: `${VESTIGE_RATE_PER_MINUTE} requests a minute per client, of which ${VESTIGE_HEAVY_RATE_PER_MINUTE} to candles and search`,
      field_notes: FIELD_NOTES,
      null_fields: NULL_FIELDS,
    }
  })

  // anything else under the prefix: not a Vestige endpoint we serve
  async function notServed(req: FastifyRequest, reply: FastifyReply) {
    const [path, search] = [req.url.split('?')[0]!, req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '']
    // a trailing slash goes to the path without it, as Vestige (FastAPI) redirected; never a path a
    // browser reads as another host ("//evil.example/", or "/\\evil.example/", which it treats as "//")
    const sameSite = !path.startsWith('//') && !path.includes('\\')
    if (req.method === 'GET' && sameSite && path.length > 1 && path.endsWith('/') && !path.endsWith('//')) {
      reply.header('cache-control', 'public, max-age=3600')
      return reply.redirect(path.slice(0, -1) + search, 307)
    }
    // short: a route added in the next release must not stay a 404 at the CDN for long
    reply.header('cache-control', 'public, max-age=60, s-maxage=60')
    return reply.code(404).send({ detail: 'Not Found', error: 'not_supported', message: `${req.method} ${path.slice(0, 120)} is not served by Qwoop's Vestige-compatible API.`, supported: SUPPORTED_ENDPOINTS, docs: 'https://qwoop.fun/docs/vestige' })
  }
  // Vestige's protocol volumes: not served (without this, /protocols/{protocol_id} would read "volume" as a bad id)
  app.get('/protocols/volume', notServed)
  app.route({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], url: '/*', handler: notServed })
}
