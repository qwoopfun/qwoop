import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { SCHEDULE_GRACE_MS, scheduleProblem } from '../src/routes/scheduled.js'
import { createSession } from '../src/session.js'

/** Scheduled launches (7 Dec) against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const FACTORY = 7n
const CREATOR = algosdk.generateAccount().addr.toString()
const OTHER = algosdk.generateAccount().addr.toString()
const IMG = 'ipfs://bafkreicj4igvl64i6e3uwihoypnc2wgw5rzkxcpxmxfu2jvnevyxrdyepe'
const HOUR = 3_600_000

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-scheduled-test' })
let db: QwoopDb
let app: FastifyInstance
const cookie: Record<string, string> = {}

const post = (who: string | null, body: unknown) =>
  app.inject({ method: 'POST', url: '/v1/scheduled', headers: { ...(who ? { cookie: cookie[who] } : {}), origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })
const del = (who: string, id: string) => app.inject({ method: 'DELETE', url: `/v1/scheduled/${id}`, headers: { cookie: cookie[who], origin: ORIGIN } })
const one = async (id: string) => (await app.inject({ method: 'GET', url: `/v1/scheduled/${id}` })).json().scheduled
const list = async () => (await app.inject({ method: 'GET', url: '/v1/scheduled' })).json().scheduled as { id: string; ticker: string }[]
const body = (o: Record<string, unknown> = {}) => ({ name: 'Slow Neon Frog', unitName: 'frog', url: IMG, startsAt: Date.now() + 2 * HOUR, ...o })

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  for (const who of [CREATOR, OTHER]) cookie[who] = `qwoop_session=${(await createSession(db, who, 'test', Buffer.alloc(32))).token}`
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('what a schedule must be', () => {
  const now = Date.UTC(2026, 11, 7, 12)
  const ok = { name: 'Frog', unitName: 'FROG', url: IMG, creatorBuy: 0n, startsAt: now + HOUR }
  it('takes a name, a ticker, an IPFS image and a time 10 minutes to 7 days away', () => {
    expect(scheduleProblem(ok, now)).toBeNull()
    expect(scheduleProblem({ ...ok, startsAt: now + 9 * 60_000 }, now)).toMatch(/10 minutes/)
    expect(scheduleProblem({ ...ok, startsAt: now + 8 * 24 * HOUR }, now)).toMatch(/7 days/)
    expect(scheduleProblem({ ...ok, url: 'https://example.com/frog.png' }, now)).toMatch(/IPFS/)
    expect(scheduleProblem({ ...ok, name: 'a‮b' }, now)).toMatch(/hidden/)
    expect(scheduleProblem({ ...ok, creatorBuy: 50_000n }, now)).toMatch(/first buy/)
    expect(scheduleProblem({ ...ok, creatorBuy: 100_000n }, now)).toBeNull()
  })
})

describe('/v1/scheduled', () => {
  it('needs a wallet session to schedule, and keeps the ticker in upper case', async () => {
    expect((await post(null, body())).statusCode).toBe(401)
    const r = await post(CREATOR, body({ links: { x: '@slowfrog' }, thesis: 'A frog that takes its time.' }))
    expect(r.statusCode).toBe(200)
    const s = r.json().scheduled
    expect(s).toMatchObject({ creator: CREATOR, ticker: 'FROG', status: 'waiting', launch: null, links: { x: 'slowfrog', website: null }, thesis: 'A frog that takes its time.' })
    expect((await list()).map((x) => x.id)).toContain(s.id)
  })

  it('refuses a bad one with a reason, and a fourth one waiting from the same wallet', async () => {
    const bad = await post(CREATOR, body({ startsAt: Date.now() + 60_000 }))
    expect(bad.statusCode).toBe(400)
    expect(bad.json().message).toMatch(/10 minutes/)
    expect((await post(CREATOR, body({ unitName: 'TWO' }))).statusCode).toBe(200)
    expect((await post(CREATOR, body({ unitName: 'THREE' }))).statusCode).toBe(200)
    const fourth = await post(CREATOR, body({ unitName: 'FOUR' }))
    expect(fourth.statusCode).toBe(409)
    expect(fourth.json().error).toBe('too_many_scheduled')
  })

  it('is cancelled only by its creator, and then leaves the list', async () => {
    const id = (await list()).find((x) => x.ticker === 'TWO')!.id
    expect((await del(OTHER, id)).statusCode).toBe(404)
    expect((await del(CREATOR, id)).statusCode).toBe(200)
    expect((await one(id)).status).toBe('cancelled')
    expect((await list()).map((x) => x.id)).not.toContain(id)
    // a slot is free again
    expect((await post(CREATOR, body({ unitName: 'FOUR' }))).statusCode).toBe(200)
  })

  it('counts as launched once the creator launches a token with its ticker, not before and not by someone else', async () => {
    const s = (await list()).find((x) => x.ticker === 'THREE')!
    const launch = (creator: string, id: bigint, unit: string) =>
      db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: id, asset_id: 500n + id, creator, name: 'Three', unit_name: unit, url: IMG, creator_deposit: 0n, launch_round: id, launch_txid: `L${id}`, launched_at: new Date(), status: 'window' }).execute()
    await launch(OTHER, 1n, 'THREE')
    expect((await one(s.id)).status).toBe('waiting')
    await launch(CREATOR, 2n, 'three')
    expect(await one(s.id)).toMatchObject({ status: 'launched', launch: { factoryAppId: '7', launchId: '2', assetId: '502' } })
    expect((await list()).map((x) => x.id)).not.toContain(s.id)
  })

  it('shows one nobody launched as missed after the grace, and drops it from the list', async () => {
    const r = await post(OTHER, body({ unitName: 'LATE' }))
    const id = r.json().scheduled.id
    await db.updateTable('scheduled_launches').set({ starts_at: new Date(Date.now() - SCHEDULE_GRACE_MS - 60_000) }).where('id', '=', id).execute()
    expect((await one(id)).status).toBe('missed')
    expect((await list()).map((x) => x.id)).not.toContain(id)
    expect((await app.inject({ method: 'GET', url: '/v1/scheduled/00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404)
  })

  it('lists the waiting ones even behind 50 launched ones due in the last hours (the limit came before the filter)', async () => {
    // 55 schedules of the last 5 hours, each launched by its creator after it was made
    for (let i = 0; i < 55; i++) {
      const creator = algosdk.generateAccount().addr.toString()
      const created = new Date(Date.now() - 6 * HOUR)
      await db
        .insertInto('scheduled_launches')
        .values({ id: crypto.randomUUID(), creator, name: `Done ${i}`, unit_name: `D${i}`, url: IMG, thesis: null, website: null, x: null, telegram: null, discord: null, starts_at: new Date(Date.now() - 5 * HOUR + i * 60_000), created_at: created })
        .execute()
      await db
        .insertInto('launches')
        .values({ factory_app_id: FACTORY, launch_id: 100n + BigInt(i), asset_id: 9_000n + BigInt(i), creator, name: `Done ${i}`, unit_name: `D${i}`, url: IMG, creator_deposit: 0n, launch_round: 100n + BigInt(i), launch_txid: `D${i}`, launched_at: new Date(Date.now() - 4 * HOUR), status: 'curve' })
        .execute()
    }
    const later = await post(OTHER, body({ unitName: 'LATER', startsAt: Date.now() + 3 * HOUR }))
    expect(later.statusCode).toBe(200)
    const shown = await list()
    expect(shown.map((x) => x.id)).toContain(later.json().scheduled.id)
    expect(shown.some((x) => x.ticker.startsWith('D'))).toBe(false)
    // waiting only, soonest first, at most 20
    const all = (await app.inject({ method: 'GET', url: '/v1/scheduled' })).json().scheduled as { status: string; startsAt: number }[]
    expect(all.every((x) => x.status === 'waiting')).toBe(true)
    expect(all.map((x) => x.startsAt)).toEqual([...all.map((x) => x.startsAt)].sort((a, b) => a - b))
    expect(all.length).toBeLessThanOrEqual(20)
  })
})
