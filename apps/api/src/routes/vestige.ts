import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { makeMemo } from '../cache.js'
import { MAINNET_GENESIS_HASH } from '../startup.js'
import { readSupplies } from '../supply.js'
import {
  ALGORAND_NETWORK_ID,
  algoPerWhole,
  type CompatAsset,
  CompatInputError,
  DEFAULT_LIMIT,
  type Denomination,
  INTERVAL_SPANS,
  MAX_CANDLES,
  MAX_LIMIT,
  MAX_OFFSET,
  NULL_FIELDS,
  type PricesAgo,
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
  paginated,
  refuseUnsupported,
  sortAssets,
} from '../vestige.js'
import { HIDDEN_SQL, PRIMARY_POOL, USDC_ASSET_ID, USD_POOL_MIN_ALGO } from './market.js'

/**
 * The Vestige-compatible read API, registered under /vestige/v4 (src/vestige.ts says why and which
 * fields stay null). Read-only and the same for everyone:
 *   - from our database only: no node request per call (the Terminal's indexer wrote the rows);
 *   - never the session cookie: it is dropped before any handler runs, and no answer depends on who asks;
 *   - open to every origin for GET (the API's CORS), cached at the CDN for a few seconds;
 *   - 60 requests a minute per client (an IPv6 client counts by its /64), on top of the API's own limit.
 * Any other path under /vestige/v4 answers 404 with the list of supported endpoints.
 */

/** Requests a minute per client over all these routes together (one counter, not one per route). */
export const VESTIGE_RATE_PER_MINUTE = 60
/** The whole Terminal as the list and the search read it, built at most once per this long per process. */
const UNIVERSE_TTL_MS = 30_000
/** Prices and assets by id, shared by everyone asking the same ids meanwhile. */
const BY_ID_TTL_MS = 3_000
const USD_TTL_MS = 30_000
const CACHE_SECONDS = 10

function cache(reply: FastifyReply, seconds = CACHE_SECONDS): void {
  reply.header('cache-control', `public, max-age=${Math.min(seconds, 5)}, s-maxage=${seconds}, stale-while-revalidate=${seconds * 3}`)
}

/** A FastAPI-style 422, as Vestige answered a bad request. */
function invalid(reply: FastifyReply, e: CompatInputError) {
  reply.header('cache-control', 'public, max-age=60, s-maxage=60')
  return reply.code(422).send({ error: 'invalid_request', detail: [e.issue] })
}

const unixSeconds = (d: Date | null): number | null => (d === null ? null : Math.floor(d.getTime() / 1000))

interface BaseRow {
  asset_id: bigint
  name: string | null
  unit_name: string | null
  decimals: number
  price: string | null
  reserve_algo: bigint | null
  last_trade_at: Date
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
  const { db, config } = app.deps
  const memo = makeMemo(1_000)
  const shared = (ms: number) => config.readCacheMs ?? ms
  // the API's own public origin, for the image links; unset: no image links
  const publicUrl = config.publicApiUrl?.replace(/\/$/, '') ?? null
  const stage = config.genesisHash === MAINNET_GENESIS_HASH ? 'mainnet' : 'testnet'

  // never read who is asking: the cookie is dropped before any handler (and its answer is the same for everyone)
  app.addHook('onRequest', async (req) => {
    delete req.headers.cookie
    ;(req as FastifyRequest & { cookies: Record<string, string> }).cookies = {}
  })
  // one counter per client for every route here, on top of the API's own limit
  const limiter = app.createRateLimit({ max: VESTIGE_RATE_PER_MINUTE, timeWindow: '1 minute' })
  app.addHook('onRequest', async (req, reply) => {
    const r = await limiter(req)
    if (r.isAllowed || !r.isExceeded) return
    reply.code(429).header('retry-after', String(r.ttlInSeconds)).header('cache-control', 'no-store')
    reply.send({ error: 'rate_limited', message: `At most ${VESTIGE_RATE_PER_MINUTE} requests a minute per client: try again in ${r.ttlInSeconds} s.` })
    return reply
  })
  // Vestige's JSON: ids and raw amounts as numbers
  app.setReplySerializer((payload) => compatJson(payload))
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof CompatInputError) return invalid(reply, err)
    const status = (err as { statusCode?: number }).statusCode ?? 500
    if (status >= 500) req.log.error(err)
    return reply.code(status).send({ error: status === 429 ? 'rate_limited' : status >= 500 ? 'internal_error' : (err as Error).message })
  })

  /** USD per ALGO from the deepest USDC pool (as the Terminal's), or null when none is deep enough. */
  const usdPerAlgo = () =>
    memo('usd', shared(USD_TTL_MS), async () => {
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
    memo('universe', shared(UNIVERSE_TTL_MS), async (): Promise<CompatAsset[]> => {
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
        select p.asset_id, a.name, a.unit_name, a.decimals, p.price::text as price, p.reserve_algo, p.last_trade_at,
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
      const supplies = await readSupplies(db, r.rows.map((x) => x.asset_id), config.lockerAppId)
      return r.rows.map((x) => toAsset(x, supplies.get(x.asset_id.toString()) ?? null))
    })

  function toAsset(x: BaseRow, supply: CompatAsset['supply']): CompatAsset {
    return {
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
      supply,
      image: imageOf(x),
      lastTradeAt: Math.floor(x.last_trade_at.getTime() / 1000),
    }
  }

  /**
   * The price 1 hour, 1 day and 7 days ago of each token on a page: the close of the last candle that
   * ended by then (5-minute candles for the hour, hourly ones for the day and the week), looked up by
   * the candles' primary key. A token with no trade since then still has its current price; one whose
   * last candle before then is older than a day (the hour) or a week (day, week) gives null.
   */
  async function pricesAgo(page: CompatAsset[]): Promise<Map<string, PricesAgo>> {
    const out = new Map<string, PricesAgo>()
    if (page.length === 0) return out
    const r = await sql<{ asset_id: bigint; c1h: string | null; c1d: string | null; c7d: string | null }>`
      select i.asset_id,
        (select close::text from qwoop.market_candles c where c.asset_id = i.asset_id and c.span = '5m'
          and c.start_at <= now() - interval '65 minutes' and c.start_at > now() - interval '25 hours' order by c.start_at desc limit 1) as c1h,
        (select close::text from qwoop.market_candles c where c.asset_id = i.asset_id and c.span = '1h'
          and c.start_at <= now() - interval '25 hours' and c.start_at > now() - interval '8 days' order by c.start_at desc limit 1) as c1d,
        (select close::text from qwoop.market_candles c where c.asset_id = i.asset_id and c.span = '1h'
          and c.start_at <= now() - interval '169 hours' and c.start_at > now() - interval '14 days' order by c.start_at desc limit 1) as c7d
      from unnest(${page.map((a) => a.id.toString())}::bigint[]) as i(asset_id)`.execute(db)
    const raw = new Map(r.rows.map((x) => [x.asset_id.toString(), x]))
    const now = Math.floor(Date.now() / 1000)
    for (const a of page) {
      const x = raw.get(a.id.toString())
      // no trade since then: the price then is the price now
      const at = (seconds: number, close: string | null | undefined) => (a.lastTradeAt <= now - seconds ? a.priceAlgo : algoPerWhole(close ?? null, a.decimals))
      out.set(a.id.toString(), { price1h: at(3_600, x?.c1h), price1d: at(86_400, x?.c1d), price7d: at(604_800, x?.c7d) })
    }
    return out
  }

  async function details(page: CompatAsset[], d: Denomination) {
    // the same page asked again within a few seconds (bots polling the default list) reads the candles once
    const ago = await memo(`ago:${page.map((a) => a.id).join(',')}`, shared(BY_ID_TTL_MS), () => pricesAgo(page))
    return page.map((a) => assetDetail(a, ago.get(a.id.toString())!, d))
  }

  const query = (req: FastifyRequest) => req.query as Record<string, unknown>

  app.get('/ping', async (_req, reply) => {
    reply.header('cache-control', 'no-store')
    return {}
  })

  /** Vestige's NetworkSerializer for Algorand: the round the Terminal's indexer has read, and when. */
  async function network() {
    const s = await memo('network', shared(2_000), async () =>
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
    const key = ids.join(',')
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
    return rows.map((a) => ({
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
    }))
  })

  // Vestige's AssetPriceSerializer: the price of each id we know, per whole token, in ALGO or USDC
  app.get('/assets/price', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    const ids = assetIdsParam(q, true)!
    const d = await denomination(q)
    const prices = await memo(`price:${ids.join(',')}`, shared(BY_ID_TTL_MS), async () =>
      (
        await sql<{ asset_id: bigint; decimals: number; price: string | null }>`
          select p.asset_id, a.decimals, p.price::text as price
          from unnest(${ids.map(String)}::bigint[]) with ordinality as i(asset_id, n)
          join qwoop.market_pools p on p.asset_id = i.asset_id
          join qwoop.market_assets a on a.asset_id = p.asset_id and not a.deleted
          where ${PRIMARY_POOL} and p.price is not null
          order by i.n`.execute(db)
      ).rows,
    )
    const out: { network_id: number; asset_id: bigint; denominating_asset_id: number; price: number; confidence: null; total_lockup: null }[] = []
    for (const id of ids) {
      // ALGO itself: 1 ALGO, or USD per ALGO
      if (id === 0n) {
        out.push({ network_id: ALGORAND_NETWORK_ID, asset_id: 0n, denominating_asset_id: d.id, price: d.perAlgo, confidence: null, total_lockup: null })
        continue
      }
      const p = prices.find((x) => x.asset_id === id)
      const algo = p ? algoPerWhole(p.price, p.decimals) : null
      if (algo === null) continue
      out.push({ network_id: ALGORAND_NETWORK_ID, asset_id: id, denominating_asset_id: d.id, price: algo * d.perAlgo, confidence: null, total_lockup: null })
    }
    cache(reply, 5)
    return out
  })

  /** A page of the Terminal's tokens, filtered, sorted and cut as asked, as Vestige's PaginatedResponse. */
  async function page(q: Record<string, unknown>, filter: (a: CompatAsset) => boolean) {
    const limit = intParam(q, 'limit', { min: 1, max: MAX_LIMIT, def: DEFAULT_LIMIT })!
    const offset = intParam(q, 'offset', { min: 0, max: MAX_OFFSET, def: 0 })!
    const { orderBy, orderDir } = orderParams(q)
    const d = await denomination(q)
    const all = (await universe()).filter(filter)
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
    const body = await page(q, (a) => {
      if (only !== null && !only.has(a.id.toString())) return false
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
    if (q.protocol_id !== undefined && q.protocol_id !== '') throw new CompatInputError({ loc: ['query', 'protocol_id'], msg: "protocol_id is not supported by Qwoop's Vestige-compatible API", type: 'unsupported_filter' })
    const raw = typeof q.query === 'string' ? q.query.trim() : ''
    if (raw === '') throw new CompatInputError({ loc: ['query', 'query'], msg: 'field required', type: 'missing' })
    if (raw.length > 64) throw new CompatInputError({ loc: ['query', 'query'], msg: 'at most 64 characters', type: 'string_too_long' })
    const needle = raw.toLowerCase()
    const byId = /^\d{1,19}$/.test(raw) ? raw.replace(/^0+(?=\d)/, '') : null
    const body = await page(q, (a) => (byId !== null && a.id.toString() === byId) || (a.name ?? '').toLowerCase().includes(needle) || (a.ticker ?? '').toLowerCase().includes(needle))
    cache(reply)
    return body
  })

  // Vestige's AssetCandleSerializer: our candles of one token, oldest first
  app.get('/assets/:assetId/candles', async (req, reply) => {
    const q = query(req)
    networkParam(q)
    const idText = (req.params as { assetId: string }).assetId
    if (!/^\d{1,19}$/.test(idText) || BigInt(idText) > 2n ** 63n - 1n) throw new CompatInputError({ loc: ['path', 'asset_id'], msg: 'value is not a valid integer', type: 'int_parsing' })
    const assetId = BigInt(idText)
    const interval = intParam(q, 'interval', { min: 1, max: 10_000_000, required: true })!
    const span = INTERVAL_SPANS.get(interval)
    if (span === undefined) throw new CompatInputError({ loc: ['query', 'interval'], msg: `interval is one of ${[...INTERVAL_SPANS.keys()].join(', ')} (seconds)`, type: 'unsupported_interval' })
    const nowS = Math.floor(Date.now() / 1000)
    const start = intParam(q, 'start', { min: 0, max: 4_102_444_800, required: true })!
    const end = intParam(q, 'end', { min: 0, max: 4_102_444_800, def: nowS })!
    if (end <= start) throw new CompatInputError({ loc: ['query', 'end'], msg: 'end must be after start', type: 'value_error' })
    if ((end - start) / interval > MAX_CANDLES) throw new CompatInputError({ loc: ['query', 'start'], msg: `at most ${MAX_CANDLES} candles per request: narrow the range`, type: 'range_too_long' })
    const d = denominatingParam(q)
    const inDenominating = boolParam(q, 'volume_in_denominating_asset')
    const usdc = d === USDC_ID
    const r = await sql<{ start_at: Date; decimals: number; o: string; h: string; l: string; c: string; v: string; usdc: string | null }>`
      select c.start_at, a.decimals, c.open::text as o, c.high::text as h, c.low::text as l, c.close::text as c, c.volume_micro::text as v,
        ${
          usdc
            ? sql`(select u.close::text from qwoop.market_candles u where u.asset_id = ${USDC_ASSET_ID} and u.span = c.span and u.start_at <= c.start_at order by u.start_at desc limit 1)`
            : sql`null::text`
        } as usdc
      from qwoop.market_candles c join qwoop.market_assets a on a.asset_id = c.asset_id and not a.deleted
      where c.asset_id = ${assetId} and c.span = ${span} and c.start_at >= ${new Date(start * 1000)} and c.start_at < ${new Date(end * 1000)}
      order by c.start_at
      limit ${MAX_CANDLES}`.execute(db)
    const out = []
    for (const c of r.rows) {
      // USDC: the token's ALGO price over USDC's ALGO price in the same candle (USDC's last close by then)
      const perAlgo = usdc ? (c.usdc !== null && Number(c.usdc) > 0 ? 1 / Number(c.usdc) : null) : 1
      if (perAlgo === null) continue
      const px = (raw: string) => algoPerWhole(raw, c.decimals)! * perAlgo
      out.push({
        network_id: ALGORAND_NETWORK_ID,
        asset_id: assetId,
        interval,
        denominating_asset_id: d,
        timestamp: Math.floor(c.start_at.getTime() / 1000),
        open: px(c.o),
        high: px(c.h),
        low: px(c.l),
        close: px(c.c),
        // the candles keep the ALGO volume, not the token's: given only in the denominating asset
        volume: inDenominating ? (Number(c.v) / 1e6) * perAlgo : null,
        confidence: null,
      })
    }
    // a range that ended a day ago never changes again
    if (end * 1000 < Date.now() - 86_400_000) reply.header('cache-control', 'public, max-age=3600, s-maxage=86400')
    else cache(reply)
    return out
  })

  // What this API is, for a developer who opens the base URL
  app.get('/', async (_req, reply) => {
    cache(reply, 3_600)
    return { name: "Qwoop's Vestige-compatible API (read-only)", docs: 'https://qwoop.fun/vestige#developers', supported: SUPPORTED_ENDPOINTS, null_fields: NULL_FIELDS }
  })

  // anything else under the prefix: not a Vestige endpoint we serve
  app.route({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], url: '/*', handler: async (req, reply) => {
    reply.header('cache-control', 'public, max-age=300, s-maxage=3600')
    return reply.code(404).send({ error: 'not_supported', message: `${req.method} ${req.url.split('?')[0]!.slice(0, 120)} is not served by Qwoop's Vestige-compatible API.`, supported: SUPPORTED_ENDPOINTS, docs: 'https://qwoop.fun/vestige#developers' })
  } })
}
