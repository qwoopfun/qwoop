import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type algosdk from 'algosdk'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AssetWatch, type ConfigTxn, HISTORY_REFRESH_MS, configSteps } from '../src/assetwatch.js'

/** Who controls an ASA, over time: against a throwaway Postgres, with the chain's indexer replaced by a list of transactions. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 3, applicationName: 'qwoop-assetwatch-test' })
let db: QwoopDb
const A = (c: string) => c.repeat(58)
const CAT = 700n
const DOG = 701n

let chain: ConfigTxn[] = []
let round = 1_000n
/** The round each answer says its node had reached (default: the tip). */
let served: bigint | null = null
let searches = 0
const T0 = 1_797_000_000
const roles = (m?: string, r?: string, f?: string, c?: string) => ({ total: 1000n, manager: m ?? '', reserve: r ?? '', freeze: f ?? '', clawback: c ?? '' })
const tx = (at: bigint, o: Partial<ConfigTxn>): ConfigTxn => ({ id: `TX${at}${o.intraRoundOffset ?? 0}`, sender: A('M'), confirmedRound: at, roundTime: T0 + Number(at) * 3, intraRoundOffset: 0, ...o })
const create = (at: bigint, id: bigint, p: object) => tx(at, { createdAssetIndex: id, assetConfigTransaction: { assetId: 0n, params: p } })
const config = (at: bigint, id: bigint, p?: object, o: Partial<ConfigTxn> = {}) => tx(at, { assetConfigTransaction: { assetId: id, ...(p ? { params: p } : {}) }, ...o })
const touches = (t: ConfigTxn, id: bigint): boolean => t.assetConfigTransaction?.assetId === id || t.createdAssetIndex === id || (t.innerTxns ?? []).some((i) => touches(i, id))
const query = (pick: (t: ConfigTxn) => boolean) => {
  let from = 0n
  let to = 10n ** 12n
  const q = { txType: () => q, limit: () => q, nextToken: () => q, minRound: (r: bigint) => ((from = r), q), maxRound: (r: bigint) => ((to = r), q), do: async () => { const seen = served ?? round; return { transactions: chain.filter((t) => pick(t) && t.confirmedRound! >= from && t.confirmedRound! <= to && t.confirmedRound! <= seen), currentRound: seen } } }
  return q
}
const indexer = { makeHealthCheck: () => ({ do: async () => ({ round }) }), searchForTransactions: () => (searches++, query(() => true)), lookupAssetTransactions: (id: bigint) => query((t) => touches(t, id)) } as unknown as algosdk.Indexer
const watch = () => new AssetWatch({ db, indexer, tipLagRounds: 0 })
const asset = (id: bigint) => db.selectFrom('market_assets').selectAll().where('asset_id', '=', id).executeTakeFirstOrThrow()
const rows = async (id: bigint) => (await db.selectFrom('market_asset_changes').selectAll().where('asset_id', '=', id).orderBy('round').orderBy('intra').orderBy('step').orderBy('field').execute()).map((c) => [Number(c.round), c.field, c.old?.[0] ?? null, c.new?.[0] ?? null])
const events = async () => (await db.selectFrom('outbox').select('payload').where('topic', '=', 'market.asset_changed').orderBy('id').execute()).map((x) => x.payload as Record<string, unknown>)

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
})
beforeEach(async () => {
  await pool.query('truncate qwoop.market_assets, qwoop.market_asset_changes, qwoop.outbox, qwoop.indexer_state')
  chain = []
  round = 1_000n
  served = null
  // as the Terminal first read them: CAT with every role, DOG with a manager only
  await db.insertInto('market_assets').values([
    { asset_id: CAT, name: 'Cat', unit_name: 'CAT', decimals: 6, total: '1000', creator: A('C'), manager: A('M'), reserve: A('R'), freeze: A('F'), clawback: A('K'), reserve_balance: '400', reserve_balance_at: new Date() },
    { asset_id: DOG, name: 'Dog', unit_name: 'DOG', decimals: 6, total: '1000', creator: A('C'), manager: A('M'), reserve: null, freeze: null, clawback: null },
  ]).execute()
  chain.push(create(10n, CAT, roles(A('M'), A('R'), A('F'), A('K'))), create(11n, DOG, roles(A('M'))))
})
afterAll(async () => {
  await pool.end()
})

describe('AssetWatch', () => {
  it('records each address that moved, keeps market_assets as the chain has it, and tells the stream once', async () => {
    const w = watch()
    expect(await w.pass()).toEqual([]) // only sets where to start
    expect(await w.backfill(10)).toBe(2)
    round = 1_010n
    // the freeze is dropped for good and the reserve moves; an asset nobody lists changes too
    chain.push(config(1_005n, CAT, roles(A('M'), A('S'), '', A('K'))), config(1_006n, 999n, roles(A('Z'))))
    expect((await w.pass()).map((c) => [c.field, c.new])).toEqual([['reserve', A('S')], ['freeze', null]])
    const a = await asset(CAT)
    expect([a.manager, a.reserve, a.freeze, a.clawback]).toEqual([A('M'), A('S'), null, A('K')])
    // the old reserve's balance says nothing about the new one
    expect(a.reserve_balance).toBeNull()
    expect((await asset(DOG)).manager).toBe(A('M'))
    expect(await events()).toMatchObject([{ assetId: '700', field: 'reserve', from: A('R'), to: A('S'), round: '1005', txid: 'TX10050' }, { field: 'freeze', from: A('F'), to: null }])
    // nothing new, nothing said twice
    round = 1_020n
    expect(await w.pass()).toEqual([])
    expect((await events()).length).toBe(2)
  })

  it('an address that is none can never come back, whatever a transaction asks', async () => {
    const w = watch()
    await w.pass()
    await w.backfill(10)
    round = 1_010n
    chain.push(config(1_002n, DOG, roles(A('M'), '', A('F'), A('K'))))
    expect(await w.pass()).toEqual([])
    const d = await asset(DOG)
    expect([d.freeze, d.clawback]).toEqual([null, null])
  })

  it('a destroyed asset is marked deleted; a configuration made by a contract counts with its outer transaction', async () => {
    const w = watch()
    await w.pass()
    await w.backfill(10)
    round = 1_010n
    chain.push(tx(1_003n, { sender: A('U'), innerTxns: [{ sender: A('P') }, { sender: A('P'), assetConfigTransaction: { assetId: DOG } }] }))
    expect(await w.pass()).toMatchObject([{ field: 'destroyed', txid: 'TX10030', sender: A('P'), step: 2 }])
    expect((await asset(DOG)).deleted).toBe(true)
  })

  it("reads an asset's whole history and puts right what the first read left behind", async () => {
    // two changes before the watch began: the manager moved, then every role was dropped
    chain.push(config(500n, CAT, roles(A('N'), A('R'), A('F'), A('K'))), config(600n, CAT, { ...roles(A('N')), manager: A('N') }))
    const w = watch()
    expect(await w.backfill()).toBe(0) // the watch has no place yet to hand over to
    await w.pass()
    await w.backfill(10)
    expect(await rows(CAT)).toEqual([[500, 'manager', 'M', 'N'], [600, 'clawback', 'K', null], [600, 'freeze', 'F', null], [600, 'reserve', 'R', null]])
    const a = await asset(CAT)
    expect([a.manager, a.reserve, a.freeze, a.clawback]).toEqual([A('N'), null, null, null])
    // old news is not sent to the stream, and the history is not read again for a month
    expect(await events()).toEqual([])
    expect(await w.backfill(10)).toBe(0)
    expect(await w.backfill(10, new Date(Date.now() + HISTORY_REFRESH_MS + 1_000))).toBe(2)
    expect((await rows(CAT)).length).toBe(4)
  })

  it('hands over at the round the watch reached: a change on either side is recorded once, from the right address', async () => {
    const w = watch()
    await w.pass() // at 1000
    round = 1_010n
    // moved away and back while the history was not read yet
    chain.push(config(1_004n, CAT, roles(A('N'), A('R'), A('F'), A('K'))), config(1_008n, CAT, roles(A('M'), A('R'), A('F'), A('K'))))
    await w.backfill(10) // knows both, takes neither: they are after 1000
    expect(await rows(CAT)).toEqual([])
    await w.pass()
    expect(await rows(CAT)).toEqual([[1004, 'manager', 'M', 'N'], [1008, 'manager', 'N', 'M']])
    expect((await asset(CAT)).manager).toBe(A('M'))
    expect((await events()).length).toBe(2)
  })

  it('never passes a round the node behind the answer had not read', async () => {
    const w = watch()
    await w.pass()
    await w.backfill(10)
    round = 1_010n
    chain.push(config(1_009n, CAT, roles('', A('R'), A('F'), A('K'))))
    served = 1_006n
    expect(await w.pass()).toEqual([])
    served = null
    expect((await w.pass()).map((c) => c.field)).toEqual(['manager'])
    // a lagging node gives no history either
    await db.updateTable('market_assets').set({ history_at: null }).execute()
    served = 900n
    expect(await w.backfill(10)).toBe(0)
  })

  it('reads the configuration steps of real shapes: empty parameters destroy, the zero address is none', () => {
    const zero = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
    expect(configSteps(config(5n, CAT, { manager: '', reserve: '', freeze: '', clawback: '', total: 0n }))[0]!.kind).toBe('destroy')
    expect(configSteps(config(5n, CAT, { manager: zero, total: 1000n }))[0]).toMatchObject({ kind: 'config', roles: { manager: null } })
    expect(configSteps({ sender: A('M') })).toEqual([])
    expect(searches).toBeGreaterThan(0)
  })
})
