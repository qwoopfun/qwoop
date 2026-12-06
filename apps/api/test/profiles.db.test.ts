import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { NameService } from '../src/names.js'
import { nameProblem } from '../src/routes/profiles.js'
import { createSession } from '../src/session.js'

/** Wallet profiles (name, bio, picture) against a throwaway Postgres; NFD lookups are off. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const A = algosdk.generateAccount().addr.toString()
const B = algosdk.generateAccount().addr.toString()
const CID_A = `bafkrei${'a'.repeat(52)}` // pinned by A
const CID_B = `bafkrei${'b'.repeat(52)}` // pinned by B
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-profiles-test' })
let db: QwoopDb
let app: FastifyInstance
let cookieA = ''
let cookieB = ''

const put = (cookie: string, body: unknown) => app.inject({ method: 'PUT', url: '/v1/me/profile', headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  cookieA = `qwoop_session=${(await createSession(db, A, 'test', Buffer.alloc(32))).token}`
  cookieB = `qwoop_session=${(await createSession(db, B, 'test', Buffer.alloc(32))).token}`
  await db.insertInto('images').values([
    { cid: CID_A, thumb: Buffer.from('a'), source: 'upload', uploader: A },
    { cid: CID_B, thumb: Buffer.from('b'), source: 'upload', uploader: B },
  ]).execute()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    names: new NameService(undefined),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('names', () => {
  it('takes 3 to 20 letters, digits or underscores, and refuses the reserved ones', () => {
    expect(nameProblem('Lucian_07')).toBeNull()
    expect(nameProblem('ab')).not.toBeNull()
    expect(nameProblem('a'.repeat(21))).not.toBeNull()
    expect(nameProblem('pat.algo')).not.toBeNull()
    expect(nameProblem('has space')).not.toBeNull()
    expect(nameProblem('QwoopTeam')).not.toBeNull()
    expect(nameProblem('the_admin')).not.toBeNull()
    expect(nameProblem('Team')).not.toBeNull()
  })
})

describe('PUT /v1/me/profile', () => {
  it('needs a session', async () => {
    const r = await app.inject({ method: 'PUT', url: '/v1/me/profile', headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: '{"name":"x_y_z","bio":null,"avatarCid":null}' })
    expect(r.statusCode).toBe(401)
  })

  it('saves a name, a bio (cleaned) and a picture the wallet pinned, and serves them', async () => {
    const r = await put(cookieA, { name: 'CalmSky', bio: '  gm​  from   algorand  ', avatarCid: CID_A })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ address: A, name: 'CalmSky', bio: 'gm from algorand', avatarCid: CID_A })
    const g = await app.inject({ method: 'GET', url: `/v1/profiles/${A}` })
    expect(g.json()).toEqual({ address: A, name: 'CalmSky', bio: 'gm from algorand', avatarCid: CID_A })
    const n = await app.inject({ method: 'GET', url: `/v1/names?address=${A}&address=${B}` })
    expect(n.json()).toEqual({ names: {}, profiles: { [A]: { name: 'CalmSky', avatarCid: CID_A } } })
    // the picture is served now that a profile shows it; B's pinned one is not
    expect((await app.inject({ method: 'GET', url: `/v1/img/${CID_A}` })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: `/v1/img/${CID_B}` })).statusCode).toBe(404)
  })

  it('refuses a picture another wallet pinned, a reserved name and a name taken in another case', async () => {
    expect((await put(cookieB, { name: null, bio: null, avatarCid: CID_A })).statusCode).toBe(400)
    expect((await put(cookieB, { name: 'qwoop_dev', bio: null, avatarCid: null })).json().error).toBe('bad_name')
    const taken = await put(cookieB, { name: 'calmsky', bio: null, avatarCid: CID_B })
    expect(taken.statusCode).toBe(409)
    expect(taken.json().error).toBe('name_taken')
  })

  it('clears everything with nulls, and a banned wallet shows nothing', async () => {
    expect((await put(cookieB, { name: 'OtherOne', bio: 'hi', avatarCid: CID_B })).statusCode).toBe(200)
    await db.updateTable('accounts').set({ banned_at: new Date() }).where('address', '=', B).execute()
    expect((await app.inject({ method: 'GET', url: `/v1/profiles/${B}` })).json().name).toBeNull()
    expect((await put(cookieA, { name: null, bio: null, avatarCid: null })).json()).toEqual({ address: A, name: null, bio: null, avatarCid: null })
    expect((await app.inject({ method: 'GET', url: `/v1/names?address=${A}` })).json()).toEqual({ names: {}, profiles: {} })
  })
})
