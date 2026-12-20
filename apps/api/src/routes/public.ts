import algosdk from 'algosdk'
import * as C from '@qwoop/curve'
import { type CandleSpan, currentFactory } from '@qwoop/db'
import { TINYMAN_DEFAULT_FEE_BPS, tinymanSwapOut } from '@qwoop/market'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { registerReadCache } from '../cache.js'
import { notHiddenSql } from '../moderation.js'
import { UNIX_MAX, address, uint } from '../schemas.js'
import { verifiedAssets } from '../verified.js'
import { factoryKind } from '../factories.js'
import { type LaunchRef, factoryField, launchKey, resolveFactory } from '../launch.js'
import { lockedLaunchPositions, withLocker } from '../locks-db.js'
import { positionKey, positionsFor } from '../social.js'
import { listTokenLinks, readTokenLinks } from './links.js'
import { tinymanAlarm } from '../poolwatch.js'
import { INTERVALS, SORTS, exitOpensAt, getLaunch, launchOfAsset, listLaunches, safetyForLaunches } from '../views.js'

const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES

// the routes' shared fields: address is imported from here by many of them
export { address }
const idParam = z.object({ launchId: uint })
const factoryQuery = z.object({ factory: factoryField })
/** /v1/status is built at most this often per process. */
const STATUS_TTL_MS = 2_000

/** Public data changes at most once a round (~2.8 s): CDN and browser may keep it that long. */
export function cache(reply: FastifyReply, seconds: number): void {
  reply.header('cache-control', `public, max-age=${Math.min(seconds, 5)}, s-maxage=${seconds}, stale-while-revalidate=${seconds * 5}`)
}

function notFound(reply: FastifyReply, what = 'launch') {
  return reply.code(404).send({ error: `${what}_not_found` })
}

/**
 * The public reads every token page repeats on each block: one database read per URL and data version.
 * Paths as declared in this plugin; req.routeOptions.url carries the plugin's prefix (/v1), so they are
 * matched with app.prefix in front.
 */
const CACHED_ROUTES = ['/launches', '/launches/:launchId', '/launches/:launchId/trades', '/launches/:launchId/candles', '/launches/:launchId/holders', '/launches/:launchId/theses']
/** An answer is reused only while the indexer has written nothing new, and never longer than this. */
const READ_CACHE_MS = 2_000
const READ_CACHE_MAX = 2_000

export const publicRoutes: FastifyPluginAsync = async (app) => {
  const cachedRoutes = new Set(CACHED_ROUTES.map((r) => `${app.prefix}${r}`))
  // tests that change the data between reads set readCacheMs 0 (the live hub is not running there)
  registerReadCache(app, { ttlMs: app.deps.config.readCacheMs ?? READ_CACHE_MS, max: READ_CACHE_MAX, cacheable: (req) => cachedRoutes.has(req.routeOptions.url ?? '') })
  const { db, algorand } = app.deps
  const factories = app.deps.config.factoryAppIds
  /** `/launches/:launchId?factory=<app id>`; without `factory`, a launch of the current factory. */
  const launchRef = (req: FastifyRequest): LaunchRef => ({
    factory: resolveFactory(factories, factoryQuery.parse(req.query).factory),
    launchId: idParam.parse(req.params).launchId,
  })

  /**
   * Liveness for an uptime monitor too: heartbeatAgeSeconds grows when the indexer's loop stops
   * (it writes on every pass, even with no new block), lagRounds when it falls behind the chain.
   * Built at most once every STATUS_TTL_MS in this process, however many ask (one algod call).
   */
  // the last good status is served while a fresh one is built in the background (stale-while-revalidate),
  // so no request waits on algod once the first build is done
  let status: { at: number; body: Record<string, unknown> } | null = null
  let building: Promise<Record<string, unknown>> | null = null
  const buildStatus = async (): Promise<Record<string, unknown>> => {
    const [state, chainRound, sponsor, alarm] = await Promise.all([
      db.selectFrom('indexer_state').select(['last_round', 'updated_at', 'heartbeat_at']).where('name', '=', 'main').executeTakeFirst(),
      algorand.client.algod
        .status()
        .do()
        .then((r) => BigInt(r.lastRound))
        .catch(() => null),
      app.deps.sponsor ? app.deps.sponsor.status() : Promise.resolve({ enabled: false, reason: 'not configured' }),
      // the reserve watch: several Tinyman pools lost value in the last hour (buys into Tinyman held)
      tinymanAlarm(db),
    ])
    const indexed = state?.last_round ?? null
    const beat = state?.heartbeat_at ?? null
    return {
      indexedRound: indexed,
      chainRound,
      lagRounds: indexed !== null && chainRound !== null ? Number(chainRound - indexed) : null,
      indexedAt: state?.updated_at ?? null,
      heartbeatAt: beat,
      heartbeatAgeSeconds: beat !== null ? Math.max(0, Math.round((Date.now() - beat.getTime()) / 1_000)) : null,
      sponsor,
      tinymanAlarm: alarm,
      // the incident switch: the site shows a banner while anything is paused
      paused: { methods: [...(app.deps.config.pause?.methods ?? [])], sponsor: app.deps.config.pause?.sponsor ?? false },
      // the public commit this API runs (absent when built outside Railway)
      ...(app.deps.config.releaseCommit !== undefined ? { release: { api: app.deps.config.releaseCommit } } : {}),
    }
  }
  const refreshStatus = (): Promise<Record<string, unknown>> => {
    building ??= buildStatus()
      .then((body) => {
        status = { at: Date.now(), body }
        return body
      })
      .finally(() => {
        building = null
      })
    return building
  }
  const currentStatus = async (): Promise<Record<string, unknown>> => {
    if (status === null) return refreshStatus()
    // a failed rebuild keeps the last good status
    if (Date.now() - status.at >= STATUS_TTL_MS) refreshStatus().catch(() => undefined)
    return status.body
  }
  /**
   * The indexer's round (the indexedRound of /status), sent with the lists so pages need no separate
   * /status call for countdowns. Read from the database alone, at most once every STATUS_TTL_MS
   * (concurrent reads share one query): a list must not cost an algod call, which /status makes.
   */
  let round: { at: number; value: bigint | null } | null = null
  let roundRead: Promise<bigint | null> | null = null
  const indexedRound = async (): Promise<bigint | null> => {
    if (round !== null && Date.now() - round.at < STATUS_TTL_MS) return round.value
    roundRead ??= db
      .selectFrom('indexer_state')
      .select('last_round')
      .where('name', '=', 'main')
      .executeTakeFirst()
      .then((r) => {
        round = { at: Date.now(), value: r?.last_round ?? null }
        return round.value
      })
      .finally(() => {
        roundRead = null
      })
    // a failed read keeps the last good round
    return roundRead.catch(() => round?.value ?? null)
  }
  app.get('/status', async (_req, reply) => {
    cache(reply, 2)
    return currentStatus()
  })

  // the healthcheck (app.ts HEALTHCHECK_PATH): the process answers and the database does one round trip,
  // within 2 s; never cached by others, nothing read from the node. It is open past the origin gate, so
  // one query at a time per process, until the database itself answers (a check that gave up after 2 s
  // leaves its query running, and the next check waits on that same query), and a result reused for a
  // second: a flood of calls, or a database that hangs, holds at most one connection, never the pool.
  let healthQuery: Promise<unknown> | null = null
  let healthRun: Promise<boolean> | null = null
  let healthAt = 0
  let healthOk = false
  const checkHealth = (log: FastifyRequest['log']): Promise<boolean> => {
    if (healthRun) return healthRun
    if (Date.now() - healthAt < 1_000) return Promise.resolve(healthOk)
    let timer: NodeJS.Timeout | undefined
    if (healthQuery === null) {
      healthQuery = sql`select 1`.execute(db).finally(() => {
        healthQuery = null
      })
    }
    healthRun = Promise.race([
      healthQuery.then(() => true),
      new Promise<boolean>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the database did not answer within 2 s')), 2_000)
      }),
    ])
      .catch((e: unknown) => {
        log.warn({ err: e }, 'healthcheck failed')
        return false
      })
      .then((ok) => {
        clearTimeout(timer)
        healthOk = ok
        healthAt = Date.now()
        healthRun = null
        return ok
      })
    return healthRun
  }
  app.get('/health', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    return (await checkHealth(req.log)) ? { ok: true } : reply.code(503).send({ ok: false })
  })

  app.get('/launches', async (req, reply) => {
    const q = z
      .object({ sort: z.enum(SORTS).default('new'), limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).max(5_000).default(0), q: z.string().max(64).optional(), creator: address.optional(), spark: z.enum(INTERVALS).optional(), socials: z.literal('1').optional() })
      .parse(req.query)
    cache(reply, 2)
    const [launches, round] = await Promise.all([listLaunches(db, { ...q, socials: q.socials === '1' }), indexedRound()])
    // the creator's website and socials, for the icons on each row (7 Dec, a community request)
    const [safety, links] = await Promise.all([safetyForLaunches(db, launches, app.deps.config.lockerAppId), listTokenLinks(db, launches.map((l) => l.assetId))])
    const score = (r: { score: number; level: string } | undefined) => (r === undefined ? null : { score: r.score, level: r.level })
    return { indexedRound: round, launches: launches.map((l) => ({ ...l, safety: score(safety.get(launchKey(l.factoryAppId, l.launchId))), links: links.get(l.assetId.toString()) ?? null })) }
  })

  // A5 (7 Dec): tickers are not unique (anyone can launch any name), so the launch form warns when one is
  // taken and a token page says when another token had its ticker first. Oldest first.
  app.get('/tickers/:ticker', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { ticker } = z.object({ ticker: z.string().regex(/^[A-Za-z0-9$]{1,8}$/) }).parse(req.params)
    const r = await sql<{ factory_app_id: bigint; launch_id: bigint; asset_id: bigint; name: string; unit_name: string; creator: string; status: string; launched_at: Date; real_algo: bigint | null }>`
      select l.factory_app_id, l.launch_id, l.asset_id, l.name, l.unit_name, l.creator, l.status, l.launched_at, c.real_algo
      from qwoop.launches l left join qwoop.curves c on c.factory_app_id = l.factory_app_id and c.launch_id = l.launch_id
      where upper(l.unit_name) = ${ticker.toUpperCase()}
      order by l.launched_at asc, l.factory_app_id asc, l.launch_id asc limit 20`.execute(db)
    cache(reply, 10)
    return {
      ticker: ticker.toUpperCase(),
      launches: r.rows.map((x) => ({
        factoryAppId: x.factory_app_id.toString(),
        launchId: x.launch_id.toString(),
        assetId: x.asset_id.toString(),
        name: x.name,
        ticker: x.unit_name,
        creator: x.creator,
        status: x.status,
        progressBps: x.status === 'completed' || x.status === 'graduated' ? 10_000 : Number(C.progressBps(P, { realAlgo: x.real_algo ?? 0n, tokenReserve: P.supply })),
        launchedAt: x.launched_at.getTime(),
      })),
    }
  })

  app.get('/assets/:assetId', async (req, reply) => {
    const { assetId } = z.object({ assetId: uint }).parse(req.params)
    const k = await launchOfAsset(db, assetId)
    if (k === undefined) return notFound(reply)
    cache(reply, 3_600)
    return { launchId: k.launchId, factoryAppId: k.factory }
  })

  app.get('/launches/:launchId', async (req, reply) => {
    const k = launchRef(req)
    const launch = await getLaunch(db, k)
    if (launch === undefined) return notFound(reply)
    const [settlement, graduation, safety, round, links, verified] = await Promise.all([
      db.selectFrom('window_settlements').selectAll().where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).executeTakeFirst(),
      db.selectFrom('graduations').selectAll().where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).executeTakeFirst(),
      // the score reads only the ten biggest wallets and the creator (no funding graph yet): not every holder
      safetyForLaunches(db, [launch], app.deps.config.lockerAppId),
      indexedRound(),
      // the creator's website, X, Telegram and Discord (routes/links.ts): the page needs no extra request
      readTokenLinks(db, launch.assetId),
      // checked by hand by the Qwoop team (routes/verify.ts): the latest label in the public moderation log
      verifiedAssets(db, [launch.assetId]),
    ])
    const report = safety.get(launchKey(launch.factoryAppId, launch.launchId))!
    // the factory's version (found from its code on chain at start): on qwoop-factory/2 a Window
    // share vests from the settlement's block time, 25% at once and the rest linearly over 48 h
    const factoryVersion = app.deps.config.factoryVersions?.get(k.factory) ?? null
    const settledAt = settlement ? Math.floor(new Date(settlement.block_time).getTime() / 1000) : null
    const vesting =
      factoryVersion !== null && factoryKind(factoryVersion).vesting
        ? { instantBps: Number(C.WINDOW_VEST_INSTANT_BPS), seconds: Number(C.WINDOW_VEST_SECONDS), startsAt: settledAt, endsAt: settledAt !== null ? Number(C.windowVestEnd(BigInt(settledAt))) : null }
        : null
    cache(reply, 2)
    return {
      indexedRound: round,
      launch,
      factoryVersion,
      links,
      qwoopVerified: verified.has(launch.assetId.toString()),
      window: {
        vesting,
        endsRound: launch.windowEndsRound,
        total: launch.windowTotal,
        depositors: launch.windowDepositors,
        walletCap: C.windowWalletCap(P, F),
        settlement: settlement
          ? { round: settlement.round, deposits: settlement.deposits, algoSpent: settlement.algo_spent, tokens: settlement.tokens, refund: settlement.refund, price: settlement.tokens > 0n ? (Number(settlement.algo_spent) / Number(settlement.tokens)).toString() : null }
          : null,
      },
      graduation: graduation
        ? { round: graduation.round, pool: graduation.pool_address, lpAsset: graduation.lp_asset_id, lpLocked: graduation.lp_locked, poolAlgo: graduation.pool_algo, poolTokens: graduation.pool_tokens, lockedTokens: graduation.locked_tokens, caller: graduation.caller }
        : null,
      // facts with thresholds, never a verdict: the funding graph is not indexed yet, so no bundle signal
      safety: { score: report.score, level: report.level, signals: report.signals.filter((s) => s.code !== 'bundle'), bundleKnown: false },
    }
  })

  app.get('/launches/:launchId/trades', async (req, reply) => {
    const k = launchRef(req)
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), beforeRound: uint.optional(), sinceRound: uint.optional(), trader: address.optional() }).parse(req.query)
    let query = db
      .selectFrom('trades')
      .select(['txid', 'event_index', 'round', 'intra_round_offset', 'trader', 'side', 'algo_micro', 'tokens', 'price_after', 'phase', 'via', 'block_time'])
      .where('factory_app_id', '=', k.factory)
      .where('launch_id', '=', k.launchId)
    if (q.beforeRound !== undefined) query = query.where('round', '<', q.beforeRound)
    if (q.sinceRound !== undefined) query = query.where('round', '>=', q.sinceRound)
    if (q.trader !== undefined) query = query.where('trader', '=', q.trader)
    const rows = await query.orderBy('round', 'desc').orderBy('intra_round_offset', 'desc').orderBy('event_index', 'desc').limit(q.limit).execute()
    cache(reply, 2)
    return {
      trades: rows.map((t) => ({
        txid: t.txid, eventIndex: t.event_index, round: t.round, offset: t.intra_round_offset, time: Math.floor(t.block_time.getTime() / 1000),
        trader: t.trader, side: t.phase === 'window' ? 'window' : t.side, algo: t.algo_micro, tokens: t.tokens, price: t.price_after, phase: t.phase, via: t.via,
      })),
    }
  })

  app.get('/launches/:launchId/candles', async (req, reply) => {
    const k = launchRef(req)
    const spans = ['1m', '5m', '15m', '1h', '4h', '1d'] as const satisfies readonly CandleSpan[]
    const q = z.object({ span: z.enum(spans).default('5m'), from: z.coerce.number().int().min(0).max(UNIX_MAX).optional(), to: z.coerce.number().int().min(0).max(UNIX_MAX).optional(), limit: z.coerce.number().int().min(1).max(1_500).default(500) }).parse(req.query)
    let query = db.selectFrom('candles').select(['start_at', 'open', 'high', 'low', 'close', 'volume_micro', 'buys', 'sells']).where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).where('span', '=', q.span)
    if (q.from !== undefined) query = query.where('start_at', '>=', new Date(q.from * 1000))
    if (q.to !== undefined) query = query.where('start_at', '<', new Date(q.to * 1000))
    // the latest `limit` candles, returned old to new (the chart's time axis)
    const rows = (await query.orderBy('start_at', 'desc').limit(q.limit).execute()).reverse()
    // a range that ended before the current candle never changes again
    const closed = q.to !== undefined && q.to * 1000 < Date.now() - 86_400_000
    if (closed) reply.header('cache-control', 'public, max-age=31536000, immutable')
    else cache(reply, 5)
    return {
      span: q.span,
      candles: rows.map((c) => ({ t: Math.floor(c.start_at.getTime() / 1000), o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume_micro, buys: c.buys, sells: c.sells })),
    }
  })

  const lockerAppId = app.deps.config.lockerAppId
  /** The Qwoop Locker's account ('' when there is none): it holds the tokens of every open lock. */
  const lockerAddress = lockerAppId === undefined ? '' : algosdk.getApplicationAddress(lockerAppId).toString()

  app.get('/launches/:launchId/holders', async (req, reply) => {
    const k = launchRef(req)
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query)
    const launch = await db.selectFrom('launches').select(['creator', 'asset_id']).where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).executeTakeFirst()
    if (launch === undefined) return notFound(reply)
    // a wallet's tokens in the Qwoop Locker (locks not withdrawn yet) are still its own: they count in its
    // total and are shown apart, so locking does not hide a holding (Jeremy on TG, 20 Dec)
    // The Locker's own account holds those same tokens: its row keeps only what it holds beyond the open
    // locks (tokens sent to it without a lock), so nothing is counted twice
    const rows = await sql<{ address: string; balance: string; balance_asa: string; locked: string; kind: 'wallet' | 'pool' | 'burn' | 'app'; in_locker: string }>`
      with lk as (
        select owner as address, sum(amount) as in_locker from qwoop.locks
        where ${lockerAppId === undefined ? sql`false` : sql`locker_app_id = ${lockerAppId}`} and asset_id = ${launch.asset_id} and withdrawn_at is null and amount > 0 and owner <> ${lockerAddress}
        group by owner
      ), h as (
        select address, balance,
          case when address = ${lockerAddress} then greatest(balance_asa - (select coalesce(sum(in_locker), 0) from lk), 0)::bigint else balance_asa end as balance_asa,
          locked, kind
        from qwoop.holders
        where factory_app_id = ${k.factory} and launch_id = ${k.launchId}
      )
      select coalesce(h.address, lk.address) as address, coalesce(h.balance, 0)::text as balance, coalesce(h.balance_asa, 0)::text as balance_asa,
        coalesce(h.locked, 0)::text as locked, case when coalesce(h.address, lk.address) = ${lockerAddress} then 'app' else coalesce(h.kind, 'wallet') end as kind, coalesce(lk.in_locker, 0)::text as in_locker
      from h full join lk on lk.address = h.address
      where coalesce(h.balance, 0) + coalesce(h.balance_asa, 0) + coalesce(h.locked, 0) + coalesce(lk.in_locker, 0) > 0
      order by coalesce(h.balance, 0) + coalesce(h.balance_asa, 0) + coalesce(h.locked, 0) + coalesce(lk.in_locker, 0) desc, 1
      limit ${q.limit}`.execute(db)
    cache(reply, 5)
    return {
      supply: P.supply,
      holders: rows.rows.map((h) => {
        const inLocker = BigInt(h.in_locker)
        const total = BigInt(h.balance) + BigInt(h.balance_asa) + BigInt(h.locked) + inLocker
        return { address: h.address, kind: h.kind, isCreator: h.address === launch.creator, inApp: BigInt(h.balance), wallet: BigInt(h.balance_asa), locked: BigInt(h.locked), inLocker, total, bps: Number((total * 10_000n) / P.supply) }
      }),
    }
  })

  app.get('/launches/:launchId/theses', async (req, reply) => {
    const k = launchRef(req)
    // the feed shows positions from 10 ALGO by default; launch and window theses always
    const q = z.object({ minAlgo: uint.default(10_000_000n), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query)
    const rows = await db
      .selectFrom('theses')
      .select(['txid', 'author', 'kind', 'body', 'algo_micro', 'tokens', 'round', 'block_time'])
      .where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId)
      .where((eb) => eb.or([eb('kind', 'in', ['launch', 'window']), eb('algo_micro', '>=', q.minAlgo)]))
      // hidden when the latest hide/unhide in the public moderation log is a hide
      .where(notHiddenSql('thesis', sql`theses.txid`))
      .orderBy('round', 'desc')
      .limit(q.limit)
      .execute()
    cache(reply, 5)
    return { theses: rows.map((t) => ({ txid: t.txid, author: t.author, kind: t.kind, body: t.body, algo: t.algo_micro, tokens: t.tokens, round: t.round, time: Math.floor(t.block_time.getTime() / 1000) })) }
  })

  app.get('/quote', async (req, reply) => {
    const q = z.object({ launchId: uint, factory: factoryField, side: z.enum(['buy', 'sell']), amount: uint.refine((v) => v > 0n, 'amount must be positive') }).parse(req.query)
    const k: LaunchRef = { factory: resolveFactory(factories, q.factory), launchId: q.launchId }
    const launch = await db
      .selectFrom('launches')
      .innerJoin('curves', (j) => j.onRef('curves.factory_app_id', '=', 'launches.factory_app_id').onRef('curves.launch_id', '=', 'launches.launch_id'))
      .select(['status', 'real_algo', 'token_reserve', 'pool_address', 'completed_round'])
      .where('launches.factory_app_id', '=', k.factory)
      .where('launches.launch_id', '=', k.launchId)
      .executeTakeFirst()
    if (launch === undefined) return notFound(reply)
    cache(reply, 1)
    if (launch.status === 'window') return reply.code(409).send({ error: 'window_open', message: 'In the Window every depositor pays the same price: deposit instead of buying.' })
    if (launch.status === 'curve') {
      const s = { realAlgo: launch.real_algo, tokenReserve: launch.token_reserve }
      try {
        if (q.side === 'buy') {
          const b = C.quoteBuy(P, F, s, q.amount)
          return { phase: 'curve', side: 'buy', algoIn: q.amount, tokensOut: b.tokensOut, algoSpent: b.algoSpent, refund: b.refund, fee: b.fee.creator + b.fee.platform + b.fee.liquidity, completesCurve: b.completesCurve, exact: true }
        }
        const sq = C.quoteSell(P, F, s, q.amount)
        return { phase: 'curve', side: 'sell', tokensIn: q.amount, algoOut: sq.algoOut, fee: sq.fee.creator + sq.fee.platform + sq.fee.liquidity, exact: true }
      } catch (e) {
        return reply.code(422).send({ error: 'quote_failed', message: (e as Error).message })
      }
    }
    if (launch.status === 'completed') {
      // the way out if graduation never comes: 30 days after the curve filled, sells reopen on the curve
      const done = await db.selectFrom('trades').select('block_time').where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).where('round', '=', launch.completed_round ?? -1n).orderBy('intra_round_offset', 'desc').limit(1).executeTakeFirst()
      const opensAt = exitOpensAt(launch.status, done?.block_time ?? null)
      const open = opensAt !== null && Math.floor(Date.now() / 1000) >= opensAt
      if (q.side === 'sell' && open) {
        try {
          const sq = C.quoteSell(P, F, { realAlgo: launch.real_algo, tokenReserve: launch.token_reserve }, q.amount, { exitOpen: true })
          return { phase: 'exit', side: 'sell', tokensIn: q.amount, algoOut: sq.algoOut, fee: sq.fee.creator + sq.fee.platform + sq.fee.liquidity, exact: true }
        } catch (e) {
          return reply.code(422).send({ error: 'quote_failed', message: (e as Error).message })
        }
      }
      if (open) return reply.code(409).send({ error: 'exit_sell_only', message: 'The curve filled but never graduated: only sells are open now.', exitOpensAt: opensAt })
      return reply.code(409).send({ error: 'graduating', message: 'The curve is complete; trading resumes on Tinyman once it graduates.', exitOpensAt: opensAt })
    }
    // on the pool: constant product on the reserves after the last indexed trade, less Tinyman's fee
    const last = await db.selectFrom('trades').select(['real_algo_after', 'token_reserve_after']).where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).where('phase', '=', 'pool').where('real_algo_after', 'is not', null).orderBy('round', 'desc').orderBy('intra_round_offset', 'desc').limit(1).executeTakeFirst()
    const grad = await db.selectFrom('graduations').select(['pool_algo', 'pool_tokens']).where('factory_app_id', '=', k.factory).where('launch_id', '=', k.launchId).executeTakeFirst()
    const rAlgo = last?.real_algo_after ?? grad?.pool_algo
    const rTok = last?.token_reserve_after ?? grad?.pool_tokens
    if (rAlgo == null || rTok == null) return reply.code(503).send({ error: 'pool_unknown' })
    const out = tinymanSwapOut({ reserveAlgo: rAlgo, reserveAsset: rTok }, q.side === 'buy', q.amount, TINYMAN_DEFAULT_FEE_BPS)
    return { phase: 'pool', side: q.side, amountIn: q.amount, amountOut: out, exact: false, note: 'Estimate from the last indexed pool state; the wallet shows the exact amount.' }
  })

  app.get('/creators/:address', async (req, reply) => {
    const { address: creator } = z.object({ address }).parse(req.params)
    const launches = await listLaunches(db, { sort: 'new', limit: 100, offset: 0, creator })
    let earned = 0n
    let claimed = 0n
    if (launches.length > 0) {
      // a launch is (factory, launch id): the pairs of the creator's launches
      const mine = sql<boolean>`(factory_app_id, launch_id) in (select * from unnest(${launches.map((l) => l.factoryAppId.toString())}::bigint[], ${launches.map((l) => l.launchId.toString())}::bigint[]))`
      const t = await db.selectFrom('trades').select(sql<bigint>`coalesce(sum(fee_creator), 0)::bigint`.as('v')).where(mine).executeTakeFirstOrThrow()
      const h = await db.selectFrom('harvests').select(sql<bigint>`coalesce(sum(creator), 0)::bigint`.as('v')).where(mine).executeTakeFirstOrThrow()
      const c = await db.selectFrom('creator_claims').select(sql<bigint>`coalesce(sum(amount), 0)::bigint`.as('v')).where(mine).executeTakeFirstOrThrow()
      earned = t.v + h.v
      claimed = c.v
    }
    cache(reply, 30)
    return { address: creator, launches, graduated: launches.filter((l) => l.status === 'graduated').length, feesEarned: earned, feesClaimed: claimed, feesClaimable: launches.reduce((s, l) => s + l.creatorFees, 0n) }
  })

  app.get('/accounts/:address/positions', async (req, reply) => {
    const { address: who } = z.object({ address }).parse(req.params)
    const held = await db
      .selectFrom('holders')
      .innerJoin('launches', (j) => j.onRef('launches.factory_app_id', '=', 'holders.factory_app_id').onRef('launches.launch_id', '=', 'holders.launch_id'))
      .innerJoin('curves', (j) => j.onRef('curves.factory_app_id', '=', 'holders.factory_app_id').onRef('curves.launch_id', '=', 'holders.launch_id'))
      .select(['holders.factory_app_id', 'holders.launch_id', 'launches.asset_id', 'launches.name', 'launches.unit_name', 'launches.status', 'holders.balance', 'holders.balance_asa', 'holders.locked', sql<string>`curves.price::text`.as('price')])
      .where('holders.address', '=', who)
      .where(sql<boolean>`holders.balance + holders.balance_asa + holders.locked > 0`)
      .execute()
    // Window deposits not claimed yet: the claim turns them into tokens (and a refund share)
    const pending = await db
      .selectFrom('window_deposits as d')
      .innerJoin('launches', (j) => j.onRef('launches.factory_app_id', '=', 'd.factory_app_id').onRef('launches.launch_id', '=', 'd.launch_id'))
      .select(['d.factory_app_id', 'd.launch_id', 'launches.asset_id', 'launches.name', 'launches.status', sql<bigint>`sum(d.amount)::bigint`.as('deposited')])
      .where('d.depositor', '=', who)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('window_claims as c').select('c.txid').whereRef('c.factory_app_id', '=', 'd.factory_app_id').whereRef('c.launch_id', '=', 'd.launch_id').where('c.holder', '=', who))),
      )
      .groupBy(['d.factory_app_id', 'd.launch_id', 'launches.asset_id', 'launches.name', 'launches.status'])
      .execute()
    // tokens the wallet locked in QwoopLocker count in "locked" too (lockerLocked: that part alone)
    const lockerApp = app.deps.config.lockerAppId
    const inLocker = lockerApp !== undefined ? await lockedLaunchPositions(db, lockerApp, who) : []
    cache(reply, 2)
    const positions = held.map((h) => ({
      factoryAppId: h.factory_app_id, launchId: h.launch_id, assetId: h.asset_id, name: h.name, ticker: h.unit_name, status: h.status, inApp: h.balance, wallet: h.balance_asa, locked: h.locked, price: h.price,
      // unclaimed tokens move to the wallet with claimTokens once the launch has graduated
      claimable: h.status === 'graduated' ? h.balance + h.locked : 0n,
    }))
    const all = withLocker(positions, inLocker, (l) => ({ factoryAppId: l.factory_app_id, launchId: l.launch_id, assetId: l.asset_id, name: l.name, ticker: l.unit_name, status: l.status, inApp: 0n, wallet: 0n, locked: 0n, price: l.price, claimable: 0n }))
    // what each position cost and made, from the indexed trades and Window claims (social.ts). Tokens in
    // QwoopLocker are not in the holders table, so a position with any there gets no figure instead of a wrong one
    const books = await positionsFor(db, all.map((p) => ({ address: who, factory: p.factoryAppId, launchId: p.launchId })))
    return {
      address: who,
      positions: all.map((p) => {
        const b = books.get(positionKey(who, p.factoryAppId, p.launchId))
        const pnl = b && p.lockerLocked === 0n ? { spent: b.spent, received: b.received, bought: b.bought, value: b.value, profit: b.profit, profitBps: b.profitBps, note: b.note } : null
        return { ...p, pnl }
      }),
      windowDeposits: pending.map((p) => ({ factoryAppId: p.factory_app_id, launchId: p.launch_id, assetId: p.asset_id, name: p.name, status: p.status, deposited: p.deposited, claimable: p.status !== 'window' })),
    }
  })

  // six whole-table sums: built at most once per 30 s for everyone, so a loop on this route stays one query set
  let platform: { at: number; parts: Promise<PlatformParts> } | undefined
  const platformTtl = app.deps.config.readCacheMs ?? 30_000
  const platformParts = async () => {
    const one = async <T>(q: Promise<T | undefined>) => (await q) as T
    return Promise.all([
      one(db.selectFrom('launches').select([sql<number>`count(*)::int`.as('all'), sql<number>`(count(*) filter (where status = 'graduated'))::int`.as('graduated')]).executeTakeFirst()),
      one(db.selectFrom('trades').select([sql<bigint>`coalesce(sum(algo_micro), 0)::bigint`.as('v'), sql<number>`count(*)::int`.as('n')]).executeTakeFirst()),
      one(db.selectFrom('trades').select([sql<bigint>`coalesce(sum(fee_platform), 0)::bigint`.as('platform'), sql<bigint>`coalesce(sum(fee_creator), 0)::bigint`.as('creators')]).executeTakeFirst()),
      one(db.selectFrom('harvests').select([sql<bigint>`coalesce(sum(platform), 0)::bigint`.as('platform'), sql<bigint>`coalesce(sum(creator), 0)::bigint`.as('creators'), sql<bigint>`coalesce(sum(burned), 0)::bigint`.as('burned')]).executeTakeFirst()),
      one(db.selectFrom('pokes').select([sql<number>`count(*)::int`.as('n'), sql<bigint>`coalesce(sum(spent), 0)::bigint`.as('spent'), sql<bigint>`coalesce(sum(burned), 0)::bigint`.as('burned'), sql<bigint>`coalesce(sum(treasury_cut), 0)::bigint`.as('treasury')]).executeTakeFirst()),
      one(db.selectFrom('platform_sweeps').select(sql<bigint>`coalesce(sum(amount), 0)::bigint`.as('v')).executeTakeFirst()),
    ])
  }
  type PlatformParts = Awaited<ReturnType<typeof platformParts>>
  app.get('/platform', async (_req, reply) => {
    if (platform === undefined || Date.now() - platform.at >= platformTtl) {
      const parts = platformParts()
      platform = { at: Date.now(), parts }
      parts.catch(() => {
        if (platform?.parts === parts) platform = undefined
      })
    }
    const [launches, volume, fees, harvest, pokes, sweeps] = await platform.parts
    cache(reply, 30)
    return {
      launches: launches.all,
      graduated: launches.graduated,
      trades: volume.n,
      volume: volume.v,
      feesToCreators: fees.creators + harvest.creators,
      feesToPlatform: fees.platform + harvest.platform,
      sweptToBuyback: sweeps.v,
      buyback: { pokes: pokes.n, spent: pokes.spent, burned: pokes.burned, treasuryCut: pokes.treasury },
      tokensBurnedByHarvests: harvest.burned,
      // factory: the current one (new launches); factories: every one served, oldest first, with the
      // version each runs (null when this process was built without the startup checks)
      apps: {
        factory: currentFactory(factories),
        factories,
        factoryVersions: Object.fromEntries(factories.map((f) => [f.toString(), app.deps.config.factoryVersions?.get(f) ?? null])),
        buyback: app.deps.config.buybackAppId,
        tinyman: app.deps.config.tinymanAppId,
      },
    }
  })
}
