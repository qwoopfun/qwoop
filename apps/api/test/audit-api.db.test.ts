import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { ImageService } from '../src/images.js'
import { UPLOADS_PER_DAY } from '../src/routes/images.js'
import { createSession } from '../src/session.js'

/**
 * The API findings of the 16 Dec review that need Postgres (review notes of 16 Dec): the image
 * upload slots (A1), the per-IP build limit (A3) and a node failure that is not a 404 (A6). No
 * LocalNet: the node is a fake where one is needed.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const FACTORY = 1n
const A = (c: string) => algosdk.encodeAddress(new Uint8Array(32).fill(c.charCodeAt(0)))
const WALLET = A('W')
const CID_UP = `bafkrei${'u'.repeat(52)}`
const config = { origins: [ORIGIN], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [FACTORY], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 'test-salt' }

const pool = createPool({ connectionString: DB_URL, max: 8, applicationName: 'qwoop-audit-test' })
let db: QwoopDb
let png: Buffer
let cookie = ''
let ipN = 0
/** A new client IP per request: the route's own rate limit is not what these tests are about. */
const nextIp = () => `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`

beforeAll(async () => {
  png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 45, g: 45, b: 241 } } }).png().toBuffer()
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  // up to the migration before the slots, an upload pinned then, and the slots' migration: it must count it
  const all = await loadMigrations()
  const c = await pool.connect()
  try {
    await migrateUp(c, all.filter((m) => m.id < '0030'))
    await c.query(`insert into qwoop.images (cid, thumb, source, uploader, created_at) values ($1, $2, 'upload', $3, now() - interval '2 days')`, [`bafkrei${'o'.repeat(52)}`, Buffer.alloc(10), A('P')])
    await migrateUp(c, all)
  } finally {
    c.release()
  }
  db = createDb(pool)
  const s = await createSession(db, WALLET, 'test', Buffer.alloc(32))
  cookie = `qwoop_session=${s.token}`
}, 60_000)

afterAll(async () => {
  await pool.end()
})

/** Pinata answers with `status` (200: pinned, else a failure); counts the files it got. */
function pinata(status = 200) {
  const o = { pinned: 0, status }
  const fetchFn: typeof fetch = async (input) => {
    if (String(input).startsWith('https://uploads.pinata.cloud/')) {
      if (o.status !== 200) return new Response('no', { status: o.status })
      o.pinned++
      return new Response(JSON.stringify({ data: { cid: CID_UP } }), { status: 200 })
    }
    return new Response('no', { status: 404 })
  }
  return { o, fetchFn }
}

async function uploadsApp(images: ImageService, caps: { perDay?: number; total?: number } = {}): Promise<FastifyInstance> {
  return buildApp({ db, algorand: AlgorandClient.defaultLocalNet(), images, funded: async () => true, config: { ...config, uploadsPerDayTotal: caps.perDay ?? 50, uploadsTotal: caps.total ?? 450 } })
}
const post = (app: FastifyInstance, body: Buffer, who = cookie) => app.inject({ method: 'POST', url: '/v1/me/image', payload: body, remoteAddress: nextIp(), headers: { origin: ORIGIN, 'content-type': 'image/png', cookie: who } })
const slots = async (uploader = WALLET) => (await db.selectFrom('image_uploads').select('state').where('uploader', '=', uploader).orderBy('created_at').execute()).map((r) => r.state)

describe('A1: the slots migration', () => {
  it('copies the uploads pinned before it, so they still count for the plan', async () => {
    expect(await db.selectFrom('image_uploads').select(['uploader', 'state']).execute()).toEqual([{ uploader: A('P'), state: 'pinned' }])
  })
})

describe('A1: image upload slots', () => {
  beforeEach(async () => {
    await db.deleteFrom('image_uploads').execute()
  })

  it('lets exactly the cap through when many uploads come at the same moment', async () => {
    const images = new ImageService(db, { pinataJwt: 'jwt' })
    const caps = { perWalletDay: 6, perDay: 50, total: 450 }
    const r = await Promise.all(Array.from({ length: 20 }, () => images.reserveUpload(WALLET, caps)))
    expect(r.filter((x) => 'id' in x)).toHaveLength(6)
    expect(r.filter((x) => 'full' in x && x.full === 'wallet')).toHaveLength(14)
    // the global caps, from many wallets at once
    await db.deleteFrom('image_uploads').execute()
    const many = await Promise.all(Array.from({ length: 12 }, (_, k) => images.reserveUpload(A(String.fromCharCode(65 + k)), { perWalletDay: 6, perDay: 50, total: 4 })))
    expect(many.filter((x) => 'id' in x)).toHaveLength(4)
    expect(many.filter((x) => 'full' in x && x.full === 'total')).toHaveLength(8)
    await db.deleteFrom('image_uploads').execute()
    const day = await Promise.all(Array.from({ length: 12 }, (_, k) => images.reserveUpload(A(String.fromCharCode(65 + k)), { perWalletDay: 6, perDay: 3, total: 450 })))
    expect(day.filter((x) => 'id' in x)).toHaveLength(3)
  })

  it('through the route: concurrent uploads of one wallet pin no more than its day allows', async () => {
    const { o, fetchFn } = pinata()
    const app = await uploadsApp(new ImageService(db, { pinataJwt: 'jwt', fetchFn }))
    try {
      const rs = await Promise.all(Array.from({ length: 10 }, () => post(app, png)))
      expect(rs.filter((r) => r.statusCode === 200)).toHaveLength(UPLOADS_PER_DAY)
      expect(rs.filter((r) => r.statusCode === 429).map((r) => r.json().error)).toEqual(Array(10 - UPLOADS_PER_DAY).fill('too_many_uploads'))
      expect(o.pinned).toBe(UPLOADS_PER_DAY)
      expect(await slots()).toEqual(Array(UPLOADS_PER_DAY).fill('pinned'))
    } finally {
      await app.close()
    }
  })

  it('counts a refused image against the wallet, not against the plan; gives the slot back when Pinata fails', async () => {
    const { o, fetchFn } = pinata(500)
    const app = await uploadsApp(new ImageService(db, { pinataJwt: 'jwt', fetchFn }), { perDay: 1, total: 1 })
    try {
      // Pinata down: 502, and the slot is free again
      expect((await post(app, png)).statusCode).toBe(502)
      expect(await slots()).toEqual([])
      // the bytes say PNG but do not decode: refused, and it counts for the wallet's day
      const broken = Buffer.concat([png.subarray(0, 16), Buffer.alloc(64)])
      expect((await post(app, broken)).json().error).toBe('not_an_image')
      // an animation too large for a logo: too_large (413), counted too
      const raw = Buffer.alloc(1100 * 1100 * 2).fill(0x80, 1100 * 1100) // two frames that differ
      const wide = await sharp(raw, { raw: { width: 1100, height: 2200, channels: 1, pageHeight: 1100 } }).webp({ lossless: true, effort: 0 }).toBuffer()
      const r = await app.inject({ method: 'POST', url: '/v1/me/image', payload: wide, remoteAddress: nextIp(), headers: { origin: ORIGIN, 'content-type': 'image/webp', cookie } })
      expect([r.statusCode, r.json().error]).toEqual([413, 'too_large'])
      expect(await slots()).toEqual(['refused', 'refused'])
      // the plan caps (1 a day, 1 ever) still have room: refused images reached no Pinata
      o.status = 200
      expect((await post(app, png)).statusCode).toBe(200)
      expect(await slots()).toEqual(['refused', 'refused', 'pinned'])
      // and now the plan is full for everyone
      const other = await createSession(db, A('O'), 'test', Buffer.alloc(32))
      const full = await post(app, png, `qwoop_session=${other.token}`)
      expect([full.statusCode, full.json().error]).toEqual([429, 'uploads_busy'])
    } finally {
      await app.close()
    }
  })

  it('stops a wallet whose refused tries filled its day, before anything is decoded', async () => {
    await db.insertInto('image_uploads').values(Array.from({ length: UPLOADS_PER_DAY }, (_, k) => ({ id: `00000000-0000-4000-8000-00000000000${k}`, uploader: WALLET, state: 'refused' as const }))).execute()
    const { o, fetchFn } = pinata()
    const app = await uploadsApp(new ImageService(db, { pinataJwt: 'jwt', fetchFn }))
    try {
      const r = await post(app, png)
      expect([r.statusCode, r.json().error]).toEqual([429, 'too_many_uploads'])
      expect(o.pinned).toBe(0)
    } finally {
      await app.close()
    }
  })
})

/** A node that answers what the test says; anything not given throws. */
function fakeAlgod(o: { params?: () => Promise<unknown>; box?: () => Promise<unknown> }) {
  const sp = { fee: 0n, minFee: 1000n, firstValid: 10n, lastValid: 1010n, genesisHash: new Uint8Array(32), genesisID: 'test', flatFee: false, consensusVersion: 'x' }
  return {
    getTransactionParams: () => ({ do: o.params ?? (async () => sp) }),
    getApplicationBoxByName: () => ({ do: o.box ?? (async () => ({ value: new Uint8Array() })) }),
  } as unknown as algosdk.Algodv2
}

describe('A3 and A6: the transaction builder', () => {
  const sender = A('S')
  let launched = false
  async function launch() {
    if (launched) return
    await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 0n, asset_id: 1_000n, creator: A('C'), name: 'Frog', unit_name: 'FROG', url: '', creator_deposit: 0n, launch_round: 1n, launch_txid: 'L0', launched_at: new Date(), status: 'window' }).execute()
    launched = true
  }
  const txApp = (algod: algosdk.Algodv2) => buildApp({ db, algorand: AlgorandClient.fromClients({ algod }), config: { ...config, factoryVersions: new Map([[FACTORY, '1.1' as const]]) } })
  const build = (app: FastifyInstance, ip = '10.7.7.7') => app.inject({ method: 'POST', url: '/v1/tx/deposit', remoteAddress: ip, headers: { origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify({ sender, launchId: '0', amount: '1000000' }) })

  it('builds at most two groups at once per IP, before any node call; the third is told to wait', async () => {
    await launch()
    const gates: (() => void)[] = []
    let asked = 0
    const sp = { fee: 0n, minFee: 1000n, firstValid: 10n, lastValid: 1010n, genesisHash: new Uint8Array(32), genesisID: 'test', flatFee: false }
    const app = await txApp(fakeAlgod({ params: () => ((asked++), new Promise((r) => gates.push(() => r(sp)))), box: async () => Promise.reject({ status: 500 }) }))
    try {
      const first = build(app)
      const second = build(app)
      while (gates.length < 2) await new Promise((r) => setTimeout(r, 5))
      const third = await build(app)
      expect([third.statusCode, third.json().error]).toEqual([429, 'rate_limited'])
      expect(asked).toBe(2)
      // another IP is not held up by this one
      const elsewhere = build(app, '10.7.7.8')
      while (gates.length < 3) await new Promise((r) => setTimeout(r, 5))
      gates.splice(0).forEach((g) => g())
      // the node failed reading a box (500, not 404): 503 busy, never "no box" (an MBR paid again)
      for (const r of await Promise.all([first, second, elsewhere])) expect([r.statusCode, r.json().error]).toEqual([503, 'busy'])
      // the slots are free again
      const again = build(app)
      while (gates.length < 1) await new Promise((r) => setTimeout(r, 5))
      gates.splice(0).forEach((g) => g())
      expect((await again).statusCode).toBe(503)
    } finally {
      await app.close()
    }
  })

  it('reads a 404 as "no box" and goes on to price it', async () => {
    await launch()
    const app = await txApp(fakeAlgod({ box: async () => Promise.reject({ status: 404, response: { status: 404 } }) }))
    try {
      const r = await build(app)
      // the fake node has no simulate: what matters is that the 404 was not a 503 busy
      expect(r.json().error).not.toBe('busy')
    } finally {
      await app.close()
    }
  })
})
