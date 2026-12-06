import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { ImageService, cidOfUrl, isCid, sniffImage } from '../src/images.js'
import { createSession } from '../src/session.js'

/** The one factory these launches live on (also the configured one). */
const FACTORY = 1n

/** Token images against a throwaway Postgres, with a fake gateway and a fake Pinata (no network). */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const CREATOR = 'C'.repeat(58)
const CID_A = `bafkrei${'a'.repeat(52)}` // on a launch
const CID_B = `bafkrei${'b'.repeat(52)}` // on a hidden launch
const CID_C = `bafkrei${'c'.repeat(52)}` // on no launch
const CID_UP = `bafkrei${'u'.repeat(52)}` // what the fake Pinata returns
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-images-test' })
let db: QwoopDb
let app: FastifyInstance
let png: Buffer
let gatewayHits = 0
let pinned: FormData | null = null
let cookie = ''

const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input)
  if (url.startsWith('https://uploads.pinata.cloud/')) {
    pinned = init?.body as FormData
    return new Response(JSON.stringify({ data: { cid: CID_UP } }), { status: 200 })
  }
  if (url.startsWith('https://gw.test/ipfs/')) {
    gatewayHits++
    return new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } })
  }
  return new Response('no', { status: 404 })
}

beforeAll(async () => {
  png = await sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 45, g: 45, b: 241 } } }).png().toBuffer()
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  const at = new Date()
  await db.insertInto('launches').values([
    { factory_app_id: FACTORY, launch_id: 1n, asset_id: 1_001n, creator: CREATOR, name: 'Frog', unit_name: 'FROG', url: `ipfs://${CID_A}`, creator_deposit: 0n, launch_round: 1n, launch_txid: 'L1', launched_at: at, status: 'curve' },
    { factory_app_id: FACTORY, launch_id: 2n, asset_id: 2_002n, creator: CREATOR, name: 'Koi', unit_name: 'KOI', url: `https://gw.example/ipfs/${CID_B}`, creator_deposit: 0n, launch_round: 2n, launch_txid: 'L2', launched_at: at, status: 'curve' },
  ]).execute()
  await db.insertInto('moderation').values({ target: 'launch', target_id: '2002', action: 'hide', label: null, reason: 'test', moderator: CREATOR }).execute()
  const s = await createSession(db, CREATOR, 'test', Buffer.alloc(32))
  cookie = `qwoop_session=${s.token}`
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    images: new ImageService(db, { gateways: ['https://gw.test'], pinataJwt: 'test-jwt', fetchFn: fakeFetch }),
    // the creator's wallet holds ALGO (the check itself: test/hardening.test.ts)
    funded: async () => true,
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('image checks', () => {
  it('reads a CID only from ipfs:// or a gateway /ipfs/ link, and only a well-formed one', () => {
    expect(cidOfUrl(`ipfs://${CID_A}`)).toBe(CID_A)
    expect(cidOfUrl(`ipfs://ipfs/${CID_A}/`)).toBe(CID_A)
    expect(cidOfUrl(`https://any.gateway/ipfs/${CID_A}`)).toBe(CID_A)
    expect(cidOfUrl(`ipfs://${CID_A}/logo.png`)).toBeNull()
    expect(cidOfUrl('https://example.com/logo.png')).toBeNull()
    expect(cidOfUrl('ipfs://bafyshort')).toBeNull()
    expect(isCid('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG')).toBe(true)
    expect(isCid('../../etc/passwd')).toBe(false)
  })

  it('knows an image by its first bytes and refuses SVG and anything else', () => {
    expect(sniffImage(png)).toBe('png')
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('jpeg')
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('gif')
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp')
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull()
    expect(sniffImage(Buffer.from('<html>'))).toBeNull()
  })
})

describe('GET /v1/img/:cid', () => {
  it('serves a launch image as a 256 x 256 WebP, kept after the first fetch and cached for a year', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/img/${CID_A}` })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toBe('image/webp')
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    const meta = await sharp(r.rawPayload).metadata()
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 256, 256])
    await app.inject({ method: 'GET', url: `/v1/img/${CID_A}` })
    expect(gatewayHits).toBe(1)
  })

  it('serves the same image as a PNG for the share cards, from the same cached thumbnail', async () => {
    const r = await app.inject({ method: 'GET', url: `/v1/img/${CID_A}?format=png` })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toBe('image/png')
    const meta = await sharp(r.rawPayload).metadata()
    expect([meta.format, meta.width, meta.height]).toEqual(['png', 256, 256])
    expect(gatewayHits).toBe(1)
  })

  it('serves nothing for a hidden launch, a CID no launch shows, or a malformed one', async () => {
    for (const cid of [CID_B, CID_C, 'not-a-cid']) {
      const r = await app.inject({ method: 'GET', url: `/v1/img/${cid}` })
      expect(r.statusCode).toBe(404)
    }
    expect(gatewayHits).toBe(1)
  })
})

describe('POST /v1/me/image', () => {
  const post = (body: Buffer, type: string, withCookie = true) =>
    app.inject({ method: 'POST', url: '/v1/me/image', payload: body, headers: { origin: ORIGIN, 'content-type': type, ...(withCookie ? { cookie } : {}) } })

  it('says uploads are on', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/images' })
    expect(r.json()).toMatchObject({ uploads: true, maxBytes: 2_000_000 })
  })

  it('needs a session, a real image and at most 2 MB', async () => {
    expect((await post(png, 'image/png', false)).statusCode).toBe(401)
    expect((await post(Buffer.from('<svg/>'), 'image/png')).json()).toMatchObject({ error: 'not_an_image' })
    // the bytes say PNG but do not decode
    expect((await post(Buffer.concat([png.subarray(0, 16), Buffer.alloc(64)]), 'image/png')).json()).toMatchObject({ error: 'not_an_image' })
    expect((await post(Buffer.concat([png, Buffer.alloc(2_000_001)]), 'image/png')).statusCode).toBe(413)
    expect((await post(png, 'text/html')).statusCode).toBe(415)
    expect(pinned).toBeNull()
  })

  it('pins the image publicly on IPFS and keeps its thumbnail, served once a launch points to it', async () => {
    const r = await post(png, 'image/png')
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ cid: CID_UP, url: `ipfs://${CID_UP}` })
    expect(pinned?.get('network')).toBe('public')
    const kept = await db.selectFrom('images').select(['source', 'uploader']).where('cid', '=', CID_UP).executeTakeFirstOrThrow()
    expect(kept).toEqual({ source: 'upload', uploader: CREATOR })
    // not served before a launch shows it
    expect((await app.inject({ method: 'GET', url: `/v1/img/${CID_UP}` })).statusCode).toBe(404)
    await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 3n, asset_id: 3_003n, creator: CREATOR, name: 'Up', unit_name: 'UP', url: `ipfs://${CID_UP}`, creator_deposit: 0n, launch_round: 3n, launch_txid: 'L3', launched_at: new Date(), status: 'window' }).execute()
    const hits = gatewayHits
    expect((await app.inject({ method: 'GET', url: `/v1/img/${CID_UP}` })).statusCode).toBe(200)
    expect(gatewayHits).toBe(hits)
  })

  it('stops every upload once the day holds as many as the global cap', async () => {
    const capped = await buildApp({
      db,
      algorand: AlgorandClient.defaultLocalNet(),
      images: new ImageService(db, { gateways: ['https://gw.test'], pinataJwt: 'test-jwt', fetchFn: fakeFetch }),
    // the creator's wallet holds ALGO (the check itself: test/hardening.test.ts)
    funded: async () => true,
      config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt', uploadsPerDayTotal: 1 },
    })
    try {
      // the test above already uploaded one image today
      const r = await capped.inject({ method: 'POST', url: '/v1/me/image', payload: png, headers: { origin: ORIGIN, 'content-type': 'image/png', cookie } })
      expect(r.statusCode).toBe(429)
      expect(r.json()).toMatchObject({ error: 'uploads_busy' })
    } finally {
      await capped.close()
    }
  })

  it('stops every upload once all uploads ever reach the plan cap, even on a quiet day', async () => {
    const full = await buildApp({
      db,
      algorand: AlgorandClient.defaultLocalNet(),
      images: new ImageService(db, { gateways: ['https://gw.test'], pinataJwt: 'test-jwt', fetchFn: fakeFetch }),
    // the creator's wallet holds ALGO (the check itself: test/hardening.test.ts)
    funded: async () => true,
      config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt', uploadsPerDayTotal: 1000, uploadsTotal: 1 },
    })
    try {
      const r = await full.inject({ method: 'POST', url: '/v1/me/image', payload: png, headers: { origin: ORIGIN, 'content-type': 'image/png', cookie } })
      expect(r.statusCode).toBe(429)
      expect(r.json()).toMatchObject({ error: 'uploads_busy', message: expect.stringMatching(/full: paste/) })
    } finally {
      await full.close()
    }
  })

  it('refuses a wallet without 1 ALGO before any cap or pin', async () => {
    const empty = await buildApp({
      db,
      algorand: AlgorandClient.defaultLocalNet(),
      images: new ImageService(db, { gateways: ['https://gw.test'], pinataJwt: 'test-jwt', fetchFn: fakeFetch }),
      funded: async () => false,
      config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' },
    })
    try {
      const was = pinned
      const r = await empty.inject({ method: 'POST', url: '/v1/me/image', payload: png, headers: { origin: ORIGIN, 'content-type': 'image/png', cookie } })
      expect(r.statusCode).toBe(403)
      expect(r.json()).toEqual({ error: 'fund_wallet_first', message: 'Fund this wallet with at least 1 ALGO first.' })
      expect(pinned).toBe(was)
    } finally {
      await empty.close()
    }
  })

  it('is off without a Pinata key', async () => {
    const off = new ImageService(db, { fetchFn: fakeFetch })
    expect(off.uploadsOn).toBe(false)
    await expect(off.upload(png, CREATOR)).rejects.toMatchObject({ code: 'upload_off' })
  })
})
