import { randomUUID } from 'node:crypto'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { cidOfUrl } from '@qwoop/market'
import algosdk from 'algosdk'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ImageService } from '../src/images.js'
import { chainFor } from '../src/referrals.js'
import { loadCalls, shownCallAuthor } from '../src/routes/calls.js'
import { creatorTrades, marketHoldersRow, marketRows, marketTokenRow } from '../src/routes/market.js'
import { INTERVALS, SORTS, getLaunch, listLaunches, toSummary } from '../src/views.js'
import { type ListOpts, oldChainFor, oldCreatorTrades, oldListLaunches, oldServed, oldSummarySql } from './old-queries.js'

/**
 * Package 4 of the 16 Dec backend review: queries rewritten for speed must give exactly what the old
 * ones gave. Each old query is kept here, only here, and both run on the same varied data (launches
 * past every limit, trades across the 5 minute / hour / 6 hour / day edges, hidden launches, tokens
 * and posts, graduated and not, ties in every sort). Reads that depend on now() run in one
 * transaction, so the old and the new query see the same now().
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-perf-equivalence-test' })
let db: QwoopDb

// a small deterministic generator: the data is varied, and the same on every run
let seed = 42
const rnd = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!
const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1))
const wallet = () => algosdk.generateAccount().addr.toString()

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.now()
/** A time `ago` ms back, moved off the interval edges (5 min, 1 h, 6 h, 24 h) by at least 3 minutes. */
function at(ago: number): Date {
  for (const edge of [5 * MIN, HOUR, 6 * HOUR, 24 * HOUR]) if (Math.abs(ago - edge) < 3 * MIN) ago = edge + (ago < edge ? -3 * MIN : 3 * MIN)
  return new Date(NOW - ago)
}

const F1 = 5n
const F2 = 7n
const CREATORS = Array.from({ length: 8 }, wallet)
const TRADERS = Array.from({ length: 30 }, wallet)
const MODERATOR = wallet()
const launches: { factory: bigint; launchId: bigint; asset: bigint; creator: string; status: string }[] = []
const ASSETS: bigint[] = []

// ------------------------------------------------------------------ seed

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)

  // 40 launches on two factories; launch rounds repeat across factories (ties in new/window/graduated)
  let round = 1_000n
  for (let i = 0; i < 40; i++) {
    const factory = i < 10 ? F1 : F2
    const launchId = BigInt(i < 10 ? i : i - 10)
    const status = pick(['window', 'curve', 'curve', 'completed', 'graduated'])
    const asset = 10_000n + BigInt(i)
    const creator = pick(CREATORS)
    const launchRound = i % 7 === 0 && i > 0 ? round : (round += 10n)
    const url = i % 3 === 0 ? `ipfs://Qm${'a'.repeat(43)}${String.fromCharCode(65 + (i % 26))}` : ''
    launches.push({ factory, launchId, asset, creator, status })
    await db
      .insertInto('launches')
      .values({
        factory_app_id: factory,
        launch_id: launchId,
        asset_id: asset,
        creator,
        name: i % 4 === 0 ? `Shared ${i}` : `Token ${i}`,
        unit_name: i % 4 === 0 ? 'TOK' : `T${i}`,
        url,
        image_cid: cidOfUrl(url),
        creator_deposit: BigInt(int(0, 3) * 1_000_000),
        launch_round: launchRound,
        launch_txid: `LAUNCH${i}`,
        launched_at: at(int(1, 240) * HOUR),
        status: status as 'window',
        completed_round: status === 'completed' || status === 'graduated' ? launchRound + 500n : null,
        graduated_round: status === 'graduated' ? (i % 2 === 0 ? launchRound + 600n : launchRound + 700n) : null,
        pool_address: status === 'graduated' ? wallet() : null,
      })
      .execute()
    const realAlgo = BigInt(int(0, 5) * 1_000_000_000) // ties in the graduating sort
    await db
      .insertInto('curves')
      .values({
        factory_app_id: factory,
        launch_id: launchId,
        real_algo: realAlgo,
        token_reserve: 900_000_000_000_000n,
        price: pick(['0.000002', '0.000003', '0.0000045', '0.00001']), // ties in the mcap sort
        last_trade_at: rnd() < 0.2 ? null : at(int(0, 48) * HOUR),
        last_round: launchRound,
        volume_micro: BigInt(int(0, 1_000) * 1_000_000),
        trades: int(0, 300),
      })
      .execute()
  }

  // trades: rounds rise with time; some launches trade in every interval, some not at all
  let tr = 50_000n
  const tradeRows: Record<string, unknown>[] = []
  for (const l of launches) {
    const n = pick([0, 0, 3, 20, 80, 150])
    // the creator's first buy at launch (the launch txid), on a third of them
    if (rnd() < 0.33)
      tradeRows.push({ txid: `LAUNCH${l.asset - 10_000n}`, event_index: 1, factory_app_id: l.factory, launch_id: l.launchId, round: (tr += 2n), intra_round_offset: 0, trader: l.creator, side: 'buy', algo_micro: 1_000_000n, tokens: 5_000_000n, price_after: '0.0000021', phase: 'curve', block_time: at(30 * HOUR) })
    const times = Array.from({ length: n }, () => int(0, 30 * 60) * MIN + int(0, 59_000)).sort((a, b) => b - a)
    for (const [k, ago] of times.entries()) {
      // several trades in one round (offsets and events order them)
      if (k % 5 !== 0) tr += 2n
      tradeRows.push({
        txid: `T${l.asset}-${k}`,
        event_index: k % 3,
        factory_app_id: l.factory,
        launch_id: l.launchId,
        round: tr,
        intra_round_offset: k % 4,
        trader: rnd() < 0.15 ? l.creator : pick(TRADERS),
        side: rnd() < 0.6 ? 'buy' : 'sell',
        algo_micro: BigInt(int(1, 500) * 100_000),
        tokens: BigInt(int(1, 900) * 1_000_000),
        // prices with different scales: price_after::text must come back exactly
        price_after: pick(['0.000002', '0.0000020', '0.00000312345', '0.0000045', '0.00001', '0.000123456789']),
        phase: 'curve',
        block_time: at(ago),
      })
    }
  }
  for (let i = 0; i < tradeRows.length; i += 500) await db.insertInto('trades').values(tradeRows.slice(i, i + 500) as never).execute()

  // candles: 5 minute (volumes), 1 hour (price 24 h ago, spark), 1 minute and 15 minute (sparks), 1 day (ATH)
  const candleRows: Record<string, unknown>[] = []
  const spans: [string, number, number][] = [
    ['1m', MIN, 20],
    ['5m', 5 * MIN, 320],
    ['15m', 15 * MIN, 30],
    ['1h', HOUR, 30],
    ['1d', 24 * HOUR, 5],
  ]
  for (const l of launches) {
    if (rnd() < 0.2) continue
    for (const [span, step, count] of spans) {
      const top = Math.floor(NOW / step) * step
      for (let k = 0; k < count; k++) {
        if (rnd() < 0.3) continue
        const close = (int(10, 99) / 10_000_000).toFixed(7)
        candleRows.push({ factory_app_id: l.factory, launch_id: l.launchId, span, start_at: new Date(top - k * step), open: close, high: (Number(close) * 2).toFixed(7), low: close, close, volume_micro: BigInt(int(0, 100) * 100_000), last_round: 1n, last_offset: 0, last_event: 0, phase: 'curve' })
      }
    }
  }
  for (let i = 0; i < candleRows.length; i += 1_000) await db.insertInto('candles').values(candleRows.slice(i, i + 1_000) as never).execute()

  // holders
  for (const l of launches)
    for (let k = 0; k < int(0, 6); k++)
      await db
        .insertInto('holders')
        .values({ factory_app_id: l.factory, launch_id: l.launchId, address: k === 0 ? l.creator : pick(TRADERS), balance: BigInt(int(0, 5) * 1_000_000), locked: 0n, first_round: 1n, last_round: 1n, kind: pick(['wallet', 'wallet', 'pool']) as 'wallet' })
        .onConflict((oc) => oc.doNothing())
        .execute()

  // a few links (the socials filter)
  for (const l of launches.slice(0, 12)) await db.insertInto('token_links').values({ asset_id: l.asset, website: rnd() < 0.5 ? 'https://x.example' : null, x: null, telegram: null, discord: null, updated_by: l.creator, updated_at: new Date() }).execute()

  // ---- the Terminal: 30 outside tokens, and the graduated launches' pools
  const marketCreators = Array.from({ length: 10 }, wallet)
  let mr = 1_000_001n // odd rounds: never the same round as a launch trade (even), so the feed has no cross-source ties
  for (let i = 0; i < 30; i++) {
    const asset = 500_000n + BigInt(i)
    ASSETS.push(asset)
    const creator = i % 9 === 8 ? null : pick(marketCreators)
    await db
      .insertInto('market_assets')
      .values({
        asset_id: asset,
        name: `Outside ${i}`,
        unit_name: `O${i}`,
        decimals: pick([0, 2, 6, 8]),
        total: String(int(1, 9) * 1_000_000_000),
        creator,
        manager: rnd() < 0.5 ? wallet() : null,
        reserve: i % 4 === 0 ? (creator ?? wallet()) : null,
        reserve_balance: i % 8 === 0 ? null : String(int(0, 9) * 1_000_000),
        freeze: null,
        clawback: rnd() < 0.2 ? wallet() : null,
        url: '',
        deleted: i === 29,
      })
      .execute()
  }
  const poolOf = new Map<bigint, string[]>()
  const pools: { pool: string; asset: bigint }[] = []
  for (const asset of [...ASSETS, ...launches.filter((l) => l.status === 'graduated').map((l) => l.asset)]) {
    // some tokens have a Tinyman and a Pact pool, some only Pact, some a pool too small for the feed
    const kinds = pick([['tinyman'], ['tinyman', 'pact'], ['pact'], ['pact', 'pact']]) as ('tinyman' | 'pact')[]
    for (const amm of kinds) {
      const pool = wallet()
      pools.push({ pool, asset })
      poolOf.set(asset, [...(poolOf.get(asset) ?? []), pool])
      await db
        .insertInto('market_pools')
        .values({ pool, asset_id: asset, app_id: amm === 'tinyman' ? 1002n : BigInt(int(2000, 2999)), amm, reserve_asset: String(int(1, 9) * 1_000_000), reserve_algo: rnd() < 0.1 ? null : BigInt(pick([5, 50, 100, 200, 100_000]) * 1_000_000), price: rnd() < 0.1 ? null : (int(1, 999) / 1_000_000).toString(), first_round: 1n, first_trade_at: at(int(1, 900) * HOUR), last_round: 1n, last_offset: 0, last_event: 0, last_trade_at: at(int(0, 20) * HOUR) })
        .execute()
      if (rnd() < 0.3) await db.insertInto('market_pool_watch').values({ pool, asset_id: asset, app_id: 1002n, checked_at: new Date(), reserve_algo: '1', reserve_asset: '1', issued: '1', share_value: '1', peak_value: '1', alert_at: rnd() < 0.5 ? new Date() : null, alert_drop_bps: 1200 }).execute()
    }
    if (rnd() < 0.5) await db.insertInto('market_logos').values({ asset_id: asset, source: 'tinyman', location: rnd() < 0.8 ? `ipfs://Qm${'b'.repeat(44)}` : null, verified: rnd() < 0.5, checked_at: new Date() }).execute()
  }
  const mTrades: Record<string, unknown>[] = []
  const mCandles: Record<string, unknown>[] = []
  for (const asset of [...ASSETS, ...launches.filter((l) => l.status === 'graduated').map((l) => l.asset)]) {
    const creator = (await db.selectFrom('market_assets').select('creator').where('asset_id', '=', asset).executeTakeFirst())?.creator ?? null
    const ps = poolOf.get(asset) ?? []
    const times = Array.from({ length: pick([0, 5, 40, 120]) }, () => int(0, 30 * 24 * 60) * MIN).sort((a, b) => b - a)
    for (const [k, ago] of times.entries()) {
      mr += 2n
      mTrades.push({ txid: `M${asset}-${k}`, event_index: 0, pool: pick(ps), asset_id: asset, round: mr, intra_round_offset: k % 3, trader: creator !== null && rnd() < 0.25 ? creator : pick(TRADERS), side: rnd() < 0.5 ? 'buy' : 'sell', algo_micro: BigInt(int(1, 900) * 10_000), tokens: String(int(1, 999) * 1_000), price_after: (int(1, 999) / 1_000_000).toString(), block_time: at(ago) })
    }
    const top = Math.floor(NOW / HOUR) * HOUR
    for (let k = 0; k < 30; k++) if (rnd() < 0.6) mCandles.push({ asset_id: asset, span: '1h', start_at: new Date(top - k * HOUR), open: (int(1, 99) / 100_000).toString(), high: '1', low: '0.000001', close: '0.00002', volume_micro: String(int(0, 9_000) * 1_000), buys: int(0, 9), sells: int(0, 9), last_round: 1n, last_offset: 0, last_event: 0 })
  }
  for (let i = 0; i < mTrades.length; i += 500) await db.insertInto('market_trades').values(mTrades.slice(i, i + 500) as never).execute()
  for (let i = 0; i < mCandles.length; i += 500) await db.insertInto('market_candles').values(mCandles.slice(i, i + 500) as never).execute()

  // moderation: launches and tokens hidden, one hidden then shown again, one shown then hidden again
  const mod = (target: 'launch' | 'post' | 'account', id: string, action: 'hide' | 'unhide', minutesAgo: number) =>
    db.insertInto('moderation').values({ target, target_id: id, action, label: null, reason: 'test', moderator: MODERATOR, created_at: new Date(NOW - minutesAgo * MIN) }).execute()
  await mod('launch', launches[3]!.asset.toString(), 'hide', 30)
  await mod('launch', launches[11]!.asset.toString(), 'hide', 60)
  await mod('launch', launches[11]!.asset.toString(), 'unhide', 20)
  await mod('launch', launches[17]!.asset.toString(), 'unhide', 60)
  await mod('launch', launches[17]!.asset.toString(), 'hide', 10)
  for (const a of [ASSETS[2]!, ASSETS[5]!, ASSETS[7]!]) await mod('launch', a.toString(), 'hide', 15)
  await mod('launch', ASSETS[5]!.toString(), 'unhide', 5)
}, 300_000)

afterAll(async () => {
  await pool.end()
})

/** Old and new in one transaction: one now() for both. */
const both = <T>(fn: (trx: QwoopDb) => Promise<T>) => db.transaction().execute((trx) => fn(trx as unknown as QwoopDb))

// ------------------------------------------------------------------ 1. the launch feed

describe('the launch feed (views.ts)', () => {
  it('the data crosses every edge it should', async () => {
    const r = await sql<{ n5: number; n1: number; n6: number; n24: number; old: number }>`
      select count(*) filter (where block_time >= now() - interval '5 minutes')::int as n5, count(*) filter (where block_time >= now() - interval '1 hour')::int as n1,
        count(*) filter (where block_time >= now() - interval '6 hours')::int as n6, count(*) filter (where block_time >= now() - interval '24 hours')::int as n24,
        count(*) filter (where block_time < now() - interval '24 hours')::int as old from qwoop.trades`.execute(db)
    const x = r.rows[0]!
    expect(x.n5).toBeGreaterThan(0)
    expect(x.n1).toBeGreaterThan(x.n5)
    expect(x.n6).toBeGreaterThan(x.n1)
    expect(x.n24).toBeGreaterThan(x.n6)
    expect(x.old).toBeGreaterThan(0)
  })

  it('listLaunches gives what the old query gave: every sort, spark, page, search and filter', async () => {
    let compared = 0
    for (const sort of SORTS)
      for (const spark of INTERVALS)
        for (const [limit, offset] of [
          [5, 0],
          [13, 7],
          [100, 0],
          [10, 35],
        ] as const) {
          const o: ListOpts = { sort, limit, offset, spark }
          const [a, b] = await both(async (trx) => [await oldListLaunches(trx, o), await listLaunches(trx, o)])
          expect(b).toEqual(a)
          compared += a.length
        }
    for (const sort of SORTS)
      for (const extra of [{ q: 'TOK' }, { q: 'oken 1' }, { q: '10005' }, { creator: CREATORS[0]! }, { socials: true }, { only: launches.slice(0, 9).map((l) => ({ factory: l.factory, launchId: l.launchId })) }]) {
        const o: ListOpts = { sort, limit: 20, offset: 0, ...extra }
        const [a, b] = await both(async (trx) => [await oldListLaunches(trx, o), await listLaunches(trx, o)])
        expect(b).toEqual(a)
        compared += a.length
      }
    expect(compared).toBeGreaterThan(1_000)
  })

  it('the trending sort and its changes have something to order', async () => {
    const t = await listLaunches(db, { sort: 'trending', limit: 100, offset: 0 })
    expect(t.length).toBe(40)
    expect(t.filter((l) => l.volume1h > 0n).length).toBeGreaterThan(3)
    expect(t.filter((l) => l.stats['5m'].changeBps !== 0 && l.stats['6h'].changeBps !== 0).length).toBeGreaterThan(3)
  })

  it('getLaunch gives what the old summary gave, for every launch', async () => {
    for (const l of launches) {
      const k = { factory: l.factory, launchId: l.launchId }
      const [a, b] = await both(async (trx) => {
        const old = await sql<Parameters<typeof toSummary>[0]>`${oldSummarySql()} where l.factory_app_id = ${k.factory} and l.launch_id = ${k.launchId}`.execute(trx)
        return [old.rows[0] ? toSummary(old.rows[0]) : undefined, await getLaunch(trx, k)]
      })
      expect(b).toEqual(a)
    }
  })
})

// ------------------------------------------------------------------ 2. the Terminal

/** routes/market.ts traders24h before and after (unchanged): wallets per token over the last day. */
async function traders(trx: QwoopDb) {
  const r = await sql<{ asset_id: string; n: number }>`
    select asset_id::text as asset_id, count(distinct trader)::int as n
    from qwoop.market_trades where block_time >= now() - interval '24 hours' group by asset_id`.execute(trx)
  return { ids: r.rows.map((x) => x.asset_id), ns: r.rows.map((x) => x.n), of: new Map(r.rows.map((x) => [x.asset_id, x.n])) }
}

describe('the Terminal (routes/market.ts)', () => {
  const every = () => [...ASSETS, ...launches.map((l) => l.asset), 1n, 999_999n]

  it('one token: the same row the list query gave for it', async () => {
    let found = 0
    for (const id of every()) {
      const [a, b] = await both(async (trx) => {
        const tr = await traders(trx)
        const [old] = await marketRows(trx, tr, sql`p.asset_id = ${id}`, sql`coalesce(p.reserve_algo, 0) desc`, 1, 0)
        return [old, await marketTokenRow(trx, tr.of.get(id.toString()) ?? null, id)]
      })
      expect(b).toEqual(a)
      if (a !== undefined) found++
    }
    expect(found).toBeGreaterThan(30)
  })

  it('holders: the same pool, supply, reserve, creator, decimals and launch as the list row', async () => {
    for (const id of every()) {
      const [a, b] = await both(async (trx) => {
        const [old] = await marketRows(trx, await traders(trx), sql`p.asset_id = ${id}`, sql`coalesce(p.reserve_algo, 0) desc`, 1, 0)
        return [old, await marketHoldersRow(trx, id)]
      })
      expect(b === undefined).toBe(a === undefined)
      if (a !== undefined) {
        const { factory_app_id, launch_creator, ...rest } = b!
        expect(rest).toEqual({ pool: a.pool, reserve_algo: a.reserve_algo, total: a.total, reserve: a.reserve, creator: a.creator, decimals: a.decimals, launch_id: a.launch_id })
        // the launch's factory and creator, for a Qwoop launch only (the holders route gives its unclaimed tokens back to their owners)
        expect(factory_app_id === null).toBe(a.launch_id === null)
        expect(launch_creator === null).toBe(a.launch_id === null)
      }
    }
  })

  it('creator-trades: the same rows, the running holding included, for every limit and start', async () => {
    const rounds = (await sql<{ r: bigint }>`select round as r from qwoop.trades union all select round from qwoop.market_trades order by 1`.execute(db)).rows.map((x) => x.r)
    const starts = [undefined, rounds[0]! - 1n, rounds[Math.floor(rounds.length / 2)]!, rounds.at(-50)!, rounds.at(-1)!]
    let seen = 0
    for (const limit of [1, 5, 17, 50, 100])
      for (const sinceRound of starts) {
        const q = { limit, ...(sinceRound !== undefined ? { sinceRound } : {}) }
        const a = await oldCreatorTrades(db, q)
        const b = await creatorTrades(db, q)
        expect(b).toEqual(a)
        seen += a.length
      }
    expect(seen).toBeGreaterThan(200)
    // both sources and both hidden kinds are in play
    const all = await creatorTrades(db, { limit: 100 })
    expect(new Set(all.map((t) => t.source))).toEqual(new Set(['qwoop', 'terminal']))
    expect(all.some((t) => t.asset_id === launches[17]!.asset || t.asset_id === ASSETS[2])).toBe(false)
  })
})

// ------------------------------------------------------------------ 3. likes and images

describe('the like check (routes/calls.ts)', () => {
  it('finds the author of exactly the calls the feed shows', async () => {
    const authors = Array.from({ length: 6 }, wallet)
    for (const [i, a] of authors.entries()) await db.insertInto('accounts').values({ address: a, banned_at: i === 5 ? new Date() : null }).execute()
    const ids: string[] = []
    for (let i = 0; i < 30; i++) {
      const id = randomUUID()
      const l = pick(launches)
      await db.insertInto('posts').values({ id, factory_app_id: l.factory, launch_id: l.launchId, author: pick(authors), parent_id: i % 6 === 5 ? ids[0]! : null, body: `call ${i}`, created_at: new Date(NOW - i * MIN) }).execute()
      ids.push(id)
    }
    // posts and a writer hidden, one hidden then shown again; a banned writer; replies; an unknown id
    const mod = (target: 'post' | 'account', id: string, action: 'hide' | 'unhide', m: number) =>
      db.insertInto('moderation').values({ target, target_id: id, action, label: null, reason: 't', moderator: MODERATOR, created_at: new Date(NOW - m * MIN) }).execute()
    await mod('post', ids[1]!, 'hide', 9)
    await mod('post', ids[2]!, 'hide', 9)
    await mod('post', ids[2]!, 'unhide', 3)
    await mod('account', authors[3]!, 'hide', 9)
    const me = wallet()
    let shown = 0
    for (const id of [...ids, randomUUID()]) {
      const { calls } = await loadCalls(db, { tab: 'all', me, ids: [id], limit: 1 })
      const author = await shownCallAuthor(db, id)
      expect(author).toBe(calls[0]?.author ?? null)
      if (author !== null) shown++
    }
    expect(shown).toBeGreaterThan(10)
    expect(shown).toBeLessThan(31)
  })
})

describe('served images (images.ts)', () => {
  it('serves what the URL patterns served, and the CID the indexer read from a URL with a trailing slash', async () => {
    const b58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    const cid = () => `Qm${Array.from({ length: 44 }, () => pick([...b58])).join('')}`
    const forms = (c: string) => [`ipfs://${c}`, `ipfs://${c}/`, `ipfs://ipfs/${c}`, `ipfs://ipfs/${c}/`, `https://gw.example/ipfs/${c}`, `https://gw.example/ipfs/${c}/`, `https://gw.example/sub/ipfs/${c}`, `https://gw.example/ipfs/ipfs/${c}`]
    const cids: string[] = []
    let n = 1_000n
    // one launch per form, each with its own CID
    for (const [k, f] of forms('X').entries())
      for (const legacy of [false, true]) {
        const c = cid()
        cids.push(c)
        n++
        const url = f.replace('X', c)
        await db.insertInto('launches').values({ factory_app_id: 99n, launch_id: n, asset_id: 900_000n + n, creator: wallet(), url, image_cid: legacy ? null : cidOfUrl(url), creator_deposit: 0n, launch_round: 1n, launch_txid: `I${n}-${k}`, launched_at: new Date() }).execute()
      }
    // a hidden launch's image is not served
    const hiddenCid = cids.at(-2)!
    const hiddenAsset = (await db.selectFrom('launches').select('asset_id').where('url', 'like', `%${hiddenCid}%`).executeTakeFirstOrThrow()).asset_id
    await db.insertInto('moderation').values({ target: 'launch', target_id: hiddenAsset.toString(), action: 'hide', label: null, reason: 't', moderator: MODERATOR, created_at: new Date() }).execute()

    const images = new ImageService(db)
    const gained: string[] = []
    for (const c of [...cids, cid()]) {
      const url = (await db.selectFrom('launches').select(['url', 'image_cid']).where('url', 'like', `%${c}%`).executeTakeFirst()) ?? null
      const [a, b] = [await oldServed(db, c), await images.served(c)]
      if (a) expect(b).toBe(true)
      else if (b) gained.push(url!.url)
      // a legacy row (no image_cid) is served exactly as before
      if (url !== null && url.image_cid === null) expect(b).toBe(a)
    }
    // the only new matches: the trailing-slash forms cidOfUrl reads (the site asks /v1/img/<that cid>)
    expect(gained.sort()).toEqual(gained.filter((u) => /^ipfs:\/\/ipfs\/Qm\w+\/$|^https:\/\/gw\.example\/ipfs\/Qm\w+\/$/.test(u)).sort())
    expect(gained.length).toBe(2)
    expect(await images.served(hiddenCid)).toBe(false)
  })
})

// ------------------------------------------------------------------ 5. referral chains

describe('referral chains (referrals.ts chainFor)', () => {
  it('gives the old chain for every trader and code: short, long (past 68), loops and self links', async () => {
    const W = Array.from({ length: 140 }, wallet)
    const bind = (trader: string, referrer: string) => db.insertInto('referrals').values({ trader, referrer }).onConflict((c) => c.doNothing()).execute()
    // a line of 80: W0 <- W1 <- ... (W[i+1] brought in by... W[i] was brought by W[i+1])
    for (let i = 0; i < 79; i++) await bind(W[i]!, W[i + 1]!)
    // loops of 2, 3 and 5
    await bind(W[80]!, W[81]!)
    await bind(W[81]!, W[80]!)
    await bind(W[82]!, W[83]!)
    await bind(W[83]!, W[84]!)
    await bind(W[84]!, W[82]!)
    for (let i = 85; i < 90; i++) await bind(W[i]!, W[i === 89 ? 85 : i + 1]!)
    // a tail into a loop, and random edges
    await bind(W[90]!, W[91]!)
    await bind(W[91]!, W[80]!)
    for (let i = 92; i < 130; i++) await bind(W[i]!, pick(W))
    // codes for some addresses
    const codes: string[] = []
    for (const [i, a] of W.entries())
      if (i % 3 === 0) {
        const code = Array.from({ length: 8 }, () => pick([...'abcdefghijklmnopqrstuvwxyz234567'])).join('')
        await db.insertInto('referral_codes').values({ code, address: a }).onConflict((c) => c.doNothing()).execute()
        codes.push(code)
      }
    let pendings = 0
    let cleared = 0
    for (const t of [...W, wallet()])
      for (const code of [undefined, 'NOTACODE', 'zzzzzzzz', ...codes.slice(0, 12), pick(codes), pick(codes)]) {
        const a = await oldChainFor(db, t, code)
        const b = await chainFor(db, t, code)
        expect(b).toEqual(a)
        if (a.pending !== null) pendings++
        if (a.pending === null && a.levels.length > 0 && code !== undefined) cleared++
      }
    expect(pendings).toBeGreaterThan(10)
    expect(cleared).toBeGreaterThan(10)
    // the trader's own code, and a link that closes a loop deep in the line (W5's chain reaches W79)
    const own = (await db.selectFrom('referral_codes').select('code').where('address', '=', W[129]!).executeTakeFirst())?.code
    if (own !== undefined) expect(await chainFor(db, W[129]!, own)).toEqual(await oldChainFor(db, W[129]!, own))
  })
})
