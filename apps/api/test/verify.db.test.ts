import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { VERIFIED_LABEL, cleanRequest, type VerifyBody } from '../src/routes/verify.js'
import { createSession } from '../src/session.js'

/** "Verify your project" (9 Dec) against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const FACTORY = 7n
const CREATOR = algosdk.generateAccount().addr.toString()
const OTHER = algosdk.generateAccount().addr.toString()
const MOD = algosdk.generateAccount().addr.toString()

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-verify-test' })
let db: QwoopDb
let app: FastifyInstance
const cookie: Record<string, string> = {}

const good = (o: Partial<VerifyBody> = {}) => ({
  factoryAppId: FACTORY.toString(),
  launchId: '1',
  project: 'Hold the Lattice',
  summary: 'A browser game where holders defend their lattice.',
  utility: 'Holders get extra layers and Falcon repairs, and only holders enter the leaderboard.',
  website: 'deeptraceai.xyz/lattice',
  github: 'https://github.com/example/lattice',
  x: '@deeptracexyz',
  team: 'Two devs, one designer. The lead is public on X.',
  teamPublic: true,
  contact: '@lead_on_tg',
  kycCall: true,
  agree: true as const,
  ...o,
})
const post = (who: string | null, body: unknown) =>
  app.inject({ method: 'POST', url: '/v1/verify', headers: { ...(who ? { cookie: cookie[who] } : {}), origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })

beforeAll(async () => {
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
      { factory_app_id: FACTORY, launch_id: 2n, asset_id: 2_002n, creator: OTHER, name: 'Other', unit_name: 'OTH', url: '', creator_deposit: 0n, launch_round: 200n, launch_txid: 'L2', launched_at: new Date(), status: 'curve' },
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
  await app?.close()
  await pool.end()
})

describe('what a request must hold', () => {
  it('takes a filled form and cleans the links', () => {
    const r = cleanRequest(good())
    expect('row' in r && r.row).toMatchObject({ website: 'https://deeptraceai.xyz/lattice', github: 'https://github.com/example/lattice', x: 'deeptracexyz', kycCall: true })
  })
  it('refuses empty fields, a GitHub link that is not GitHub, no link at all, and insults', () => {
    expect(cleanRequest(good({ utility: 'short' }))).toMatchObject({ message: /what the token does/ })
    expect(cleanRequest(good({ github: 'https://gitlab.com/x/y' }))).toMatchObject({ message: /github\.com/ })
    expect(cleanRequest(good({ website: null, github: null, demo: null }))).toMatchObject({ message: /at least one/ })
    expect(cleanRequest(good({ team: 'eat shit you assholes, we are the team' }))).toMatchObject({ message: /insults/ })
  })
})

describe('/v1/verify', () => {
  it('needs a session from the wallet that launched the token', async () => {
    expect((await post(null, good())).statusCode).toBe(401)
    const r = await post(OTHER, good())
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('not_creator')
    expect((await post(CREATOR, good({ launchId: '9' }))).statusCode).toBe(404)
    expect((await post(CREATOR, { ...good(), agree: false })).statusCode).toBe(400)
  })

  it('stores one open request per token and shows it to its creator', async () => {
    const r = await post(CREATOR, good())
    expect(r.statusCode).toBe(200)
    expect(r.json().request).toMatchObject({ assetId: '1001', status: 'pending' })
    const again = await post(CREATOR, good())
    expect(again.statusCode).toBe(409)
    expect(again.json().error).toBe('already_pending')
    const mine = await app.inject({ method: 'GET', url: '/v1/verify/mine', headers: { cookie: cookie[CREATOR], origin: ORIGIN } })
    expect(mine.json().requests).toHaveLength(1)
    expect(mine.json().requests[0]).toMatchObject({ project: 'Hold the Lattice', status: 'pending', reviewNote: null })
    const theirs = await app.inject({ method: 'GET', url: '/v1/verify/mine', headers: { cookie: cookie[OTHER], origin: ORIGIN } })
    expect(theirs.json().requests).toHaveLength(0)
  })

  it('shows the badge once the team labels the token, and drops it when the label changes', async () => {
    const verified = async () => (await app.inject({ method: 'GET', url: '/v1/verified?assets=1001,2002' })).json().verified as string[]
    expect(await verified()).toEqual([])
    await db.insertInto('moderation').values({ target: 'launch', target_id: '1001', action: 'label', label: VERIFIED_LABEL, reason: 'checked: call done, repo and demo work', moderator: MOD, created_at: new Date(Date.now() - 1_000) }).execute()
    expect(await verified()).toEqual(['1001'])
    await db.insertInto('moderation').values({ target: 'launch', target_id: '1001', action: 'label', label: null, reason: 'verification removed', moderator: MOD, created_at: new Date() }).execute()
    expect(await verified()).toEqual([])
  })
})
