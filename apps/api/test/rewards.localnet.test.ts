import { createHash } from 'node:crypto'
import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { CLAIM_BOX_MBR, fromHex, verifyRewardProof } from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import { CashbackJob, weekStartOf } from '../../indexer/src/cashback.js'
import { buildApp } from '../src/app.js'
import { RewardsService, RewardsSet } from '../src/rewards.js'
import { Sponsor } from '../src/sponsor.js'

/**
 * The cashback end to end on LocalNet: the keeper's job posts a week (trades written straight into
 * qwoop.trades), the API serves what each address can claim with its proof, builds the claim, and
 * the fee sponsor pays it only from 0.25 ALGO up.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const ORIGIN = 'http://localhost:3000'
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-api-rewards-test' })
let db: QwoopDb
let dispenser: Signer
let d: Deployment
let app: FastifyInstance
let job: CashbackJob
let n = 0
const note = () => `api rewards ${n++}`

type Json = Record<string, unknown>
async function wallet(amount: bigint): Promise<algosdk.Account> {
  const a = algosdk.generateAccount()
  await algorand.send.payment({ sender: dispenser, receiver: a.addr, amount: microAlgo(amount) })
  return a
}
const balance = async (a: algosdk.Account) => (await algod.accountInformation(a.addr).do()).amount
async function post(url: string, payload: unknown) {
  const r = await app.inject({ method: 'POST', url, payload: payload as Json, headers: { origin: ORIGIN } })
  return { status: r.statusCode, body: r.json() as Json }
}
async function get(url: string) {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.body, json: () => r.json() as Json, headers: r.headers }
}
function sign(q: Json, who: algosdk.Account): string[] {
  const txns = q.txns as string[]
  return (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64')).signTxn(who.sk)).toString('base64'))
}
async function trade(trader: string, fee: bigint) {
  const t = new Date(weekStartOf(new Date()).getTime() - 3 * 86_400_000)
  await db
    .insertInto('trades')
    .values({ txid: `T${n++}`, event_index: 0, factory_app_id: d.factory.appId, launch_id: 0n, round: 1n, intra_round_offset: 0, trader, side: 'buy', algo_micro: fee * 100n, tokens: 1n, fee_platform: fee, price_after: '1', phase: 'curve', via: 'qwoop', block_time: t })
    .execute()
}
/** Moves the chain's clock forward once (dev mode adds the offset to every block, so it is reset). */
async function wait(seconds: number) {
  await algod.setBlockOffsetTimestamp(seconds).do()
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note() })
  await algod.setBlockOffsetTimestamp(0).do()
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
  const poster = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: poster, amount: algo(5) })
  const tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  const treasury = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: treasury, amount: algo(1) })
  d = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman, nfdRegistry: 0n, rewardsPoster: poster.toString() })
  await db
    .insertInto('launches')
    .values({ factory_app_id: d.factory.appId, launch_id: 0n, asset_id: 1n, creator: poster.toString(), creator_deposit: 0n, launch_round: 1n, launch_txid: 'L', launched_at: new Date(0) } as never)
    .execute()
  job = new CashbackJob({ db, algorand, factoryAppIds: [d.factory.appId], rewardsAppId: d.rewards.appId, signer: poster })
  // the job builds a week only once the indexer has passed its end: here, the trades are written by hand
  await db.insertInto('indexer_state').values({ name: 'main', last_round: 1n, block_round: 1n, block_time: new Date(8.64e15) }).execute()

  const sponsorAcct = await wallet(algo(10).microAlgo)
  const sponsor = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) })
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  app = await buildApp({
    db,
    algorand,
    sponsor,
    rewards: new RewardsSet([new RewardsService(db, algod, d.rewards.appId, sponsor.limits.minClaimMicro, 0)], sponsor.limits.minClaimMicro),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, rewardsAppId: d.rewards.appId, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 300_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('the cashback through the API', () => {
  let big: algosdk.Account
  let small: algosdk.Account
  let week: string

  it('shows a posted week as pending, with nothing to claim during its 48 h', async () => {
    big = await wallet(algo(1).microAlgo)
    small = await wallet(algo(1).microAlgo)
    await trade(big.addr.toString(), 3_000_000n)
    await trade(small.addr.toString(), 200_000n)
    await algorand.send.payment({ sender: dispenser, receiver: d.factory.appAddress, amount: algo(10), note: note() })
    expect((await job.tick()).at(-1)).toMatchObject({ step: 'post', state: 'done' })

    const r = (await get(`/v1/rewards/${big.addr}`)).json()
    expect(r.enabled).toBe(true)
    expect(r.live).toMatchObject({ week: null, total: '0', payout: '0', proof: null, sponsorEligible: false })
    expect(r.pending).toMatchObject({ total: '1500000', share: '1500000' })
    week = (r.pending as Json).week as string

    const q = await post('/v1/tx/claimRewards', { sender: big.addr.toString() })
    expect(q).toEqual({ status: 422, body: { error: 'refused', message: 'Nothing to claim yet.' } })
  })

  it('serves the published list byte for byte, matching the hash on chain', async () => {
    const summary = (await get('/v1/rewards')).json()
    const w = (summary.weeks as Json[])[0]!
    expect(w).toMatchObject({ week, state: 'posted', allocated: '1600000' })
    const list = await get(`/v1/rewards/weeks/${week.slice(0, 10)}`)
    expect(list.status).toBe(200)
    expect(list.headers['content-type']).toContain('application/json')
    expect(createHash('sha256').update(list.body).digest('hex')).toBe(w.dataHash)
    expect((await get('/v1/rewards/weeks/2020-01-06')).status).toBe(404)
  })

  it('after 48 h: the proof checks out and a claim of 0.25 ALGO or more is sponsored', async () => {
    await wait(172_800)
    const r = (await get(`/v1/rewards/${big.addr}`)).json()
    const live = r.live as Json
    const payout = 1_500_000n - CLAIM_BOX_MBR
    expect(live).toMatchObject({ week, total: '1500000', claimed: '0', firstClaim: true, payout: payout.toString(), sponsorEligible: true })
    expect(r.pending).toBeNull()
    const summary = (await get('/v1/rewards')).json()
    expect(verifyRewardProof(fromHex(((summary.weeks as Json[])[0]!.root as string)), big.addr.toString(), 1_500_000n, fromHex(live.proof as string))).toBe(true)

    const before = await balance(big)
    const q = await post('/v1/tx/claimRewards', { sender: big.addr.toString() })
    expect(q.status).toBe(200)
    expect(q.body.sponsored).toBe(true)
    const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, big) })
    expect(s.status).toBe(200)
    expect(s.body).toMatchObject({ state: 'confirmed', sponsored: true, result: payout.toString() })
    expect((await balance(big)) - before).toBe(payout)

    const after = (await get(`/v1/rewards/${big.addr}`)).json()
    expect(after.live).toMatchObject({ claimed: '1500000', payout: '0', proof: null, firstClaim: false })
    expect(await post('/v1/tx/claimRewards', { sender: big.addr.toString() })).toEqual({ status: 422, body: { error: 'refused', message: 'Nothing to claim yet.' } })
  })

  it('a claim under 0.25 ALGO pays its own network fee', async () => {
    const payout = 100_000n - CLAIM_BOX_MBR
    const r = (await get(`/v1/rewards/${small.addr}`)).json()
    expect(r.live).toMatchObject({ total: '100000', payout: payout.toString(), sponsorEligible: false })
    const before = await balance(small)
    const q = await post('/v1/tx/claimRewards', { sender: small.addr.toString() })
    expect(q.body).toMatchObject({ sponsored: false, reason: 'claim_below_minimum' })
    const fee = BigInt(q.body.userFeeMicro as string)
    expect(fee).toBeGreaterThan(0n)
    const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, small) })
    expect(s.body).toMatchObject({ state: 'confirmed', sponsored: false })
    expect((await balance(small)) - before).toBe(payout - fee)
  })

  it('an address that never traded has nothing, and the history lists its weeks', async () => {
    const nobody = algosdk.generateAccount().addr.toString()
    const r = (await get(`/v1/rewards/${nobody}`)).json()
    expect(r.live).toMatchObject({ total: '0', payout: '0', proof: null })
    expect(r.history).toEqual([])
    const h = (await get(`/v1/rewards/${big.addr}`)).json().history as Json[]
    expect(h).toEqual([{ week, weekEnd: expect.any(String), state: 'posted', feePaid: '3000000', share: '1500000', total: '1500000' }])
    expect((await get('/v1/rewards/not-an-address')).status).toBe(400)
  })
})
