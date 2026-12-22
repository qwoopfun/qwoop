import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { holderTokens } from '../src/holderFee.js'
import { HOLDER_MIN_TOKENS } from '../src/routes/tx.js'

/** What counts for the $QWOOP holders' lower Terminal fee: the wallet and the Qwoop Locker, against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-holder-fee-test' })
let db: QwoopDb
const Q = 1_000_000n
const LOCKER = 77n
const QWOOP = 5n
let id = 1n
/** A real address per name. */
const A = (name: string) => algosdk.encodeAddress(Uint8Array.from({ length: 32 }, (_, i) => name.charCodeAt(i % name.length)))
const lock = (owner: string, tokens: bigint, o: Record<string, unknown> = {}) => ({
  locker_app_id: LOCKER, lock_id: id++, owner: A(owner), asset_id: QWOOP, amount: (tokens * Q).toString(), unlock_at: new Date(Date.now() + 86_400_000), created_at: new Date(), lock_txid: `L${id}`, lock_round: 10n, ...o,
})
const enough = async (owner: string, wallet: () => Promise<bigint>, locker: { lockerAppId?: bigint } = { lockerAppId: LOCKER }) =>
  (await holderTokens(db, { ...locker, assetId: QWOOP, owner: A(owner), enough: HOLDER_MIN_TOKENS }, wallet)) >= HOLDER_MIN_TOKENS
const has = (tokens: bigint) => async () => tokens * Q
const fails = async (): Promise<bigint> => { throw new Error('404') }

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('locks').values([
    lock('ALL', 100_000n),
    lock('PART', 30_000n), lock('PART', 30_000n),
    lock('ENDED', 100_000n, { unlock_at: new Date(Date.now() - 86_400_000) }),
    lock('OUT', 100_000n, { withdrawn_at: new Date(), withdraw_txid: 'W', withdraw_round: 11n }),
    lock('OTHER', 100_000n, { asset_id: 6n }),
    lock('OTHER', 100_000n, { locker_app_id: 78n }),
  ]).execute()
})
afterAll(async () => { await db.destroy() })

describe('the $QWOOP that lowers the Terminal fee', () => {
  it('counts the wallet alone, at the threshold exactly', async () => {
    expect(await enough('NONE', has(100_000n))).toBe(true)
    expect(await enough('NONE', has(99_999n))).toBe(false)
  })
  it('counts what is locked, also when the wallet has no holding left to read', async () => {
    expect(await enough('ALL', has(0n))).toBe(true)
    expect(await enough('ALL', fails)).toBe(true)
    expect(await enough('ENDED', has(0n))).toBe(true)
  })
  it('adds the wallet and every open lock', async () => {
    expect(await enough('PART', has(40_000n))).toBe(true)
    expect(await enough('PART', has(39_999n))).toBe(false)
  })
  it('does not count a withdrawn lock, another token, another locker or another wallet', async () => {
    for (const who of ['OUT', 'OTHER', 'NONE']) expect(await enough(who, has(1n)), who).toBe(false)
    expect(await enough('ALL', has(0n), {})).toBe(false)
  })
  it('charges the full fee when nothing can be read', async () => {
    expect(await enough('NONE', fails)).toBe(false)
    const broken = { selectFrom: () => { throw new Error('down') } } as unknown as QwoopDb
    expect(await holderTokens(broken, { lockerAppId: LOCKER, assetId: QWOOP, owner: 'ALL', enough: HOLDER_MIN_TOKENS }, has(5n)).catch(() => 'threw')).toBe(5n * Q)
  })
})
