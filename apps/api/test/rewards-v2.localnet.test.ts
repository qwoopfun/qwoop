import { createHash } from 'node:crypto'
import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { CLAIM_BOX_MBR } from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { QwoopRewardsV2Client } from '../../../contracts/clients/QwoopRewardsV2Client'
import { type Deployment, type Signer, deployFactoryV2, deployQwoop, deployRewardsV2, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import { CashbackJob, adoptLegacyRewardRows, factoryRewardsAddress, groupFactoriesByRewards, weekStartOf } from '../../indexer/src/cashback.js'
import { buildApp } from '../src/app.js'
import { RewardsService, RewardsSet } from '../src/rewards.js'
import { Sponsor } from '../src/sponsor.js'

/**
 * Two rewards apps on LocalNet, as on mainnet once the second factory is live: the first factory
 * pays QwoopRewards, the new one QwoopRewardsV2. Each cashback job counts only its own factories'
 * trades and posts its own weeks; the API shows an address one cashback summed over both, and one
 * claim group pays both parts.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const ORIGIN = 'http://localhost:3000'
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-api-rewards-v2-test' })
let db: QwoopDb
let dispenser: Signer
let d: Deployment
let factoryV2: bigint
let rewardsV2: QwoopRewardsV2Client
let app: FastifyInstance
let job1: CashbackJob
let job2: CashbackJob
let n = 0
const note = () => `api rewards v2 ${n++}`

type Json = Record<string, unknown>
async function wallet(amount: bigint): Promise<algosdk.Account> {
  const a = algosdk.generateAccount()
  await algorand.send.payment({ sender: dispenser, receiver: a.addr, amount: microAlgo(amount) })
  return a
}
const balance = async (a: algosdk.Account | string) => (await algod.accountInformation(typeof a === 'string' ? a : a.addr).do()).amount
async function post(url: string, payload: unknown) {
  const r = await app.inject({ method: 'POST', url, payload: payload as Json, headers: { origin: ORIGIN } })
  return { status: r.statusCode, body: r.json() as Json }
}
async function get(url: string) {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.body, json: () => r.json() as Json }
}
function sign(q: Json, who: algosdk.Account): string[] {
  const txns = q.txns as string[]
  return (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64')).signTxn(who.sk)).toString('base64'))
}
const lastWeek = () => new Date(weekStartOf(new Date()).getTime() - 7 * 86_400_000)
async function trade(factory: bigint, trader: string, fee: bigint) {
  await db
    .insertInto('trades')
    .values({ txid: `T${n++}`, event_index: 0, factory_app_id: factory, launch_id: 0n, round: 1n, intra_round_offset: 0, trader, side: 'buy', algo_micro: fee * 100n, tokens: 1n, fee_platform: fee, price_after: '1', phase: 'curve', via: 'qwoop', block_time: new Date(lastWeek().getTime() + 3 * 86_400_000) })
    .execute()
}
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
  // the second rewards app, and a factory v2 that pays its surplus there
  rewardsV2 = await deployRewardsV2(algorand, { deployer, buyback: d.buyback.appAddress.toString(), poster: poster.toString(), guardian: deployer.toString() })
  factoryV2 = (await deployFactoryV2(algorand, { deployer, tinyman, nfdRegistry: 0n, nodeOperator: deployer.toString() }, { ...d, rewards: rewardsV2 } as unknown as Deployment)).appId
  for (const f of [d.factory.appId, factoryV2]) {
    await db
      .insertInto('launches')
      .values({ factory_app_id: f, launch_id: 0n, asset_id: f, creator: poster.toString(), creator_deposit: 0n, launch_round: 1n, launch_txid: `L${f}`, launched_at: new Date(0) } as never)
      .execute()
  }
  // as main.ts does: each factory goes to the rewards app its 'rw' names
  const payees = new Map<bigint, string | null>()
  for (const f of [d.factory.appId, factoryV2]) payees.set(f, await factoryRewardsAddress(algod, f))
  const { byRewards, unmatched } = groupFactoriesByRewards([d.rewards.appId, rewardsV2.appId], payees)
  expect(unmatched).toEqual([])
  expect(byRewards.get(d.rewards.appId)).toEqual([d.factory.appId])
  expect(byRewards.get(rewardsV2.appId)).toEqual([factoryV2])

  const versions = new Map([[d.factory.appId, '1.1' as const], [factoryV2, '2' as const]])
  const all = [d.factory.appId, factoryV2, d.rewards.appId, rewardsV2.appId]
  job1 = new CashbackJob({ db, algorand, factoryAppIds: byRewards.get(d.rewards.appId)!, factoryVersions: versions, rewardsAppId: d.rewards.appId, excludedAppIds: all, signer: poster })
  job2 = new CashbackJob({ db, algorand, factoryAppIds: byRewards.get(rewardsV2.appId)!, factoryVersions: versions, rewardsAppId: rewardsV2.appId, rewardsVersion: 2, excludedAppIds: all, signer: poster })
  await db.insertInto('indexer_state').values({ name: 'main', last_round: 1n, block_round: 1n, block_time: new Date(8.64e15) }).execute()

  const sponsorAcct = await wallet(algo(10).microAlgo)
  const sponsor = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) })
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  app = await buildApp({
    db,
    algorand,
    sponsor,
    // as app.ts builds it from the config, without the 5 s cache (the test moves the clock)
    rewards: new RewardsSet([d.rewards.appId, rewardsV2.appId].map((id) => new RewardsService(db, algod, id, sponsor.limits.minClaimMicro, 0)), sponsor.limits.minClaimMicro),
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, rewardsAppId: d.rewards.appId, rewardsV2AppId: rewardsV2.appId, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 300_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('two rewards apps, one cashback', () => {
  let both: algosdk.Account
  let onlyNew: algosdk.Account
  const part1 = 500_000n
  const part2 = 300_000n

  it('each job counts only its own factories and posts its own week', async () => {
    both = await wallet(algo(1).microAlgo)
    onlyNew = await wallet(algo(1).microAlgo)
    await trade(d.factory.appId, both.addr.toString(), 2n * part1)
    await trade(factoryV2, both.addr.toString(), 2n * part2)
    await trade(factoryV2, onlyNew.addr.toString(), 1_000_000n)
    await algorand.send.payment({ sender: dispenser, receiver: d.factory.appAddress, amount: algo(5), note: note() })
    await algorand.send.payment({ sender: dispenser, receiver: algosdk.getApplicationAddress(factoryV2), amount: algo(5), note: note() })
    const buybackBefore = await balance(d.buyback.appAddress.toString())

    expect((await job1.tick()).at(-1)).toMatchObject({ step: 'post', state: 'done', note: expect.stringContaining('1 addresses') })
    expect((await job2.tick()).at(-1)).toMatchObject({ step: 'post', state: 'done', note: expect.stringContaining('2 addresses') })

    const weeks = await db.selectFrom('reward_epochs').select(['rewards_app_id', 'week_start', 'allocated', 'state']).orderBy('rewards_app_id').execute()
    expect(weeks).toEqual([
      { rewards_app_id: d.rewards.appId, week_start: lastWeek(), allocated: part1, state: 'posted' },
      { rewards_app_id: rewardsV2.appId, week_start: lastWeek(), allocated: part2 + 500_000n, state: 'posted' },
    ])
    // QwoopRewards 1 paid its share over the cap to the buyback at the post; QwoopRewardsV2 waits for its root to go live
    const g2 = (await algod.getApplicationByID(rewardsV2.appId).do()).params.globalState ?? []
    expect(g2.length).toBeGreaterThan(0)
    expect((await balance(d.buyback.appAddress.toString())) - buybackBefore).toBe(5_000_000n - part1)
  })

  it('shows one pending part per address, summed, and nothing to claim yet', async () => {
    const r = (await get(`/v1/rewards/${both.addr}`)).json()
    expect(r.live).toMatchObject({ total: '0', payout: '0', sponsorEligible: false })
    expect(r.pending).toMatchObject({ total: (part1 + part2).toString(), share: (part1 + part2).toString() })
    expect((r.apps as Json[]).map((a) => a.appId)).toEqual([d.rewards.appId.toString(), rewardsV2.appId.toString()])
    expect(await post('/v1/tx/claimRewards', { sender: both.addr.toString() })).toEqual({ status: 422, body: { error: 'refused', message: 'Nothing to claim yet.' } })
  })

  it('serves each app on its own: the summary, its list and its hash', async () => {
    const s1 = (await get('/v1/rewards')).json()
    expect(s1).toMatchObject({ appId: d.rewards.appId.toString(), apps: [d.rewards.appId.toString(), rewardsV2.appId.toString()] })
    const s2 = (await get(`/v1/rewards?app=${rewardsV2.appId}`)).json()
    expect(s2.appId).toBe(rewardsV2.appId.toString())
    const w = (s2.weeks as Json[])[0]!
    const list = await get(`/v1/rewards/weeks/${(w.week as string).slice(0, 10)}?app=${rewardsV2.appId}`)
    expect(list.status).toBe(200)
    expect(createHash('sha256').update(list.body).digest('hex')).toBe(w.dataHash)
    expect(JSON.parse(list.body).rewardsAppId).toBe(rewardsV2.appId.toString())
    expect((await get('/v1/rewards?app=999999')).status).toBe(404)
  })

  it('after 48 h one sponsored group claims both parts', async () => {
    await wait(172_800)
    const buybackBefore = await balance(d.buyback.appAddress.toString())
    const r = (await get(`/v1/rewards/${both.addr}`)).json()
    const payout = part1 - CLAIM_BOX_MBR + (part2 - CLAIM_BOX_MBR)
    expect(r.live).toMatchObject({ total: (part1 + part2).toString(), claimed: '0', payout: payout.toString(), firstClaim: true, proof: null, sponsorEligible: true })
    expect(r.pending).toBeNull()

    const before = await balance(both)
    const q = await post('/v1/tx/claimRewards', { sender: both.addr.toString() })
    expect(q.status).toBe(200)
    expect(q.body.sponsored).toBe(true)
    expect(q.body.signIndexes).toEqual([0, 1])
    const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, both) })
    expect(s.body).toMatchObject({ state: 'confirmed', sponsored: true, result: (part1 - CLAIM_BOX_MBR).toString() })
    expect((await balance(both)) - before).toBe(payout)
    // the first claim promoted QwoopRewardsV2's root: only now did its share over the cap reach the buyback
    expect((await balance(d.buyback.appAddress.toString())) - buybackBefore).toBe(5_000_000n - part2 - 500_000n)

    const after = (await get(`/v1/rewards/${both.addr}`)).json()
    expect(after.live).toMatchObject({ claimed: (part1 + part2).toString(), payout: '0' })
    expect(await post('/v1/tx/claimRewards', { sender: both.addr.toString() })).toEqual({ status: 422, body: { error: 'refused', message: 'Nothing to claim yet.' } })
  })

  it('an address with a part in one app only claims that one', async () => {
    const payout = 500_000n - CLAIM_BOX_MBR
    const r = (await get(`/v1/rewards/${onlyNew.addr}`)).json()
    expect(r.live).toMatchObject({ total: '500000', payout: payout.toString() })
    const q = await post('/v1/tx/claimRewards', { sender: onlyNew.addr.toString() })
    expect(q.body.signIndexes).toEqual([0])
    const before = await balance(onlyNew)
    const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, onlyNew) })
    expect(s.body).toMatchObject({ state: 'confirmed', result: payout.toString() })
    expect((await balance(onlyNew)) - before).toBe(payout)
  })

  it('the rows from before migration 0028 are adopted by the first rewards app', async () => {
    await db.insertInto('reward_claims').values({ txid: 'OLD', event_index: 0, rewards_app_id: 0n, account: both.addr.toString(), amount: 1n, total: 1n, round: 1n, block_time: new Date(0) }).execute()
    await db.insertInto('reward_epochs').values({ rewards_app_id: 0n, week_start: new Date('2026-01-05T00:00:00Z'), window_start: new Date(0), week_end: new Date('2026-01-12T00:00:00Z'), state: 'live', budget: 1n, allocated: 1n, to_buyback: 0n, total: 1n, list_json: '' }).execute()
    await db.insertInto('reward_entries').values({ rewards_app_id: 0n, week_start: new Date('2026-01-05T00:00:00Z'), address: both.addr.toString(), fee_paid: 2n, share: 1n, total: 1n }).execute()
    expect(await adoptLegacyRewardRows(db, d.rewards.appId)).toEqual({ weeks: 1, claims: 1 })
    expect(await db.selectFrom('reward_entries').select('rewards_app_id').where('week_start', '=', new Date('2026-01-05T00:00:00Z')).execute()).toEqual([{ rewards_app_id: d.rewards.appId }])
    expect(await adoptLegacyRewardRows(db, d.rewards.appId)).toEqual({ weeks: 0, claims: 0 })
  })
})
