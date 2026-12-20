import lockerSpec from '@qwoop/contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json' with { type: 'json' }
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { eventSelector } from '@qwoop/market'
import algosdk from 'algosdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Applier } from '../src/apply.js'
import { type ChainEvent, decodeEvents } from '../src/events.js'
import { LOCKER_EVENT_SPECS, type LockerEvent, decodeLockerLog } from '../src/locker.js'

/**
 * QwoopLocker's events into qwoop.locks, against a throwaway Postgres: a lock, an extension, a
 * withdrawal, each applied twice (the tail read again on every pass), and the outbox written once.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')
const pool = createPool({ connectionString: DB_URL, max: 2, applicationName: 'qwoop-locker-test' })
let db: QwoopDb

const LOCKER = 7_007n
const FACTORY = 2_002n
const OWNER = algosdk.generateAccount().addr.toString()
const OTHER = algosdk.generateAccount().addr.toString()
const QWOOP_ASSET = 5_000n
const ANY_ASSET = 31_566_704n
const T0 = Date.UTC(2026, 11, 6, 10, 0, 0)
const UNLOCK = BigInt(Math.floor(T0 / 1000) + 30 * 86_400)

const u64 = (v: bigint) => algosdk.bigIntToBytes(v, 8)
const addr = (a: string) => algosdk.decodeAddress(a).publicKey
/** A log line as the contract writes it: the event's selector, then the ARC-4 tuple. */
function log(name: keyof typeof LOCKER_EVENT_SPECS, parts: Uint8Array[]): Uint8Array {
  const types = LOCKER_EVENT_SPECS[name].map(([, t]) => t)
  return Uint8Array.from([...eventSelector(name, types), ...parts.flatMap((p) => [...p])])
}

function at(txid: string, round: bigint, event: LockerEvent, appId = LOCKER): ChainEvent {
  return { txid, eventIndex: 0, round, offset: 0, time: new Date(T0 + Number(round) * 3_000), sender: OWNER, note: new Uint8Array(), appId, event, tx: {} as never, signer: 'sig' }
}

async function apply(applier: Applier, events: ChainEvent[]): Promise<void> {
  await db.transaction().execute((trx) => applier.apply(trx, events))
}
// the launch's wallet balances are due for a re-read (holders.ts): a lock or a withdrawal moved them
const dirty = async () => (await db.selectFrom('launches').select('holders_dirty').where('asset_id', '=', QWOOP_ASSET).executeTakeFirstOrThrow()).holders_dirty
const clean = () => db.updateTable('launches').set({ holders_dirty: false }).where('asset_id', '=', QWOOP_ASSET).execute()
const lockRow = (id: bigint) => db.selectFrom('locks').selectAll().where('locker_app_id', '=', LOCKER).where('lock_id', '=', id).executeTakeFirstOrThrow()
const outbox = async () =>
  (await db.selectFrom('outbox').select(['topic', 'payload']).orderBy('id').execute()).map((r) => ({ topic: r.topic, payload: (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as Record<string, unknown> }))

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  // one Qwoop launch, so a lock of its token names the launch in the outbox
  await db
    .insertInto('launches')
    .values({ factory_app_id: FACTORY, launch_id: 0n, asset_id: QWOOP_ASSET, creator: OWNER, creator_deposit: 0n, launch_round: 1n, launch_txid: 'LAUNCH', launched_at: new Date(T0) })
    .execute()
})

afterAll(async () => {
  await pool.end()
})

describe('the locker events', () => {
  it('decode as the ARC-56 spec writes them, and nothing else does', () => {
    // the spec's own events, with the same argument types, in the same order
    const spec = Object.fromEntries((lockerSpec.events as { name: string; args: { type: string }[] }[]).map((e) => [e.name, e.args.map((a) => a.type)]))
    for (const [name, args] of Object.entries(LOCKER_EVENT_SPECS)) expect(spec[name]).toEqual(args.map(([, t]) => t))

    expect(decodeLockerLog(log('Locked', [u64(3n), addr(OWNER), u64(ANY_ASSET), u64(2n ** 64n - 1n), u64(UNLOCK)]))).toEqual({
      name: 'LockerLocked', id: 3n, owner: OWNER, asset: ANY_ASSET, amount: 2n ** 64n - 1n, unlockAt: UNLOCK,
    })
    expect(decodeLockerLog(log('Extended', [u64(3n), addr(OWNER), u64(UNLOCK), u64(UNLOCK + 10n)]))).toEqual({ name: 'LockerExtended', id: 3n, owner: OWNER, previousUnlockAt: UNLOCK, unlockAt: UNLOCK + 10n })
    expect(decodeLockerLog(log('Unlocked', [u64(3n), addr(OWNER), u64(ANY_ASSET), u64(9n)]))).toEqual({ name: 'LockerUnlocked', id: 3n, owner: OWNER, asset: ANY_ASSET, amount: 9n })
    // a return value (151f7c75 + uint64), AssetOptedIn, a short or a wrong-length line
    expect(decodeLockerLog(Uint8Array.from([0x15, 0x1f, 0x7c, 0x75, ...u64(3n)]))).toBeNull()
    expect(decodeLockerLog(Uint8Array.from([...eventSelector('AssetOptedIn', ['uint64']), ...u64(ANY_ASSET)]))).toBeNull()
    expect(decodeLockerLog(new Uint8Array(3))).toBeNull()
    expect(decodeLockerLog(log('Unlocked', [u64(3n), addr(OWNER)]))).toBeNull()
  })

  it('are read from the locker app only when it is configured', () => {
    const tx = { id: 'TX', confirmedRound: 10n, intraRoundOffset: 0, roundTime: 1_800_000_000, sender: OWNER, applicationTransaction: { applicationId: LOCKER }, logs: [log('Locked', [u64(0n), addr(OWNER), u64(ANY_ASSET), u64(5n), u64(UNLOCK)])] }
    const apps = { factories: [FACTORY], buyback: 1n }
    expect(decodeEvents([tx as never], apps)).toEqual([])
    const got = decodeEvents([tx as never], { ...apps, locker: LOCKER })
    expect(got.map((e) => [e.txid, e.appId, e.event.name])).toEqual([['TX', LOCKER, 'LockerLocked']])
    // the same bytes logged by another app are not a lock
    expect(decodeEvents([{ ...tx, applicationTransaction: { applicationId: 999n } } as never], { ...apps, locker: LOCKER })).toEqual([])
  })
})

describe('qwoop.locks', () => {
  const applier = new Applier()
  const locked = at('LOCK0', 10n, { name: 'LockerLocked', id: 0n, owner: OWNER, asset: QWOOP_ASSET, amount: 1_000_000n, unlockAt: UNLOCK })
  const lockedAny = at('LOCK1', 11n, { name: 'LockerLocked', id: 1n, owner: OTHER, asset: ANY_ASSET, amount: 2n ** 64n - 1n, unlockAt: UNLOCK + 60n })

  it('stores a lock once, whatever the ASA, and tells the launch page when it is a Qwoop token', async () => {
    await clean()
    await apply(applier, [locked, lockedAny])
    expect(await dirty()).toBe(true)
    await apply(applier, [locked, lockedAny])
    const a = await lockRow(0n)
    expect(a).toMatchObject({ owner: OWNER, asset_id: QWOOP_ASSET, amount: '1000000', lock_txid: 'LOCK0', lock_round: 10n, withdrawn_at: null, extended_txid: null })
    expect(a.unlock_at.getTime()).toBe(Number(UNLOCK) * 1000)
    expect(a.created_at.getTime()).toBe(T0 + 30_000)
    // an ASA amount past bigint
    expect((await lockRow(1n)).amount).toBe((2n ** 64n - 1n).toString())
    const o = await outbox()
    expect(o.map((r) => r.topic)).toEqual(['chain.LockerLocked', 'chain.LockerLocked'])
    expect(o[0]!.payload).toMatchObject({ id: '0', owner: OWNER, asset: QWOOP_ASSET.toString(), amount: '1000000', factoryAppId: FACTORY.toString(), launchId: '0', txid: 'LOCK0' })
    expect(o[1]!.payload).toMatchObject({ id: '1', launchId: null, factoryAppId: null })
  })

  it('moves the unlock time only later, once per extension', async () => {
    const first = at('EXT1', 20n, { name: 'LockerExtended', id: 0n, owner: OWNER, previousUnlockAt: UNLOCK, unlockAt: UNLOCK + 100n })
    const second = at('EXT2', 21n, { name: 'LockerExtended', id: 0n, owner: OWNER, previousUnlockAt: UNLOCK + 100n, unlockAt: UNLOCK + 200n })
    await clean()
    await apply(applier, [first, second])
    // an extension moves no tokens: the wallet balances stay as they are
    expect(await dirty()).toBe(false)
    // the tail read again: both again, in chain order, change nothing
    await apply(applier, [first, second])
    const a = await lockRow(0n)
    expect(a.unlock_at.getTime()).toBe(Number(UNLOCK + 200n) * 1000)
    expect([a.extended_txid, a.extended_round]).toEqual(['EXT2', 21n])
    const o = await outbox()
    expect(o.map((r) => r.topic).slice(2)).toEqual(['chain.LockerExtended', 'chain.LockerExtended'])
    expect(o[3]!.payload).toMatchObject({ unlockAt: (UNLOCK + 200n).toString(), launchId: '0' })
  })

  it('marks a withdrawal once and keeps the row (the history stays)', async () => {
    const out = at('UNLOCK0', 30n, { name: 'LockerUnlocked', id: 0n, owner: OWNER, asset: QWOOP_ASSET, amount: 1_000_000n })
    await clean()
    await apply(applier, [out])
    expect(await dirty()).toBe(true)
    await apply(applier, [out])
    const a = await lockRow(0n)
    expect([a.withdraw_txid, a.withdraw_round, a.withdrawn_at?.getTime()]).toEqual(['UNLOCK0', 30n, T0 + 90_000])
    // a late extension of a withdrawn lock cannot happen on chain; the row would not move back anyway
    expect((await outbox()).filter((r) => r.topic === 'chain.LockerUnlocked')).toHaveLength(1)
    // the open locks of the Qwoop token: none now; of the other ASA: one
    const open = await db.selectFrom('locks').select(['asset_id']).where('withdrawn_at', 'is', null).execute()
    expect(open).toEqual([{ asset_id: ANY_ASSET }])
  })

  it('keeps two lockers apart (a new locker version numbers its locks from 0 again)', async () => {
    await apply(applier, [at('NEWLOCK0', 40n, { name: 'LockerLocked', id: 0n, owner: OTHER, asset: ANY_ASSET, amount: 7n, unlockAt: UNLOCK }, 8_008n)])
    const rows = await db.selectFrom('locks').select(['locker_app_id', 'lock_id', 'amount']).where('lock_id', '=', 0n).orderBy('locker_app_id').execute()
    expect(rows).toEqual([
      { locker_app_id: LOCKER, lock_id: 0n, amount: '1000000' },
      { locker_app_id: 8_008n, lock_id: 0n, amount: '7' },
    ])
  })
})
