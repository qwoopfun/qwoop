import { createPool } from '@qwoop/db'
import { afterAll, describe, expect, it } from 'vitest'
import { Leader } from '../src/leader.js'

/**
 * The keeper lock (Neon review I4) against a throwaway Postgres: it takes no schema and drops none, so
 * it can run next to the other database tests. Each test uses its own lock key.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database')
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-leader-test' })
const admin = createPool({ connectionString: DB_URL, max: 1, applicationName: 'qwoop-leader-admin' })
// a key per test, high bits set too: pg_locks splits a bigint key into classid and objid
let key = 0x5a_0000_0000n + BigInt(Date.now() % 1_000_000) * 16n

/** The backend pid holding `k`, or null. */
async function holder(k: bigint): Promise<number | null> {
  const r = await admin.query<{ pid: number }>(
    "select pid from pg_locks where locktype = 'advisory' and granted and classid = $1::bigint::oid and objid = $2::bigint::oid and objsubid = 1",
    [(k >> 32n).toString(), (k & 0xffff_ffffn).toString()],
  )
  return r.rows[0]?.pid ?? null
}
const until = async (f: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  return f()
}

afterAll(async () => {
  await pool.end()
  await admin.end()
})

describe('the keeper lock', () => {
  it('one holder at a time, checked on its own connection every time', async () => {
    const k = ++key
    const a = new Leader(pool, k)
    const b = new Leader(pool, k)
    expect(await a.ensure()).toBe(true)
    expect(await b.ensure()).toBe(false)
    expect(await a.ensure()).toBe(true)
    expect(await holder(k)).not.toBeNull()
    await a.release()
    expect(await b.ensure()).toBe(true)
    await b.release()
    expect(await holder(k)).toBeNull()
  })

  it("a connection the server ends drops the leadership at once, and the other process takes the lock", async () => {
    const k = ++key
    const a = new Leader(pool, k)
    const b = new Leader(pool, k)
    expect(await a.ensure()).toBe(true)
    const pid = await holder(k)
    expect(pid).not.toBeNull()
    // a server restart, an idle timeout, a cut: the session and its lock are gone
    await admin.query('select pg_terminate_backend($1)', [pid])
    // the connection's 'error'/'end' event, without waiting for the next ensure()
    expect(await until(() => !a.isLeader)).toBe(true)
    expect(await b.ensure()).toBe(true)
    // a sees it is no longer the holder, and does not take it back
    expect(await a.ensure()).toBe(false)
    await a.release()
    await b.release()
  })

  it('a session that still runs but lost the lock is caught by the check', async () => {
    const k = ++key
    const a = new Leader(pool, k)
    expect(await a.ensure()).toBe(true)
    // reach into the lock's own session and let go of the lock there: only the check in ensure() can see it
    const c = (a as unknown as { client: { query: (s: string) => Promise<unknown> } }).client
    await c.query('select pg_advisory_unlock_all()')
    expect(a.isLeader).toBe(true)
    const b = new Leader(pool, k)
    expect(await b.ensure()).toBe(true)
    // a checks: the lock is b's now, so a is not the leader
    expect(await a.ensure()).toBe(false)
    expect(a.isLeader).toBe(false)
    await a.release()
    await b.release()
  })

  it('concurrent ensure() calls share one check and one connection', async () => {
    const k = ++key
    const a = new Leader(pool, k)
    const [x, y, z] = await Promise.all([a.ensure(), a.ensure(), a.ensure()])
    expect([x, y, z]).toEqual([true, true, true])
    const r = await admin.query<{ n: string }>("select count(*) as n from pg_locks where locktype = 'advisory' and classid = $1::bigint::oid and objid = $2::bigint::oid", [(k >> 32n).toString(), (k & 0xffff_ffffn).toString()])
    expect(Number(r.rows[0]!.n)).toBe(1)
    await a.release()
    expect(await holder(k)).toBeNull()
  })
})
