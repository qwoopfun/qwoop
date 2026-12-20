import type { CandleSpan, QwoopDb } from '@qwoop/db'
import { DEFAULT_PARAMS } from '@qwoop/curve'
import { DEFAULT_IPFS_GATEWAYS, MAINNET_MAJORS, fetchGateway, logoLocation } from '@qwoop/market'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { type RawBuilder, sql } from 'kysely'
import { z } from 'zod'
import algosdk from 'algosdk'
import { type Custodian, type Holding, topHolders, withCustody } from '../holders.js'
import { makeMemo } from '../cache.js'
import { UNIX_MAX, uint } from '../schemas.js'
import { DecodeBusy, makeThumb, pngCopy, readCapped, smallCopy, smallSize, sniffImage } from '../images.js'
import { alertView, tinymanAlarm } from '../poolwatch.js'
import { readTokenLinks } from './links.js'
import { cache } from './public.js'
/** A token's biggest holders as the chain's indexer gave them, and the round it read them at (0n: not said). */
interface ChainHolders {
  holders: Holding[]
  complete: boolean
  round: bigint
}
/** What Qwoop's contracts kept for their owners at a chain list's round, read from Qwoop's database. */
interface Custody {
  /** Open Locker locks by owner. */
  locks: Map<string, bigint>
  /** For a Qwoop launch: what its factory kept for each owner (curve tokens not claimed yet, the creator's launch lock). */
  unclaimed: Map<string, bigint>
  /**
   * The database could not be read as of the list's round (Qwoop's indexer was behind it, the list
   * gave no round, or a launch's in-app holdings moved after it in a way not replayed here): the
   * Locker's and the factory's rows then stay as they are, and the top 10 counts them on top.
   */
  stale: boolean
  /** Stale only until Qwoop's indexer reaches the round: worth reading the database again in a few seconds. */
  retry: boolean
}

/** How long holder reads wait and are kept; a mutable object only so tests can make the waits short. */
export const holdersTiming = {
  /** How often, and how many times, the first database read of a round waits for Qwoop's indexer to reach it. */
  catchUpMs: 1_000,
  catchUpTries: 4,
  /** How long a stale custody read is kept before the database is read again (the chain list is kept). */
  staleMs: 5_000,
}

/**
 * The Terminal for every Algorand token: every Tinyman v2 ASA/ALGO pool the market indexer reads,
 * whoever launched the token (apps/indexer/src/market.ts). Prices go out as ALGO per whole token
 * (the stored price is microAlgo per base unit: times 10^(decimals - 6)); amounts of the token in
 * base units, with its decimals alongside. The numbers are facts from the chain, never advice.
 */

export const MARKET_SORTS = ['trending', 'volume', 'new', 'gainers', 'liquidity', 'mcap'] as const
const SPANS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const satisfies readonly CandleSpan[]
/** Below this much ALGO in the pool a token is dust: left out of the lists unless asked for. */
const DEFAULT_MIN_LIQUIDITY_ALGO = 100
/** Mainnet USDC (6 decimals, like ALGO): its pool price, ALGO per USDC, gives USD per ALGO. */
export const USDC_ASSET_ID = 31566704n
/** A USDC pool thinner than this does not set the dollar price (a thin pool is easy to move). */
export const USD_POOL_MIN_ALGO = 50_000n * 1_000_000n
const USD_TTL_MS = 30_000
/** The top holders of a token are read again after this long (each read is up to 14 indexer pages). */
const HOLDERS_TTL_MS = 10 * 60_000
const HOLDERS_CACHE_MAX = 500
/**
 * New holder reads (cache misses) allowed per hour, for all clients together: up to 14 indexer pages
 * each, so at most ~40,000 requests a day even under abuse (Nodely's free tier is 128,000 for
 * everything). Past it, a kept list is served however old, or the API asks to come back later.
 */
const HOLDERS_MISSES_PER_HOUR = 120
/** Holders are listed for pools with this much ALGO, and for every Qwoop launch. */
const HOLDERS_MIN_ALGO = 100n * 1_000_000n
/** Holders read from the indexer per token: more than shown, so the owners of locks and the contracts do not push wallets out. */
const HOLDERS_READ = 40
/** Holders listed in the Terminal. */
const HOLDERS_SHOWN = 20
/** Every Qwoop launch mints the same supply (1B tokens, 6 decimals). */
const QWOOP_SUPPLY = DEFAULT_PARAMS.supply

/** ALGO per whole token from a raw price column, as a decimal string without trailing zeros. */
const wholePrice = (raw: RawBuilder<unknown>) => sql<string | null>`trim_scale(${raw} * power(10::numeric, coalesce(a.decimals, 6) - 6))::text`

/**
 * The market cap in ALGO (p.price is microALGO per base unit): price x the supply in circulation,
 * the ASA's total minus what its reserve address holds. A Qwoop launch counts its whole supply, as
 * on its own page. Null while the reserve balance is unread (it would overstate the cap) or with no price.
 */
const MARKET_CAP_SQL = sql`case
    when l.launch_id is not null then p.price * ${QWOOP_SUPPLY.toString()}::numeric / 1000000
    when p.price is null or a.total is null then null
    when a.reserve is not null and a.reserve_balance is null then null
    else p.price * greatest(a.total - coalesce(case when a.reserve is not null then a.reserve_balance end, 0), 0) / 1000000
  end`

export interface MarketRow {
  asset_id: bigint
  pool: string
  amm: 'tinyman' | 'pact'
  app_id: bigint
  name: string | null
  unit_name: string | null
  decimals: number | null
  total: string | null
  url: string | null
  creator: string | null
  reserve: string | null
  manager: string | null
  freeze: string | null
  clawback: string | null
  default_frozen: boolean | null
  reserve_asset: string | null
  reserve_algo: bigint | null
  price: string | null
  price_24h_ago: string | null
  volume_24h: string | null
  trades_24h: number | null
  traders_24h: number | null
  first_trade_at: Date
  last_trade_at: Date
  launch_id: bigint | null
  factory_app_id: bigint | null
  logo_location: string | null
  logo_verified: boolean | null
  launch_image: string | null
  alert_at: Date | null
  alert_drop_bps: number | null
  market_cap: string | null
}

/**
 * Facts a buyer of an outside token should see before the price: who can still take tokens back
 * (clawback), freeze them, or change those roles (manager). Each is a fact read from the asset's
 * parameters, not a verdict.
 */
function flags(r: MarketRow) {
  return {
    clawback: r.clawback !== null,
    freeze: r.freeze !== null || r.default_frozen === true,
    manager: r.manager !== null,
    known: r.decimals !== null,
  }
}

function changeBps(now: string | null, before: string | null): number | null {
  if (now === null || before === null) return null
  const b = Number(before)
  if (!(b > 0)) return null
  return Math.round(((Number(now) - b) / b) * 10_000)
}

function view(r: MarketRow) {
  return {
    assetId: r.asset_id,
    pool: r.pool,
    // the venue the Terminal trades it on: Tinyman v2, or a Pact V2 pool (its app id) when it has no Tinyman pool
    amm: r.amm,
    pactPool: r.amm === 'pact' ? r.app_id : null,
    name: r.name,
    unitName: r.unit_name,
    decimals: r.decimals,
    total: r.total,
    url: r.url,
    creator: r.creator,
    price: r.price,
    change24hBps: changeBps(r.price, r.price_24h_ago),
    liquidityAlgo: r.reserve_algo !== null ? r.reserve_algo * 2n : null,
    reserveAlgo: r.reserve_algo,
    reserveAsset: r.reserve_asset,
    volume24hAlgo: r.volume_24h ?? '0',
    // price x the supply in circulation (total minus the reserve address's tokens), in ALGO; null while unknown
    marketCapAlgo: r.market_cap,
    trades24h: r.trades_24h ?? 0,
    traders24h: r.traders_24h ?? 0,
    firstTradeAt: Math.floor(r.first_trade_at.getTime() / 1000),
    lastTradeAt: Math.floor(r.last_trade_at.getTime() / 1000),
    flags: flags(r),
    // a Qwoop launch's own image, through the API's pinned copy (GET /v1/img/:cid); else the API's
    // small copy of the token's logo (GET /v1/market/logo/:assetId), when one was found
    logo: r.launch_image ? `/v1/img/${r.launch_image}` : r.logo_location !== null ? `/v1/market/logo/${r.asset_id}` : null,
    // in Tinyman's asset list: verified by Tinyman / Pera (a name like USDC is then the real token)
    verified: r.logo_verified === true,
    // the reserve watch: the value behind each pool share fell (buys into this pool are paused)
    poolAlert: alertView(r.alert_at, r.alert_drop_bps),
    // launched on Qwoop: the site links to the launch's own page
    qwoop: r.launch_id !== null ? { launchId: r.launch_id, factoryAppId: r.factory_app_id } : null,
  }
}

/**
 * A token the moderation log hides (target 'launch', the asset id, as for Qwoop launches): its logo
 * is not shown. The latest hide/unhide decides.
 */
export const HIDDEN_SQL = sql`
  select p.asset_id from (
    select m.action from qwoop.moderation m
    where m.target = 'launch' and m.target_id = p.asset_id::text and m.action in ('hide', 'unhide')
    order by m.created_at desc limit 1
  ) last where last.action = 'hide'`
// the lateral row exists only when the latest decision is a hide

/** Whether moderation hides the token whose asset id is `col` (the latest hide/unhide decides), as a condition. */
const hiddenAsset = (col: ReturnType<typeof sql>) => sql`exists (
  select 1 from (
    select m.action from qwoop.moderation m
    where m.target = 'launch' and m.target_id = ${col}::text and m.action in ('hide', 'unhide')
    order by m.created_at desc limit 1
  ) last where last.action = 'hide')`
/** A Terminal token is in the creator-trades feed only from this much ALGO in its deepest pool (Qwoop launches always are). */
const CREATOR_FEED_MIN_ALGO = 100_000_000n
const LOGO_TIMEOUT_MS = 8_000
const MAX_LOGO_BYTES = 5_000_000

function notFound(reply: FastifyReply) {
  return reply.code(404).send({ error: 'token_not_found' })
}

// one row per token: its Tinyman pool, or else its deepest Pact pool (the venue the Terminal trades on)
export const PRIMARY_POOL = sql`not exists (select 1 from qwoop.market_pools x where x.asset_id = p.asset_id and x.pool <> p.pool
  and ((x.amm = 'tinyman')::int, coalesce(x.reserve_algo, 0), x.pool) > ((p.amm = 'tinyman')::int, coalesce(p.reserve_algo, 0), p.pool))`
const COLUMNS = sql`p.asset_id, p.pool, p.amm, p.app_id, a.name, a.unit_name, a.decimals, a.total::text as total, a.url, a.creator, a.reserve, a.manager, a."freeze", a.clawback,
      a.default_frozen, p.reserve_asset::text as reserve_asset, p.reserve_algo,
      ${wholePrice(sql`p.price`)} as price, ${wholePrice(sql`o.open`)} as price_24h_ago,
      trim_scale(d.volume / 1000000)::text as volume_24h, d.trades as trades_24h`
const TAIL = sql`p.first_trade_at, p.last_trade_at, l.launch_id, l.factory_app_id,
      case when hidden.asset_id is null then g.location end as logo_location, g.verified as logo_verified,
      case when hidden.asset_id is null then l.image_cid end as launch_image,
      w.alert_at, w.alert_drop_bps,
      trim_scale(round(${MARKET_CAP_SQL}, 6))::text as market_cap`

/** The list's query: pool, asset, the last 24 hours, the Qwoop launch; `tr` is the traders memo. */
export async function marketRows(
  db: QwoopDb,
  tr: { ids: string[]; ns: number[] },
  where: RawBuilder<unknown>,
  order: RawBuilder<unknown>,
  limit: number,
  offset: number,
): Promise<MarketRow[]> {
  const r = await sql<MarketRow>`
    with day as (
      select asset_id, sum(volume_micro) as volume, sum(buys + sells)::int as trades
      from qwoop.market_candles where span = '1h' and start_at >= now() - interval '24 hours'
      group by asset_id
    ), opened as (
      select distinct on (asset_id) asset_id, open
      from qwoop.market_candles where span = '1h' and start_at >= now() - interval '24 hours'
      order by asset_id, start_at
    ), traders as (
      select unnest(${tr.ids}::bigint[]) as asset_id, unnest(${tr.ns}::int[]) as n
    )
    select ${COLUMNS}, t.n as traders_24h, ${TAIL}
    from qwoop.market_pools p
    left join qwoop.market_assets a on a.asset_id = p.asset_id
    left join day d on d.asset_id = p.asset_id
    left join opened o on o.asset_id = p.asset_id
    left join traders t on t.asset_id = p.asset_id
    left join qwoop.launches l on l.asset_id = p.asset_id
    left join qwoop.market_logos g on g.asset_id = p.asset_id
    left join qwoop.market_pool_watch w on w.pool = p.pool
    left join lateral (${HIDDEN_SQL}) hidden on true
    where coalesce(a.deleted, false) = false and ${PRIMARY_POOL} and ${where}
    order by ${order}
    limit ${limit} offset ${offset}`.execute(db)
  return r.rows
}

/**
 * One token, the row marketRows() gives for `p.asset_id = assetId`, without the whole market: its own
 * candles of the day (the primary key's range), its count `n` from the shared traders memo, and one
 * pool's joins. The detail route used marketRows(), which built the day's volume and first open of
 * every token for it.
 */
export async function marketTokenRow(db: QwoopDb, n: number | null, assetId: bigint): Promise<MarketRow | undefined> {
  const r = await sql<MarketRow>`
    select ${COLUMNS}, ${n}::int as traders_24h, ${TAIL}
    from qwoop.market_pools p
    left join qwoop.market_assets a on a.asset_id = p.asset_id
    left join (
      select sum(volume_micro) as volume, sum(buys + sells)::int as trades, count(*) as candles
      from qwoop.market_candles where asset_id = ${assetId} and span = '1h' and start_at >= now() - interval '24 hours'
    ) d on d.candles > 0
    left join lateral (
      select open from qwoop.market_candles where asset_id = ${assetId} and span = '1h' and start_at >= now() - interval '24 hours'
      order by start_at limit 1
    ) o on true
    left join qwoop.launches l on l.asset_id = p.asset_id
    left join qwoop.market_logos g on g.asset_id = p.asset_id
    left join qwoop.market_pool_watch w on w.pool = p.pool
    left join lateral (${HIDDEN_SQL}) hidden on true
    where p.asset_id = ${assetId} and coalesce(a.deleted, false) = false and ${PRIMARY_POOL}
    order by coalesce(p.reserve_algo, 0) desc
    limit 1`.execute(db)
  return r.rows[0]
}

/** What the holders route needs of a token's primary pool, asset and launch: no prices, no day, no logo. */
export const marketHoldersRow = async (db: QwoopDb, assetId: bigint) =>
  (
    await sql<{ pool: string; reserve_algo: bigint | null; total: string | null; reserve: string | null; creator: string | null; decimals: number | null; launch_id: bigint | null; factory_app_id: bigint | null; launch_creator: string | null }>`
      select p.pool, p.reserve_algo, a.total::text as total, a.reserve, a.creator, a.decimals, l.launch_id, l.factory_app_id, l.creator as launch_creator
      from qwoop.market_pools p
      left join qwoop.market_assets a on a.asset_id = p.asset_id
      left join qwoop.launches l on l.asset_id = p.asset_id
      where p.asset_id = ${assetId} and coalesce(a.deleted, false) = false and ${PRIMARY_POOL}
      order by coalesce(p.reserve_algo, 0) desc
      limit 1`.execute(db)
  ).rows[0]

/** A row of the creator-trades feed. */
export interface CreatorTradeRow {
  source: 'qwoop' | 'terminal'
  txid: string
  event_index: number
  round: bigint
  intra_round_offset: number
  block_time: Date
  trader: string
  side: 'buy' | 'sell'
  phase: string | null
  algo_micro: bigint
  tokens: string
  asset_id: bigint | null
  name: string | null
  unit_name: string | null
  decimals: number | null
  supply: string | null
  launch_id: bigint | null
  factory_app_id: bigint | null
  held_after: string | null
}

/**
 * The creator-trades feed, newest first. Each side picks its own newest `limit` first (the feed's are
 * among them), so the union and its sort hold at most twice the page; the running holding still sums
 * each launch's whole history.
 */
export async function creatorTrades(db: QwoopDb, q: { limit: number; sinceRound?: bigint | undefined }): Promise<CreatorTradeRow[]> {
  const since = q.sinceRound !== undefined ? sql`and x.round > ${q.sinceRound}` : sql``
  const newest = sql`order by x.round desc, x.intra_round_offset desc, x.event_index desc limit ${q.limit}`
  const r = await sql<CreatorTradeRow>`
    -- the launches and tokens shown, each checked against the moderation log once (it was once per trade)
    with launches_shown as materialized (
      select l.factory_app_id, l.launch_id, l.asset_id, l.name, l.unit_name, l.creator from qwoop.launches l
      where not ${hiddenAsset(sql`l.asset_id`)}
    ), tokens_shown as materialized (
      select a.asset_id, a.name, a.unit_name, a.decimals, a.total, a.creator from qwoop.market_assets a
      where a.creator is not null and coalesce(a.deleted, false) = false
        and not exists (select 1 from qwoop.launches l where l.asset_id = a.asset_id)
        and not ${hiddenAsset(sql`a.asset_id`)}
        -- anyone can make an ASA and a pool for a few ALGO: a token is followed once it has real liquidity
        and exists (select 1 from qwoop.market_pools mp where mp.asset_id = a.asset_id and mp.reserve_algo >= ${CREATOR_FEED_MIN_ALGO})
    )
    select * from (
      -- every creator trade of a launch, for the running holding, then the newest of them
      (select * from (
        select 'qwoop' as source, t.txid, t.event_index, t.round, t.intra_round_offset, t.block_time, t.trader, t.side, t.phase, t.algo_micro, t.tokens::text as tokens,
          l.asset_id, l.name, l.unit_name, 6 as decimals, ${QWOOP_SUPPLY.toString()}::text as supply, l.launch_id, l.factory_app_id,
          (sum(case when t.side = 'buy' then t.tokens else -t.tokens end)
            over (partition by t.factory_app_id, t.launch_id order by t.round, t.intra_round_offset, t.event_index))::text as held_after
        from launches_shown l join qwoop.trades t on t.trader = l.creator and t.factory_app_id = l.factory_app_id and t.launch_id = l.launch_id
      ) x where true ${since} ${newest})
      union all
      -- the creator's trades of each followed token (the trader index, not 30 days of every trade)
      (select x.* from (
        select 'terminal' as source, t.txid, t.event_index, t.round, t.intra_round_offset, t.block_time, t.trader, t.side, null as phase, t.algo_micro, t.tokens::text as tokens,
          t.asset_id, a.name, a.unit_name, a.decimals, a.total::text as supply, null::bigint as launch_id, null::bigint as factory_app_id, null::text as held_after
        from tokens_shown a join qwoop.market_trades t on t.trader = a.creator and t.asset_id = a.asset_id
      ) x where true ${since} ${newest})
    ) x
    ${newest}`.execute(db)
  return r.rows
}

/** The most trades the home's live tape asks for at once. */
export const RECENT_TRADES_MAX = 30

/** A row of the home's live tape. */
export interface RecentTradeRow {
  source: 'qwoop' | 'terminal'
  txid: string
  event_index: number
  round: bigint
  intra_round_offset: number
  block_time: Date
  trader: string
  side: 'buy' | 'sell' | 'window'
  algo_micro: bigint
  asset_id: bigint
  name: string | null
  unit_name: string | null
  image_cid: string | null
  logo: boolean
  launch_id: bigint | null
  factory_app_id: bigint | null
}

/**
 * The newest trades made on Qwoop, for the home's live tape: buys and sells on every launch (curve and
 * pool), Window deposits, and Terminal swaps of any other token that went through Qwoop (via 'qwoop';
 * a graduated launch's pool trades are already in the first part). Tokens the moderation hides are left
 * out. Each part reads its own newest `limit` from its block_time index, so the union sorts at most
 * three pages; the Window's settlement rows (no trader) are not trades of anyone.
 */
export async function recentTrades(db: QwoopDb, limit: number): Promise<RecentTradeRow[]> {
  const newest = sql`order by x.block_time desc, x.round desc, x.intra_round_offset desc, x.event_index desc limit ${limit}`
  const r = await sql<RecentTradeRow>`
    select * from (
      (select x.* from (
        select 'qwoop' as source, t.txid, t.event_index, t.round, t.intra_round_offset, t.block_time, t.trader, t.side, t.algo_micro,
          l.asset_id, l.name, l.unit_name, l.image_cid, false as logo, l.launch_id, l.factory_app_id
        from qwoop.trades t join qwoop.launches l on l.factory_app_id = t.factory_app_id and l.launch_id = t.launch_id
        where t.phase <> 'window' and t.trader is not null and not ${hiddenAsset(sql`l.asset_id`)}
      ) x ${newest})
      union all
      (select x.* from (
        select 'qwoop' as source, d.txid, d.event_index, d.round, 0 as intra_round_offset, d.block_time, d.depositor as trader, 'window' as side, d.amount as algo_micro,
          l.asset_id, l.name, l.unit_name, l.image_cid, false as logo, l.launch_id, l.factory_app_id
        from qwoop.window_deposits d join qwoop.launches l on l.factory_app_id = d.factory_app_id and l.launch_id = d.launch_id
        where not ${hiddenAsset(sql`l.asset_id`)}
      ) x ${newest})
      union all
      (select x.* from (
        select 'terminal' as source, t.txid, t.event_index, t.round, t.intra_round_offset, t.block_time, t.trader, t.side, t.algo_micro,
          t.asset_id, a.name, a.unit_name, null::text as image_cid, (g.location is not null) as logo, null::bigint as launch_id, null::bigint as factory_app_id
        from qwoop.market_trades t join qwoop.market_assets a on a.asset_id = t.asset_id
          left join qwoop.market_logos g on g.asset_id = t.asset_id
        where t.via = 'qwoop' and coalesce(a.deleted, false) = false
          and not exists (select 1 from qwoop.launches l where l.asset_id = t.asset_id)
          and not ${hiddenAsset(sql`t.asset_id`)}
      ) x ${newest})
    ) x
    ${newest}`.execute(db)
  return r.rows
}

export const marketRoutes: FastifyPluginAsync = async (app) => {
  // per app instance, so tests (and two apps in one process) never share results
  const memo = makeMemo()
  const shared = (ms: number) => app.deps.config.readCacheMs ?? ms
  const { db } = app.deps
  const gateways = app.deps.config.ipfsGateways && app.deps.config.ipfsGateways.length > 0 ? app.deps.config.ipfsGateways : DEFAULT_IPFS_GATEWAYS
  const inflight = new Map<bigint, Promise<Buffer | null>>()
  let usd: { at: number; value: number | null } = { at: 0, value: null }
  const holdersCache = new Map<bigint, { at: number; body: Promise<ChainHolders> }>()
  const custodyCache = new Map<bigint, { round: bigint; at: number; body: Promise<Custody>; retry: boolean }>()

  const holderMisses: number[] = []

  const appAddress = (id: bigint | undefined) => (id === undefined ? null : algosdk.getApplicationAddress(id).toString())
  const lockerAddress = appAddress(app.deps.config.lockerAppId)
  /**
   * The limit orders app holds the tokens of open sell orders: those can be sold (an order can be
   * cancelled at any time), so it stays in the top-10 share like a wallet until open orders are given
   * back to their owners (Neon, 20 Dec: leaving it out would let a whale hide behind an order).
   */
  const ordersAddress = appAddress(app.deps.config.ordersAppId)
  /** Qwoop's own app accounts that cannot sell into the pool (factories, buyback, cashback): contracts, not wallets. */
  const contracts = new Set(
    [...app.deps.config.factoryAppIds, app.deps.config.buybackAppId, app.deps.config.buybackV2AppId, app.deps.config.rewardsAppId, app.deps.config.rewardsV2AppId]
      .map(appAddress)
      .filter((a): a is string => a !== null),
  )
  /**
   * The BurnVaults, as the indexer found them in each factory's state (holders of kind 'burn'), read
   * every 10 minutes. A failed read keeps the last set; with none yet it throws (the route answers 503
   * rather than count a BurnVault as a wallet).
   */
  let burnVaults: { at: number; set: Set<string> } | null = null
  let burnRead: Promise<Set<string>> | null = null
  /** After a failed read the next one waits this long (the last set, if any, is used meanwhile). */
  let burnRetryAt = 0
  const burnAddresses = async (): Promise<Set<string>> => {
    if (burnVaults !== null && (Date.now() - burnVaults.at < HOLDERS_TTL_MS || Date.now() < burnRetryAt)) return burnVaults.set
    try {
      burnRead ??= db
        .selectFrom('holders')
        .select('address')
        .distinct()
        .where('kind', '=', 'burn')
        .execute()
        .then((r) => {
          const set = new Set(r.map((x) => x.address))
          burnVaults = { at: Date.now(), set }
          return set
        })
        .finally(() => (burnRead = null))
      return await burnRead
    } catch (e) {
      burnRetryAt = Date.now() + 30_000
      if (burnVaults !== null) return burnVaults.set
      throw e
    }
  }
  /**
   * What the Locker and (for a Qwoop launch) its factory kept for each owner at `round`, all read in one
   * database snapshot: locks made by then and not withdrawn by then, and each owner's in-app tokens
   * now with the claims made after `round` added back. `caughtUp` says Qwoop's indexer had reached
   * `round` in that snapshot; `moved` that a Window or curve trade changed in-app tokens after it.
   */
  const custodyAt = (assetId: bigint, launch: { factory: bigint; launchId: bigint } | null, round: bigint) =>
    db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const indexed = (await trx.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirst())?.last_round ?? 0n
        const lockerAppId = app.deps.config.lockerAppId
        const locks =
          lockerAppId === undefined
            ? []
            : await trx
                .selectFrom('locks')
                .select(['owner', sql<string>`sum(amount)::text`.as('amount')])
                .where('locker_app_id', '=', lockerAppId)
                .where('asset_id', '=', assetId)
                .where('lock_round', '<=', round)
                // not withdrawn, or withdrawn only after that round
                .where((eb) => eb.or([eb('withdrawn_at', 'is', null), eb('withdraw_round', '>', round)]))
                .where('owner', '!=', lockerAddress ?? '')
                .where('amount', '>', '0')
                .groupBy('owner')
                // the biggest locks: enough for any top list, bounded however many small locks there are
                .orderBy(sql`sum(amount)`, 'desc')
                .limit(500)
                .execute()
        let unclaimed: { address: string; amount: string }[] = []
        let moved = false
        if (launch !== null) {
          const { factory, launchId } = launch
          unclaimed = (
            await sql<{ address: string; amount: string }>`
              with now as (
                select address, balance + locked as amount from qwoop.holders
                where factory_app_id = ${factory} and launch_id = ${launchId} and kind = 'wallet' and balance + locked > 0
              ),
              later as (
                select holder as address, sum(amount) as amount from qwoop.token_claims
                where factory_app_id = ${factory} and launch_id = ${launchId} and round > ${round} group by holder
              )
              select address, (coalesce(now.amount, 0) + coalesce(later.amount, 0))::text as amount
              from now full join later using (address)
              order by coalesce(now.amount, 0) + coalesce(later.amount, 0) desc, address limit 500`.execute(trx)
          ).rows
          // a Window or curve trade moves in-app tokens too (only before graduation; rare on the Terminal)
          moved =
            (
              await sql<{ x: number }>`
                select 1 as x from qwoop.trades where factory_app_id = ${factory} and launch_id = ${launchId} and round > ${round} and phase <> 'pool'
                union all
                select 1 from qwoop.window_claims where factory_app_id = ${factory} and launch_id = ${launchId} and round > ${round}
                limit 1`.execute(trx)
            ).rows.length > 0
        }
        return {
          caughtUp: indexed >= round,
          moved,
          locks: new Map(locks.map((x) => [x.owner, BigInt(x.amount)])),
          unclaimed: new Map(unclaimed.map((x) => [x.address, BigInt(x.amount)])),
        }
      })
  /** Whether `assetId` has any lock in the Locker, open or not. */
  const hasLocks = async (assetId: bigint): Promise<boolean> => {
    const lockerAppId = app.deps.config.lockerAppId
    if (lockerAppId === undefined) return false
    return (await db.selectFrom('locks').select('lock_id').where('locker_app_id', '=', lockerAppId).where('asset_id', '=', assetId).limit(1).execute()).length > 0
  }

  /**
   * The biggest holders of an asset from the chain's indexer, with the round they were read at, kept
   * HOLDERS_TTL_MS; a failed read is not kept. Null when the hourly budget of new reads is spent and
   * nothing is kept for this asset (an expired list is served then: its custody is read apart).
   */
  function holdersOf(assetId: bigint, total: bigint): Promise<ChainHolders> | null {
    const hit = holdersCache.get(assetId)
    if (hit && Date.now() - hit.at < HOLDERS_TTL_MS) return hit.body
    while (holderMisses.length > 0 && Date.now() - holderMisses[0]! >= 3_600_000) holderMisses.shift()
    if (holderMisses.length >= HOLDERS_MISSES_PER_HOUR) return hit ? hit.body : null
    holderMisses.push(Date.now())
    const indexer = app.deps.algorand.client.indexer
    // each page says its round: the list keeps the round of the page its holders came from
    const body: Promise<ChainHolders> = topHolders(async (min, limit) => {
      const r = await indexer.lookupAssetBalances(assetId).currencyGreaterThan(min).limit(limit).do()
      const page = r.balances ?? []
      // Nodely gives a next-token even under a full page: only a full page can have more after it
      return {
        rows: page.filter((b) => !b.deleted).map((b) => ({ address: b.address.toString(), amount: BigInt(b.amount) })),
        more: page.length >= limit && Boolean(r.nextToken),
        ...(r.currentRound !== undefined ? { round: BigInt(r.currentRound) } : {}),
      }
    }, total, HOLDERS_READ)
    // a failed read is dropped, unless a newer read has taken its place meanwhile
    body.catch(() => {
      if (holdersCache.get(assetId)?.body === body) holdersCache.delete(assetId)
    })
    holdersCache.delete(assetId)
    if (holdersCache.size >= HOLDERS_CACHE_MAX) holdersCache.delete(holdersCache.keys().next().value!)
    holdersCache.set(assetId, { at: Date.now(), body })
    return body
  }

  /**
   * The custody of a chain list, read from the database only: kept as long as the list for its round,
   * or holdersTiming.staleMs when stale (then read again; the chain list is never read again for it).
   * The first read of a round waits for Qwoop's indexer to reach it (usually a round or two behind
   * Nodely's, ~3 s each); later reads of a stale round do not wait.
   */
  function custodyOf(assetId: bigint, launch: { factory: bigint; launchId: bigint } | null, chain: ChainHolders): Promise<Custody> {
    const hit = custodyCache.get(assetId)
    if (hit && hit.round === chain.round && Date.now() - hit.at < (hit.retry ? holdersTiming.staleMs : HOLDERS_TTL_MS)) return hit.body
    const first = hit?.round !== chain.round
    const body = (async (): Promise<Custody> => {
      const none = { locks: new Map<string, bigint>(), unclaimed: new Map<string, bigint>(), retry: false }
      // only a launch, or a token the Locker holds or has held, has custody to give back; with the
      // Locker off a complete list it holds none of the token at that round
      const lockerListed = lockerAddress !== null && chain.holders.some((h) => h.address === lockerAddress)
      const lockerOff = chain.complete && chain.holders.length < HOLDERS_READ
      if (launch === null && !lockerListed && (lockerOff || !(await hasLocks(assetId)))) return { ...none, stale: false }
      // a list that gave no round cannot be matched to the database: the custodians stay as they are
      // (until the list itself is read again: reading the database again would not help)
      if (chain.round === 0n) return { ...none, stale: true }
      let read = await custodyAt(assetId, launch, chain.round)
      for (let i = 0; first && !read.caughtUp && i < holdersTiming.catchUpTries; i++) {
        await new Promise((ok) => setTimeout(ok, holdersTiming.catchUpMs))
        read = await custodyAt(assetId, launch, chain.round)
      }
      // behind: read again in a few seconds; moved after the round: stale until the list is read again
      return { locks: read.locks, unclaimed: read.unclaimed, stale: !read.caughtUp || read.moved, retry: !read.caughtUp }
    })()
    const entry = { round: chain.round, at: Date.now(), body, retry: false }
    body.then(
      (c) => {
        // kept from when it was read, not from when the read began (the first one may have waited)
        entry.at = Date.now()
        entry.retry = c.retry
      },
      () => {
        if (custodyCache.get(assetId) === entry) custodyCache.delete(assetId)
      },
    )
    custodyCache.delete(assetId)
    if (custodyCache.size >= HOLDERS_CACHE_MAX) custodyCache.delete(custodyCache.keys().next().value!)
    custodyCache.set(assetId, entry)
    return body
  }

  /**
   * USD per ALGO from the deepest USDC/ALGO pool, read again every 30 s; null when there is none
   * deep enough (testnet, LocalNet). Shown next to the ALGO numbers, never instead of them.
   */
  async function algoUsd(): Promise<number | null> {
    if (Date.now() - usd.at < USD_TTL_MS) return usd.value
    const r = await sql<{ price: string | null }>`
      select price::text as price from qwoop.market_pools
      where asset_id = ${USDC_ASSET_ID} and reserve_algo >= ${USD_POOL_MIN_ALGO} and price > 0
      order by reserve_algo desc limit 1`.execute(db)
    const p = Number(r.rows[0]?.price ?? 0)
    usd = { at: Date.now(), value: p > 0 ? Math.round((1 / p) * 1e6) / 1e6 : null }
    return usd.value
  }

  /**
   * The bytes at a logo location: ipfs through the gateways, https only on the allowed hosts (the
   * location is checked again here, whatever the table says) and without following redirects.
   */
  async function fetchLogo(location: string): Promise<Uint8Array | null> {
    const loc = logoLocation(location)
    if (loc === null) return null
    const urls = loc.startsWith('ipfs://') ? gateways.map((g) => `${g}/ipfs/${loc.slice(7)}`) : [loc]
    for (const u of urls) {
      try {
        // ipfs: redirects only inside the gateway; https: none at all
        const r = loc.startsWith('ipfs://') ? await fetchGateway(fetch, u, AbortSignal.timeout(LOGO_TIMEOUT_MS)) : await fetch(u, { signal: AbortSignal.timeout(LOGO_TIMEOUT_MS), redirect: 'error' })
        if (!r.ok || Number(r.headers.get('content-length') ?? '0') > MAX_LOGO_BYTES) continue
        const b = await readCapped(r, MAX_LOGO_BYTES)
        if (b !== null && sniffImage(b) !== null) return b
      } catch {
        // next gateway
      }
    }
    return null
  }

  /** The kept thumbnail of a token's logo, made once from its location (and again if the location changes). */
  async function logoThumb(assetId: bigint): Promise<Buffer | null> {
    const row = await sql<{ location: string | null; thumb: Buffer | null; thumb_of: string | null; thumb_at: Date | null; hidden: boolean }>`
      select g.location, g.thumb, g.thumb_of, g.thumb_at, exists(${sql`select 1 from (${HIDDEN_SQL}) h`}) as hidden
      from (select ${assetId}::bigint as asset_id) p join qwoop.market_logos g on g.asset_id = p.asset_id`.execute(db)
    const g = row.rows[0]
    if (g === undefined || g.location === null || g.hidden) return null
    if (g.thumb !== null && g.thumb_of === g.location) return g.thumb
    // a failed try is not repeated for ten minutes
    if (g.thumb === null && g.thumb_of === g.location && g.thumb_at !== null && Date.now() - g.thumb_at.getTime() < 600_000) return null
    let p = inflight.get(assetId)
    if (p === undefined) {
      p = (async () => {
        const bytes = await fetchLogo(g.location!)
        let thumb: Buffer | null = null
        if (bytes !== null) {
          try {
            thumb = await makeThumb(bytes)
          } catch (e) {
            // a full decode queue is not a bad logo: nothing is written, the next request tries again
            if (e instanceof DecodeBusy) throw e
            thumb = null
          }
        }
        await db.updateTable('market_logos').set({ thumb, thumb_of: g.location, thumb_at: new Date() }).where('asset_id', '=', assetId).execute()
        return thumb
      })().finally(() => inflight.delete(assetId))
      inflight.set(assetId, p)
    }
    return p
  }

  app.get('/market/logo/:assetId', async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    // ?format=png for the share cards: the image renderer behind them reads PNG, not WebP
    const { format } = z.object({ format: z.enum(['webp', 'png']).default('webp') }).parse(req.query)
    const thumb = await logoThumb(assetId)
    if (thumb === null) return reply.code(404).header('cache-control', 'public, max-age=600').send({ error: 'no_logo' })
    // a token's logo rarely changes; a day keeps the CDN in front of the API
    if (format === 'png') return reply.type('image/png').header('cache-control', 'public, max-age=86400').send(await pngCopy(`logo:${assetId}`, thumb))
    const small = smallSize(req.query)
    return reply.type('image/webp').header('cache-control', 'public, max-age=86400').send(small === null ? thumb : await smallCopy(`logo:${assetId}`, thumb, small))
  })

  /**
   * Wallets that traded each token in the last 24 hours. The count over every trade of the day was
   * most of each list query's time and grows with the volume, so it runs once every 30 s per process
   * and the lists read its result as a parameter (a day's crowd moves slowly; 0 s in tests).
   */
  const traders24h = () =>
    memo('traders24h', shared(30_000), async () => {
      const r = await sql<{ asset_id: string; n: number }>`
        select asset_id::text as asset_id, count(distinct trader)::int as n
        from qwoop.market_trades where block_time >= now() - interval '24 hours'
        group by asset_id`.execute(db)
      return { ids: r.rows.map((x) => x.asset_id), ns: r.rows.map((x) => x.n), of: new Map(r.rows.map((x) => [x.asset_id, x.n])) }
    })

  const rows = async (where: RawBuilder<unknown>, order: RawBuilder<unknown>, limit: number, offset: number) => marketRows(db, await traders24h(), where, order, limit, offset)
  const tokenRow = async (assetId: bigint) => marketTokenRow(db, (await traders24h()).of.get(assetId.toString()) ?? null, assetId)

  // USD per ALGO alone, for the pages that show ALGO numbers in dollars (market caps, burns)
  app.get('/market/algo-usd', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=30, s-maxage=30')
    return { algoUsd: await algoUsd() }
  })

  app.get('/market/tokens', async (req, reply) => {
    const q = z
      .object({
        sort: z.enum(MARKET_SORTS).default('trending'),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        offset: z.coerce.number().int().min(0).max(5_000).default(0),
        q: z.string().trim().max(64).optional(),
        minLiquidity: z.coerce.number().min(0).max(1e9).default(DEFAULT_MIN_LIQUIDITY_ALGO),
        // memes: without the stablecoins, wrapped coins and liquid-staked ALGO (packages/market majors.ts)
        kind: z.enum(['all', 'memes']).default('all'),
        // only these tokens (a watchlist), up to 200, comma-separated; any pool size unless minLiquidity is given
        ids: z.string().regex(/^\d{1,19}(,\d{1,19}){0,199}$/, 'asset ids separated by commas, at most 200').optional(),
      })
      .refine((x) => x.ids !== undefined || x.limit <= 100, { message: 'at most 100 tokens per page', path: ['limit'] })
      .parse({ ...(req.query as object), ...(typeof (req.query as { ids?: unknown }).ids === 'string' && (req.query as { minLiquidity?: unknown }).minLiquidity === undefined ? { minLiquidity: 0 } : {}) })
    const ids = q.ids === undefined ? null : [...new Set(q.ids.split(',').map((x) => BigInt(x)))].filter((x) => x > 0n && x <= 2n ** 63n - 1n)
    const conds: RawBuilder<unknown>[] = [sql`coalesce(p.reserve_algo, 0) >= ${BigInt(Math.round(q.minLiquidity * 1e6))}`]
    if (ids !== null) conds.push(sql`p.asset_id = any(${ids.map(String)}::bigint[])`)
    if (q.kind === 'memes') conds.push(sql`p.asset_id <> all(${[...MAINNET_MAJORS.keys()].map(String)}::bigint[])`)
    if (q.q !== undefined && q.q !== '') {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      conds.push(/^\d+$/.test(q.q) ? sql`p.asset_id = ${BigInt(q.q)}` : sql`(a.name ilike ${like} or a.unit_name ilike ${like})`)
    }
    const where = sql.join(conds, sql` and `)
    const order = {
      // the most wallets trading it in the last day: a crowd, harder to fake with one bot than volume
      trending: sql`coalesce(t.n, 0) desc, coalesce(d.volume, 0) desc, p.asset_id`,
      volume: sql`coalesce(d.volume, 0) desc, p.asset_id`,
      new: sql`p.first_trade_at desc, p.asset_id`,
      gainers: sql`case when o.open > 0 then (p.price - o.open) / o.open end desc nulls last, p.asset_id`,
      liquidity: sql`coalesce(p.reserve_algo, 0) desc, p.asset_id`,
      mcap: sql`${MARKET_CAP_SQL} desc nulls last, p.asset_id`,
    }[q.sort]
    cache(reply, 5)
    // one build per query every 5 s in this process, however many visitors ask
    return memo(`list:${JSON.stringify(q)}`, shared(5_000), async () => {
      const [list, usd, alarm] = await Promise.all([rows(where, order, q.limit, q.offset), algoUsd(), tinymanAlarm(db)])
      return { sort: q.sort, kind: q.kind, algoUsd: usd, alarm, tokens: list.map(view) }
    })
  })

  app.get('/market/tokens/:assetId', async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    // one pool per token (PRIMARY_POOL): Tinyman first, else the deepest Pact pool
    // the links are read on every request, outside the memo: a creator who just saved them sees them at once
    const [body, links] = await Promise.all([
      memo(`token:${assetId}`, shared(3_000), async () => {
        const [r, usd, alarm] = await Promise.all([tokenRow(assetId), algoUsd(), tinymanAlarm(db)])
        return r === undefined ? null : { token: view(r), algoUsd: usd, alarm }
      }),
      readTokenLinks(db, assetId),
    ])
    if (body === null) return notFound(reply)
    cache(reply, 3)
    // new objects: the memo's value is shared and never changed
    return { ...body, token: { ...body.token, links } }
  })

  app.get('/market/tokens/:assetId/trades', async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), beforeRound: uint.optional(), trader: z.string().regex(/^[A-Z2-7]{58}$/).optional() }).parse(req.query)
    const r = await sql<{ txid: string; event_index: number; round: bigint; intra_round_offset: number; trader: string; side: 'buy' | 'sell'; algo_micro: bigint; tokens: string; price: string; via: string; block_time: Date }>`
      select t.txid, t.event_index, t.round, t.intra_round_offset, t.trader, t.side, t.algo_micro, t.tokens::text as tokens,
        ${wholePrice(sql`t.price_after`)} as price, t.via, t.block_time
      from qwoop.market_trades t left join qwoop.market_assets a on a.asset_id = t.asset_id
      where t.asset_id = ${assetId}
        ${q.beforeRound !== undefined ? sql`and t.round < ${q.beforeRound}` : sql``}
        ${q.trader !== undefined ? sql`and t.trader = ${q.trader}` : sql``}
      order by t.round desc, t.intra_round_offset desc, t.event_index desc
      limit ${q.limit}`.execute(db)
    cache(reply, 2)
    return {
      trades: r.rows.map((t) => ({
        txid: t.txid, eventIndex: t.event_index, round: t.round, offset: t.intra_round_offset, time: Math.floor(t.block_time.getTime() / 1000),
        trader: t.trader, side: t.side, algo: t.algo_micro, tokens: t.tokens, price: t.price, via: t.via,
      })),
    }
  })

  // Trades made by the wallet that created the token, across Qwoop launches (every phase, from our own
  // trades) and every other Terminal token (Tinyman and Pact, kept 30 days). It is the creator wallet
  // the chain names: a creator can always trade from another wallet, and this cannot see that.
  // For a Qwoop launch, heldAfter is what the creator wallet bought minus what it sold, after this trade.
  // kept 5 s per query and rate limited on its own, so varying the query cannot keep the small database pool busy
  app.get('/creator-trades', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), sinceRound: uint.optional() }).parse(req.query)
    cache(reply, 5)
    return memo(`creator-trades:${q.limit}:${q.sinceRound ?? ''}`, shared(5_000), async () => {
    const r = { rows: await creatorTrades(db, q) }
    return {
      trades: r.rows.map((t) => ({
        source: t.source, txid: t.txid, eventIndex: t.event_index, round: t.round, offset: t.intra_round_offset, time: Math.floor(t.block_time.getTime() / 1000),
        creator: t.trader, side: t.side, phase: t.phase, algo: t.algo_micro, tokens: t.tokens,
        assetId: t.asset_id, name: t.name ?? '', ticker: t.unit_name ?? '', decimals: t.decimals ?? 0, supply: t.supply,
        launchId: t.launch_id, factoryAppId: t.factory_app_id, heldAfter: t.held_after,
      })),
    }
    })
  })

  // The home's live tape: the newest trades made on Qwoop (launches, Window deposits and Terminal swaps
  // through Qwoop), read-only. One answer per limit is shared for 3 s, whatever the number of visitors.
  app.get('/trades/recent', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(RECENT_TRADES_MAX).default(12) }).parse(req.query)
    cache(reply, 3)
    return memo(`recent-trades:${q.limit}`, shared(3_000), async () => {
      const rows = await recentTrades(db, q.limit)
      return {
        trades: rows.map((t) => ({
          source: t.source, txid: t.txid, eventIndex: t.event_index, round: t.round, time: Math.floor(t.block_time.getTime() / 1000),
          trader: t.trader, side: t.side, algo: t.algo_micro,
          assetId: t.asset_id, name: t.name ?? '', ticker: t.unit_name ?? '',
          imageCid: t.image_cid, logo: t.logo ? `/v1/market/logo/${t.asset_id}` : null,
          launchId: t.launch_id, factoryAppId: t.factory_app_id,
        })),
      }
    })
  })

  // each read that misses the cache costs up to 14 indexer pages: a tighter limit than the API's
  app.get('/market/tokens/:assetId/holders', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    const r = await marketHoldersRow(db, assetId)
    if (r === undefined) return notFound(reply)
    if (r.total === null) return reply.code(503).send({ error: 'not_read_yet', message: 'The asset parameters are being read: try again in a minute.' })
    if (r.launch_id === null && (r.reserve_algo ?? 0n) < HOLDERS_MIN_ALGO)
      return reply.code(422).send({ error: 'pool_too_small', message: 'Top holders are listed for tokens whose pool holds at least 100 ALGO. The explorer lists them all.' })
    const total = BigInt(r.total)
    let chain: ChainHolders
    let custody: Custody
    let burns: Set<string>
    const launch = r.launch_id !== null && r.factory_app_id !== null ? { factory: r.factory_app_id, launchId: r.launch_id } : null
    const read = holdersOf(assetId, total)
    if (read === null) return reply.code(503).header('retry-after', '300').send({ error: 'busy', message: 'Too many holder lists were read in the last hour: try again in a few minutes.' })
    try {
      ;[chain, burns] = await Promise.all([read, burnAddresses()])
      custody = await custodyOf(assetId, launch, chain)
    } catch {
      return reply.code(503).send({ error: 'indexer_unavailable', message: 'The holder list could not be read right now.' })
    }
    // what Qwoop's contracts kept for their owners at the list's round goes back to them: the Locker's
    // open locks and a launch's unclaimed tokens in its factory, so neither a lock nor an unclaimed
    // balance hides a holding. The whole merged list is ranked before anything is cut, so the reserve
    // and the top-10 share see it all. A stale custody gives nothing back (no token is counted twice)
    const factoryAddress = launch === null ? null : algosdk.getApplicationAddress(launch.factory).toString()
    const custodians: Custodian[] = []
    if (!custody.stale && lockerAddress !== null) custodians.push({ address: lockerAddress, kind: 'locker', owners: custody.locks })
    if (!custody.stale && factoryAddress !== null) custodians.push({ address: factoryAddress, kind: 'app', owners: custody.unclaimed })
    const merged = withCustody(chain.holders, custodians, chain.complete && chain.holders.length < HOLDERS_READ)
    // the two disagreed after all (not expected at one round): answered as for a stale custody
    const stale = custody.stale || merged.skewed
    const held = merged.skewed ? withCustody(chain.holders, [], false).holders : merged.holders
    // who each big holder is, when the chain says so: the pool, the reserve, the BurnVault, a Qwoop contract, the creator
    // the reserve before the creator: on tokens like USDC the creator is also the reserve, and "reserve" says more;
    // a Qwoop launch's creator is the wallet that launched it (on chain its asset's creator is the factory, a contract)
    const creator = r.launch_creator ?? r.creator
    const label = (a: string) =>
      a === r.pool
        ? 'pool'
        : burns.has(a)
          ? 'burn'
          : a === lockerAddress
            ? 'locker'
            : a === ordersAddress
              ? 'orders'
              : contracts.has(a) || a === factoryAddress
                ? 'contract'
                : a === r.reserve
                  ? 'reserve'
                  : a === creator
                    ? 'creator'
                    : null
    const share = (x: bigint, of: bigint) => (of > 0n ? Number((x * 10_000n) / of) : 0)
    // the pool, the reserve (by convention the supply not out yet, as with USDC), the burned tokens, the
    // Locker's unlocked rest and Qwoop's contracts are not wallets that can sell into it; open limit orders are
    const wallets = held.filter((h) => {
      const l = label(h.address)
      return l === null || l === 'creator' || l === 'orders'
    })
    // only a reserve that is none of the above: any ASA can name any address its reserve (a pool, the Locker, open orders)
    const inReserve = held.find((h) => label(h.address) === 'reserve')?.amount ?? 0n
    // stale: what the Locker and the factory hold may belong to any wallets, so it is added on top of the
    // ten biggest (a share never lower than the truth, whoever the owners are); the reserve is out already
    // (a Locker ranked below the HOLDERS_READ list is not in it: at most that list's smallest amount is missed)
    const unattributed = stale ? held.filter((h) => h.address === lockerAddress || h.address === factoryAddress).reduce((s, h) => s + h.amount, 0n) : 0n
    const top10 = wallets.slice(0, 10).reduce((s, h) => s + h.amount, 0n) + unattributed
    // kept briefly only while the database may still catch up; otherwise as long as any list
    cache(reply, custody.retry ? 5 : 60)
    return {
      decimals: r.decimals,
      // the search saw every holder (a token with at most one page of them)
      complete: chain.complete,
      // the Locker's and the factory's rows could not be given back to their owners for now: the top 10 adds them on top
      stale,
      // the ten biggest wallets (their locked and unclaimed tokens included), as a share of the supply outside the reserve
      top10Bps: Math.min(10_000, share(top10, total - inReserve)),
      outsideReserve: inReserve > 0n,
      // shares of the supply outside the reserve, like top10Bps; the reserve's own row has none; `locked`
      // is the part of `amount` in the Qwoop Locker, `inApp` the part its launch's factory keeps unclaimed
      holders: held.slice(0, HOLDERS_SHOWN).map((h) => ({ address: h.address, amount: h.amount.toString(), locked: h.locked.toString(), inApp: h.inApp.toString(), bps: label(h.address) === 'reserve' ? null : share(h.amount, total - inReserve), label: label(h.address) })),
    }
  })

  app.get('/market/tokens/:assetId/candles', async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    const q = z.object({ span: z.enum(SPANS).default('5m'), from: z.coerce.number().int().min(0).max(UNIX_MAX).optional(), to: z.coerce.number().int().min(0).max(UNIX_MAX).optional(), limit: z.coerce.number().int().min(1).max(1_500).default(500) }).parse(req.query)
    const r = await sql<{ start_at: Date; o: string; h: string; l: string; c: string; v: string; buys: number; sells: number }>`
      select * from (
        select c.start_at, ${wholePrice(sql`c.open`)} as o, ${wholePrice(sql`c.high`)} as h, ${wholePrice(sql`c.low`)} as l,
          ${wholePrice(sql`c.close`)} as c, c.volume_micro::text as v, c.buys, c.sells
        from qwoop.market_candles c left join qwoop.market_assets a on a.asset_id = c.asset_id
        where c.asset_id = ${assetId} and c.span = ${q.span}
          ${q.from !== undefined ? sql`and c.start_at >= ${new Date(q.from * 1000)}` : sql``}
          ${q.to !== undefined ? sql`and c.start_at < ${new Date(q.to * 1000)}` : sql``}
        order by c.start_at desc
        limit ${q.limit}
      ) x order by start_at`.execute(db)
    // a range that ended a day ago never changes again
    if (q.to !== undefined && q.to * 1000 < Date.now() - 86_400_000) reply.header('cache-control', 'public, max-age=31536000, immutable')
    else cache(reply, 5)
    return { span: q.span, candles: r.rows.map((c) => ({ t: Math.floor(c.start_at.getTime() / 1000), o: c.o, h: c.h, l: c.l, c: c.c, v: c.v, buys: c.buys, sells: c.sells })) }
  })
}
