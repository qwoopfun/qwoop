import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp, priceDecimal } from '@qwoop/db'
import { poolProgram, thesisNote } from '@qwoop/market'
import algosdk from 'algosdk'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Deployment, type Signer, deployQwoop, deployTinymanLocal, graduate, setToken } from '../../../contracts/deploy/deploy'
import { HolderSync } from '../src/holders.js'
import { QwoopIndexer } from '../src/indexer.js'
import type { Alert } from '../src/alert.js'
import { QwoopKeeper } from '../src/keeper.js'
import { Leader } from '../src/leader.js'

/**
 * The indexer against real chain data: AlgoKit LocalNet (algod + indexer, Tinyman v2 from the
 * mainnet bytecode) and a throwaway Postgres 17 (packages/db/README.md). Every number the indexer
 * writes is compared with the contract's own state.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const P = C.DEFAULT_PARAMS
const F = C.DEFAULT_FEES
const CAP = C.windowWalletCap(P, F)

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const indexerClient = algorand.client.indexer
const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-indexer-test' })
let db: QwoopDb
let dispenser: Signer
let deployer: Signer
let d: Deployment
let tinyman: bigint
let qi: QwoopIndexer
let startRound: bigint

let tick = 0
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `idx tick ${tick++}` })
}
async function funded(amount: bigint): Promise<Signer> {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}
const utf8 = (v: string) => new TextEncoder().encode(v)
const pay = (from: Signer, amount: bigint) => algorand.createTransaction.payment({ sender: from, receiver: d.factory.appAddress, amount: microAlgo(amount) })

/** Syncs until the indexer has every round algod has (the indexer trails algod by a moment). */
async function syncToChain(): Promise<void> {
  const target = BigInt((await algod.status().do()).lastRound)
  for (let i = 0; i < 100; i++) {
    await qi.syncOnce()
    if ((await qi.watermark()) >= target) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`indexer did not reach round ${target}`)
}

async function curveOf(launchId: bigint) {
  return (await d.factory.send.getCurve({ args: { launchId } })).return!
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
  deployer = await funded(algo(100).microAlgo)
  startRound = BigInt((await algod.status().do()).lastRound)
  tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  d = await deployQwoop(algorand, { deployer, treasury: (await funded(algo(1).microAlgo)).toString(), treasuryBps: 2_000n, tinyman, nfdRegistry: 0n })
  qi = new QwoopIndexer({ db, algod, indexer: indexerClient, apps: { factories: [d.factory.appId], buyback: d.buyback.appId, tinyman }, startRound, maxIndexerRoundsToSync: 1_000 })
}, 300_000)

afterAll(async () => {
  await pool.end()
})

describe('the indexer on LocalNet', () => {
  let launchId: bigint
  let asset: bigint
  let creator: Signer
  let d1: Signer
  let d2: Signer
  let trader: Signer
  let boxMbr: bigint

  it('indexes a launch, the window, its settlement and curve trades, with the theses in their notes', async () => {
    boxMbr = (await d.factory.send.holderBoxMbr()).return!
    creator = await funded(CAP + algo(50).microAlgo)
    d1 = await funded(CAP + algo(50).microAlgo)
    d2 = await funded(CAP + algo(50).microAlgo)
    trader = await funded(algo(2_000).microAlgo)

    launchId = (await d.factory.state.global.launches()) ?? 0n
    // the creator's first buy, at the cap: in the launch call, before the window (its quote needs an op-up)
    const cost = (await d.factory.send.launchCost({ args: { creatorBuy: CAP } })).return!
    asset = (
      await d.factory.send.launch({
        sender: creator,
        args: { pay: pay(creator, cost), name: 'Indexed', unitName: 'IDX', url: 'ipfs://bafkreiqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', metadataHash: new Uint8Array(32), creatorBuy: CAP },
        note: thesisNote('launch', 'A token to test the indexer.'),
        coverAppCallInnerTransactionFees: true,
        maxFee: microAlgo(10_000),
      })
    ).return!
    await d.factory.send.deposit({ sender: d1, args: { pay: pay(d1, CAP + boxMbr), launchId }, note: thesisNote('window', 'Same price as the bots.') })
    await d.factory.send.deposit({ sender: d2, args: { pay: pay(d2, CAP / 2n + boxMbr), launchId } })
    while ((await d.factory.send.windowOpen({ args: { launchId } })).return) await nextRound()

    // the first buy after the window settles it; d1's buy also claims d1's window share
    await d.factory.send.buy({
      sender: trader,
      args: { pay: pay(trader, algo(100).microAlgo + boxMbr), launchId, minTokensOut: 0 },
      note: thesisNote('buy', 'Bought after the window, the chart is clean.'),
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
    await d.factory.send.buy({ sender: d1, args: { pay: pay(d1, algo(10).microAlgo), launchId, minTokensOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
    const held = (await d.factory.send.balanceOf({ args: { launchId, holder: trader.toString() } })).return!
    await d.factory.send.sell({ sender: trader, args: { launchId, tokensIn: held / 2n, minAlgoOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })

    await syncToChain()

    const l = await db.selectFrom('launches').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect(l).toMatchObject({ asset_id: asset, creator: creator.toString(), name: 'Indexed', unit_name: 'IDX', url: 'ipfs://bafkreiqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', image_cid: 'bafkreiqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', status: 'curve', creator_deposit: CAP })

    // the curve row equals the contract's state
    const onChain = await curveOf(launchId)
    const row = await db.selectFrom('curves').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect([row.real_algo, row.token_reserve, row.creator_fees, row.liquidity_fund, row.window_total]).toEqual([
      onChain.realAlgo, onChain.tokenReserve, onChain.creatorFees, onChain.liquidityFund, onChain.windowDeposits,
    ])
    expect(row.window_depositors).toBe(2) // the creator bought at launch, not in the window
    expect(row.trades).toBe(5) // the creator's first buy, the settlement, two buys, one sell

    // trades: the creator's first buy at launch, the window as one aggregate buy, then the curve;
    // candles add up to the trades
    const trades = await db.selectFrom('trades').selectAll().where('launch_id', '=', launchId).orderBy('round').orderBy('intra_round_offset').execute()
    expect(trades.map((t) => [t.phase, t.side])).toEqual([['curve', 'buy'], ['window', 'buy'], ['curve', 'buy'], ['curve', 'buy'], ['curve', 'sell']])
    expect([trades[0]!.trader, trades[0]!.algo_micro, trades[0]!.tokens, trades[0]!.round]).toEqual([creator.toString(), CAP, onChain.creatorLocked, l.launch_round])
    // the window paid one price, no lower than the creator's at the start of the curve
    expect(trades[1]!.algo_micro * trades[0]!.tokens).toBeGreaterThanOrEqual(trades[0]!.algo_micro * trades[1]!.tokens)
    // LocalNet accounts are plain Ed25519: every row says so (migration 0011); a Falcon account would say pqsig
    expect(trades.map((t) => t.signer)).toEqual(['sig', 'sig', 'sig', 'sig', 'sig'])
    const deposits = await db.selectFrom('window_deposits').select('signer').where('launch_id', '=', launchId).execute()
    expect(deposits.length).toBeGreaterThan(0)
    expect(deposits.every((r) => r.signer === 'sig')).toBe(true)
    const volume = trades.reduce((s, t) => s + t.algo_micro, 0n)
    for (const span of ['1m', '1d'] as const) {
      const v = await db.selectFrom('candles').select(sql<bigint>`sum(volume_micro)::bigint`.as('v')).where('launch_id', '=', launchId).where('span', '=', span).executeTakeFirstOrThrow()
      expect(v.v).toBe(volume)
    }
    expect(row.volume_micro).toBe(volume)

    // holders equal the in-app balances; the creator's first buy is locked in the curve
    for (const h of [d1, trader]) {
      const bal = (await d.factory.send.balanceOf({ args: { launchId, holder: h.toString() } })).return!
      const r = await db.selectFrom('holders').select(['balance', 'locked']).where('launch_id', '=', launchId).where('address', '=', h.toString()).executeTakeFirstOrThrow()
      expect(r).toEqual({ balance: bal, locked: 0n })
    }
    const ch = await db.selectFrom('holders').select(['balance', 'locked']).where('launch_id', '=', launchId).where('address', '=', creator.toString()).executeTakeFirstOrThrow()
    expect(ch).toEqual({ balance: 0n, locked: onChain.creatorLocked })
    expect(onChain.creatorLocked * 10_000n).toBeLessThanOrEqual(P.supply * C.WINDOW_WALLET_SHARE_BPS)

    const theses = await db.selectFrom('theses').select(['kind', 'author', 'body', 'algo_micro', 'tokens']).where('launch_id', '=', launchId).orderBy('round').execute()
    expect(theses).toEqual([
      { kind: 'launch', author: creator.toString(), body: 'A token to test the indexer.', algo_micro: CAP, tokens: onChain.creatorLocked },
      { kind: 'window', author: d1.toString(), body: 'Same price as the bots.', algo_micro: CAP, tokens: 0n },
      { kind: 'buy', author: trader.toString(), body: 'Bought after the window, the chart is clean.', algo_micro: algo(100).microAlgo, tokens: expect.any(BigInt) },
    ])
  })

  it('applies a replayed range without counting anything twice', async () => {
    const snapshot = async () => ({
      trades: (await db.selectFrom('trades').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow()).n,
      volume: (await db.selectFrom('candles').select(sql<bigint>`sum(volume_micro)::bigint`.as('v')).where('span', '=', '1m').executeTakeFirstOrThrow()).v,
      curve: await db.selectFrom('curves').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow(),
      holders: await db.selectFrom('holders').selectAll().orderBy('address').execute(),
      outbox: (await db.selectFrom('outbox').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow()).n,
    })
    const before = await snapshot()
    // as if the process died after the commit was lost: the watermark goes back, the rows stay
    await db.updateTable('indexer_state').set({ last_round: startRound - 1n }).where('name', '=', 'main').execute()
    await syncToChain()
    expect(await snapshot()).toEqual(before)
  })

  it('indexes completion, graduation, the claims and the fee payouts', async () => {
    const s = await curveOf(launchId)
    const toComplete = C.grossForNet(P.targetAlgo - s.realAlgo, F.feeBps) + algo(10).microAlgo
    const whale = await funded(toComplete + algo(100).microAlgo)
    await d.factory.send.buy({ sender: whale, args: { pay: pay(whale, toComplete + boxMbr), launchId, minTokensOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
    const keeper = await funded(algo(10).microAlgo)
    await graduate(algorand, d.factory, keeper, launchId, tinyman)
    await algorand.send.assetOptIn({ sender: creator, assetId: asset })
    await d.factory.send.claimTokens({ sender: creator, args: { launchId, holder: creator.toString() }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) })
    await d.factory.send.claimCreatorFees({ sender: keeper, args: { launchId }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) })
    await d.factory.send.sweepPlatformFees({ sender: keeper, args: [], coverAppCallInnerTransactionFees: true, maxFee: microAlgo(5_000) })

    await syncToChain()

    const l = await db.selectFrom('launches').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    const c = await curveOf(launchId)
    expect(l.status).toBe('graduated')
    expect(l.lp_asset_id).toBe(c.lpAsset)
    const g = await db.selectFrom('graduations').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect(g.caller).toBe(keeper.toString())
    expect(g.lp_locked).toBe(c.lpLocked)
    // the creator claimed everything: the first buy's tokens that were locked, now in the wallet
    const ch = await db.selectFrom('holders').selectAll().where('launch_id', '=', launchId).where('address', '=', creator.toString()).executeTakeFirstOrThrow()
    expect(ch.balance_asa).toBe((await algorand.asset.getAccountInformation(creator, asset)).balance)
    expect([ch.balance, ch.locked]).toEqual([0n, 0n])
    const fees = await db.selectFrom('curves').select('creator_fees').where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect(fees.creator_fees).toBe(c.creatorFees) // 0 after the claim
    expect((await db.selectFrom('creator_claims').selectAll().execute()).length).toBe(1)
    expect((await db.selectFrom('platform_sweeps').selectAll().execute()).length).toBe(1)
    // every event reached the outbox once, in order
    const topics = (await db.selectFrom('outbox').select('topic').orderBy('id').execute()).map((r) => r.topic)
    expect(topics.filter((t) => t === 'chain.Graduated')).toHaveLength(1)
    expect(topics.indexOf('chain.CurveCompleted')).toBeLessThan(topics.indexOf('chain.Graduated'))
  })

  it('a replayed completion never puts the curve back to its state at completion', async () => {
    const before = await db.selectFrom('curves').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    // as if events after the completion (the exit's sells) had moved the curve since
    await db.updateTable('curves').set({ real_algo: before.real_algo - 1n, token_reserve: before.token_reserve + 1n }).where('launch_id', '=', launchId).execute()
    await db.updateTable('indexer_state').set({ last_round: startRound - 1n }).where('name', '=', 'main').execute()
    await syncToChain()
    const after = await db.selectFrom('curves').selectAll().where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect([after.real_algo, after.token_reserve]).toEqual([before.real_algo - 1n, before.token_reserve + 1n])
    await db.updateTable('curves').set({ real_algo: before.real_algo, token_reserve: before.token_reserve }).where('launch_id', '=', launchId).execute()
  })

  it('stamps the watermark with its block time, and writes a heartbeat on every pass', async () => {
    const s = await db.selectFrom('indexer_state').selectAll().where('name', '=', 'main').executeTakeFirstOrThrow()
    expect(s.block_round).not.toBeNull()
    expect(s.block_round!).toBeLessThanOrEqual(s.last_round)
    const header = await algod.block(s.block_round!).headerOnly(true).do()
    expect(s.block_time!.getTime()).toBe(Number(header.block.header.timestamp) * 1_000)
    await db.updateTable('indexer_state').set({ heartbeat_at: new Date(0) }).where('name', '=', 'main').execute()
    await qi.heartbeat()
    const h = await db.selectFrom('indexer_state').select('heartbeat_at').where('name', '=', 'main').executeTakeFirstOrThrow()
    expect(Date.now() - h.heartbeat_at!.getTime()).toBeLessThan(60_000)
  })

  it('indexes the swaps on the Tinyman pool after graduation, with the price from the reserves', async () => {
    const poolAddr = algorand.account.logicsig(poolProgram(tinyman, asset)).addr
    const swapper = await funded(algo(200).microAlgo)
    await algorand.send.assetOptIn({ sender: swapper, assetId: asset })
    const swapCall = (note?: Uint8Array) => ({
      sender: swapper, appId: tinyman, args: [utf8('swap'), utf8('fixed-input'), algosdk.encodeUint64(1n)],
      accountReferences: [poolAddr], assetReferences: [asset, 0n], extraFee: microAlgo(1_000), ...(note ? { note } : {}),
    })
    await algorand.newGroup()
      .addPayment({ sender: swapper, receiver: poolAddr, amount: algo(50) })
      .addAppCall(swapCall(thesisNote('buy', 'Graduated and still cheap next to its peers.')))
      .send()
    const bought = (await algorand.asset.getAccountInformation(swapper, asset)).balance
    await algorand.newGroup()
      .addAssetTransfer({ sender: swapper, receiver: poolAddr, assetId: asset, amount: bought / 2n })
      .addAppCall(swapCall())
      .send()

    await syncToChain()

    const pt = await db.selectFrom('trades').selectAll().where('launch_id', '=', launchId).where('phase', '=', 'pool').orderBy('round').orderBy('intra_round_offset').execute()
    expect(pt.map((t) => [t.side, t.trader, t.via])).toEqual([['buy', swapper.toString(), 'qwoop'], ['sell', swapper.toString(), 'extern']])
    expect(pt[0]!.algo_micro).toBe(algo(50).microAlgo)
    expect(pt[0]!.tokens).toBe(bought)
    expect(pt[1]!.tokens).toBe(bought / 2n)
    // the last price is the pool's, read back from Tinyman's own state
    const ls = await algorand.app.getLocalState(tinyman, poolAddr)
    const r1 = (ls.asset_1_reserves as { value: bigint }).value
    const r2 = (ls.asset_2_reserves as { value: bigint }).value
    expect([pt[1]!.token_reserve_after, pt[1]!.real_algo_after]).toEqual([r1, r2])
    expect(pt[1]!.price_after).toBe(priceDecimal(r2, r1))
    expect((await db.selectFrom('curves').select('price').where('launch_id', '=', launchId).executeTakeFirstOrThrow()).price).toBe(priceDecimal(r2, r1))
    // the wallet balance follows the pool trades
    const h = await db.selectFrom('holders').select('balance_asa').where('launch_id', '=', launchId).where('address', '=', swapper.toString()).executeTakeFirstOrThrow()
    expect(h.balance_asa).toBe((await algorand.asset.getAccountInformation(swapper, asset)).balance)
    const t = await db.selectFrom('theses').select(['kind', 'body', 'algo_micro', 'tokens']).where('author', '=', swapper.toString()).executeTakeFirstOrThrow()
    expect(t).toEqual({ kind: 'buy', body: 'Graduated and still cheap next to its peers.', algo_micro: algo(50).microAlgo, tokens: bought })
  })

  it('re-reads the wallet balances of a graduated token, plain transfers included', async () => {
    const hs = new HolderSync({ db, algod, indexer: indexerClient, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId })
    // a plain transfer between wallets: no Qwoop event, so only the snapshot can see it
    const friend = await funded(algo(1).microAlgo)
    await algorand.send.assetOptIn({ sender: friend, assetId: asset })
    // the creator's wallet is known to hold tokens (claimed above): send part of them
    const sent = (await algorand.asset.getAccountInformation(creator, asset)).balance / 4n
    await algorand.send.assetTransfer({ sender: creator, receiver: friend, assetId: asset, amount: sent })
    await syncToChain()
    expect(await db.selectFrom('holders').select('address').where('address', '=', friend.toString()).executeTakeFirst()).toBeUndefined()

    expect(await hs.pass()).toBeGreaterThanOrEqual(1)
    const rows = await db.selectFrom('holders').select(['address', 'balance_asa', 'kind']).where('launch_id', '=', launchId).execute()
    const of = (a: string) => rows.find((r) => r.address === a)
    for (const a of [creator.toString(), friend.toString()]) {
      expect(of(a)?.balance_asa).toBe((await algorand.asset.getAccountInformation(a, asset)).balance)
      expect(of(a)?.kind).toBe('wallet')
    }
    expect(of(friend.toString())?.balance_asa).toBe(sent)
    const poolAddr = algorand.account.logicsig(poolProgram(tinyman, asset)).addr.toString()
    expect(of(poolAddr)).toMatchObject({ kind: 'pool', balance_asa: (await algorand.asset.getAccountInformation(poolAddr, asset)).balance })
    expect(of(d.burnVault.appAddress.toString())?.kind).toBe('burn')
    // every wallet balance in the table is the chain's
    let total = 0n
    for (const r of rows) total += r.balance_asa
    // the factory's window dust is an 'app' row too, so the rows add up to the whole supply
    expect(total).toBe((await algorand.asset.getById(asset)).total)
    const l = await db.selectFrom('launches').select(['holders_dirty', 'holders_round']).where('launch_id', '=', launchId).executeTakeFirstOrThrow()
    expect(l.holders_dirty).toBe(false)
    expect(l.holders_round).toBeGreaterThan(0n)
    // nothing new: not due again
    expect((await hs.due()).find((x) => x.launch_id === launchId)).toBeUndefined()
  })

  it('the keeper settles, graduates, harvests, sweeps and pokes, each once', async () => {
    const signer = await funded(algo(50).microAlgo)
    const keeper = new QwoopKeeper({
      db, algorand, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, signer,
      // a real floor: below it a harvest only collects Tinyman's rounding dust
      harvestEveryRounds: 5n, harvestMinAlgo: 10_000n, sweepMinAlgo: 1n,
      // the buyback's token is set halfway through: look at its state on every pass
      pokeRecheckRounds: 1n,
      // any ALGO a poke could spend counts as exposed here, so the check runs end to end
      exposureAlertBps: 0n,
      alert: (x) => alerts.push(x),
    })
    const alerts: { kind: string; message: string }[] = []
    const done = (jobs: Awaited<ReturnType<QwoopKeeper['tick']>>, kind: string, id: bigint) => jobs.find((j) => j.kind === kind && j.launchId === id)

    // a second launch whose window closes with no trade after it
    const creator2 = await funded(CAP + algo(50).microAlgo)
    const launch2 = (await d.factory.state.global.launches()) ?? 0n
    const cost = (await d.factory.send.launchCost({ args: { creatorBuy: CAP } })).return!
    await d.factory.send.launch({
      sender: creator2,
      args: { pay: pay(creator2, cost), name: 'Kept', unitName: 'KPT', url: 'ipfs://bafy-kept', metadataHash: new Uint8Array(32), creatorBuy: CAP },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
    while ((await d.factory.send.windowOpen({ args: { launchId: launch2 } })).return) await nextRound()
    for (let i = 0; i < 5; i++) await nextRound() // the first launch's harvest slot comes due
    await syncToChain()

    const first = await keeper.tick()
    expect(done(first, 'settle', launch2)?.state).toBe('done')
    expect(done(first, 'harvest', launchId)?.state).toBe('done') // the pool trades above earned the locked LP fees
    expect((await curveOf(launch2)).settled).toBe(true)
    await syncToChain()
    expect((await db.selectFrom('launches').select('status').where('launch_id', '=', launch2).executeTakeFirstOrThrow()).status).toBe('curve')
    const hv = await db.selectFrom('harvests').selectAll().where('launch_id', '=', launchId).execute()
    expect(hv.map((h) => h.caller)).toEqual([signer.toString()])
    expect(hv[0]!.creator + hv[0]!.platform).toBe(hv[0]!.algo)

    // nothing is done twice: the same slot is not retried, a settled window is not settled again
    const again = await keeper.tick()
    expect(again.filter((j) => j.state === 'done' && j.note !== 'already handled')).toEqual([])

    // the curve completes: the keeper graduates it and is paid the reward
    const s = await curveOf(launch2)
    const toComplete = C.grossForNet(P.targetAlgo - s.realAlgo, F.feeBps) + algo(10).microAlgo
    const whale = await funded(toComplete + algo(100).microAlgo)
    await d.factory.send.buy({ sender: whale, args: { pay: pay(whale, toComplete + (await d.factory.send.holderBoxMbr()).return!), launchId: launch2, minTokensOut: 0 }, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(10_000) })
    await syncToChain()
    const grad = await keeper.tick()
    expect(done(grad, 'graduate', launch2)?.state).toBe('done')
    await syncToChain()
    const g2 = await db.selectFrom('graduations').selectAll().where('launch_id', '=', launch2).executeTakeFirstOrThrow()
    expect(g2.caller).toBe(signer.toString())
    expect((await curveOf(launch2)).graduated).toBe(true)

    // the buyback buys the first launch's token on its pool once it is set: sweep, then poke
    await setToken(d.buyback, deployer, launchId)
    const pk = await keeper.tick()
    expect(done(pk, 'poke', -1n)?.state).toBe('done')
    const exposed = alerts.filter((x) => x.kind === 'buyback_exposed')
    expect(exposed).toHaveLength(1) // read before the poke, at most once an hour
    expect(exposed[0]!.message).toMatch(/QwoopBuyback 1 could spend [0-9.]+ ALGO/)
    expect((await d.factory.state.global.platformFees()) ?? 0n).toBe(0n) // swept before the poke
    await syncToChain()
    const pokes = await db.selectFrom('pokes').selectAll().execute()
    expect(pokes.map((p) => p.caller)).toEqual([signer.toString()])
    const bb = await db.selectFrom('trades').selectAll().where('trader', '=', d.buyback.appAddress.toString()).execute()
    expect(bb.map((t) => [t.launch_id, t.phase, t.side])).toEqual([[launchId, 'pool', 'buy']])
    expect(bb[0]!.algo_micro).toBe(pokes[0]!.spent)
    // and the next pass has nothing to poke: the buyback paces itself
    expect((await keeper.tick()).find((j) => j.kind === 'poke')).toBeUndefined()

    // one done job per settle, graduate and poke; harvests may repeat in later slots (the poke's buy paid the LP)
    const jobs = await db.selectFrom('keeper_jobs').select(['kind', 'launch_id']).where('state', '=', 'done').execute()
    const n = (kind: string) => jobs.filter((j) => j.kind === kind).length
    expect([n('settle'), n('graduate'), n('poke')]).toEqual([1, 1, 1])
    expect(n('harvest')).toBeGreaterThanOrEqual(1)
  })

  it('re-arms a settle the chain refused while the launch still waits, backs off a failing job and reports it', async () => {
    const signer = await funded(algo(5).microAlgo)
    const alerts: Alert[] = []
    const keeper = new QwoopKeeper({
      db, algorand, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, signer,
      harvestEveryRounds: 1_000_000n, maxAttempts: 2, retryBaseMs: 60_000, alert: (a) => alerts.push(a),
      // a small signer on purpose: the low-balance watch has its own tests, here only job alerts count
      lowBalance: 0n,
    })
    const settleRow = (id: bigint) => db.selectFrom('keeper_jobs').selectAll().where('kind', '=', 'settle').where('launch_id', '=', id).executeTakeFirst()
    const outcome = (jobs: Awaited<ReturnType<QwoopKeeper['tick']>>, id: bigint) => jobs.find((j) => j.kind === 'settle' && j.launchId === id)

    // a stale database: the launch still looks like it waits for its settle, the chain says it is done
    await db.updateTable('launches').set({ status: 'window' }).where('launch_id', '=', launchId).execute()
    expect(outcome(await keeper.tick(), launchId)?.state).toBe('skipped')
    expect(outcome(await keeper.tick(), launchId)).toBeUndefined() // not again right away
    await db.updateTable('keeper_jobs').set({ updated_at: new Date(Date.now() - 3_600_000) }).where('kind', '=', 'settle').where('launch_id', '=', launchId).execute()
    expect(outcome(await keeper.tick(), launchId)?.state).toBe('skipped') // re-armed, tried again
    expect((await settleRow(launchId))?.attempts).toBe(2)
    await db.updateTable('launches').set({ status: 'graduated' }).where('launch_id', '=', launchId).execute()

    // a launch the contract does not know: every attempt fails, each one waits longer
    const ghost = 999_999n
    await db
      .insertInto('launches')
      .values({ factory_app_id: d.factory.appId, launch_id: ghost, asset_id: 999_999_999n, creator: signer.toString(), creator_deposit: 0n, launch_round: 1n, launch_txid: 'GHOST', launched_at: new Date(0) } as never)
      .execute()
    const first = outcome(await keeper.tick(), ghost)
    expect(first?.state).toBe('pending')
    const r1 = (await settleRow(ghost))!
    expect(r1.attempts).toBe(1)
    expect(r1.next_attempt_at.getTime() - Date.now()).toBeGreaterThan(30_000)
    expect(outcome(await keeper.tick(), ghost)).toBeUndefined() // backing off
    await db.updateTable('keeper_jobs').set({ next_attempt_at: new Date(Date.now() - 1_000) }).where('kind', '=', 'settle').where('launch_id', '=', ghost).execute()
    expect(outcome(await keeper.tick(), ghost)?.state).toBe('failed')
    expect(alerts.map((a) => [a.kind, a.factoryAppId, a.launchId])).toEqual([['keeper_job_failed', d.factory.appId, ghost]])
    expect(outcome(await keeper.tick(), ghost)).toBeUndefined()
    // still waiting an hour later: tried again, and reported again
    await db.updateTable('keeper_jobs').set({ updated_at: new Date(Date.now() - 2 * 3_600_000) }).where('kind', '=', 'settle').where('launch_id', '=', ghost).execute()
    expect(outcome(await keeper.tick(), ghost)?.state).toBe('failed')
    expect(alerts).toHaveLength(2)

    await db.deleteFrom('keeper_jobs').where('launch_id', '=', ghost).execute()
    await db.deleteFrom('launches').where('launch_id', '=', ghost).execute()
  })

  it('holds the Tinyman jobs during a reserve-watch alarm and reports it once per alarm', async () => {
    const signer = await funded(algo(5).microAlgo)
    const alerts: Alert[] = []
    const keeper = new QwoopKeeper({
      db, algorand, factoryAppIds: [d.factory.appId], buybackAppId: d.buyback.appId, tinymanAppId: tinyman, signer,
      harvestEveryRounds: 1n, harvestMinAlgo: 1n, alert: (a) => alerts.push(a),
    })
    const raise = async () => {
      const now = new Date()
      await db
        .insertInto('market_pool_watch')
        .values([0, 1, 2].map((i) => ({ pool: `${'W'.repeat(57)}${'ABC'[i]}`, asset_id: 1n + BigInt(i), app_id: tinyman, checked_at: now, reserve_algo: '1', reserve_asset: '1', issued: '1', share_value: '1', peak_value: '1', alert_at: now, alert_drop_bps: 5000, alert_from: '2', alert_to: '1' })))
        .execute()
    }
    const alarms = () => alerts.filter((a) => a.kind === 'tinyman_alarm').length
    await raise()
    await nextRound() // a new harvest slot for the graduated launch
    await syncToChain()
    const held = await keeper.tick()
    expect(held.filter((j) => j.kind !== 'settle')).toEqual([])
    await nextRound()
    await keeper.tick()
    expect(alarms()).toBe(1) // not once per block
    // the alarm passes, then a new one starts: reported again
    await db.deleteFrom('market_pool_watch').execute()
    await keeper.tick()
    await raise()
    await nextRound()
    await keeper.tick()
    expect(alarms()).toBe(2)
    await db.deleteFrom('market_pool_watch').execute()
  })

  it('lets one process at a time hold the keeper lock', async () => {
    const a = new Leader(pool)
    const b = new Leader(pool)
    expect(await a.ensure()).toBe(true)
    expect(await b.ensure()).toBe(false)
    expect(await a.ensure()).toBe(true)
    await a.release()
    expect(await b.ensure()).toBe(true)
    await b.release()
  })
})
