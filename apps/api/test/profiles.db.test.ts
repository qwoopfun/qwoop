import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import sharp from 'sharp'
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

const NO_LINKS = { bannerV: null, x: null, telegram: null, website: null }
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
    funded: async () => true,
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
    // the team's wallet may take a reserved name; anyone else may not
    expect(nameProblem('qwoop_team', '5PDMJTSNPJT4DTQPKOYVZLXWFRV4JPRRPGSQRQSUAJXDVHRT2AJQLK2DRA')).toBeNull()
    expect(nameProblem('qwoop_team', 'A'.repeat(58))).not.toBeNull()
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
    expect(r.json()).toEqual({ address: A, name: 'CalmSky', bio: 'gm from algorand', avatarCid: CID_A, ...NO_LINKS })
    const g = await app.inject({ method: 'GET', url: `/v1/profiles/${A}` })
    expect(g.json()).toEqual({ address: A, name: 'CalmSky', bio: 'gm from algorand', avatarCid: CID_A, ...NO_LINKS })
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
    expect((await put(cookieA, { name: null, bio: null, avatarCid: null })).json()).toEqual({ address: A, name: null, bio: null, avatarCid: null, ...NO_LINKS })
    expect((await app.inject({ method: 'GET', url: `/v1/names?address=${A}` })).json()).toEqual({ names: {}, profiles: {} })
  })
})

describe('links and banner', () => {
  it('cleans the X handle, the Telegram username and the website, refuses bad ones, and keeps them when a page leaves them out', async () => {
    const r = await put(cookieA, { name: null, bio: null, avatarCid: null, x: 'https://x.com/qwoopfan?s=1', telegram: '@qwoop_chat', website: 'qwoop.fun/' })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ x: 'qwoopfan', telegram: 'qwoop_chat', website: 'https://qwoop.fun' })
    expect((await put(cookieA, { name: null, bio: null, avatarCid: null, x: 'way_too_long_handle_here' })).json().error).toBe('bad_x')
    expect((await put(cookieA, { name: null, bio: null, avatarCid: null, telegram: 'abc' })).json().error).toBe('bad_telegram')
    expect((await put(cookieA, { name: null, bio: null, avatarCid: null, website: 'https://user:pw@evil.example' })).json().error).toBe('bad_website')
    const kept = await put(cookieA, { name: 'CalmSky', bio: null, avatarCid: null })
    expect(kept.json()).toMatchObject({ x: 'qwoopfan', telegram: 'qwoop_chat', website: 'https://qwoop.fun' })
  })

  it('makes a 1500 x 500 WebP banner from an upload, serves it by version and removes it', async () => {
    const png = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#2040ff' } }).png().toBuffer()
    const up = await app.inject({ method: 'PUT', url: '/v1/me/banner', headers: { cookie: cookieA, origin: ORIGIN, 'content-type': 'image/png' }, payload: png })
    expect(up.statusCode).toBe(200)
    const v = up.json().bannerV as string
    expect(v).toMatch(/^[0-9a-f]{16}$/)
    expect((await app.inject({ method: 'GET', url: `/v1/profiles/${A}` })).json().bannerV).toBe(v)
    const img = await app.inject({ method: 'GET', url: `/v1/profiles/${A}/banner?v=${v}` })
    expect(img.statusCode).toBe(200)
    expect(img.headers['cache-control']).toContain('immutable')
    const meta = await sharp(img.rawPayload).metadata()
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 1500, 500])
    expect((await app.inject({ method: 'PUT', url: '/v1/me/banner', headers: { origin: ORIGIN, 'content-type': 'image/png' }, payload: png })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PUT', url: '/v1/me/banner', headers: { cookie: cookieA, origin: ORIGIN, 'content-type': 'image/png' }, payload: Buffer.from('not an image') })).statusCode).toBe(415)
    expect((await app.inject({ method: 'DELETE', url: '/v1/me/banner', headers: { cookie: cookieA, origin: ORIGIN } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: `/v1/profiles/${A}/banner` })).statusCode).toBe(404)
  })
})
