import { createHash } from 'node:crypto'
import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { CLAIM_BOX_MBR, REWARDS_CHALLENGE_SECONDS, buildRewardTree, decodeRewardsGlobals, toHex } from '@qwoop/market'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { QwoopFactoryV2Client } from '../../../contracts/clients/QwoopFactoryV2Client'
import { type Deployment, type Signer, deployFactoryV2, deployQwoop, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import type { Alert } from '../src/alert.js'
import { CashbackJob, weekStartOf } from '../src/cashback.js'
import { decodeRewardsLog } from '../src/events.js'

/**
 * The weekly cashback root against LocalNet and a throwaway Postgres: trades are written straight
 * into qwoop.trades (the indexer's job, tested elsewhere), the chain does the rest. The job's clock
 * (weeks) is injected; the contract's clock (the 48 h) is moved with algod's block offset.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-cashback-test' })
const DAY = 86_400_000
let db: QwoopDb
let dispenser: Signer
let keeper: Signer
let guardian: Signer
let d: Deployment
/** qwoop-factory/2 next to 1.1: the cashback counts the fees paid on both. */
let v2: QwoopFactoryV2Client
let now = new Date()
let job: CashbackJob
const alerts: Alert[] = []
let n = 0
const note = () => `cashback test ${n++}`

async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}
async function latest(): Promise<number> {
  const last = (await algod.status().do()).lastRound
  return Number((await algod.block(last).headerOnly(true).do()).block.header.timestamp)
}
/** Moves the chain's clock forward once (dev mode adds the offset to every block, so it is reset). */
async function wait(seconds: number) {
  const before = await latest()
  await algod.setBlockOffsetTimestamp(seconds).do()
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: note() })
  await algod.setBlockOffsetTimestamp(0).do()
  expect(await latest()).toBeGreaterThanOrEqual(before + seconds)
}
async function globals() {
  const app = await algod.getApplicationByID(d.rewards.appId).do()
  return decodeRewardsGlobals((app.params?.globalState ?? []) as never)
}
/** A curve trade that paid `fee` of platform fee, during the week before the job's clock, on launch 0 of v1 (or of `factory`). */
async function trade(trader: string, fee: bigint, daysBeforeWeekEnd = 3, factory: bigint = d.factory.appId) {
  const t = new Date(weekStartOf(now).getTime() - daysBeforeWeekEnd * DAY)
  await db
    .insertInto('trades')
    .values({ txid: `T${n++}`, event_index: 0, factory_app_id: factory, launch_id: 0n, round: 1n, intra_round_offset: 0, trader, side: 'buy', algo_micro: fee * 100n, tokens: 1n, fee_platform: fee, price_after: '1', phase: 'curve', via: 'qwoop', block_time: t })
    .execute()
}
/** Where the indexer's watermark stands, as the job reads it (the indexer itself is tested elsewhere). */
async function indexedUntil(t: Date) {
  await db
    .insertInto('indexer_state')
    .values({ name: 'main', last_round: 1n, block_round: 1n, block_time: t })
    .onConflict((oc) => oc.column('name').doUpdateSet({ block_time: t }))
    .execute()
}
const balance = async (a: string) => (await algorand.account.getInformation(a)).balance.microAlgo
const nextWeek = () => (now = new Date(now.getTime() + 7 * DAY))
const epoch = async (week: Date) => db.selectFrom('reward_epochs').selectAll().where('week_start', '=', week).executeTakeFirstOrThrow()
const lastWeek = () => new Date(weekStartOf(now).getTime() - 7 * DAY)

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
  const deployer = await funded(algo(100).microAlgo)
  keeper = await funded(algo(10).microAlgo)
  guardian = await funded(algo(1).microAlgo)
  const treasury = (await funded(algo(1).microAlgo)).toString()
  const tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  d = await deployQwoop(algorand, {
    deployer,
    treasury,
    treasuryBps: 2_000n,
    tinyman,
    nfdRegistry: 0n,
    rewardsPoster: keeper.toString(),
    rewardsGuardian: guardian.toString(),
  })
  v2 = await deployFactoryV2(algorand, { deployer, tinyman, nfdRegistry: 0n, nodeOperator: treasury }, d)
  // launch 0 on each factory
  for (const [factory, asset] of [[d.factory.appId, 1n], [v2.appId, 2n]] as const) {
    await db
      .insertInto('launches')
      .values({ factory_app_id: factory, launch_id: 0n, asset_id: asset, creator: keeper.toString(), creator_deposit: 0n, launch_round: 1n, launch_txid: `L${asset}`, launched_at: new Date(0) } as never)
      .execute()
  }
  job = new CashbackJob({ db, algorand, factoryAppIds: [d.factory.appId, v2.appId], rewardsAppId: d.rewards.appId, buybackAppId: d.buyback.appId, signer: keeper, now: () => now, alert: (a) => alerts.push(a), factoryVersions: new Map([[d.factory.appId, '1.1'], [v2.appId, '2']]) })
  // the indexer is caught up unless a test says otherwise
  await indexedUntil(new Date(8.64e15))
}, 300_000)

afterAll(async () => {
  await pool.end()
})

describe('the weekly cashback root', () => {
  let a: Signer
  let b: Signer
  let c: Signer

  it('only reconciles when the keeper is not the poster', async () => {
    const other = new CashbackJob({ db, algorand, factoryAppIds: [d.factory.appId, v2.appId], rewardsAppId: d.rewards.appId, signer: guardian, now: () => now })
    const out = await other.tick()
    expect(out).toEqual([{ step: 'post', state: 'skipped', note: `the keeper is not the poster (${keeper.toString()})` }])
    expect(await other.tick()).toEqual([])
  })

  it('posts nothing while there is too little to hand out, and keeps the week for later', async () => {
    a = await funded(algo(1).microAlgo)
    b = await funded(algo(1).microAlgo)
    await trade(a.toString(), 3_000_000n)
    const out = await job.tick()
    expect(out.at(-1)).toMatchObject({ step: 'post', state: 'skipped' })
    expect((await epoch(lastWeek())).state).toBe('empty')
    // once a week: the next pass does nothing
    expect(await job.tick()).toEqual([])
  })

  it('builds nothing while the indexer is behind the week end, and counts the late trades once it catches up', async () => {
    nextWeek()
    const weekEnd = weekStartOf(now)
    await indexedUntil(new Date(weekEnd.getTime() - 1_000))
    const out = await job.tick()
    expect(out.at(-1)).toMatchObject({ step: 'post', state: 'skipped' })
    expect(out.at(-1)?.note).toContain('waiting for the indexer')
    expect(await db.selectFrom('reward_epochs').select('state').where('week_start', '=', lastWeek()).executeTakeFirst()).toBeUndefined()
    // a trade from the week's last minute on the v2 factory's curve, indexed late; the buyback's own buy earns nothing
    await trade(b.toString(), 1_000_000n, 1 / 1_440, v2.appId)
    await trade(d.buyback.appAddress.toString(), 5_000_000n)
    await indexedUntil(weekEnd)
  })

  it('sweeps the block rewards of both factories in and posts the root over the fees paid on both, capped at half the fee, the rest to the buyback', async () => {
    // stands in for block rewards: ALGO on the factories' accounts that they do not owe
    await algorand.send.payment({ sender: dispenser, receiver: d.factory.appAddress, amount: algo(7), note: note() })
    await algorand.send.payment({ sender: dispenser, receiver: v2.appAddress, amount: algo(3), note: note() })
    const buybackBefore = await balance(d.buyback.appAddress.toString())

    const out = await job.tick()
    expect(out.at(-1)).toMatchObject({ step: 'post', state: 'done' })
    const row = await epoch(lastWeek())
    expect(row.state).toBe('posted')
    // a's trade from the empty week rolled over into this window
    expect(row.window_start.getTime()).toBe(0)
    expect(row.allocated).toBe(2_000_000n)
    expect(row.to_buyback).toBe(row.budget - 2_000_000n)
    expect(row.budget).toBeGreaterThanOrEqual(10_000_000n)

    const g = await globals()
    expect(g.pendingTotal).toBe(2_000_000n)
    expect(toHex(g.pendingRoot)).toBe(toHex(row.root!))
    // the post's round, its epoch and go-live time, all from the confirmed post itself (Neon review I3)
    let confirmedRound: bigint | undefined
    for (let i = 0; i < 20 && confirmedRound === undefined; i++) {
      confirmedRound = await algorand.client.indexer.lookupTransactionByID(row.txid!).do().then((r) => r.transaction.confirmedRound, () => undefined)
      if (confirmedRound === undefined) await new Promise((r) => setTimeout(r, 500))
    }
    expect(row.posted_round).toBe(confirmedRound)
    expect(row.chain_epoch).toBe(g.epoch)
    expect(row.live_at!.getTime()).toBe(Number(g.pendingAt + REWARDS_CHALLENGE_SECONDS) * 1_000)
    expect(createHash('sha256').update(row.list_json).digest().equals(row.data_hash!)).toBe(true)
    expect((await balance(d.buyback.appAddress.toString())) - buybackBefore).toBe(row.to_buyback)

    const list = JSON.parse(row.list_json) as { entries: { address: string; total: string }[]; root: string }
    const tree = buildRewardTree(new Map(list.entries.map((e) => [e.address, BigInt(e.total)])))
    expect(toHex(tree.root)).toBe(list.root)
    expect(new Map(list.entries.map((e) => [e.address, e.total]))).toEqual(new Map([[a.toString(), '1500000'], [b.toString(), '500000']]))
    await indexedUntil(new Date(8.64e15)) // caught up again for the weeks that follow
  })

  it('makes the root live after 48 h, and the stored list pays a claim', async () => {
    expect(await job.tick()).toEqual([])
    await wait(172_800)
    const out = await job.tick()
    expect(out.map((o) => `${o.step}:${o.state}:${o.note ?? ''}`)).toContain('activate:done:')
    expect((await epoch(lastWeek())).state).toBe('live')

    const rows = await db.selectFrom('reward_entries').select(['address', 'total']).where('week_start', '=', lastWeek()).execute()
    const tree = buildRewardTree(new Map(rows.map((r) => [r.address, r.total])))
    const before = await balance(a.toString())
    const claim = await d.rewards.send.claim({ sender: a, note: note(), args: { account: a.toString(), total: 1_500_000n, proof: tree.proof(a.toString()) }, staticFee: microAlgo(2_000), populateAppCallResources: true })
    expect((await balance(a.toString())) - before).toBe(1_500_000n - CLAIM_BOX_MBR - 2_000n)
    // the indexer reads the claim's log as the cashback paid (the numbers page)
    const logs = (claim.confirmation.logs ?? []).map((l) => decodeRewardsLog(l)).filter((e) => e !== null)
    expect(logs).toEqual([{ name: 'RewardsClaimed', account: a.toString(), amount: 1_500_000n, total: 1_500_000n }])
  })

  it('a cancelled week rolls its trades into the next one, on top of the live totals', async () => {
    nextWeek()
    c = await funded(algo(1).microAlgo)
    await trade(c.toString(), 2_000_000n)
    await algorand.send.payment({ sender: dispenser, receiver: d.factory.appAddress, amount: algo(5), note: note() })
    const posted = await job.tick()
    expect(posted.at(-1), JSON.stringify(posted, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).toMatchObject({ step: 'post', state: 'done' })
    const cancelledWeek = lastWeek()

    await d.rewards.send.cancelRoot({ sender: guardian, note: note() })
    const out = await job.tick()
    expect(out).toContainEqual({ step: 'reconcile', week: cancelledWeek.toISOString(), state: 'done', note: 'cancelled' })

    nextWeek()
    await trade(b.toString(), 2_000_000n)
    await algorand.send.payment({ sender: dispenser, receiver: d.factory.appAddress, amount: algo(5), note: note() })
    expect((await job.tick()).at(-1)).toMatchObject({ step: 'post', state: 'done' })
    const row = await epoch(lastWeek())
    expect(row.window_start.getTime()).toBe(cancelledWeek.getTime())
    const totals = new Map((JSON.parse(row.list_json) as { entries: { address: string; total: string }[] }).entries.map((e) => [e.address, e.total]))
    // a and b keep what the live root gave them; c's cancelled week counts now; b adds this week's share
    expect(totals).toEqual(new Map([[a.toString(), '1500000'], [b.toString(), '1500000'], [c.toString(), '1000000']]))
    expect((await globals()).pendingTotal).toBe(4_000_000n)
  })

  it('refuses to post when the stored totals do not add up to the live root', async () => {
    await wait(172_800)
    await job.tick()
    const live = lastWeek()
    expect((await epoch(live)).state).toBe('live')
    await db.updateTable('reward_entries').set({ total: 1n }).where('week_start', '=', live).where('address', '=', c.toString()).execute()
    nextWeek()
    await trade(a.toString(), 1_000_000n)
    const out = await job.tick()
    expect(out.at(-1)).toMatchObject({ step: 'post', state: 'failed' })
    expect(out.at(-1)?.note).toContain('stored totals add up to')
    expect((await globals()).pendingAt).toBe(0n)
  })

  it('never activates a pending root it did not build, and reports it on every pass', async () => {
    const g0 = await globals()
    const stranger = new Uint8Array(32).fill(7)
    const post = () => d.rewards.send.postRoot({ sender: keeper, note: note(), args: { root: stranger, total: g0.liveTotal, toBuyback: 0n, dataHash: new Uint8Array(32) }, staticFee: microAlgo(2_000) })
    await post()
    alerts.length = 0
    const out = await job.tick()
    expect(out.at(-1)).toMatchObject({ step: 'activate', state: 'failed' })
    expect(out.at(-1)?.note).toContain('unknown pending root')
    expect(alerts.map((a) => a.kind)).toEqual(['unknown_pending_root'])
    expect(alerts[0]!.root).toBe(toHex(stranger))
    await job.tick()
    expect(alerts.length).toBe(2)

    // cancelled: quiet again
    await d.rewards.send.cancelRoot({ sender: guardian, note: note(), args: [] })
    alerts.length = 0
    expect((await job.tick()).find((o) => o.state === 'failed' && o.note?.includes('unknown'))).toBeUndefined()
    expect(alerts).toEqual([])

    // past its 48 h, the job still does not make it live
    await post()
    await wait(172_800)
    await job.tick()
    expect(alerts.map((a) => a.kind)).toEqual(['unknown_pending_root'])
    const g = await globals()
    expect(toHex(g.pendingRoot)).toBe(toHex(stranger))
    expect(toHex(g.liveRoot)).toBe(toHex(g0.liveRoot))
  })
})
