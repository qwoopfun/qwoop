import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp, recordMarketTrade } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { cleanDiscord } from '../src/routes/links.js'
import { createSession } from '../src/session.js'

/** Token links (website, X, Telegram, Discord) set by the token's creator, against a throwaway Postgres. */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const ORIGIN = 'http://localhost:3000'
const FACTORY = 7n
const LAUNCHER = algosdk.generateAccount().addr.toString() // launched KOI on Qwoop
const ASA_CREATOR = algosdk.generateAccount().addr.toString() // created OCAT outside Qwoop
const STRANGER = algosdk.generateAccount().addr.toString()
const FACTORY_ADDR = algosdk.getApplicationAddress(FACTORY).toString() // KOI's ASA creator: the factory
const KOI = 601n
const OCAT = 602n
const UNKNOWN = 699n

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-links-test' })
let db: QwoopDb
let app: FastifyInstance
const cookie: Record<string, string> = {}

const NONE = { website: null, x: null, telegram: null, discord: null }
const put = (who: string | null, asset: bigint, body: unknown) =>
  app.inject({ method: 'PUT', url: `/v1/tokens/${asset}/links`, headers: { ...(who ? { cookie: cookie[who] } : {}), origin: ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify(body) })
const get = (url: string) => app.inject({ method: 'GET', url })

beforeAll(async () => {
  await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  for (const who of [LAUNCHER, ASA_CREATOR, STRANGER, FACTORY_ADDR]) cookie[who] = `qwoop_session=${(await createSession(db, who, 'test', Buffer.alloc(32))).token}`
  await db.insertInto('market_assets').values([
    { asset_id: KOI, name: 'Lucky Amber Koi', unit_name: 'KOI', decimals: 6, total: '1000000000000000', creator: FACTORY_ADDR, manager: null, clawback: null, freeze: null },
    { asset_id: OCAT, name: 'Outside Cat', unit_name: 'OCAT', decimals: 8, total: '100', creator: ASA_CREATOR, manager: null, clawback: null, freeze: null },
  ]).execute()
  // OCAT trades on its own Tinyman pool: the Terminal has a page for it
  await recordMarketTrade(db, {
    txid: 'TX1', event_index: 0, app_id: 9n, round: 1_000n, intra_round_offset: 0, asset_id: OCAT, pool: 'O'.repeat(58), trader: STRANGER, side: 'buy',
    algo_micro: 1_000_000n, tokens: 10n, price_after: '0.1', block_time: new Date(), reserve_asset: 1_000n, reserve_algo: 200_000_000n, via: 'extern', signer: 'sig',
  })
  await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 3n, asset_id: KOI, creator: LAUNCHER, name: 'Lucky Amber Koi', unit_name: 'KOI', url: '', creator_deposit: 0n, launch_round: 1n, launch_txid: 'L', launched_at: new Date(), status: 'graduated' }).execute()
  await db.insertInto('curves').values({ factory_app_id: FACTORY, launch_id: 3n, token_reserve: 0n, price: '0.000001', last_round: 1n }).execute()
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

describe('cleanDiscord', () => {
  it('takes discord.gg and discord.com invites, and nothing else', () => {
    expect(cleanDiscord('discord.gg/qwoop')).toBe('https://discord.gg/qwoop')
    expect(cleanDiscord('https://discord.com/invite/Ab-12?event=1')).toBe('https://discord.gg/Ab-12')
    expect(cleanDiscord('https://www.discordapp.com/invite/abc/')).toBe('https://discord.gg/abc')
    expect(cleanDiscord('qwoop')).toBeNull()
    expect(cleanDiscord('https://discord.com/channels/1/2')).toBeNull()
    expect(cleanDiscord('https://discord.gg.evil.example/abc')).toBeNull()
    expect(cleanDiscord('javascript:alert(1)//discord.gg/abc')).toBeNull()
  })
})

describe('GET /v1/tokens/:assetId/links', () => {
  it('answers nulls and the editor before anything is set, and 404 for a token the API does not know', async () => {
    const r = await get(`/v1/tokens/${KOI}/links`)
    expect(r.statusCode).toBe(200)
    expect(r.headers['cache-control']).toContain('s-maxage=5')
    expect(r.json()).toEqual({ assetId: KOI.toString(), editor: LAUNCHER, links: NONE })
    expect((await get(`/v1/tokens/${OCAT}/links`)).json().editor).toBe(ASA_CREATOR)
    expect((await get(`/v1/tokens/${UNKNOWN}/links`)).statusCode).toBe(404)
  })
})

describe('PUT /v1/tokens/:assetId/links', () => {
  it('needs a session', async () => {
    expect((await put(null, KOI, { x: 'qwoopfun' })).statusCode).toBe(401)
  })

  it("lets a Qwoop launch's creator set them, cleaned, and serves them on every read of the token", async () => {
    const r = await put(LAUNCHER, KOI, { website: 'qwoop.fun/', x: 'https://x.com/qwoopfun?s=20', telegram: 't.me/qwoopfun', discord: 'https://discord.com/invite/qwoop' })
    expect(r.statusCode).toBe(200)
    const links = { website: 'https://qwoop.fun', x: 'qwoopfun', telegram: 'qwoopfun', discord: 'https://discord.gg/qwoop' }
    expect(r.json()).toEqual({ assetId: KOI.toString(), editor: LAUNCHER, links })
    expect((await get(`/v1/tokens/${KOI}/links`)).json().links).toEqual(links)
    expect((await get(`/v1/launches/3?factory=${FACTORY}`)).json().links).toEqual(links)
  })

  it("refuses anyone else: a stranger, and the ASA's creator of a Qwoop launch (the factory)", async () => {
    const r = await put(STRANGER, KOI, { x: 'scam' })
    expect(r.statusCode).toBe(403)
    expect(r.json()).toMatchObject({ error: 'not_creator' })
    expect((await put(FACTORY_ADDR, KOI, { x: 'scam' })).statusCode).toBe(403)
    expect((await put(LAUNCHER, OCAT, { x: 'scam' })).statusCode).toBe(403)
    expect((await put(LAUNCHER, UNKNOWN, { x: 'scam' })).statusCode).toBe(404)
    expect((await get(`/v1/tokens/${KOI}/links`)).json().links.x).toBe('qwoopfun')
  })

  it('refuses bad values with 400 and keeps what was stored', async () => {
    const bad = async (body: unknown) => (await put(LAUNCHER, KOI, body)).json() as { error: string }
    expect((await put(LAUNCHER, KOI, { website: 'http://user:pw@evil.example' })).statusCode).toBe(400)
    expect(await bad({ website: 'not a site' })).toMatchObject({ error: 'bad_website' })
    expect(await bad({ x: 'way_too_long_handle_here' })).toMatchObject({ error: 'bad_x' })
    expect(await bad({ telegram: 'https://t.me/+AbCdEf123' })).toMatchObject({ error: 'bad_telegram' })
    expect(await bad({ discord: 'https://evil.example/discord.gg/abc' })).toMatchObject({ error: 'bad_discord' })
    expect(await bad({ x: 42 })).toMatchObject({ error: 'bad_links' })
    expect((await get(`/v1/tokens/${KOI}/links`)).json().links).toMatchObject({ website: 'https://qwoop.fun', x: 'qwoopfun' })
  })

  it('clears a field with an empty string or null, and keeps the ones left out', async () => {
    const r = await put(LAUNCHER, KOI, { discord: '', telegram: null })
    expect(r.statusCode).toBe(200)
    expect(r.json().links).toEqual({ website: 'https://qwoop.fun', x: 'qwoopfun', telegram: null, discord: null })
  })

  it("lets the ASA's creator set the links of a token launched outside Qwoop, shown on its Terminal page", async () => {
    expect((await put(ASA_CREATOR, OCAT, { x: '@outsidecat' })).statusCode).toBe(200)
    expect((await put(STRANGER, OCAT, { x: 'scam' })).statusCode).toBe(403)
    expect((await get(`/v1/tokens/${OCAT}/links`)).json().links).toEqual({ ...NONE, x: 'outsidecat' })
    const t = await get(`/v1/market/tokens/${OCAT}`)
    expect(t.statusCode).toBe(200)
    expect(t.json().token.links).toEqual({ ...NONE, x: 'outsidecat' })
  })

  it('stops serving the links of a wallet that was banned', async () => {
    await db.updateTable('accounts').set({ banned_at: new Date() }).where('address', '=', ASA_CREATOR).execute()
    expect((await get(`/v1/tokens/${OCAT}/links`)).json().links).toEqual(NONE)
    // a banned wallet's session no longer counts
    expect((await put(ASA_CREATOR, OCAT, { x: 'again' })).statusCode).toBe(401)
  })

  it('serves links the team set in the database (no wallet behind them)', async () => {
    await db.updateTable('token_links').set({ updated_by: null }).where('asset_id', '=', OCAT).execute()
    expect((await get(`/v1/tokens/${OCAT}/links`)).json().links).toEqual({ ...NONE, x: 'outsidecat' })
  })
})
