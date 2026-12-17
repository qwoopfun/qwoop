import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Signer } from '../../../contracts/deploy/deploy'
import { deployLocker } from '../../../contracts/deploy/locker'
import { QwoopIndexer } from '../../indexer/src/indexer.js'
import { buildApp } from '../src/app.js'
import { cappedLocked, lockedBps } from '../src/routes/locks.js'
import { Sponsor } from '../src/sponsor.js'

/**
 * Token locks end to end on LocalNet: QwoopLocker deployed by contracts/deploy/locker.ts, real ASAs,
 * the API building the lock / extendLock / withdrawLock groups (the fee sponsor paying them), the
 * indexer reading the locker's events into qwoop.locks, and the public reads on top.
 *
 * LocalNet may be shared with other test runs: the clock only jumps forward, past each unlock time.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const ORIGIN = 'http://localhost:3000'
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-api-locks-test' })
// no factory is called here: the builder only needs ids for its config
const FACTORY = 1n
const TINYMAN = 1n
let db: QwoopDb
let dispenser: Signer
let lockerAppId: bigint
let app: FastifyInstance
let qi: QwoopIndexer
let tick = 0
const note = (s = '') => `api locks ${s} ${tick++} ${Date.now()}`

type Json = Record<string, unknown>
const signerOf = (a: algosdk.Account) => algosdk.makeBasicAccountTransactionSigner(a)
async function wallet(amount: bigint): Promise<algosdk.Account> {
  const a = algosdk.generateAccount()
  await algorand.send.payment({ sender: dispenser, receiver: a.addr, amount: microAlgo(amount), note: note('fund') })
  return a
}
async function post(url: string, payload: unknown) {
  const r = await app.inject({ method: 'POST', url, payload: payload as Json, headers: { origin: ORIGIN } })
  return { status: r.statusCode, body: r.json() as Json }
}
async function get(url: string) {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, json: () => r.json() as Json }
}
function sign(q: Json, who: algosdk.Account): string[] {
  const txns = q.txns as string[]
  return (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64')).signTxn(who.sk)).toString('base64'))
}
const decoded = (q: Json) => (q.txns as string[]).map((b) => algosdk.decodeUnsignedTransaction(Buffer.from(b, 'base64')))
/** Builds, signs and sends one group through the API; returns the submit answer. */
async function run(method: string, who: algosdk.Account, body: Json): Promise<Json> {
  const q = await post(`/v1/tx/${method}`, { sender: who.addr.toString(), ...body })
  expect(q.status, JSON.stringify(q.body)).toBe(200)
  const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, who) })
  expect(s.status, JSON.stringify(s.body)).toBe(200)
  return s.body
}
const holding = async (a: algosdk.Account, asset: bigint) => (await algorand.asset.getAccountInformation(a.addr, asset)).balance
const latest = async () => {
  const s = await algod.status().do()
  return BigInt((await algod.block(s.lastRound).do()).block.header.timestamp)
}
/** Moves the block clock forward until the latest block is at `t` or later (dev mode: the offset applies to the next block). */
async function reach(t: bigint): Promise<void> {
  const now = await latest()
  if (now >= t) return
  await algod.setBlockOffsetTimestamp(Number(t - now) + 2).do()
  try {
    await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note('tick') })
  } finally {
    await algod.setBlockOffsetTimestamp(0).do()
  }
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
async function createAsa(creator: algosdk.Account, o: { clawback?: boolean; freeze?: boolean; defaultFrozen?: boolean } = {}): Promise<bigint> {
  const r = await algorand.send.assetCreate({
    sender: creator.addr, signer: signerOf(creator), total: 10n ** 15n, decimals: 6, assetName: 'Lock Test', unitName: 'LKT', manager: creator.addr,
    ...(o.clawback ? { clawback: creator.addr } : {}), ...(o.freeze ? { freeze: creator.addr } : {}), ...(o.defaultFrozen ? { defaultFrozen: true } : {}), note: note('asa'),
  })
  return r.assetId
}
async function give(creator: algosdk.Account, to: algosdk.Account, asset: bigint, amount: bigint): Promise<void> {
  await algorand.send.assetOptIn({ sender: to.addr, signer: signerOf(to), assetId: asset, note: note('optin') })
  await algorand.send.assetTransfer({ sender: creator.addr, signer: signerOf(creator), receiver: to.addr, assetId: asset, amount, note: note('give') })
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
  await algorand.send.payment({ sender: dispenser, receiver: deployer, amount: algo(5), note: note('deployer') })
  const startRound = BigInt((await algod.status().do()).lastRound)
  lockerAppId = (await deployLocker(algorand, { deployer, note: note('locker') })).appId
  // the launchpad's own apps are not part of this test: a buyback id that has no transactions
  qi = new QwoopIndexer({ db, algod, indexer: algorand.client.indexer, apps: { factories: [], buyback: 1n, locker: lockerAppId }, startRound, maxIndexerRoundsToSync: 1_000 })

  const sponsorAcct = await wallet(algo(10).microAlgo)
  // one owner locks, extends and withdraws here: more non-trade groups than the 3 a day in production
  const sponsor = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) }, { nonTradePerAddressDaily: 20 })
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  app = await buildApp({
    db,
    algorand,
    sponsor,
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [FACTORY], buybackAppId: 1n, tinymanAppId: TINYMAN, lockerAppId, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 300_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('token locks through the API', () => {
  let creator: algosdk.Account
  let owner: algosdk.Account
  let asset: bigint
  let unlockAt: bigint
  const AMOUNT = 250_000_000n * 1_000_000n

  it('builds the first lock of an ASA with the opt-in, pays its fee, and returns the lock id', async () => {
    creator = await wallet(algo(2).microAlgo)
    owner = await wallet(algo(2).microAlgo)
    asset = await createAsa(creator)
    await give(creator, owner, asset, AMOUNT * 2n)
    // a Qwoop launch of this ASA, so its page and its holder's positions show the lock
    await db.insertInto('launches').values({ factory_app_id: FACTORY, launch_id: 0n, asset_id: asset, creator: creator.addr.toString(), creator_deposit: 0n, launch_round: 1n, launch_txid: 'L', launched_at: new Date(), status: 'graduated', name: 'Lock Test', unit_name: 'LKT' }).execute()
    await db.insertInto('curves').values({ factory_app_id: FACTORY, launch_id: 0n, token_reserve: 0n, price: '0.000001', last_round: 1n }).execute()
    unlockAt = (await latest()) + 3_600n

    const q = await post('/v1/tx/lock', { sender: owner.addr.toString(), assetId: asset.toString(), amount: AMOUNT.toString(), unlockAt: unlockAt.toString() })
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    expect(q.body).toMatchObject({ sponsored: true, userFeeMicro: '0' })
    const t = decoded(q.body)
    const lockerAddr = algosdk.getApplicationAddress(lockerAppId).toString()
    // [pay optInCost, optIn, axfer, pay lockBoxMbr, lock, the sponsor's carrier]
    expect(t.map((x) => x.type)).toEqual(['pay', 'appl', 'axfer', 'pay', 'appl', 'pay'])
    expect([t[1]!.applicationCall!.appIndex, t[4]!.applicationCall!.appIndex]).toEqual([lockerAppId, lockerAppId])
    expect(t[0]!.payment!.receiver.toString()).toBe(lockerAddr)
    expect(t[0]!.payment!.amount).toBe(100_000n + 2_500n + 400n * 17n)
    expect(t[3]!.payment!.amount).toBe(2_500n + 400n * (1n + 8n + 64n))
    expect([t[2]!.assetTransfer!.receiver.toString(), t[2]!.assetTransfer!.assetIndex, t[2]!.assetTransfer!.amount]).toEqual([lockerAddr, asset, AMOUNT])
    expect(q.body.signIndexes).toEqual([0, 1, 2, 3, 4])
    // every user transaction pays nothing: the carrier carries the whole fee
    expect(t.slice(0, 5).every((x) => x.fee === 0n)).toBe(true)

    const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, owner) })
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body).toMatchObject({ state: 'confirmed', result: '0', sponsored: true })
    expect(await holding(owner, asset)).toBe(AMOUNT)
  })

  it('builds the next lock of that ASA without the opt-in', async () => {
    const q = await post('/v1/tx/lock', { sender: owner.addr.toString(), assetId: asset.toString(), amount: '1000000', unlockAt: (unlockAt + 86_400n).toString() })
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    expect(decoded(q.body).map((x) => x.type)).toEqual(['axfer', 'pay', 'appl', 'pay'])
    const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, owner) })
    expect(s.body).toMatchObject({ state: 'confirmed', result: '1' })
  })

  it('refuses what the locker would refuse, in plain words, before anything is signed', async () => {
    const stranger = await wallet(algo(1).microAlgo)
    const ask = (method: string, who: algosdk.Account, body: Json) => post(`/v1/tx/${method}`, { sender: who.addr.toString(), ...body })
    const now = await latest()
    expect((await ask('lock', stranger, { assetId: asset.toString(), amount: '1', unlockAt: (now + 3_600n).toString() })).body).toMatchObject({ error: 'refused', message: 'This wallet does not hold this token.' })
    expect((await ask('lock', owner, { assetId: asset.toString(), amount: '1', unlockAt: (now - 10n).toString() })).body).toMatchObject({ error: 'refused', message: 'The unlock date must be in the future.' })
    expect((await ask('lock', owner, { assetId: asset.toString(), amount: '1', unlockAt: (now + 11n * 365n * 86_400n).toString() })).body).toMatchObject({ error: 'refused', message: 'The unlock date can be at most 10 years from now.' })
    // more than the wallet holds: the simulation's refusal
    const over = await ask('lock', owner, { assetId: asset.toString(), amount: (AMOUNT * 10n).toString(), unlockAt: (now + 3_600n).toString() })
    expect(over.status).toBe(422)
    expect((await ask('withdrawLock', owner, { lockId: '0' })).body).toMatchObject({ error: 'refused', message: expect.stringMatching(/^Still locked until .* UTC\. Nobody can withdraw it before then\.$/) })
    expect((await ask('withdrawLock', stranger, { lockId: '0' })).body).toMatchObject({ error: 'refused', message: 'Only the wallet that made this lock can do that.' })
    expect((await ask('extendLock', stranger, { lockId: '0', unlockAt: (unlockAt + 10n).toString() })).body).toMatchObject({ message: 'Only the wallet that made this lock can do that.' })
    expect((await ask('extendLock', owner, { lockId: '0', unlockAt: (unlockAt - 10n).toString() })).body).toMatchObject({ message: expect.stringMatching(/^The new date must be later than the current one/) })
    expect((await ask('withdrawLock', owner, { lockId: '99' })).body).toMatchObject({ message: 'This lock does not exist, or it was already withdrawn.' })
  })

  it('shows every lock of the token, the share of the supply, and the wallet its own', async () => {
    await syncToChain()
    const r = (await get(`/v1/locks/assets/${asset}`)).json()
    expect(r).toMatchObject({ enabled: true, lockerAppId: lockerAppId.toString(), totalLocked: (AMOUNT + 1_000_000n).toString(), openLocks: 2, activeLocks: 2, expiredLocks: 0, expiredLocked: '0', lockedTrusted: true })
    // a Qwoop launch: 1B tokens, no clawback, no freeze
    expect(r.asset).toMatchObject({ decimals: 6, supply: C.DEFAULT_PARAMS.supply.toString(), clawback: false, freeze: false, qwoop: { factoryAppId: FACTORY.toString(), launchId: '0' } })
    expect(r.lockedBps).toBe(Number(((AMOUNT + 1_000_000n) * 10_000n) / C.DEFAULT_PARAMS.supply))
    const locks = r.locks as Json[]
    expect(locks.map((l) => [l.lockId, l.owner, l.amount, l.unlockAt])).toEqual([
      ['0', owner.addr.toString(), AMOUNT.toString(), Number(unlockAt)],
      ['1', owner.addr.toString(), '1000000', Number(unlockAt + 86_400n)],
    ])
    const mine = (await get(`/v1/locks/accounts/${owner.addr}`)).json()
    expect((mine.locks as Json[]).map((l) => [l.lockId, l.assetId, l.ticker, l.withdrawnAt])).toEqual([
      ['1', asset.toString(), 'LKT', null],
      ['0', asset.toString(), 'LKT', null],
    ])
    // the positions' Locked column counts the locker too, even when the holder row says nothing
    const pos = (await get(`/v1/accounts/${owner.addr}/positions`)).json()
    expect(pos.positions).toEqual([expect.objectContaining({ assetId: asset.toString(), locked: (AMOUNT + 1_000_000n).toString(), lockerLocked: (AMOUNT + 1_000_000n).toString(), inApp: '0', wallet: '0' })])
    const cfg = (await get('/v1/locks/config')).json()
    expect(cfg).toMatchObject({ enabled: true, appId: lockerAppId.toString(), lockBoxMbr: '31700', optInCost: '109300' })
  })

  it('says when the ASA has a clawback or a freeze address', async () => {
    const other = await createAsa(creator, { clawback: true, freeze: true })
    const r = (await get(`/v1/locks/assets/${other}`)).json()
    // no lock: the locker's holding is not even read, and neither is the ASA (no node request for an id
    // nobody locked: the web reads the ASA from a public node itself)
    expect(r).toMatchObject({ enabled: true, totalLocked: '0', openLocks: 0, lockedBps: 0, lockerHolds: null, lockedTrusted: false, locks: [] })
    expect(r.asset).toMatchObject({ known: false, qwoop: null })
    // once the Terminal has its copy (the indexer writes it for every pooled ASA), from that copy
    const who = creator.addr.toString()
    await db.insertInto('market_assets').values({ asset_id: other, name: 'Other', unit_name: 'OTH', decimals: 6, total: (10n ** 15n).toString(), creator: who, manager: who, reserve: null, freeze: who, clawback: who }).execute()
    try {
      const again = (await get(`/v1/locks/assets/${other}?state=all`)).json()
      expect(again.asset).toMatchObject({ known: true, clawback: true, freeze: true, qwoop: null, supply: (10n ** 15n).toString(), decimals: 6 })
    } finally {
      await db.deleteFrom('market_assets').where('asset_id', '=', other).execute()
    }
  })

  it('refuses to build a lock of a token with a clawback address or frozen by default (the locker refuses them too)', async () => {
    const holder = await wallet(algo(2).microAlgo)
    const at = ((await latest()) + 3_600n).toString()
    const clawed = await createAsa(creator, { clawback: true })
    await give(creator, holder, clawed, 1_000n)
    expect((await post('/v1/tx/lock', { sender: holder.addr.toString(), assetId: clawed.toString(), amount: '1000', unlockAt: at })).body).toMatchObject({
      error: 'refused',
      message: expect.stringMatching(/^This token has a clawback address, so the locker does not accept it/),
    })
    const frozen = await createAsa(creator, { defaultFrozen: true, freeze: true })
    await give(creator, holder, frozen, 0n)
    expect((await post('/v1/tx/lock', { sender: holder.addr.toString(), assetId: frozen.toString(), amount: '1', unlockAt: at })).body).toMatchObject({
      error: 'refused',
      message: expect.stringMatching(/^This token is frozen by default, so the locker does not accept it/),
    })
    expect((await post('/v1/tx/lock', { sender: holder.addr.toString(), assetId: '999999999', amount: '1', unlockAt: at })).body).toMatchObject({ error: 'refused', message: 'This token does not exist on chain.' })
  })

  it('counts as locked only the active locks: one past its date, not withdrawn yet, is reported apart', async () => {
    // a lock past its date (wall clock: the SQL compares with now()), written as the indexer would
    const past = new Date(Date.now() - 86_400_000)
    await db.insertInto('locks').values({ locker_app_id: lockerAppId, lock_id: 900n, owner: owner.addr.toString(), asset_id: asset, amount: '777', unlock_at: past, created_at: past, lock_txid: 'X', lock_round: 1n }).execute()
    try {
      // past the API's 2-second read cache
      await new Promise((res) => setTimeout(res, 2_100))
      const r = (await get(`/v1/locks/assets/${asset}`)).json()
      expect(r).toMatchObject({ totalLocked: (AMOUNT + 1_000_000n).toString(), recordedLocked: (AMOUNT + 1_000_000n).toString(), openLocks: 3, activeLocks: 2, expiredLocks: 1, expiredLocked: '777' })
      expect(r.lockedBps).toBe(Number(((AMOUNT + 1_000_000n) * 10_000n) / C.DEFAULT_PARAMS.supply))
    } finally {
      await db.deleteFrom('locks').where('locker_app_id', '=', lockerAppId).where('lock_id', '=', 900n).execute()
    }

    // the arithmetic: the least of the recorded locks, the holding and the supply; null (never the unchecked sum) when the holding is unknown; never above 100%
    expect(cappedLocked(500n, 200n, '1000')).toBe(200n)
    expect(cappedLocked(500n, 900n, '1000')).toBe(500n)
    expect(cappedLocked(2_000n, 5_000n, '1000')).toBe(1_000n)
    expect(cappedLocked(500n, null, '1000')).toBeNull()
    expect(lockedBps(2_000n, '1000')).toBe(10_000)
    expect(lockedBps(500n, '1000')).toBe(5_000)
    expect(lockedBps(1n, null)).toBe(0)
  })

  it('extends a lock, only later, and the indexer follows', async () => {
    const later = unlockAt + 7_200n
    await run('extendLock', owner, { lockId: '0', unlockAt: later.toString() })
    unlockAt = later
    await syncToChain()
    const r = await db.selectFrom('locks').select(['unlock_at', 'extended_txid']).where('lock_id', '=', 0n).executeTakeFirstOrThrow()
    expect(r.unlock_at.getTime()).toBe(Number(later) * 1000)
    expect(r.extended_txid).not.toBeNull()
  })

  it('gives the tokens and the box deposit back to the owner once the date has passed', async () => {
    await reach(unlockAt + 5n)
    const algoBefore = (await algod.accountInformation(owner.addr).do()).amount
    const res = await run('withdrawLock', owner, { lockId: '0' })
    expect(res).toMatchObject({ state: 'confirmed', sponsored: true })
    expect(await holding(owner, asset)).toBe(AMOUNT * 2n - 1_000_000n)
    // the box deposit came back; the fee was the sponsor's
    expect((await algod.accountInformation(owner.addr).do()).amount - algoBefore).toBe(31_700n)
    await syncToChain()
    // past the API's 2-second read cache (the live hub is not running here to say the data moved)
    await new Promise((res) => setTimeout(res, 2_100))
    const r = (await get(`/v1/locks/assets/${asset}`)).json()
    expect(r).toMatchObject({ totalLocked: '1000000', openLocks: 1 })
    expect(((await get(`/v1/locks/assets/${asset}?state=all`)).json().locks as Json[]).map((l) => [l.lockId, l.withdrawnAt === null])).toEqual([
      ['1', true],
      ['0', false],
    ])
    // a second withdrawal: the box is gone
    expect((await post('/v1/tx/withdrawLock', { sender: owner.addr.toString(), lockId: '0' })).body).toMatchObject({ message: 'This lock does not exist, or it was already withdrawn.' })
  })
})

describe('without QWOOP_LOCKER_APP_ID', () => {
  it('answers { enabled: false } and builds no lock', async () => {
    const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
    const off = await buildApp({ db, algorand, config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [FACTORY], buybackAppId: 1n, tinymanAppId: TINYMAN, secureCookies: false, ipSalt: 'test-salt' } })
    try {
      for (const url of ['/v1/locks/config', '/v1/locks/assets/5', `/v1/locks/accounts/${algosdk.generateAccount().addr}`]) {
        const r = await off.inject({ method: 'GET', url })
        expect(r.json()).toEqual({ enabled: false })
      }
      const r = await off.inject({ method: 'POST', url: '/v1/tx/lock', payload: { sender: algosdk.generateAccount().addr.toString(), assetId: '5', amount: '1', unlockAt: '9999999999' }, headers: { origin: ORIGIN } })
      expect(r.statusCode).toBe(404)
      expect(r.json()).toEqual({ error: 'locker_disabled' })
    } finally {
      await off.close()
    }
  })
})
