import { randomUUID } from 'node:crypto'
import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { POOL_BOOTSTRAP_FUNDING, launchPrice, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal, graduate } from '../../../contracts/deploy/deploy'
import { QwoopIndexer } from '../../indexer/src/indexer.js'
import { buildApp } from '../src/app.js'
import { housekeeping } from '../src/housekeeping.js'
import { splitTerminalFee } from '../src/callRewards.js'
import { chainFor, ensureCode } from '../src/referrals.js'
import { curveBoxName } from '../src/routes/tx.js'
import { Sponsor } from '../src/sponsor.js'

/**
 * The API against LocalNet and a throwaway Postgres (the same setup as the indexer's tests): every
 * group is built by the API, signed here like a wallet would, and submitted through the API.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)
const ORIGIN = 'http://localhost:3000'
/** The first-buy tests ask from their own IP: the per-IP limit of 30 groups a minute is real. */
const FIRST_BUY_IP = '192.0.2.10'
/** The launch race test asks from its own IP too. */
const RACE_IP = '192.0.2.11'
const LINKS_IP = '192.0.2.13'
const REKEY_IP = '192.0.2.14'

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-api-test' })
let db: QwoopDb
let dispenser: Signer
let d: Deployment
let tinyman: bigint
let qi: QwoopIndexer
let app: FastifyInstance
let sponsor: Sponsor
let sponsorAcct: algosdk.Account
let treasuryAddr: string
/** The API's config, kept so a test can turn the $QWOOP holders' discount on (tx.ts reads it per trade). */
let apiConfig: Parameters<typeof buildApp>[0]['config']

type Json = Record<string, unknown>
let tick = 0
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `api tick ${tick++}` })
}
async function wallet(amount: bigint): Promise<algosdk.Account> {
  const a = algosdk.generateAccount()
  await algorand.send.payment({ sender: dispenser, receiver: a.addr, amount: microAlgo(amount) })
  return a
}
async function syncToChain(): Promise<void> {
  const target = BigInt((await algod.status().do()).lastRound)
  for (let i = 0; i < 100; i++) {
    await qi.syncOnce()
    if ((await qi.watermark()) >= target) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`indexer did not reach round ${target}`)
}
const balance = async (a: algosdk.Account) => (await algod.accountInformation(a.addr).do()).amount

/** `remote`: the client IP (the per-IP rate limits are real; the default is the loopback). */
async function post(url: string, payload: unknown, headers: Record<string, string> = {}, remote?: string): Promise<{ status: number; body: Json; headers: Record<string, unknown> }> {
  const r = await app.inject({ method: 'POST', url, payload: payload as Json, headers: { origin: ORIGIN, ...headers }, ...(remote ? { remoteAddress: remote } : {}) })
  return { status: r.statusCode, body: r.json() as Json, headers: r.headers }
}
async function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Json; headers: Record<string, unknown> }> {
  const r = await app.inject({ method: 'GET', url, headers })
  return { status: r.statusCode, body: r.json() as Json, headers: r.headers }
}

/** What a wallet does: signs the transactions at signIndexes, in order. */
function sign(q: Json, who: algosdk.Account): string[] {
  const txns = q.txns as string[]
  return (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64')).signTxn(who.sk)).toString('base64'))
}
async function quote(method: string, body: Json, remote?: string): Promise<Json> {
  const r = await post(`/v1/tx/${method}`, body, {}, remote)
  if (r.status !== 200) throw new Error(`${method}: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body
}
async function run(method: string, body: Json, who: algosdk.Account, remote?: string): Promise<Json> {
  const q = await quote(method, { sender: who.addr.toString(), ...body }, remote)
  const r = await post('/v1/tx/submit', { quoteId: q.quoteId, signed: sign(q, who) }, {}, remote)
  if (r.status !== 200) throw new Error(`${method} submit: ${r.status} ${JSON.stringify(r.body)}`)
  return { ...r.body, quote: q }
}

/** An account rekeyed to a new key, before it ever used Qwoop: the key signs, the address stays the sender. */
async function rekeyedWallet(amount: bigint): Promise<{ address: string; key: algosdk.Account; oldKey: algosdk.Account }> {
  const a = await wallet(amount)
  const key = algosdk.generateAccount()
  const t = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: a.addr, receiver: a.addr, amount: 0, rekeyTo: key.addr, suggestedParams: await algod.getTransactionParams().do() })
  await algod.sendRawTransaction(t.signTxn(a.sk)).do()
  await algosdk.waitForConfirmation(algod, t.txID(), 5)
  return { address: a.addr.toString(), key, oldKey: a }
}

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  dispenser = await algorand.account.localNetDispenser()
  const deployer = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: deployer, amount: algo(100) })
  const startRound = BigInt((await algod.status().do()).lastRound)
  tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  const treasury = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: treasury, amount: algo(1) })
  treasuryAddr = treasury.toString()
  d = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman, nfdRegistry: 0n })
  qi = new QwoopIndexer({ db, algod, indexer: algorand.client.indexer, apps: { factories: [d.factory.appId], buyback: d.buyback.appId, tinyman }, startRound, maxIndexerRoundsToSync: 1_000 })

  sponsorAcct = await wallet(algo(10).microAlgo)
  sponsor = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) })
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  apiConfig = { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, secureCookies: false, ipSalt: 'test-salt' }
  app = await buildApp({ db, algorand, sponsor, config: apiConfig })
}, 300_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('the API on LocalNet', () => {
  let creator: algosdk.Account
  let buyer: algosdk.Account
  let launchId: bigint
  let asset: bigint
  let launchFee: bigint

  it('answers with the security headers and the status', async () => {
    const r = await get('/v1/status')
    expect(r.status).toBe(200)
    expect(r.headers['strict-transport-security']).toContain('max-age=31536000')
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin')
    expect(r.headers['permissions-policy']).toContain('camera=()')
    expect((r.body.sponsor as Json).enabled).toBe(true)
    // what an uptime monitor reads
    expect(r.body).toHaveProperty('heartbeatAgeSeconds')
    expect(r.body).toHaveProperty('lagRounds')
  })

  it('launches a token through a sponsored group: the creator pays the launch cost, not the network fee', async () => {
    creator = await wallet(algo(100).microAlgo)
    const before = await balance(creator)
    launchId = (await d.factory.state.global.launches()) ?? 0n
    const cost = (await d.factory.send.launchCost({ args: { creatorBuy: 0n } })).return!
    const r = await run('launch', { name: 'Api Test', unitName: 'APIT', url: 'ipfs://bafytest', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: '0', thesis: 'Built by the API.' }, creator)
    expect(r.state).toBe('confirmed')
    expect(r.sponsored).toBe(true)
    launchFee = BigInt((r.quote as Json).feeMicro as string)
    expect((r.events as Json[]).map((e) => e.name)).toEqual(['Launched'])
    asset = BigInt(r.result as string)
    expect(asset).toBeGreaterThan(0n)
    expect((r.events as Json[]).some((e) => e.name === 'Launched')).toBe(true)
    // exactly the launch cost left the creator's account: the fee came from the sponsor
    expect(before - (await balance(creator))).toBe(cost)
    await syncToChain()
    const l = await get(`/v1/launches/${launchId}`)
    expect(l.status).toBe(200)
    expect((l.body.launch as Json).ticker).toBe('APIT')
    const theses = await get(`/v1/launches/${launchId}/theses?minAlgo=0`)
    expect((theses.body.theses as Json[]).map((t) => t.body)).toContain('Built by the API.')
    // the public moderation log hides a thesis while its latest hide/unhide is a hide (new URLs: the read cache keeps answers 2 s)
    const txid = (theses.body.theses as Json[]).find((t) => t.body === 'Built by the API.')!.txid as string
    const shown = async (minAlgo: number) => ((await get(`/v1/launches/${launchId}/theses?minAlgo=${minAlgo}`)).body.theses as Json[]).map((t) => t.txid)
    await db.insertInto('moderation').values({ target: 'thesis', target_id: txid, action: 'hide', reason: 'test', moderator: creator.addr.toString(), created_at: new Date(Date.now() - 60_000) }).execute()
    expect(await shown(1)).not.toContain(txid)
    await db.insertInto('moderation').values({ target: 'thesis', target_id: txid, action: 'unhide', reason: 'test', moderator: creator.addr.toString(), created_at: new Date() }).execute()
    expect(await shown(2)).toContain(txid)
  })

  it('deposits into the Window, with the deposit box paid on the first deposit', async () => {
    buyer = await wallet(algo(3_000).microAlgo)
    const r = await run('deposit', { launchId: launchId.toString(), amount: algo(5).microAlgo.toString() }, buyer)
    expect(r.state).toBe('confirmed')
    expect(BigInt(r.result as string)).toBe(algo(5).microAlgo)
    const second = await run('deposit', { launchId: launchId.toString(), amount: algo(2).microAlgo.toString() }, buyer)
    expect(BigInt(second.result as string)).toBe(algo(7).microAlgo)
  })

  it('refuses a buy while the Window is open, with the contract message', async () => {
    const r = await post('/v1/tx/buy', { sender: buyer.addr.toString(), launchId: launchId.toString(), algoIn: algo(5).microAlgo.toString() })
    expect(r.status).toBe(422)
    expect(r.body.message).toBe('window open: use deposit')
  })

  it("launches with the creator's first buy: bought in the launch call at the start price, locked, the op-up in the fee", async () => {
    const maker = await wallet(CAP + algo(20).microAlgo)
    const before = await balance(maker)
    const id = (await d.factory.state.global.launches()) ?? 0n
    const cost = (await d.factory.send.launchCost({ args: { creatorBuy: CAP } })).return!
    const body = { name: 'First Buy', unitName: 'FRST', url: 'ipfs://bafyfirst', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: CAP.toString(), thesis: 'I buy first, at the start price.' }
    const r = await run('launch', body, maker, FIRST_BUY_IP)
    expect(r.state).toBe('confirmed')
    expect(r.sponsored).toBe(true)
    // the quote inside the launch needs one inner op-up call, paid from the group's fee credit
    expect(BigInt((r.quote as Json).feeMicro as string)).toBe(launchFee + 1_000n)
    // exactly launchCost(CAP) left the creator's account, the cap included: the sponsor paid the fee
    expect(before - (await balance(maker))).toBe(cost)
    const events = r.events as Json[]
    expect(events.map((e) => e.name)).toEqual(['Launched', 'CreatorBought'])
    const q = C.quoteCreatorBuy(P, F, CAP)
    expect(events[0]).toMatchObject({ creatorBuy: CAP.toString() })
    expect(events[1]).toMatchObject({ creator: maker.addr.toString(), algo: q.algoSpent.toString(), tokens: q.tokensOut.toString(), realAlgo: q.next.realAlgo.toString() })

    await syncToChain()
    const l = (await get(`/v1/launches/${id}`)).body.launch as Json
    expect(l).toMatchObject({ status: 'window', creatorBuy: CAP.toString(), creatorBuyTokens: q.tokensOut.toString(), trades: 1 })
    // the first buy moved the curve before the window: the price shows it
    expect(Number(l.price)).toBeGreaterThan(launchPrice())
    expect(l.change24hBps as number).toBeGreaterThan(0)
    const holders = (await get(`/v1/launches/${id}/holders`)).body.holders as Json[]
    expect(holders.find((h) => h.address === maker.addr.toString())).toMatchObject({ isCreator: true, inApp: '0', locked: q.tokensOut.toString() })
    const trades = (await get(`/v1/launches/${id}/trades?limit=5`)).body.trades as Json[]
    expect(trades.map((t) => [t.phase, t.side, t.trader])).toEqual([['curve', 'buy', maker.addr.toString()]])
    // and the creator cannot also deposit in the window
    const dep = await post('/v1/tx/deposit', { sender: maker.addr.toString(), launchId: id.toString(), amount: algo(1).microAlgo.toString() }, {}, FIRST_BUY_IP)
    expect(dep.status).toBe(422)
    expect(dep.body.message).toBe('the creator buys at launch')
    // the first launch keeps no first buy
    expect((await get(`/v1/launches/${launchId}`)).body.launch).toMatchObject({ creatorBuy: '0', creatorBuyTokens: null })
  })

  it("passes the site's own guard: the launch group the API composes from the form's exact body, first buy at the cap", async () => {
    // the browser modules read their network and app ids from NEXT_PUBLIC_* when they load
    process.env.NEXT_PUBLIC_QWOOP_NETWORK = 'localnet'
    const { checkGroup } = await import('../../web/lib/guard')
    const { intentFor } = await import('../../web/lib/txGuard')
    const maker = await wallet(CAP + algo(20).microAlgo)
    const image = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    const name = '  Șoarecele Țânțar Ăîâ șț '
    expect(Buffer.byteLength(name.trim(), 'utf8')).toBe(32)
    // what LaunchForm sends (apps/web/components/LaunchForm.tsx submit), the About with an emoji and a new line
    const body = {
      name: name.trim(),
      unitName: 'soar'.toUpperCase(),
      url: image.trim(),
      metadataHash: Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(image.trim()))).toString('base64'),
      creatorBuy: CAP.toString(),
      falcon: false,
      thesis: 'Mice first 🐭\nthen the moon.',
    }
    const q = await quote('launch', { sender: maker.addr.toString(), ...body }, '192.0.2.12')
    expect(q.sponsored).toBe(true)
    const group = (q.txns as string[]).map((b) => new Uint8Array(Buffer.from(b, 'base64')))
    const intent = await intentFor('launch', body, undefined, group)
    const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
    const apps = { factories: [d.factory.appId], rewards: null, tinyman, buyback: d.buyback.appId }
    expect(() => checkGroup(group, q.signIndexes as number[], maker.addr.toString(), apps, true, undefined, { intent, genesisHash })).not.toThrow()
    // and the guarded group lands as built
    const r = await post('/v1/tx/submit', { quoteId: q.quoteId, signed: sign(q, maker) }, {}, '192.0.2.12')
    expect(r.status).toBe(200)
    expect(r.body.state).toBe('confirmed')
    expect((r.body.events as Json[]).map((e) => e.name)).toEqual(['Launched', 'CreatorBought'])
    const params = await algod.getAssetByID(BigInt(r.body.result as string)).do()
    expect(params.params.name).toBe(body.name)
    expect(params.params.unitName).toBe('SOAR')
  })

  it('lands a launch quoted before another launch confirmed: the group names the next curve boxes, the id comes from the event', async () => {
    const a = await wallet(algo(30).microAlgo)
    const b = await wallet(algo(30).microAlgo)
    const n = (await d.factory.state.global.launches()) ?? 0n
    const body = (name: string, unitName: string) => ({ name, unitName, url: 'ipfs://bafyrace', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: '0' })
    const qa = await quote('launch', { sender: a.addr.toString(), ...body('Race A', 'RACEA') }, RACE_IP)
    // the launch call names c||N ... c||N+7, within the 8 references one call may hold
    const call = (qa.txns as string[]).map((t) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64'))).find((t) => t.applicationCall?.appIndex === d.factory.appId)!.applicationCall!
    expect(call.accounts.length + call.foreignApps.length + call.foreignAssets.length + call.boxes.length).toBeLessThanOrEqual(8)
    expect(call.boxes.map((x) => Buffer.from(x.name).toString('hex'))).toEqual(Array.from({ length: 8 }, (_, k) => Buffer.from(curveBoxName(n + BigInt(k))).toString('hex')))
    // B launches and confirms while A is still signing: B takes id N
    const rb = await run('launch', body('Race B', 'RACEB'), b, RACE_IP)
    expect((rb.events as Json[])[0]).toMatchObject({ name: 'Launched', launchId: n.toString() })
    // A's group, built for N, still lands, as launch N+1, with the ASA the call returned
    const ra = await post('/v1/tx/submit', { quoteId: qa.quoteId, signed: sign(qa, a) }, {}, RACE_IP)
    expect(ra.status).toBe(200)
    expect((ra.body.events as Json[])[0]).toMatchObject({ name: 'Launched', launchId: (n + 1n).toString(), asset: ra.body.result, creator: a.addr.toString() })
    expect((await d.factory.send.getCurve({ args: { launchId: n + 1n } })).return?.asset).toBe(BigInt(ra.body.result as string))
  })

  it("saves the launch form's website and socials on the new token when the launch confirms, and refuses a bad link before anything is built", async () => {
    const maker = await wallet(algo(30).microAlgo)
    const base = { name: 'Linked', unitName: 'LINK', url: 'ipfs://bafylinks', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: '0' }
    const bad = await post('/v1/tx/launch', { sender: maker.addr.toString(), ...base, links: { telegram: 'abc' } }, {}, LINKS_IP)
    expect(bad.status).toBe(422)
    expect(bad.body.message).toMatch(/Telegram link is a public username/)
    const r = await run('launch', { ...base, links: { website: 'https://linked.example', x: '@linked_x', telegram: 't.me/linked_group', discord: '' } }, maker, LINKS_IP)
    const asset = BigInt(r.result as string)
    const row = await db.selectFrom('token_links').selectAll().where('asset_id', '=', asset).executeTakeFirstOrThrow()
    expect(row).toMatchObject({ website: 'https://linked.example', x: 'linked_x', telegram: 'linked_group', discord: null, updated_by: maker.addr.toString() })
  })

  it('refuses a first buy below the minimum or above the cap with the contract message, and the old field name', async () => {
    // enough for the launch fee and the cap: the payment goes through, and the contract refuses
    const maker = await wallet(CAP + algo(20).microAlgo)
    const base = { sender: maker.addr.toString(), name: 'Bad Buy', unitName: 'BAD', url: 'ipfs://bafybad', metadataHash: Buffer.alloc(32).toString('base64') }
    const low = await post('/v1/tx/launch', { ...base, creatorBuy: (C.MIN_WINDOW_DEPOSIT - 1n).toString() }, {}, FIRST_BUY_IP)
    expect([low.status, low.body.message]).toEqual([422, 'buy below minimum'])
    const high = await post('/v1/tx/launch', { ...base, creatorBuy: (CAP + 1n).toString() }, {}, FIRST_BUY_IP)
    expect([high.status, high.body.message]).toEqual([422, 'creator buy cap'])
    const old = await post('/v1/tx/launch', { ...base, creatorDeposit: '0' }, {}, FIRST_BUY_IP)
    expect(old.status).toBe(422)
    expect(old.body.message).toMatch(/launch form has changed/)
  })

  it('buys on the curve after the Window: exact quote, slippage floor, and the window share claimed on the way', async () => {
    for (let i = 0; i < Number(C.WINDOW_ROUNDS) + 1; i++) await nextRound()
    const q = await quote('buy', { sender: buyer.addr.toString(), launchId: launchId.toString(), algoIn: algo(10).microAlgo.toString(), slippageBps: 200 })
    expect(q.sponsored).toBe(true)
    expect(q.userFeeMicro).toBe('0')
    const expected = BigInt(q.expectedOut as string)
    expect(BigInt(q.minOut as string)).toBe((expected * 9_800n) / 10_000n)
    // the sponsor's record starts at submit, once the signatures matched (A3, 16 Dec), not at the quote
    const requests = async () => (await db.selectFrom('sponsor_requests').select(['state', 'method']).where('quote_id', '=', q.quoteId as string).execute())
    expect(await requests()).toEqual([])
    const r = await post('/v1/tx/submit', { quoteId: q.quoteId, signed: sign(q, buyer) })
    expect(r.status).toBe(200)
    expect(await requests()).toEqual([{ state: 'confirmed', method: 'buy' }])
    expect(BigInt(r.body.result as string)).toBe(expected)
    // the window share was claimed by the same group
    const names = (r.body.events as Json[]).map((e) => e.name)
    expect(names).toContain('WindowClaimed')
    expect(names).toContain('Traded')
    // the public quote agrees with the builder once the indexer has the new state
    await syncToChain()
    const pq = await get(`/v1/quote?launchId=${launchId}&side=buy&amount=${algo(3).microAlgo}`)
    const bq = await quote('buy', { sender: buyer.addr.toString(), launchId: launchId.toString(), algoIn: algo(3).microAlgo.toString() })
    expect(pq.body.tokensOut).toBe(bq.expectedOut)
  })

  it('builds the group unsponsored when the sponsor is drained, instead of failing every group', async () => {
    // an account that was never funded: nothing above its minimum balance
    const dry = algosdk.generateAccount()
    const drained = await buildApp({ db, algorand, sponsor: new Sponsor(db, algorand, { addr: dry.addr, sign: (t) => t.signTxn(dry.sk) }), config: app.deps.config })
    try {
      const r = await drained.inject({ method: 'POST', url: '/v1/tx/buy', payload: { sender: buyer.addr.toString(), launchId: launchId.toString(), algoIn: algo(5).microAlgo.toString() }, headers: { origin: ORIGIN } })
      expect(r.statusCode).toBe(200)
      expect(r.json()).toMatchObject({ sponsored: false, reason: 'sponsor_low_balance' })
      expect(BigInt((r.json() as Json).userFeeMicro as string)).toBeGreaterThanOrEqual(2_000n)
      const st = (await drained.inject({ method: 'GET', url: '/v1/status' })).json() as Json
      expect((st.sponsor as Json).enabled).toBe(false)
    } finally {
      await drained.close()
    }
  })

  it('does not sponsor a trade under 1 ALGO: the user pays the fee on the same group', async () => {
    const before = await balance(buyer)
    const r = await run('buy', { launchId: launchId.toString(), algoIn: '500000' }, buyer)
    const q = r.quote as Json
    expect(q.sponsored).toBe(false)
    expect(q.reason).toBe('trade_below_minimum')
    expect(BigInt(q.userFeeMicro as string)).toBeGreaterThanOrEqual(2_000n)
    expect(before - (await balance(buyer))).toBe(500_000n + BigInt(q.userFeeMicro as string))
  })

  it('refuses a group that was changed after it was built, and a quote used twice', async () => {
    const q = await quote('buy', { sender: buyer.addr.toString(), launchId: launchId.toString(), algoIn: algo(2).microAlgo.toString() })
    // a sponsored quote leaves no row until its signatures match (A3, 16 Dec): building costs no write
    const requests = async () => (await db.selectFrom('sponsor_requests').select('state').where('quote_id', '=', q.quoteId as string).execute()).map((x) => x.state)
    expect(await requests()).toEqual([])
    const txns = q.txns as string[]
    const signIdx = q.signIndexes as number[]
    // the "wallet" signs a payment of 1 microAlgo more than the API built
    const forged = signIdx.map((i) => {
      const t = algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64'))
      if (t.payment) {
        const enc = t.toEncodingData()
        enc.set('amt', t.payment.amount + 1n)
        return Buffer.from(algosdk.Transaction.fromEncodingData(enc).signTxn(buyer.sk)).toString('base64')
      }
      return Buffer.from(t.signTxn(buyer.sk)).toString('base64')
    })
    expect((await post('/v1/tx/submit', { quoteId: q.quoteId, signed: forged })).body.error).toBe('signed_txn_mismatch')
    expect(await requests()).toEqual([])
    // another account's signature over the right bytes is rejected by algod, and costs nothing
    const other = algosdk.generateAccount()
    const wrong = await post('/v1/tx/submit', { quoteId: q.quoteId, signed: sign(q, other) })
    expect(wrong.status).toBe(422)
    expect(await requests()).toEqual(q.sponsored === true ? ['rejected'] : [])
    expect((await post('/v1/tx/submit', { quoteId: q.quoteId, signed: sign(q, buyer) })).body.error).toBe('quote_expired')
  })

  it('sells, and refuses a sell above the balance with the contract message', async () => {
    const held = (await d.factory.send.balanceOf({ args: { launchId, holder: buyer.addr.toString() } })).return!
    const tooMuch = await post('/v1/tx/sell', { sender: buyer.addr.toString(), launchId: launchId.toString(), tokensIn: (held + 1n).toString() })
    expect(tooMuch.status).toBe(422)
    expect(tooMuch.body.message).toBe('insufficient balance')
    const r = await run('sell', { launchId: launchId.toString(), tokensIn: (held / 4n).toString(), thesis: 'Taking a quarter off.' }, buyer)
    expect(r.state).toBe('confirmed')
    expect(BigInt(r.result as string)).toBe(BigInt((r.quote as Json).expectedOut as string))
  })

  it('gives the feed the same safety score as the token page', async () => {
    await syncToChain()
    const detail = (await get(`/v1/launches/${launchId}`)).body.safety as Json
    const row = ((await get('/v1/launches?sort=new')).body.launches as Json[]).find((l) => l.launchId === launchId.toString())!
    expect(row.safety).toEqual({ score: detail.score, level: detail.level })
    const byCap = await get('/v1/launches?sort=mcap')
    expect(byCap.status).toBe(200)
    expect((byCap.body.launches as Json[]).some((l) => l.launchId === launchId.toString())).toBe(true)
  })

  it('gives the coins table every interval: change, volume, traders and txns from the trades, the ATH from the candles', async () => {
    await syncToChain()
    const rows = (await get('/v1/launches?sort=last_trade&spark=5m')).body.launches as Json[]
    // the launch with the latest trade comes first (LocalNet block times can tie with the other
    // launch's first buy: then the newer launch goes first), and the spark covers the asked interval
    const row = rows.find((l) => l.launchId === launchId.toString())!
    expect(rows.every((l) => (l.lastTradeAt as number) <= (rows[0]!.lastTradeAt as number))).toBe(true)
    expect(row.lastTradeAt).toBe(rows[0]!.lastTradeAt)
    expect(row.sparkInterval).toBe('5m')
    expect(((await get('/v1/launches?sort=new')).body.launches as Json[])[0]!.sparkInterval).toBe('24h')
    expect((await get('/v1/launches?spark=2m')).status).toBe(400)
    const stats = row.stats as Record<'5m' | '1h' | '6h' | '24h', { changeBps: number; volume: string; traders: number; txns: number }>
    // the same numbers straight from the trades table
    const truth = (await sql<{ v: string; n: number; w: number }>`
      select coalesce(sum(algo_micro), 0)::text as v, count(*)::int as n, count(distinct trader)::int as w
      from qwoop.trades where factory_app_id = ${d.factory.appId.toString()}::bigint and launch_id = ${launchId.toString()}::bigint and block_time >= now() - interval '24 hours'`.execute(db)).rows[0]!
    expect(stats['24h']).toMatchObject({ volume: truth.v, txns: truth.n, traders: truth.w })
    // the window settlement, two buys and a sell, by one wallet (the settlement has no trader)
    expect(truth.n).toBe(4)
    expect(truth.w).toBe(1)
    expect(stats['24h'].changeBps).toBe(row.change24hBps)
    const ivs = ['5m', '1h', '6h', '24h'] as const
    for (let i = 1; i < ivs.length; i++) {
      expect(BigInt(stats[ivs[i - 1]!].volume)).toBeLessThanOrEqual(BigInt(stats[ivs[i]!].volume))
      expect(stats[ivs[i - 1]!].txns).toBeLessThanOrEqual(stats[ivs[i]!].txns)
      expect(stats[ivs[i - 1]!].traders).toBeLessThanOrEqual(stats[ivs[i]!].traders)
    }
    // the ATH is the highest candle, never below the market cap now
    const high = (await sql<{ h: string }>`select max(high)::text as h from qwoop.candles where factory_app_id = ${d.factory.appId.toString()}::bigint and launch_id = ${launchId.toString()}::bigint`.execute(db)).rows[0]!.h
    const supply = Number(P.supply) / 1e6
    expect(Number(row.athMarketCap)).toBeCloseTo(Math.max(Number(high) * supply, Number(row.marketCap)), 3)
    expect(Number(row.athMarketCap)).toBeGreaterThanOrEqual(Number(row.marketCap))
  })

  it('trims the tables that only grow: expired nonces go, live ones stay', async () => {
    const addr = algosdk.generateAccount().addr.toString()
    await db.insertInto('auth_nonces').values([
      { nonce: 'expired-nonce-0123456789abcdef', address: addr, domain: 'localhost', issued_at: new Date(Date.now() - 7_200_000), expires_at: new Date(Date.now() - 3_600_000) },
      { nonce: 'live-nonce-0123456789abcdefghij', address: addr, domain: 'localhost', expires_at: new Date(Date.now() + 600_000) },
    ]).execute()
    const r = await housekeeping(db)
    expect(r.nonces).toBeGreaterThanOrEqual(1n)
    const left = await db.selectFrom('auth_nonces').select('nonce').where('address', '=', addr).execute()
    expect(left.map((x) => x.nonce)).toEqual(['live-nonce-0123456789abcdefghij'])
  })

  it('buys and sells on the curve from a rekeyed account: its auth key signs', async () => {
    const r = await rekeyedWallet(algo(50).microAlgo)
    const buy = await run('buy', { sender: r.address, launchId: launchId.toString(), algoIn: algo(5).microAlgo.toString() }, r.key, REKEY_IP)
    expect(buy.state).toBe('confirmed')
    const held = (await d.factory.send.balanceOf({ args: { launchId, holder: r.address } })).return!
    expect(held).toBe(BigInt(buy.result as string))
    // the account's old key no longer signs for it: the node refuses the group
    const q = await quote('sell', { sender: r.address, launchId: launchId.toString(), tokensIn: held.toString() }, REKEY_IP)
    const wrong = await post('/v1/tx/submit', { quoteId: q.quoteId, signed: sign(q, r.oldKey) }, {}, REKEY_IP)
    expect([wrong.status, wrong.body.error]).toEqual([422, 'rejected'])
    const sell = await run('sell', { sender: r.address, launchId: launchId.toString(), tokensIn: held.toString() }, r.key, REKEY_IP)
    expect(sell.state).toBe('confirmed')
  })

  it('graduates, then trades on Tinyman through the same endpoints and claims the tokens with the opt-in in the group', async () => {
    const s = (await d.factory.send.getCurve({ args: { launchId } })).return!
    const toComplete = C.grossForNet(P.targetAlgo - s.realAlgo, F.feeBps) + algo(10).microAlgo
    const whale = await wallet(toComplete + algo(100).microAlgo)
    // a group this large is above the sponsor's per-trade fee cap? no: fees do not grow with the amount
    const big = await run('buy', { launchId: launchId.toString(), algoIn: toComplete.toString(), slippageBps: 5_000 }, whale)
    expect((big.events as Json[]).map((e) => e.name)).toContain('CurveCompleted')
    const keeper = algorand.account.random()
    await algorand.send.payment({ sender: dispenser, receiver: keeper, amount: algo(20) })
    await graduate(algorand, d.factory, keeper, launchId, tinyman)
    await syncToChain()
    expect(((await get(`/v1/launches/${launchId}`)).body.launch as Json).status).toBe('graduated')

    // the buyer claims the curve tokens to the wallet: the API adds the ASA opt-in
    const claim = await run('claimTokens', { launchId: launchId.toString() }, buyer)
    expect(claim.state).toBe('confirmed')
    expect((claim.quote as Json).signIndexes).toEqual([0, 1])
    const inWallet = (await algod.accountAssetInformation(buyer.addr, asset).do()).assetHolding?.amount ?? 0n
    expect(inWallet).toBe(BigInt(claim.result as string))

    // a pool buy by a new wallet: opt-in + payment + swap, the output from the simulated swap. The
    // buyer (who holds the token) wrote a call on it, and the new wallet liked it: call rewards
    const fresh = await wallet(algo(50).microAlgo)
    await db.insertInto('accounts').values([{ address: buyer.addr.toString() }, { address: fresh.addr.toString() }]).onConflict((c) => c.doNothing()).execute()
    const callId = randomUUID()
    await db.insertInto('posts').values({ id: callId, factory_app_id: d.factory.appId, launch_id: launchId, author: buyer.addr.toString(), parent_id: null, body: 'Graduated, LP locked.' }).execute()
    await db.insertInto('reactions').values({ post_id: callId, address: fresh.addr.toString(), kind: 'like' }).execute()
    const before = { author: await balance(buyer), treasury: (await algod.accountInformation(treasuryAddr).do()).amount }
    const pb = await run('buy', { launchId: launchId.toString(), algoIn: algo(5).microAlgo.toString(), thesis: 'Bought on the pool.' }, fresh)
    expect(pb.state).toBe('confirmed')
    // opt-in, payment to the pool, swap, the Terminal fee (1% of the 5 ALGO): QwoopBuyback, the treasury, the call's author
    expect((pb.quote as Json).signIndexes).toEqual([0, 1, 2, 3, 4, 5])
    expect((pb.quote as Json).terminalFeeMicro).toBe('50000')
    expect([(pb.quote as Json).callAuthor, (pb.quote as Json).callAuthorMicro]).toEqual([buyer.addr.toString(), '7500'])
    expect((await balance(buyer)) - before.author).toBe(7_500n)
    expect((await algod.accountInformation(treasuryAddr).do()).amount - before.treasury).toBe(17_500n)
    expect(await db.selectFrom('call_payouts').select(['post_id', 'author', 'trader', 'amount']).execute()).toEqual([{ post_id: callId, author: buyer.addr.toString(), trader: fresh.addr.toString(), amount: 7_500n }])
    const got = (await algod.accountAssetInformation(fresh.addr, asset).do()).assetHolding?.amount ?? 0n
    expect(got).toBe(BigInt((pb.quote as Json).expectedOut as string))
    // and a pool sell back
    const ps = await run('sell', { launchId: launchId.toString(), tokensIn: (got / 2n).toString() }, fresh)
    expect(ps.state).toBe('confirmed')
    // from the launch page too, a pool trade passes the Terminal's guard: no buy that moves the price past 50%
    const huge = await post('/v1/tx/buy', { sender: fresh.addr.toString(), launchId: launchId.toString(), algoIn: (10n ** 15n).toString() })
    expect([huge.status, huge.body.error, huge.body.message]).toEqual([422, 'refused', 'This trade alone would move the price more than 50%: try a smaller amount.'])
    await syncToChain()
    const trades = await get(`/v1/launches/${launchId}/trades?limit=5`)
    const pool = (trades.body.trades as Json[]).filter((t) => t.phase === 'pool')
    expect(pool.length).toBeGreaterThanOrEqual(2)
    expect(pool.every((t) => t.via === 'qwoop')).toBe(true)
  })

  it('trades any token with a Tinyman pool through marketBuy and marketSell, with the Terminal fee to QwoopBuyback', async () => {
    // a token launched anywhere but Qwoop, and its Tinyman v2 pool with 300 ALGO in it
    const maker = await wallet(algo(1_000).microAlgo)
    algorand.setSigner(maker.addr, algosdk.makeBasicAccountTransactionSigner(maker))
    const utf8 = (v: string) => new TextEncoder().encode(v)
    const outside = (await algorand.send.assetCreate({ sender: maker.addr, total: 10n ** 15n, decimals: 6, assetName: 'Outside Frog', unitName: 'OFROG' })).assetId
    const lsig = algorand.account.logicsig(poolProgram(tinyman, outside))
    await algorand.newGroup()
      .addPayment({ sender: maker.addr, receiver: lsig, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), staticFee: microAlgo(10_000) })
      .addAppCall({ sender: lsig, appId: tinyman, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [outside, 0n], rekeyTo: algosdk.getApplicationAddress(tinyman), staticFee: microAlgo(0) })
      .send()
    const lp = ((await algorand.app.getLocalState(tinyman, lsig.addr)).pool_token_asset_id as { value: bigint }).value
    await algorand.send.assetOptIn({ sender: maker.addr, assetId: lp })
    await algorand.newGroup()
      .addAssetTransfer({ sender: maker.addr, receiver: lsig.addr, assetId: outside, amount: 10n ** 14n })
      .addPayment({ sender: maker.addr, receiver: lsig.addr, amount: algo(300) })
      .addAppCall({ sender: maker.addr, appId: tinyman, args: [utf8('add_initial_liquidity')], accountReferences: [lsig.addr], assetReferences: [lp], extraFee: microAlgo(1_000) })
      .send()

    const buybackAddr = algosdk.getApplicationAddress(d.buyback.appId)
    const feeBefore = (await algod.accountInformation(buybackAddr).do()).amount
    const trader = await wallet(algo(30).microAlgo)
    // the read-only estimate (no sender), asked first: the same pools, fee and venue as the trade
    const est = await get(`/v1/tx/quote?assetId=${outside}&side=buy&amount=${algo(10).microAlgo}`)
    expect(est.status).toBe(200)
    expect(est.body).toMatchObject({ side: 'buy', venue: 'tinyman', terminalFee: '100000', split: null, exact: false })
    expect((await get(`/v1/tx/quote?assetId=${outside}&side=buy&amount=${algo(1_000).microAlgo}`)).body.error).toBe('refused')
    const b = await run('marketBuy', { assetId: outside.toString(), algoIn: algo(10).microAlgo.toString() }, trader)
    expect(b.state).toBe('confirmed')
    const q = b.quote as Json
    expect(q.terminalFeeMicro).toBe('100000')
    // the wallet signs the opt-in, the payment, the swap and the fee (QwoopBuyback, the treasury); the sponsor pays the network fee
    expect(q.signIndexes).toEqual([0, 1, 2, 3, 4])
    expect(q.sponsored).toBe(true)
    const got = (await algod.accountAssetInformation(trader.addr, outside).do()).assetHolding?.amount ?? 0n
    expect(got).toBe(BigInt(q.expectedOut as string))
    // the estimate was exact: nothing traded in between
    expect(BigInt(est.body.out as string)).toBe(got)
    expect(BigInt(b.result as string)).toBe(got)
    // the swap carries the Terminal's note, so the market indexer counts it as a Qwoop trade
    const swap = algosdk.decodeUnsignedTransaction(Buffer.from((q.txns as string[])[2]!, 'base64'))
    expect(new TextDecoder().decode(swap.note)).toBe('qwoop/terminal')

    const s = await run('marketSell', { assetId: outside.toString(), tokensIn: (got / 2n).toString() }, trader)
    expect(s.state).toBe('confirmed')
    const sq = s.quote as Json
    // a sell pays 1% of the ALGO out the API simulated (not of its minimum out), from the ALGO the swap has just paid
    expect(BigInt(sq.terminalFeeMicro as string)).toBe((BigInt(sq.expectedOut as string) * 100n) / 10_000n)
    expect(sq.sponsored).toBe(true)
    // a minOut of 1 is refused: it is more than 50% under the expected output
    const low = await post('/v1/tx/marketSell', { sender: trader.addr.toString(), assetId: outside.toString(), tokensIn: (got / 8n).toString(), minOut: '1' })
    expect([low.status, low.body.error]).toEqual([422, 'min_out_too_low'])
    // no referrer, no call: half of each fee to QwoopBuyback, half to the treasury
    const toBuyback = (f: bigint) => splitTerminalFee(f, { refLevels: [], author: false, treasury: true }).buyback
    expect((await algod.accountInformation(buybackAddr).do()).amount - feeBefore).toBe(toBuyback(100_000n) + toBuyback(BigInt(sq.terminalFeeMicro as string)))
    // a wallet holding 100,000 $QWOOP or more pays 0.8% (here the outside token stands in for $QWOOP)
    apiConfig.qwoopAssetId = outside
    const held1 = await quote('marketBuy', { sender: trader.addr.toString(), assetId: outside.toString(), algoIn: algo(1).microAlgo.toString() }, '10.9.0.1')
    expect([held1.terminalFeeMicro, held1.feeDiscount]).toEqual(['8000', true])
    const none = await quote('marketBuy', { sender: (await wallet(algo(5).microAlgo)).addr.toString(), assetId: outside.toString(), algoIn: algo(1).microAlgo.toString() }, '10.9.0.2')
    expect([none.terminalFeeMicro, none.feeDiscount]).toEqual(['10000', undefined])
    delete apiConfig.qwoopAssetId
    // production sends the rest to the treasury too (QWOOP_TERMINAL_FEE_TO=treasury): with no referrer
    // and no call the two halves would be equal payments, the same transaction; one payment instead
    apiConfig.terminalFeeTo = 'treasury'
    const fresh2 = await wallet(algo(5).microAlgo)
    const toTreasury = await quote('marketBuy', { sender: fresh2.addr.toString(), assetId: outside.toString(), algoIn: algo(1).microAlgo.toString() }, '10.9.0.3')
    const pays = (toTreasury.txns as string[]).map((t) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64'))).filter((t) => t.payment !== undefined && new TextDecoder().decode(t.note) === 'qwoop/terminal-fee')
    expect(pays.map((t) => [t.payment!.receiver.toString(), t.payment!.amount])).toEqual([[treasuryAddr, 10_000n]])
    const sold = await run('marketSell', { assetId: outside.toString(), tokensIn: (got / 16n).toString() }, trader, '10.9.0.4')
    expect(sold.state).toBe('confirmed')
    delete apiConfig.terminalFeeTo

    // a token with no pool: refused before any simulation, with a plain message
    const lonely = (await algorand.send.assetCreate({ sender: maker.addr, total: 1_000n, assetName: 'No Pool', unitName: 'NOPE' })).assetId
    const r = await post('/v1/tx/marketBuy', { sender: trader.addr.toString(), assetId: lonely.toString(), algoIn: '1000000' })
    expect(r.status).toBe(422)
    expect(r.body.message).toMatch(/no Tinyman v2 pool/)

    // the reserve watch saw this pool lose value: no buy into it, a sell still builds
    const watchRow = (pool: string, asset: bigint) => ({ pool, asset_id: asset, app_id: tinyman, reserve_algo: '1', reserve_asset: '1', issued: '1', share_value: '1', peak_value: '1', alert_at: new Date(), alert_drop_bps: 3_675, alert_from: '2', alert_to: '1' })
    await db.insertInto('market_pool_watch').values(watchRow(lsig.addr.toString(), outside)).execute()
    const held = await post('/v1/tx/marketBuy', { sender: trader.addr.toString(), assetId: outside.toString(), algoIn: '1000000' })
    expect(held.status).toBe(422)
    expect(held.body.message).toMatch(/Buys into this pool are paused.*36.8%.*Selling still works/)
    expect((await post('/v1/tx/marketSell', { sender: trader.addr.toString(), assetId: outside.toString(), tokensIn: (got / 4n).toString() })).status).toBe(200)
    // three pools in the last hour: a Tinyman-wide alarm, no buy into any pool
    await db.insertInto('market_pool_watch').values([watchRow('X'.repeat(58), 1n), watchRow('Y'.repeat(58), 2n)]).execute()
    const alarm = await post('/v1/tx/marketBuy', { sender: trader.addr.toString(), assetId: outside.toString(), algoIn: '1000000' })
    expect(alarm.status).toBe(422)
    expect(alarm.body.message).toMatch(/several pools/)
    await db.deleteFrom('market_pool_watch').execute()
    expect((await post('/v1/tx/marketBuy', { sender: trader.addr.toString(), assetId: outside.toString(), algoIn: '1000000' })).status).toBe(200)

    // referrals, three levels: grand brought mid, mid brought direct, and the new trader opens direct's link
    const grand = await wallet(algo(1).microAlgo)
    const mid = await wallet(algo(1).microAlgo)
    const direct = await wallet(algo(1).microAlgo)
    await db.insertInto('referrals').values([{ trader: mid.addr.toString(), referrer: grand.addr.toString() }, { trader: direct.addr.toString(), referrer: mid.addr.toString() }]).execute()
    // a code is made for a signed-in wallet only (POST /v1/referrals/code); here, straight in the database
    expect((await get(`/v1/referrals/${direct.addr}`)).body.code).toBeNull()
    const code = await ensureCode(db, direct.addr.toString())
    expect((await get(`/v1/referrals/${direct.addr}`)).body.code).toBe(code)
    expect(code).toMatch(/^[a-z2-7]{8}$/)
    expect((await get(`/v1/referrals/code/${code}`)).body.address).toBe(direct.addr.toString())
    const before = { buyback: (await algod.accountInformation(buybackAddr).do()).amount, grand: await balance(grand), mid: await balance(mid), direct: await balance(direct) }
    const newbie = await wallet(algo(120).microAlgo)
    const rb = await run('marketBuy', { assetId: outside.toString(), algoIn: algo(100).microAlgo.toString(), ref: code }, newbie)
    expect(rb.state).toBe('confirmed')
    // the fee is 1% (1 ALGO): 20% to direct, 3% to mid, 2% to grand, 50% to the treasury (no call), the rest to QwoopBuyback
    expect((rb.quote as Json).terminalFeeMicro).toBe('1000000')
    expect((await balance(direct)) - before.direct).toBe(200_000n)
    expect((await balance(mid)) - before.mid).toBe(30_000n)
    expect((await balance(grand)) - before.grand).toBe(20_000n)
    expect((await algod.accountInformation(buybackAddr).do()).amount - before.buyback).toBe(250_000n)
    // the newbie is now direct's for good: another link changes nothing
    const again = await quote('marketBuy', { sender: newbie.addr.toString(), assetId: outside.toString(), algoIn: algo(10).microAlgo.toString(), ref: await ensureCode(db, grand.addr.toString()) })
    const l1 = (again.txns as string[]).map((t) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64'))).find((t) => new TextDecoder().decode(t.note) === 'qwoop/ref/1')
    expect(l1?.payment?.receiver.toString()).toBe(direct.addr.toString())
    const stats = (await get(`/v1/referrals/${grand.addr}`)).body
    expect((stats.levels as Json[]).map((l) => l.traders)).toEqual([1, 1, 1])
    expect((stats.levels as Json[])[2]!.earnedMicro).toBe('20000')
    expect((await get(`/v1/referrals/${direct.addr}`)).body.earnedMicro).toBe('200000')
    // a referrer with an empty account gets nothing (a small payment would fail the trade), and binds nothing
    const empty = algosdk.generateAccount()
    const emptyCode = await ensureCode(db, empty.addr.toString())
    const other = await wallet(algo(30).microAlgo)
    const ob = await run('marketBuy', { assetId: outside.toString(), algoIn: algo(10).microAlgo.toString(), ref: emptyCode }, other)
    expect((ob.quote as Json).signIndexes).toEqual([0, 1, 2, 3, 4])
    expect(await db.selectFrom('referrals').select('referrer').where('trader', '=', other.addr.toString()).executeTakeFirst()).toBeUndefined()
    // a link that closes a loop binds nothing, however deep: grand is above newbie, four levels up
    const newbieCode = await ensureCode(db, newbie.addr.toString())
    expect((await chainFor(db, grand.addr.toString(), newbieCode)).pending).toBeNull()
    expect((await chainFor(db, mid.addr.toString(), newbieCode)).pending).toBeNull()
    expect((await chainFor(db, other.addr.toString(), newbieCode)).pending).toBe(newbie.addr.toString())
    // an address's link is always the code stored for it: the same on every visit, and a code someone
    // else holds is never shown as theirs
    expect((await get(`/v1/referrals/${newbie.addr}`)).body.code).toBe(newbieCode)
    const late = algosdk.generateAccount().addr.toString()
    await db.insertInto('referral_codes').values({ code: 'aaaaaaaa', address: late }).execute()
    expect((await get(`/v1/referrals/${late}`)).body.code).toBe('aaaaaaaa')
    expect((await get('/v1/referrals/code/aaaaaaaa')).body.address).toBe(late)
  })

  it('buys and sells a pool token from a rekeyed account, through marketBuy and marketSell', async () => {
    const r = await rekeyedWallet(algo(50).microAlgo)
    const buy = await run('marketBuy', { sender: r.address, assetId: asset.toString(), algoIn: algo(5).microAlgo.toString() }, r.key, REKEY_IP)
    expect(buy.state).toBe('confirmed')
    const got = (await algod.accountAssetInformation(r.address, asset).do()).assetHolding?.amount ?? 0n
    expect(got).toBe(BigInt(buy.result as string))
    const sell = await run('marketSell', { sender: r.address, assetId: asset.toString(), tokensIn: got.toString() }, r.key, REKEY_IP)
    expect(sell.state).toBe('confirmed')
  })

  it('pays the creator fees through claimCreatorFees, and builds it for the creator only', async () => {
    const other = await post('/v1/tx/claimCreatorFees', { sender: buyer.addr.toString(), launchId: launchId.toString() })
    expect(other.status).toBe(422)
    expect(other.body.message).toMatch(/only the creator/i)
    const before = await balance(creator)
    const r = await run('claimCreatorFees', { launchId: launchId.toString() }, creator)
    expect(BigInt(r.result as string)).toBeGreaterThan(0n)
    expect((await balance(creator)) - before).toBe(BigInt(r.result as string))
  })

  it('keeps the sponsor under its caps, atomically', async () => {
    const tight = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) }, { perAddressDaily: 2, dailyBudgetMicro: 1_000_000_000n })
    const who = algosdk.generateAccount().addr.toString()
    const ip = Buffer.alloc(32, 7)
    const results = await Promise.all([1, 2, 3, 4].map(() => tight.reserve(who, ip, 3_000n)))
    expect(results.filter(Boolean)).toHaveLength(2)
    // the per-IP cap is reserved in the same transaction: parallel submits cannot pass it
    const ipTight = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) }, { perIpDaily: 3, dailyBudgetMicro: 1_000_000_000n })
    const ip2 = Buffer.alloc(32, 9)
    const many = await Promise.all([1, 2, 3, 4, 5, 6].map(() => ipTight.reserve(algosdk.generateAccount().addr.toString(), ip2, 3_000n)))
    expect(many.filter(Boolean)).toHaveLength(3)
    expect((await ipTight.decide({ address: who, ipHash: ip2, method: 'buy', tradeMicro: 5_000_000n, feeMicro: 3_000n })).sponsored).toBe(false)
    expect((await tight.decide({ address: who, ipHash: ip, method: 'buy', tradeMicro: 5_000_000n, feeMicro: 3_000n })).sponsored).toBe(false)
    const broke = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) }, { dailyBudgetMicro: 1n })
    expect(await broke.decide({ address: algosdk.generateAccount().addr.toString(), ipHash: ip, method: 'buy', tradeMicro: 5_000_000n, feeMicro: 3_000n })).toEqual({ sponsored: false, reason: 'daily_budget_spent' })
    // the fee we pay never tops 0.15% of the trade, half of the platform's cut: a 1 ALGO buy earns 3,000 µALGO, so we pay at most 1,500
    const fresh = algosdk.generateAccount().addr.toString()
    expect(await sponsor.decide({ address: fresh, ipHash: Buffer.alloc(32, 11), method: 'buy', tradeMicro: 1_000_000n, feeMicro: 3_000n })).toEqual({ sponsored: false, reason: 'fee_above_trade_share' })
    expect((await sponsor.decide({ address: fresh, ipHash: Buffer.alloc(32, 11), method: 'buy', tradeMicro: 2_000_000n, feeMicro: 3_000n })).sponsored).toBe(true)
    // the sponsor signs nothing but its own fee carrier
    const sp = await algod.getTransactionParams().do()
    const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({ sender: sponsorAcct.addr, receiver: creator.addr, amount: 1, suggestedParams: sp })
    expect(() => sponsor.sign(pay)).toThrow(/refused/)
  })

  it('signs in with a 0 ALGO self-payment, keeps a watchlist, and refuses writes from other origins', async () => {
    const n = await post('/v1/auth/nonce', { address: buyer.addr.toString() })
    expect(n.status).toBe(200)
    const txn = algosdk.decodeUnsignedTransaction(Buffer.from(n.body.txn as string, 'base64'))
    expect(txn.fee).toBe(0n)
    const v = await post('/v1/auth/verify', { nonce: n.body.nonce, signedTxn: Buffer.from(txn.signTxn(buyer.sk)).toString('base64') })
    expect(v.status).toBe(200)
    const setCookie = String(v.headers['set-cookie'])
    expect(setCookie).toContain('HttpOnly')
    const cookie = setCookie.split(';')[0]!
    // the same nonce cannot be used twice
    expect((await post('/v1/auth/verify', { nonce: n.body.nonce, signedTxn: Buffer.from(txn.signTxn(buyer.sk)).toString('base64') })).status).toBe(401)
    // another key cannot sign in as the buyer
    const n2 = await post('/v1/auth/nonce', { address: buyer.addr.toString() })
    const t2 = algosdk.decodeUnsignedTransaction(Buffer.from(n2.body.txn as string, 'base64'))
    expect((await post('/v1/auth/verify', { nonce: n2.body.nonce, signedTxn: Buffer.from(t2.signTxn(creator.sk)).toString('base64') })).body.error).toBe('signature_invalid')

    expect((await get('/v1/me')).status).toBe(401)
    expect((await get('/v1/me', { cookie })).body.address).toBe(buyer.addr.toString())
    const put = await app.inject({ method: 'PUT', url: `/v1/me/watchlist/${launchId}`, headers: { cookie, origin: ORIGIN } })
    expect(put.statusCode).toBe(200)
    const evil = await app.inject({ method: 'PUT', url: `/v1/me/watchlist/${launchId}`, headers: { cookie, origin: 'https://evil.example' } })
    expect(evil.statusCode).toBe(403)
    const list = await get('/v1/me/watchlist', { cookie })
    expect((list.body.launches as Json[]).map((l) => l.launchId)).toEqual([launchId.toString()])
    await post('/v1/auth/logout', {}, { cookie })
    expect((await get('/v1/me', { cookie })).status).toBe(401)
  })

  it('streams a snapshot and then the indexed events over the WebSocket, and refuses other origins', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
    const evil = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { origin: 'https://evil.example' })
    const code = await new Promise<number>((resolve) => evil.on('close', (c) => resolve(c)))
    expect(code).toBe(1008)

    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { origin: ORIGIN })
    const messages: Json[] = []
    ws.on('message', (m) => messages.push(JSON.parse(m.toString()) as Json))
    await new Promise((r) => ws.on('open', r))
    const waitFor = async (pred: (m: Json) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const m = messages.find(pred)
        if (m) return m
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new Error(`no such message in ${JSON.stringify(messages.map((m) => m.type))}`)
    }
    ws.send(JSON.stringify({ op: 'sub', ch: `launch:${launchId}` }))
    const snap = await waitFor((m) => m.type === 'snapshot')
    expect((snap.launch as Json).launchId).toBe(launchId.toString())
    expect((snap.trades as Json[]).length).toBeGreaterThan(0)

    // a trade: the fast path pushes "confirmed", then the indexed event follows from the outbox
    const fresh = await wallet(algo(20).microAlgo)
    await run('buy', { launchId: launchId.toString(), algoIn: algo(2).microAlgo.toString() }, fresh)
    await waitFor((m) => m.type === 'confirmed')
    await syncToChain()
    await app.hub.poll()
    const ev = await waitFor((m) => m.type === 'event')
    expect(ev.ch).toBe(`launch:${launchId}`)
    ws.send(JSON.stringify({ op: 'sub', ch: 'bad channel' }))
    expect((await waitFor((m) => m.error === 'bad_channel')).type).toBe('error')
    ws.close()
  })
})
