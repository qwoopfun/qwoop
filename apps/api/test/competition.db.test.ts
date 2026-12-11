import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { ROUND, cleanEntry, type EntryBody } from '../src/routes/competition.js'
import { createSession } from '../src/session.js'

/** The competition entries (11 Dec) against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const FACTORY = 7n
const CREATOR = algosdk.generateAccount().addr.toString()
const OTHER = algosdk.generateAccount().addr.toString()

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-competition-test' })
let db: QwoopDb
let app: FastifyInstance
const cookie: Record<string, string> = {}

const good = (o: Partial<EntryBody> = {}) => ({
  factoryAppId: FACTORY.toString(),
  launchId: '1',
  category: 'utility' as const,
  project: 'Hold the Lattice',
  pitch: 'A browser game where holders defend their lattice and post scores from their own wallet.',
  demo: 'deeptraceai.xyz/lattice',
  xPost: 'https://x.com/deeptracexyz/status/2130400602010403247',
  x: '@deeptracexyz',
  contact: '@lead_on_tg',
  call: true as const,
  agree: true as const,
  ...o,
})
const post = (who: string | null, body: unknown) =>
  app.inject({ method: 'POST', url: '/v1/competition', headers: { ...(who ? { cookie: cookie[who] } : {}), origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })

beforeAll(async () => {
  // the round's dates are fixed: run the suite a day before entries close, whenever it runs
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(ROUND.closesAt - 86_400_000)
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db
    .insertInto('launches')
    .values([
      { factory_app_id: FACTORY, launch_id: 1n, asset_id: 1_001n, creator: CREATOR, name: 'Post Quantum', unit_name: 'POQ', url: 'ipfs://bafypoq', creator_deposit: 0n, launch_round: 100n, launch_txid: 'L1', launched_at: new Date(), status: 'curve' },
      { factory_app_id: FACTORY, launch_id: 2n, asset_id: 2_002n, creator: OTHER, name: 'Frog', unit_name: 'FROG', url: '', creator_deposit: 0n, launch_round: 200n, launch_txid: 'L2', launched_at: new Date(), status: 'curve' },
      { factory_app_id: FACTORY, launch_id: 3n, asset_id: 3_003n, creator: CREATOR, name: 'Second', unit_name: 'SEC', url: '', creator_deposit: 0n, launch_round: 300n, launch_txid: 'L3', launched_at: new Date(), status: 'curve' },
    ])
    .execute()
  for (const who of [CREATOR, OTHER]) cookie[who] = `qwoop_session=${(await createSession(db, who, 'test', Buffer.alloc(32))).token}`
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
  })
}, 60_000)

afterAll(async () => {
  vi.useRealTimers()
  await app?.close()
  await pool.end()
})

describe('what an entry must hold', () => {
  it('takes a filled form and cleans the links', () => {
    const r = cleanEntry(good())
    expect('row' in r && r.row).toMatchObject({ demo: 'https://deeptraceai.xyz/lattice', xPost: 'https://x.com/deeptracexyz/status/2130400602010403247', x: 'deeptracexyz' })
  })
  it('wants a product link for utility but not for a meme, and an X post on x.com', () => {
    expect(cleanEntry(good({ demo: null }))).toMatchObject({ message: /working product/ })
    expect('row' in cleanEntry(good({ category: 'meme', demo: null }))).toBe(true)
    expect(cleanEntry(good({ xPost: 'https://evil.example/status/1' }))).toMatchObject({ message: /x\.com/ })
    expect(cleanEntry(good({ pitch: 'short' }))).toMatchObject({ message: /what you built/ })
  })
})

describe('/v1/competition', () => {
  it('needs a session from the wallet that launched the token, the call and the agreement', async () => {
    expect((await post(null, good())).statusCode).toBe(401)
    const r = await post(OTHER, good())
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('not_creator')
    expect((await post(CREATOR, good({ launchId: '9' }))).statusCode).toBe(404)
    expect((await post(CREATOR, { ...good(), call: false })).statusCode).toBe(400)
  })

  it('takes one entry per creator, lists it publicly without the contact, and shows it to its creator', async () => {
    const r = await post(CREATOR, good())
    expect(r.statusCode).toBe(200)
    expect(r.json().entry).toMatchObject({ assetId: '1001', status: 'entered' })
    const again = await post(CREATOR, good({ launchId: '3' }))
    expect(again.statusCode).toBe(409)
    expect((await post(OTHER, good({ launchId: '2', category: 'meme', demo: null, project: 'Frog' }))).statusCode).toBe(200)

    const pub = (await app.inject({ method: 'GET', url: '/v1/competition' })).json()
    expect(pub.round.id).toBe(ROUND.id)
    expect(pub.entries).toHaveLength(2)
    expect(pub.entries[0]).toMatchObject({ ticker: 'POQ', category: 'utility', creator: CREATOR, project: 'Hold the Lattice', status: 'entered' })
    expect(pub.entries[1]).toMatchObject({ ticker: 'FROG', category: 'meme' })
    expect(JSON.stringify(pub)).not.toContain('lead_on_tg')

    const mine = (await app.inject({ method: 'GET', url: '/v1/competition/mine', headers: { cookie: cookie[CREATOR], origin: ORIGIN } })).json()
    expect(mine.entries).toHaveLength(1)
  })

  it('closes when the round does', async () => {
    vi.setSystemTime(ROUND.closesAt + 1)
    const r = await post(CREATOR, good({ launchId: '3' }))
    expect(r.statusCode).toBe(410)
  })
})
