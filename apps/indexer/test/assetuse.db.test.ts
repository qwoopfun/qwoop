import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type algosdk from 'algosdk'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AssetUses, USE_LOG, USE_REFRESH_MS, type UseTxn, usesIn } from '../src/assetuse.js'

/** What was done with an asset's freeze and clawback: against a throwaway Postgres, with the chain's indexer replaced by a list of transactions. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 3, applicationName: 'qwoop-assetuse-test' })
let db: QwoopDb
const A = (c: string) => c.repeat(58)
const CAT = 700n

let chain: UseTxn[] = []
/** The round each answer says its node had reached. */
let served = 10n ** 9n
let searches: string[] = []
const tx = (at: number, o: Partial<UseTxn>, intra = 0): UseTxn => ({ id: `TX${at}-${intra}`, sender: A('F'), confirmedRound: BigInt(at), roundTime: 1_797_000_000 + at * 3, intraRoundOffset: intra, ...o })
const freeze = (wallet: string, on = true, assetId = CAT) => ({ assetFreezeTransaction: { address: A(wallet), assetId, newFreezeStatus: on } })
const claw = (from: string, amount: number, by = 'K') => ({ sender: A(by), assetTransferTransaction: { assetId: CAT, amount: BigInt(amount), receiver: A('T'), sender: A(from) } })
const some = (t: UseTxn, f: (t: UseTxn) => boolean): boolean => f(t) || (t.innerTxns ?? []).some((i) => some(i, f))
/** As the real one: an outer transaction answers when it or an inner one matches; pages of three. */
const indexer = {
  lookupAssetTransactions: (id: bigint) => {
    let type = ''; let from = 0n; let to = 0n; let who = ''; let at = 0
    const q = {
      txType: (t: string) => ((type = t), q), limit: () => q, minRound: (r: bigint) => ((from = r), q), maxRound: (r: bigint) => ((to = r), q), address: (a: string) => ((who = a), q), addressRole: () => q, nextToken: (n: string) => ((at = Number(n)), q),
      do: async () => {
        searches.push(`${type}${who ? `:${who[0]}` : ''} ${from}-${to}`)
        const all = chain.filter((t) => t.confirmedRound! >= from && t.confirmedRound! <= to && t.confirmedRound! <= served && some(t, (x) => (type === 'afrz' ? x.assetFreezeTransaction?.assetId === id : x.assetTransferTransaction?.assetId === id && x.sender === who)))
        // the real one answers an address search newest first
        if (who) all.reverse()
        return { transactions: all.slice(at, at + 3), currentRound: served, nextToken: at + 3 < all.length ? String(at + 3) : undefined }
      },
    }
    return q
  },
} as unknown as algosdk.Indexer
const uses = (pages?: number) => new AssetUses({ db, indexer, ...(pages ? { pages } : {}) })
const mark = (round: number) => db.insertInto('indexer_state').values({ name: 'asset-watch', last_round: BigInt(round), updated_at: new Date(), heartbeat_at: new Date() }).onConflict((oc) => oc.column('name').doUpdateSet({ last_round: BigInt(round) })).execute()
const row = () => db.selectFrom('market_asset_use').selectAll().where('asset_id', '=', CAT).executeTakeFirstOrThrow()
const wallets = async () => (await db.selectFrom('market_asset_wallets').selectAll().orderBy('wallet').execute()).map((w) => [w.wallet[0], w.frozen, w.ever_frozen])
const later = (h: number) => new Date(Date.now() + h * 3_600_000)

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
  await pool.query('truncate qwoop.market_assets, qwoop.market_asset_changes, qwoop.market_asset_use, qwoop.market_asset_wallets, qwoop.market_asset_use_log, qwoop.indexer_state')
  chain = []
  searches = []
  served = 10n ** 9n
  await db.insertInto('market_assets').values({ asset_id: CAT, name: 'Cat', unit_name: 'CAT', decimals: 6, total: '1000', creator: A('C'), manager: A('M'), reserve: null, freeze: A('F'), clawback: A('K'), history_at: new Date() }).execute()
  await mark(1_000)
})
afterAll(async () => {
  await pool.end()
})

describe('usesIn', () => {
  it('finds uses at any depth, says which a contract made, and skips what is not one', () => {
    const t = tx(5, { ...freeze('X'), innerTxns: [{ sender: A('P'), innerTxns: [{ sender: A('P'), ...freeze('Y', false) }] }, { ...claw('Z', 7) }, { ...claw('Z', 0) }, { sender: A('P'), ...freeze('W', true, 999n) }, { sender: A('U'), assetTransferTransaction: { assetId: CAT, amount: 5n, receiver: A('T') } }] })
    expect(usesIn(t, CAT).map((u) => [u.kind, u.wallet[0], u.step, u.contract, u.amount])).toEqual([['freeze', 'X', 0, false, null], ['unfreeze', 'Y', 2, true, null], ['clawback', 'Z', 3, true, '7']])
  })
})

describe('AssetUses', () => {
  it('adds up what was done, each wallet by its last state, and never counts a use twice', async () => {
    chain.push(tx(10, freeze('X')), tx(11, freeze('Y')), tx(12, freeze('X', false)), tx(12, claw('Y', 40), 1), tx(13, { sender: A('U'), innerTxns: [{ sender: A('P'), ...freeze('Z') }] }))
    expect(await uses().pass()).toEqual({ assetId: CAT, added: 5, complete: true })
    expect(await row()).toMatchObject({ freezes: 3n, freezes_contract: 1n, unfreezes: 1n, unfreezes_contract: 0n, clawbacks: 1n, clawed_back: '40', complete: true, read_to: 1_000n })
    expect(await wallets()).toEqual([['X', false, true], ['Y', true, true], ['Z', true, true]])
    // read not long ago: nothing is due; six hours on, only what is new is asked for and added
    expect(await uses().pass()).toBeNull()
    await mark(2_000)
    chain.push(tx(1_500, freeze('Y', false)))
    searches = []
    expect(await uses().pass(later(7))).toMatchObject({ added: 1, complete: true })
    expect(searches).toEqual(['afrz 1001-2000', 'axfer:K 1001-2000'])
    expect(await row()).toMatchObject({ freezes: 3n, unfreezes: 2n, clawbacks: 1n })
    expect((await wallets())[1]).toEqual(['Y', false, true])
    expect(USE_REFRESH_MS).toBe(6 * 3_600_000)
  })

  it('an address that could claw back before counts too, and one outer transaction found by two searches counts once', async () => {
    await db.insertInto('market_asset_changes').values({ asset_id: CAT, round: 50n, intra: 0, step: 0, field: 'clawback', old: A('J'), new: A('K'), txid: 'T', sender: A('M'), block_time: new Date() }).execute()
    chain.push(tx(20, claw('X', 5, 'J')), tx(60, { sender: A('U'), innerTxns: [{ sender: A('F'), ...freeze('X') }, { ...claw('X', 9) }] }))
    expect(await uses().pass()).toMatchObject({ added: 3 })
    expect(await row()).toMatchObject({ freezes: 1n, clawbacks: 2n, clawbacks_contract: 1n, clawed_back: '14' })
  })

  it('cuts the span of rounds when there are too many uses, and ends with the same totals', async () => {
    for (let i = 1; i <= 90; i++) chain.push(tx(i * 10, freeze('XYZ'[i % 3]!, i % 2 === 0)))
    const u = uses(4)
    let n = 0
    for (; n < 200; n++) if ((await u.pass())?.complete) break
    expect(n).toBeLessThan(60)
    expect(await row()).toMatchObject({ freezes: 45n, unfreezes: 45n, complete: true, read_to: 1_000n })
    const log = await db.selectFrom('market_asset_use_log').select(['round']).orderBy('round').execute()
    expect([log.length, log[0]!.round, log.at(-1)!.round]).toEqual([USE_LOG, 410n, 900n])
  })

  it('a node behind the others: applied up to what it had read, the rest next time', async () => {
    served = 500n
    chain.push(tx(400, freeze('X')), tx(600, freeze('Y')))
    expect(await uses().pass()).toMatchObject({ added: 1, complete: false })
    expect((await row()).read_to).toBe(500n)
    served = 10n ** 9n
    expect(await uses().pass()).toMatchObject({ added: 1, complete: true })
    expect((await row()).freezes).toBe(2n)
  })

  it('both addresses dropped: read once past the drop, then never again; an asset that never had them is never read', async () => {
    chain.push(tx(10, freeze('X')))
    await uses().pass()
    await db.updateTable('market_assets').set({ freeze: null, clawback: null }).execute()
    await db.insertInto('market_asset_changes').values([{ field: 'freeze' as const, old: A('F') }, { field: 'clawback' as const, old: A('K') }].map((c) => ({ ...c, asset_id: CAT, round: 1_200n, intra: 0, step: 0, new: null, txid: 'T', sender: A('M'), block_time: new Date() }))).execute()
    await mark(3_000)
    expect(await uses().pass(later(7))).toMatchObject({ complete: true })
    await mark(4_000)
    expect(await uses().pass(later(24 * 30))).toBeNull()
    await pool.query('truncate qwoop.market_assets, qwoop.market_asset_changes, qwoop.market_asset_use cascade')
    await db.insertInto('market_assets').values({ asset_id: 5n, name: '', unit_name: '', decimals: 0, total: '1', creator: null, manager: null, reserve: null, freeze: null, clawback: null, history_at: new Date() }).execute()
    expect(await uses().pass()).toBeNull()
  })

  it('waits for the watch: no place to read up to, or a history not read yet, and nothing is asked', async () => {
    await db.updateTable('market_assets').set({ history_at: null }).execute()
    expect(await uses().pass()).toBeNull()
    await pool.query('truncate qwoop.indexer_state')
    expect(await uses().pass()).toBeNull()
    expect(searches).toEqual([])
  })
})
