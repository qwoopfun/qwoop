import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  CANDLE_SPANS,
  TABLE_WRITERS,
  createDb,
  createPool,
  currentFactory,
  loadMigrations,
  parseFactoryAppIds,
  migrateDown,
  migrateUp,
  priceDecimal,
  recordTrade,
  recordMarketTrade,
  recordPoolReads,
  assetsToFetch,
  readOutbox,
  outboxHead,
  outboxTimeAt,
  parseCursor,
  cursorText,
  after,
  type MarketTrade,
  type PoolRead,
  type Migration,
  type QwoopDb,
  type TradeRow,
} from '../src/index.js'

/**
 * Runs against a throwaway Postgres 17 (the version Supabase runs), by default the local Docker one:
 *   docker run -d --name qwoop-db-test -e POSTGRES_PASSWORD=qwoop_test -e POSTGRES_DB=qwoop -p 127.0.0.1:54329:5432 postgres:17-alpine
 * The tests drop and recreate schema qwoop, so never point QWOOP_TEST_DATABASE_URL at a real database.
 */
const URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const pool = createPool({ connectionString: URL, max: 3, applicationName: 'qwoop-db-test' })
let migrations: Migration[]
let db: QwoopDb

const A = (c: string) => c.repeat(58) // a well-formed Algorand address (base32 alphabet, 58 chars)
const CREATOR = A('C')
const FACTORY = 1_001n
const FACTORY_V2 = 2_002n
const TRADER = A('T')

async function reset(): Promise<void> {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  await pool.query(`drop role if exists qwoop_indexer; drop role if exists qwoop_api`)
  // Supabase's browser roles, so the revokes in the migration have something to act on
  await pool.query(`do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  end $$`)
}

/** Runs `fn` as `role` (SET ROLE inside a transaction, rolled back). */
async function as<T>(role: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('begin')
    await c.query(`set local role ${role}`)
    return await fn(c)
  } finally {
    await c.query('rollback')
    c.release()
  }
}

async function denied(role: string, query: string): Promise<string> {
  return as(role, async (c) => {
    try {
      await c.query(query)
      return 'allowed'
    } catch (e) {
      return (e as Error).message
    }
  })
}

beforeAll(async () => {
  await reset()
  migrations = await loadMigrations()
  const c = await pool.connect()
  try {
    await migrateUp(c, migrations)
  } finally {
    c.release()
  }
  db = createDb(pool)
})

afterAll(async () => {
  await pool.end()
})

async function seedLaunch(launchId: bigint, assetId: bigint, factory: bigint = FACTORY): Promise<void> {
  await db
    .insertInto('launches')
    .values({
      factory_app_id: factory,
      launch_id: launchId,
      asset_id: assetId,
      creator: CREATOR,
      creator_deposit: 0n,
      launch_round: 100n,
      launch_txid: `LAUNCH${factory}-${launchId}`,
      launched_at: new Date('2026-12-16T12:00:00Z'),
    })
    .execute()
}

describe('migrations', () => {
  it('apply once, revert cleanly and apply again', async () => {
    const c = await pool.connect()
    try {
      expect(await migrateUp(c, migrations)).toEqual([])
      const ids = migrations.map((m) => m.id)
      expect(await migrateDown(c, migrations, ids.length)).toEqual([...ids].reverse())
      expect((await c.query(`select 1 from pg_namespace where nspname = 'qwoop'`)).rowCount).toBe(0)
      expect(await migrateUp(c, migrations)).toEqual(ids)
      // each step back and forth: the latest migration's down undoes exactly its up
      expect(await migrateDown(c, migrations, 1)).toEqual([ids.at(-1)])
      expect(await migrateUp(c, migrations)).toEqual([ids.at(-1)])
    } finally {
      c.release()
    }
  })

  it('refuse 0009 (several factories) while a launch is stored: there is no backfill path', async () => {
    const c = await pool.connect()
    try {
      const ids = migrations.map((m) => m.id)
      const from = ids.indexOf('0009_factories')
      expect(from).toBeGreaterThan(0)
      const after = ids.slice(from)
      expect(await migrateDown(c, migrations, after.length)).toEqual([...after].reverse())
      // the schema before 0009: launch_id alone is the key
      await c.query(`insert into qwoop.launches (launch_id, asset_id, creator, creator_deposit, launch_round, launch_txid, launched_at)
        values (0, 77, '${CREATOR}', 0, 1, 'OLD', now())`)
      await expect(migrateUp(c, migrations)).rejects.toThrow(/0009_factories failed: .*needs an empty qwoop.launches/)
      await c.query(`delete from qwoop.launches`)
      expect(await migrateUp(c, migrations)).toEqual(after)
    } finally {
      c.release()
    }
  })

  it('refuse a migration whose file changed after it ran', async () => {
    const c = await pool.connect()
    try {
      const changed = migrations.map((m) => (m.id === '0001_init' ? { ...m, checksum: 'edited' } : m))
      await expect(migrateUp(c, changed)).rejects.toThrow(/changed after it was applied/)
    } finally {
      c.release()
    }
  })
})

describe('the schema', () => {
  it('matches the Kysely types: same tables, same columns', async () => {
    const r = await pool.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns where table_schema = 'qwoop' order by 1, ordinal_position`,
    )
    const tables = [...new Set(r.rows.map((x) => x.table_name))].sort()
    expect(tables).toEqual(Object.keys(TABLE_WRITERS).sort())
    // spot-check that columns line up with the types on the tables the indexer writes most
    const cols = (t: string) => r.rows.filter((x) => x.table_name === t).map((x) => x.column_name)
    expect(cols('trades')).toEqual([
      'txid', 'event_index', 'launch_id', 'round', 'intra_round_offset', 'trader', 'side', 'algo_micro', 'tokens',
      'fee_creator', 'fee_platform', 'fee_liquidity', 'real_algo_after', 'token_reserve_after', 'price_after', 'phase', 'via', 'block_time', 'factory_app_id', 'signer',
    ])
    expect(cols('candles')).toEqual([
      'launch_id', 'span', 'start_at', 'open', 'high', 'low', 'close', 'volume_micro', 'buys', 'sells',
      'last_round', 'last_offset', 'last_event', 'phase', 'factory_app_id',
    ])
  })

  it('has RLS on every table', async () => {
    const r = await pool.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'qwoop' and c.relkind = 'r'`,
    )
    expect(r.rows.length).toBe(Object.keys(TABLE_WRITERS).length)
    expect(r.rows.filter((x) => !x.relrowsecurity).map((x) => x.relname)).toEqual([])
  })

  it('rejects malformed addresses and negative amounts', async () => {
    await expect(seedBad({ creator: 'not-an-address' })).rejects.toThrow(/address_check|violates check/)
    await expect(seedBad({ creator_deposit: -1n })).rejects.toThrow(/micro_check|violates check/)
  })
})

async function seedBad(over: Record<string, unknown>): Promise<void> {
  await db
    .insertInto('launches')
    .values({
      factory_app_id: FACTORY,
      launch_id: 900n,
      asset_id: 900_000n,
      creator: CREATOR,
      creator_deposit: 0n,
      launch_round: 1n,
      launch_txid: 'X',
      launched_at: new Date(),
      ...over,
    } as never)
    .execute()
}

describe('who can do what', () => {
  beforeAll(async () => {
    await seedLaunch(1n, 1_001n)
  })

  it("gives Supabase's browser roles nothing, not even the schema", async () => {
    for (const role of ['anon', 'authenticated']) {
      expect(await denied(role, `select * from qwoop.launches`)).toMatch(/permission denied for schema qwoop/)
      expect(await denied(role, `select * from qwoop.sessions`)).toMatch(/permission denied for schema qwoop/)
    }
  })

  it('lets the indexer write the chain tables, and never touch people’s data', async () => {
    expect(await denied('qwoop_indexer', `update qwoop.launches set name = 'x' where launch_id = 1`)).toBe('allowed')
    expect(await denied('qwoop_indexer', `insert into qwoop.indexer_state (name, last_round) values ('test', 1)`)).toBe('allowed')
    expect(await denied('qwoop_indexer', `insert into qwoop.accounts (address) values ('${TRADER}')`)).toMatch(/permission denied/)
    expect(await denied('qwoop_indexer', `select * from qwoop.sessions`)).toMatch(/permission denied/)
  })

  it('lets the API read the chain and write people’s data, never the chain', async () => {
    expect(await as('qwoop_api', async (c) => (await c.query(`select launch_id from qwoop.launches where launch_id = 1`)).rowCount)).toBe(1)
    expect(await denied('qwoop_api', `update qwoop.launches set name = 'x' where launch_id = 1`)).toMatch(/permission denied/)
    expect(await denied('qwoop_api', `insert into qwoop.trades (txid) values ('x')`)).toMatch(/permission denied/)
    expect(await denied('qwoop_api', `insert into qwoop.accounts (address) values ('${TRADER}')`)).toBe('allowed')
  })

  it('lets the indexer write and prune the outbox, and the API only read it', async () => {
    expect(await denied('qwoop_indexer', `insert into qwoop.outbox (topic, payload) values ('t', '{}')`)).toBe('allowed')
    expect(await denied('qwoop_indexer', `delete from qwoop.outbox where created_at < now() - interval '1 day'`)).toBe('allowed')
    expect(await denied('qwoop_api', `select id from qwoop.outbox limit 1`)).toBe('allowed')
    expect(await denied('qwoop_api', `insert into qwoop.outbox (topic, payload) values ('t', '{}')`)).toMatch(/permission denied/)
  })

  it('lets the API keep follows, never following yourself, and keeps the indexer out', async () => {
    const setup = `insert into qwoop.accounts (address) values ('${TRADER}');`
    expect(await denied('qwoop_api', `${setup} insert into qwoop.follows (follower, followee) values ('${TRADER}', '${CREATOR}')`)).toBe('allowed')
    expect(await denied('qwoop_api', `${setup} insert into qwoop.follows (follower, followee) values ('${TRADER}', '${TRADER}')`)).toMatch(/check constraint/)
    expect(await denied('qwoop_indexer', `select * from qwoop.follows`)).toMatch(/permission denied/)
    expect(await denied('anon', `select * from qwoop.follows`)).toMatch(/permission denied/)
  })

  it('lets the API keep token links, cleaned as the checks want, and keeps the indexer out', async () => {
    const row = (discord: string) => `insert into qwoop.token_links (asset_id, website, x, telegram, discord, updated_by) values (1001, 'https://qwoop.fun', 'qwoopfun', 'qwoopfun', '${discord}', '${CREATOR}')`
    expect(await denied('qwoop_api', row('https://discord.gg/qwoop'))).toBe('allowed')
    expect(await denied('qwoop_api', row('https://evil.example/discord.gg/qwoop'))).toMatch(/check constraint/)
    expect(await denied('qwoop_api', `insert into qwoop.token_links (asset_id, website) values (1001, 'javascript:alert(1)')`)).toMatch(/check constraint/)
    expect(await denied('qwoop_api', `insert into qwoop.token_links (asset_id, x) values (1001, 'has space')`)).toMatch(/check constraint/)
    expect(await denied('qwoop_indexer', `select * from qwoop.token_links`)).toMatch(/permission denied/)
    expect(await denied('anon', `select * from qwoop.token_links`)).toMatch(/permission denied/)
  })

  it('lets the API keep the Terminal watchlist (any asset, once per wallet), and keeps the indexer out', async () => {
    const setup = `insert into qwoop.accounts (address) values ('${TRADER}');`
    expect(await denied('qwoop_api', `${setup} insert into qwoop.market_watchlist (address, asset_id) values ('${TRADER}', 31566704)`)).toBe('allowed')
    expect(await denied('qwoop_api', `${setup} insert into qwoop.market_watchlist (address, asset_id) values ('${TRADER}', 0)`)).toMatch(/check constraint/)
    expect(await denied('qwoop_api', `${setup} insert into qwoop.market_watchlist (address, asset_id) values ('${TRADER}', 5), ('${TRADER}', 5)`)).toMatch(/duplicate key/)
    // a wallet that never signed in has no account row
    expect(await denied('qwoop_api', `insert into qwoop.market_watchlist (address, asset_id) values ('${CREATOR}', 5)`)).toMatch(/foreign key/)
    expect(await denied('qwoop_indexer', `select * from qwoop.market_watchlist`)).toMatch(/permission denied/)
    expect(await denied('anon', `select * from qwoop.market_watchlist`)).toMatch(/permission denied/)
  })

  it('keeps the sponsor ledger to known keys: ALL, an address, or a hashed IP', async () => {
    const day = `'2026-12-04'`
    expect(await denied('qwoop_api', `insert into qwoop.sponsor_ledger (address, day) values ('IP:${'a'.repeat(64)}', ${day})`)).toBe('allowed')
    expect(await denied('qwoop_api', `insert into qwoop.sponsor_ledger (address, day) values ('10.0.0.1', ${day})`)).toMatch(/check constraint/)
  })
})

describe('trades and candles', () => {
  const LAUNCH = 2n
  beforeAll(async () => {
    await seedLaunch(LAUNCH, 2_002n)
  })

  const trade = (over: Partial<TradeRow>): TradeRow => ({
    txid: 'T1',
    event_index: 0,
    factory_app_id: FACTORY,
    launch_id: LAUNCH,
    round: 1_000n,
    intra_round_offset: 0,
    trader: TRADER,
    side: 'buy',
    algo_micro: 10_000_000n,
    tokens: 600_000_000_000n,
    price_after: '0.000017',
    phase: 'curve',
    block_time: new Date('2026-12-16T12:00:30Z'),
    ...over,
  })

  const candle = async (span: string, start: string) =>
    db.selectFrom('candles').selectAll().where('factory_app_id', '=', FACTORY).where('launch_id', '=', LAUNCH).where('span', '=', span as never).where('start_at', '=', new Date(start)).executeTakeFirstOrThrow()

  it('folds a new trade into all six spans, and a duplicate into none', async () => {
    expect(await recordTrade(db, trade({}), '0.000016')).toBe(true)
    expect(await recordTrade(db, trade({}), '0.000016')).toBe(false) // the same round processed twice
    const rows = await db.selectFrom('candles').select(['span', 'volume_micro', 'buys']).where('launch_id', '=', LAUNCH).execute()
    expect(rows.map((r) => r.span).sort()).toEqual(CANDLE_SPANS.map(([s]) => s).sort())
    for (const r of rows) {
      expect(r.volume_micro).toBe(10_000_000n)
      expect(r.buys).toBe(1)
    }
    const m = await candle('1m', '2026-12-16T12:00:00Z')
    expect([m.open, m.high, m.low, m.close].map(Number)).toEqual([0.000016, 0.000017, 0.000016, 0.000017])
  })

  it('keeps close on the latest trade by chain order, even when trades arrive out of order', async () => {
    // a later trade first, then an earlier one in the same minute
    await recordTrade(db, trade({ txid: 'T3', round: 1_002n, side: 'sell', algo_micro: 1_000_000n, price_after: '0.0000165' }), '0.000017')
    await recordTrade(db, trade({ txid: 'T2', round: 1_001n, algo_micro: 2_000_000n, price_after: '0.000019' }), '0.000017')
    const m = await candle('1m', '2026-12-16T12:00:00Z')
    expect(Number(m.close)).toBe(0.0000165)
    expect(Number(m.high)).toBe(0.000019)
    expect(m.volume_micro).toBe(13_000_000n)
    expect([m.buys, m.sells]).toEqual([2, 1])
    expect(m.last_round).toBe(1_002n)
  })

  it('opens a new candle at the previous close', async () => {
    await recordTrade(db, trade({ txid: 'T4', round: 1_030n, price_after: '0.00002', block_time: new Date('2026-12-16T12:01:10Z') }), '0.0000165')
    const m = await candle('1m', '2026-12-16T12:01:00Z')
    expect(Number(m.open)).toBe(0.0000165)
    expect(Number(m.low)).toBe(0.0000165)
    const h = await candle('1h', '2026-12-16T12:00:00Z')
    expect(h.volume_micro).toBe(23_000_000n)
  })

  it('stores the window settlement as one trade with no trader, and nothing else without one', async () => {
    expect(await recordTrade(db, trade({ txid: 'W', trader: null, phase: 'window' }), '0.000016')).toBe(true)
    await expect(recordTrade(db, trade({ txid: 'X', trader: null, phase: 'curve' }), '0.000016')).rejects.toThrow(/check/)
  })
})

describe('several factories', () => {
  // launch 0 on both: each factory numbers its launches from 0
  beforeAll(async () => {
    await seedLaunch(0n, 10_001n, FACTORY)
    await seedLaunch(0n, 20_001n, FACTORY_V2)
  })

  it('key a launch on (factory, launch id), with the asset unique across all of them', async () => {
    const rows = await db.selectFrom('launches').select(['factory_app_id', 'asset_id']).where('launch_id', '=', 0n).orderBy('factory_app_id').execute()
    expect(rows).toEqual([{ factory_app_id: FACTORY, asset_id: 10_001n }, { factory_app_id: FACTORY_V2, asset_id: 20_001n }])
    await expect(seedLaunch(0n, 30_001n, FACTORY_V2)).rejects.toThrow(/launches_pkey/)
    await expect(seedLaunch(1n, 10_001n, FACTORY_V2)).rejects.toThrow(/launches_asset_id_key/)
    await expect(seedLaunch(5n, 40_001n, 0n)).rejects.toThrow(/check/)
  })

  it('keep the trades, candles and holders of the two launch 0s apart', async () => {
    const t = (factory: bigint, txid: string, algo: bigint): TradeRow => ({
      txid, event_index: 0, factory_app_id: factory, launch_id: 0n, round: 2_000n, intra_round_offset: 0, trader: TRADER, side: 'buy',
      algo_micro: algo, tokens: 1_000n, price_after: '0.00002', phase: 'curve', block_time: new Date('2026-12-20T10:00:10Z'),
    })
    expect(await recordTrade(db, t(FACTORY, 'F1', 3_000_000n), '0.00001')).toBe(true)
    expect(await recordTrade(db, t(FACTORY_V2, 'F2', 5_000_000n), '0.00001')).toBe(true)
    const day = await db.selectFrom('candles').select(['factory_app_id', 'volume_micro']).where('launch_id', '=', 0n).where('span', '=', '1d').orderBy('factory_app_id').execute()
    expect(day).toEqual([{ factory_app_id: FACTORY, volume_micro: 3_000_000n }, { factory_app_id: FACTORY_V2, volume_micro: 5_000_000n }])
    // a trade must point at a launch of its own factory
    await expect(recordTrade(db, { ...t(3_003n, 'F3', 1n) }, '0.00001')).rejects.toThrow(/foreign key/)
    for (const f of [FACTORY, FACTORY_V2]) {
      await db.insertInto('holders').values({ factory_app_id: f, launch_id: 0n, address: TRADER, balance: f, first_round: 1n, last_round: 1n }).execute()
    }
    const h = await db.selectFrom('holders').select(['factory_app_id', 'balance']).where('launch_id', '=', 0n).where('address', '=', TRADER).orderBy('factory_app_id').execute()
    expect(h).toEqual([{ factory_app_id: FACTORY, balance: FACTORY }, { factory_app_id: FACTORY_V2, balance: FACTORY_V2 }])
  })

  it('key keeper jobs on the factory too, the poke (a buyback job) on factory 0 only', async () => {
    const job = (kind: string, factory: bigint, launch: bigint) => db.insertInto('keeper_jobs').values({ kind: kind as never, factory_app_id: factory, launch_id: launch, due_round: 10n }).execute()
    await job('settle', FACTORY, 0n)
    await job('settle', FACTORY_V2, 0n)
    await job('poke', 0n, -1n)
    await expect(job('poke', FACTORY, -1n)).rejects.toThrow(/keeper_jobs_poke_factory/)
    await expect(job('settle', 0n, 0n)).rejects.toThrow(/keeper_jobs_poke_factory/)
    expect((await db.selectFrom('keeper_jobs').select('factory_app_id').where('kind', '=', 'settle').execute()).length).toBe(2)
  })
})

describe('the outbox', () => {
  const mt = (txid: string, algo: bigint, time = new Date()): MarketTrade => ({
    txid, event_index: 0, pool: A('P'), app_id: 1_002_541_853n, amm: 'tinyman', asset_id: 77_001n, round: 9_000n, intra_round_offset: 3,
    trader: TRADER, side: 'buy', algo_micro: algo, tokens: 1_234_567n, price_after: '0.5', reserve_asset: null, reserve_algo: null,
    via: 'qwoop', signer: null, block_time: time,
  })

  it('never skips a row that commits after a later one was read (two writers)', async () => {
    const from = await outboxHead(db)
    const a = await pool.connect()
    const b = await pool.connect()
    try {
      // B takes its transaction id first, then A writes a row, then B writes one and commits:
      // B's row has the higher id but the lower transaction id, the case an id cursor loses
      await b.query('begin')
      await b.query('select pg_current_xact_id()')
      await a.query('begin')
      const ra = await a.query<{ id: string }>(`insert into qwoop.outbox (topic, payload) values ('chain.Test', '{"w":"A"}') returning id`)
      const rb = await b.query<{ id: string }>(`insert into qwoop.outbox (topic, payload) values ('chain.Test', '{"w":"B"}') returning id`)
      expect(BigInt(rb.rows[0]!.id)).toBeGreaterThan(BigInt(ra.rows[0]!.id))
      await b.query('commit')
      const first = await readOutbox(db, from, 10)
      expect(first.map((r) => r.payload.w)).toEqual(['B'])
      // A is still running: an id cursor would now be past A's row for good
      await a.query('commit')
      const next = await readOutbox(db, { xid: first[0]!.xid, id: first[0]!.id }, 10)
      expect(next.map((r) => r.payload.w)).toEqual(['A'])
    } finally {
      await a.query('rollback').catch(() => undefined)
      await b.query('rollback').catch(() => undefined)
      a.release()
      b.release()
    }
  })

  it('publishes a new Terminal swap of 5 ALGO or more, once, and only while it is recent', async () => {
    const from = await outboxHead(db)
    expect(await recordMarketTrade(db, mt('M1', 25_000_000n))).toBe(true)
    expect(await recordMarketTrade(db, mt('M1', 25_000_000n))).toBe(false) // seen before: nothing again
    expect(await recordMarketTrade(db, mt('M2', 4_999_999n))).toBe(true) // dust
    expect(await recordMarketTrade(db, mt('M3', 90_000_000n, new Date(Date.now() - 3_600_000)))).toBe(true) // a catch-up
    const rows = await readOutbox(db, from, 10, { topics: ['market.'] })
    expect(rows.map((r) => r.payload.txid)).toEqual(['M1'])
    expect(rows[0]!.topic).toBe('market.trade')
    expect(rows[0]!.payload).toMatchObject({ assetId: '77001', side: 'buy', algo: '25000000', tokens: '1234567', amm: 'tinyman', via: 'qwoop', trader: TRADER, round: '9000', priceAfter: '0.5' })
    expect(await readOutbox(db, from, 10, { topics: ['chain.'] })).toEqual([])
  })

  it('reads up to a place and from a time; a place knows when its row was written, and that it is gone', async () => {
    const start = await outboxHead(db)
    for (const w of ['x', 'y', 'z']) await db.insertInto('outbox').values({ topic: 'chain.Test', payload: JSON.stringify({ w }) }).execute()
    const all = await readOutbox(db, start, 10)
    expect(all.map((r) => r.payload.w)).toEqual(['x', 'y', 'z'])
    const upTo = await readOutbox(db, start, 10, { upTo: { xid: all[1]!.xid, id: all[1]!.id } })
    expect(upTo.map((r) => r.payload.w)).toEqual(['x', 'y'])
    expect(await readOutbox(db, start, 10, { since: new Date(Date.now() + 60_000) })).toEqual([])
    const at = await outboxTimeAt(db, { xid: all[1]!.xid, id: all[1]!.id })
    expect(at?.getTime()).toBe(all[1]!.created_at.getTime())
    expect(await outboxTimeAt(db, { xid: '0', id: 0n })).toBeNull()
  })

  it('cursors as text', () => {
    expect(cursorText({ xid: '812', id: 44n })).toBe('812-44')
    expect(parseCursor(' 812-44 ')).toEqual({ xid: '812', id: 44n })
    for (const bad of ['', '812', '-44', '812-', 'a-1', '1-2-3', '99999999999999999999-1', '1-9223372036854775808', null, undefined]) expect(parseCursor(bad)).toBeNull()
    expect(after({ xid: '2', id: 1n }, { xid: '1', id: 9n })).toBe(true)
    expect(after({ xid: '1', id: 9n }, { xid: '1', id: 9n })).toBe(false)
  })
})

describe("pools read from their own state", () => {
  const TOKEN = 88_001n
  const P = A('V')
  const PACT = A('W')
  const read = (o: Partial<PoolRead> = {}): PoolRead => ({ pool: P, app_id: 3n, amm: 'tinyman', asset_id: TOKEN, reserve_asset: 1_000n, reserve_algo: 40_000_000n, round: 500n, ...o })
  const swap = (txid: string, round: bigint, o: Partial<MarketTrade> = {}): MarketTrade => ({
    txid, event_index: 0, pool: P, app_id: 3n, asset_id: TOKEN, round, intra_round_offset: 1, trader: TRADER, side: 'buy', algo_micro: 1_000_000n, tokens: 10n,
    price_after: '50000', reserve_asset: 900n, reserve_algo: 45_000_000n, via: 'extern', signer: 'sig', block_time: new Date(Number(round) * 1_000), ...o,
  })
  const row = (pool = P) => db.selectFrom('market_pools').selectAll().where('pool', '=', pool).executeTakeFirstOrThrow()
  const candles = async () => (await db.selectFrom('market_candles').select(['open', 'close', 'buys']).where('asset_id', '=', TOKEN).where('span', '=', '1d').execute())
  const reset = async () => {
    for (const t of ['market_pools', 'market_trades', 'market_candles'] as const) await db.deleteFrom(t).where('asset_id', '=', TOKEN).execute()
  }

  it('lists a funded pool with no trade, and nothing for an emptied one', async () => {
    expect(await recordPoolReads(db, [read(), read({ pool: PACT, app_id: 4n, amm: 'pact', reserve_algo: 999_999n }), read({ pool: A('X'), app_id: 5n, reserve_asset: 0n })], { first: true })).toBe(1)
    expect(await row()).toMatchObject({ trades: 0n, first_trade_at: null, last_trade_at: null, first_round: null, last_round: 0n, price: '40000', reserves_round: 500n, known_before_trade: true })
    expect(await db.selectFrom('market_pools').select('pool').where('asset_id', '=', TOKEN).execute()).toHaveLength(1)
    // its parameters are asked for
    expect(await assetsToFetch(db)).toContain(TOKEN)
    // read again: nothing added, and only a newer reading counts
    expect(await recordPoolReads(db, [read({ reserve_algo: 60_000_000n, round: 499n })], { first: false })).toBe(0)
    expect((await row()).reserve_algo).toBe(40_000_000n)
    expect(await recordPoolReads(db, [read({ reserve_algo: 60_000_000n, round: 600n })], { first: false })).toBe(0)
    expect(await row()).toMatchObject({ reserve_algo: 60_000_000n, price: '60000', known_before_trade: true })
  })

  it('takes the first swap; one the reading already held changes the counts, never the reserves', async () => {
    // applied late (the trades' indexer was behind the reading of round 600)
    expect(await recordMarketTrade(db, swap('S1', 590n))).toBe(true)
    expect(await row()).toMatchObject({ trades: 1n, reserve_algo: 60_000_000n, price: '60000', last_round: 590n, first_round: 590n, last_trade_at: new Date(590_000) })
    // its candle opens at its own price, not at the later one
    expect(await candles()).toEqual([{ open: '50000', close: '50000', buys: 1 }])
    expect(await recordMarketTrade(db, swap('S2', 700n, { price_after: '65000', reserve_algo: 58_500_000n }))).toBe(true)
    expect(await row()).toMatchObject({ trades: 2n, reserve_algo: 58_500_000n, price: '65000', first_round: 590n, last_round: 700n })
    // an older reading that ends after that swap was applied does not undo it
    await recordPoolReads(db, [read({ round: 699n })], { first: false })
    expect((await row()).price).toBe('65000')
    // liquidity taken out without a swap: the next reading has it, the trades stay
    await recordPoolReads(db, [read({ reserve_asset: 0n, reserve_algo: 0n, round: 800n })], { first: false })
    expect(await row()).toMatchObject({ trades: 2n, reserve_algo: 0n, price: null, last_trade_at: new Date(700_000) })
  })

  it('charts one pool: the deepest, Tinyman unless it holds under 50 ALGO or a Pact pool over ten times its ALGO', async () => {
    await reset()
    const pact = (txid: string, round: bigint, algo: bigint) => swap(txid, round, { pool: PACT, app_id: 4n, amm: 'pact', reserve_algo: algo })
    // an almost empty Tinyman pool found by a reading does not take the chart from the Pact pool people trade
    await recordPoolReads(db, [read({ reserve_algo: 3_000_000n })], { first: true })
    await recordMarketTrade(db, pact('C1', 900n, 400_000_000n))
    expect((await candles())[0]!.buys).toBe(1)
    // just under 50 ALGO Qwoop does not trade in it, so it gets no weight
    await recordMarketTrade(db, swap('C2', 901n, { reserve_algo: 49_999_999n }))
    expect((await candles())[0]!.buys).toBe(1)
    // Tinyman grows to over a tenth of it: its swaps chart again, the Pact ones no longer
    await recordMarketTrade(db, swap('C3', 902n, { reserve_algo: 50_000_000n }))
    expect((await candles())[0]!.buys).toBe(2)
    await recordMarketTrade(db, pact('C4', 903n, 400_000_000n))
    expect((await candles())[0]!.buys).toBe(2)
    await reset()
  })
})

describe('the configured factories', () => {
  it('read a list oldest first, or the single id as a list of one', () => {
    expect(parseFactoryAppIds('1001, 2002', undefined)).toEqual([1_001n, 2_002n])
    expect(parseFactoryAppIds(undefined, '1001')).toEqual([1_001n])
    expect(parseFactoryAppIds('', '1001')).toEqual([1_001n])
    expect(parseFactoryAppIds('1001,2002', '2002')).toEqual([1_001n, 2_002n])
    expect(currentFactory([1_001n, 2_002n])).toBe(2_002n)
  })

  it('refuse nothing set, junk, duplicates, and a single id that is not the current factory', () => {
    expect(() => parseFactoryAppIds(undefined, undefined)).toThrow(/not set/)
    expect(() => parseFactoryAppIds('1001,x', undefined)).toThrow(/not an app id/)
    expect(() => parseFactoryAppIds('0', undefined)).toThrow(/not an app id/)
    expect(() => parseFactoryAppIds('1001,1001', undefined)).toThrow(/twice/)
    expect(() => parseFactoryAppIds('1001,2002', '1001')).toThrow(/not the last/)
  })
})

describe('priceDecimal', () => {
  it('divides exactly to 18 digits, rounding half up', () => {
    expect(priceDecimal(16_000_000_000n, 1_000_000_000_000_000n)).toBe('0.000016')
    expect(priceDecimal(1n, 3n)).toBe('0.333333333333333333')
    expect(priceDecimal(2n, 3n)).toBe('0.666666666666666667')
    expect(priceDecimal(10n, 2n)).toBe('5')
    expect(() => priceDecimal(1n, 0n)).toThrow()
  })
})

describe('createPool and a connection the server drops', () => {
  it("hands an idle client's error to onIdleError instead of throwing it", () => {
    const seen: string[] = []
    const p = createPool({ connectionString: URL, onIdleError: (e) => seen.push(e.message) })
    // with no 'error' listener an EventEmitter throws the error: in the api or the indexer, an uncaught exception
    expect(() => p.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow()
    expect(seen).toEqual(['Connection terminated unexpectedly'])
    // the default listener logs it
    const quiet = createPool({ connectionString: URL })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => quiet.emit('error', new Error('idle disconnect'))).not.toThrow()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('idle disconnect'))
    } finally {
      log.mockRestore()
    }
    return Promise.all([p.end(), quiet.end()])
  })

  it('keeps going after the server ends an idle connection (Supavisor idle disconnect, maintenance)', async () => {
    const seen: Error[] = []
    const p = createPool({ connectionString: URL, max: 1, applicationName: 'qwoop-db-test-idle', onIdleError: (e) => seen.push(e) })
    try {
      const pid = (await p.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid
      // the client is idle in the pool now; the server ends it
      await pool.query('select pg_terminate_backend($1)', [pid])
      const end = Date.now() + 5_000
      while (seen.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
      expect(seen).toHaveLength(1)
      // pg dropped that client: the next query opens a new connection
      expect((await p.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid).not.toBe(pid)
    } finally {
      await p.end()
    }
  })
})
