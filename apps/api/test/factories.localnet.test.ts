import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { QwoopFactoryClient } from '../../../contracts/clients/QwoopFactoryClient'
import type { QwoopFactoryV2Client } from '../../../contracts/clients/QwoopFactoryV2Client'
import { type Signer, deployFactoryV2, deployQwoop, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import { QwoopIndexer } from '../../indexer/src/indexer.js'
import { buildApp } from '../src/app.js'
import { startupChecks } from '../src/startup.js'

/**
 * The API with two factory versions on LocalNet, as after the v2 deploy: 1.1 (the mainnet factory)
 * and qwoop-factory/2 (vested Window shares) side by side. Launch 0 exists on both, new launches go
 * to v2 (the current factory), a group for a 1.1 launch calls 1.1, and each factory's groups follow
 * its own rules (the v2 deposit box, a v2 depositor's own balance box, the vesting on sells).
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const ORIGIN = 'http://localhost:3000'

const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-api-factories-test' })
let db: QwoopDb
let dispenser: Signer
let v1: QwoopFactoryClient
let v2: QwoopFactoryV2Client
let v1Asset: bigint

let qi: QwoopIndexer
let app: FastifyInstance

type Json = Record<string, unknown>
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
async function post(url: string, payload: unknown): Promise<{ status: number; body: Json }> {
  const r = await app.inject({ method: 'POST', url, payload: payload as Json, headers: { origin: ORIGIN } })
  return { status: r.statusCode, body: r.json() as Json }
}
async function get(url: string): Promise<{ status: number; body: Json }> {
  const r = await app.inject({ method: 'GET', url })
  return { status: r.statusCode, body: r.json() as Json }
}
async function quote(method: string, body: Json): Promise<Json> {
  const r = await post(`/v1/tx/${method}`, body)
  if (r.status !== 200) throw new Error(`${method}: ${r.status} ${JSON.stringify(r.body)}`)
  return r.body
}
async function run(method: string, body: Json, who: algosdk.Account): Promise<Json> {
  const q = await quote(method, { sender: who.addr.toString(), ...body })
  const txns = q.txns as string[]
  const signed = (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64')).signTxn(who.sk)).toString('base64'))
  const r = await post('/v1/tx/submit', { quoteId: q.quoteId, signed })
  if (r.status !== 200) throw new Error(`${method} submit: ${r.status} ${JSON.stringify(r.body)}`)
  return { ...r.body, quote: q }
}
let tick = 0
async function nextRound(): Promise<void> {
  await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `factories api tick ${tick++}` })
}
/** What a quoted group pays `to`, in microAlgo. */
function paidTo(q: Json, to: algosdk.Address): bigint {
  const txns = (q.txns as string[]).map((t) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64')))
  return txns.reduce((s, t) => s + (t.payment && t.payment.receiver.toString() === to.toString() ? t.payment.amount : 0n), 0n)
}
/** The apps a quoted group calls and the accounts it pays, from the exact bytes the wallet signs. */
function touched(q: Json): { apps: bigint[]; paid: string[] } {
  const txns = (q.txns as string[]).map((t) => algosdk.decodeUnsignedTransaction(Buffer.from(t, 'base64')))
  return {
    apps: txns.flatMap((t) => (t.applicationCall ? [t.applicationCall.appIndex] : [])),
    paid: txns.flatMap((t) => (t.payment && t.payment.amount > 0n ? [t.payment.receiver.toString()] : [])),
  }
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
  const tinyman = (await deployTinymanLocal(algorand, deployer)).appId
  const treasury = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: treasury, amount: algo(1) })
  const d = await deployQwoop(algorand, { deployer, treasury: treasury.toString(), treasuryBps: 2_000n, tinyman, nfdRegistry: 0n })
  v1 = d.factory

  // launch 0 on v1, made before v2 exists (straight on the contract, not through the API)
  const creator = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: creator, amount: algo(100) })
  const cost = (await v1.send.launchCost({ args: { creatorBuy: 0n } })).return!
  v1Asset = (
    await v1.send.launch({
      sender: creator,
      args: { pay: await algorand.createTransaction.payment({ sender: creator, receiver: v1.appAddress, amount: microAlgo(cost) }), name: 'Old Frog', unitName: 'OLDF', url: 'ipfs://bafy-old', metadataHash: new Uint8Array(32), creatorBuy: 0n },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
  ).return!

  v2 = await deployFactoryV2(algorand, { deployer, tinyman, nfdRegistry: 0n, nodeOperator: treasury.toString() }, d)

  qi = new QwoopIndexer({ db, algod, indexer: algorand.client.indexer, apps: { factories: [v1.appId, v2.appId], buyback: d.buyback.appId, tinyman }, startRound, maxIndexerRoundsToSync: 1_000 })
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  // the startup checks find each factory's version from its code on chain, as main.ts does
  const factoryVersions = await startupChecks(algod, { genesisHash, factoryAppIds: [v1.appId, v2.appId], tinymanAppId: tinyman })
  expect(factoryVersions).toEqual(new Map([[v1.appId, '1.1'], [v2.appId, '2']]))
  app = await buildApp({
    db,
    algorand,
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [v1.appId, v2.appId], factoryVersions, buybackAppId: d.buyback.appId, tinymanAppId: tinyman, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 300_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('the API with two factories', () => {
  it('sends a new launch to the current factory: launch 0 of v2, next to launch 0 of v1', async () => {
    const creator = await wallet(algo(100).microAlgo)
    const q = await quote('launch', { sender: creator.addr.toString(), name: 'New Koi', unitName: 'NEWK', url: 'ipfs://bafy-new', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: '0' })
    expect(touched(q)).toEqual({ apps: [v2.appId], paid: [v2.appAddress.toString()] })
    const r = await run('launch', { name: 'New Koi', unitName: 'NEWK', url: 'ipfs://bafy-new', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: '0' }, creator)
    expect(r.state).toBe('confirmed')
    expect(await v2.state.global.launches()).toBe(1n)
    expect(await v1.state.global.launches()).toBe(1n)
    await syncToChain()

    // without `factory`, launch 0 is the current factory's; with it, either one
    const cur = (await get('/v1/launches/0')).body.launch as Json
    expect([cur.name, cur.factoryAppId]).toEqual(['New Koi', v2.appId.toString()])
    const old = (await get(`/v1/launches/0?factory=${v1.appId}`)).body.launch as Json
    expect([old.name, old.factoryAppId, old.assetId]).toEqual(['Old Frog', v1.appId.toString(), v1Asset.toString()])
    expect(await get('/v1/launches/0?factory=999')).toEqual({ status: 400, body: { error: 'unknown_factory' } })
    expect((await get(`/v1/assets/${v1Asset}`)).body).toEqual({ launchId: '0', factoryAppId: v1.appId.toString() })

    // the feed lists both launches 0, newest first
    const list = (await get('/v1/launches?sort=new')).body.launches as Json[]
    expect(list.map((l) => [l.factoryAppId, l.launchId])).toEqual([
      [v2.appId.toString(), '0'],
      [v1.appId.toString(), '0'],
    ])
    expect((await get('/v1/platform')).body.apps).toMatchObject({
      factory: v2.appId.toString(),
      factories: [v1.appId.toString(), v2.appId.toString()],
      factoryVersions: { [v1.appId.toString()]: '1.1', [v2.appId.toString()]: '2' },
    })
  })

  it('builds a deposit on a v1 launch for v1, and one without a factory for v2, each with its own deposit box', async () => {
    const buyer = await wallet(algo(100).microAlgo)
    const holderMbr = (await v1.send.holderBoxMbr()).return!
    const depositMbr = (await v2.send.depositBoxMbr()).return!
    expect(depositMbr).toBe(25_700n)
    const onV1 = await run('deposit', { launchId: '0', factoryAppId: v1.appId.toString(), amount: algo(3).microAlgo.toString() }, buyer)
    expect(touched(onV1.quote as Json)).toEqual({ apps: [v1.appId], paid: [v1.appAddress.toString()] })
    expect(BigInt(onV1.result as string)).toBe(algo(3).microAlgo)
    // 1.1: the deposit box is the size of a balance box
    expect(paidTo(onV1.quote as Json, v1.appAddress)).toBe(algo(3).microAlgo + holderMbr)
    const onV2 = await run('deposit', { launchId: '0', amount: algo(2).microAlgo.toString() }, buyer)
    expect(touched(onV2.quote as Json)).toEqual({ apps: [v2.appId], paid: [v2.appAddress.toString()] })
    expect(BigInt(onV2.result as string)).toBe(algo(2).microAlgo)
    // qwoop-factory/2: its bigger deposit box (deposit, released, opened)
    expect(paidTo(onV2.quote as Json, v2.appAddress)).toBe(algo(2).microAlgo + depositMbr)
    expect(await post('/v1/tx/deposit', { sender: buyer.addr.toString(), launchId: '0', factoryAppId: '999', amount: '1000000' })).toEqual({ status: 400, body: { error: 'unknown_factory' } })

    await syncToChain()
    const rows = await db.selectFrom('window_deposits').select(['factory_app_id', 'amount']).where('depositor', '=', buyer.addr.toString()).orderBy('round').execute()
    expect(rows).toEqual([
      { factory_app_id: v1.appId, amount: algo(3).microAlgo },
      { factory_app_id: v2.appId, amount: algo(2).microAlgo },
    ])
    const pos = (await get(`/v1/accounts/${buyer.addr}/positions`)).body.windowDeposits as Json[]
    expect(pos.map((p) => [p.factoryAppId, p.launchId, p.deposited]).sort()).toEqual(
      [
        [v1.appId.toString(), '0', algo(3).microAlgo.toString()],
        [v2.appId.toString(), '0', algo(2).microAlgo.toString()],
      ].sort(),
    )
  })

  it('streams each launch 0 on its own channel; the bare launch:0 is the current factory', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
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
      throw new Error(`no such message in ${JSON.stringify(messages)}`)
    }
    const v1ch = `launch:${v1.appId}:0`
    ws.send(JSON.stringify({ op: 'sub', ch: v1ch }))
    ws.send(JSON.stringify({ op: 'sub', ch: 'launch:0' }))
    const s1 = await waitFor((m) => m.type === 'snapshot' && m.ch === v1ch)
    expect((s1.launch as Json).name).toBe('Old Frog')
    const s0 = await waitFor((m) => m.type === 'snapshot' && m.ch === 'launch:0')
    expect((s0.launch as Json).name).toBe('New Koi')

    // a deposit on v1: the fast path reaches the v1 channel only
    const buyer = await wallet(algo(20).microAlgo)
    await run('deposit', { launchId: '0', factoryAppId: v1.appId.toString(), amount: algo(1).microAlgo.toString() }, buyer)
    expect((await waitFor((m) => m.type === 'confirmed')).ch).toBe(v1ch)
    await syncToChain()
    await app.hub.poll()
    expect((await waitFor((m) => m.type === 'event')).ch).toBe(v1ch)
    expect(messages.filter((m) => (m.type === 'confirmed' || m.type === 'event') && m.ch === 'launch:0')).toEqual([])
    ws.close()
  })

  it("follows each version's rules after the Window: a v2 depositor's first buy pays its own balance box, and v2 Window tokens sell only once unlocked", async () => {
    const creator = await wallet(algo(100).microAlgo)
    const buyer = await wallet(algo(100).microAlgo)
    const v1Creator = algorand.account.random()
    await algorand.send.payment({ sender: dispenser, receiver: v1Creator, amount: algo(50) })
    const holderMbr = (await v1.send.holderBoxMbr()).return!
    // a fresh launch on each: 1.1 straight on the contract, v2 through the API (the current factory)
    const l1 = (await v1.state.global.launches())!
    const cost = (await v1.send.launchCost({ args: { creatorBuy: 0n } })).return!
    await v1.send.launch({
      sender: v1Creator,
      args: { pay: await algorand.createTransaction.payment({ sender: v1Creator, receiver: v1.appAddress, amount: microAlgo(cost) }), name: 'Rule One', unitName: 'RONE', url: 'ipfs://bafy-r1', metadataHash: new Uint8Array(32), creatorBuy: 0n },
      coverAppCallInnerTransactionFees: true,
      maxFee: microAlgo(10_000),
    })
    const l2 = (await v2.state.global.launches())!
    await run('launch', { name: 'Rule Two', unitName: 'RTWO', url: 'ipfs://bafy-r2', metadataHash: Buffer.alloc(32).toString('base64'), creatorBuy: '0' }, creator)
    await syncToChain()
    await run('deposit', { launchId: l1.toString(), factoryAppId: v1.appId.toString(), amount: algo(5).microAlgo.toString() }, buyer)
    await run('deposit', { launchId: l2.toString(), factoryAppId: v2.appId.toString(), amount: algo(5).microAlgo.toString() }, buyer)
    // a second deposit pays no box on either
    const again = await run('deposit', { launchId: l2.toString(), factoryAppId: v2.appId.toString(), amount: algo(1).microAlgo.toString() }, buyer)
    expect(paidTo(again.quote as Json, v2.appAddress)).toBe(algo(1).microAlgo)
    while ((await v1.send.windowOpen({ args: { launchId: l1 } })).return || (await v2.send.windowOpen({ args: { launchId: l2 } })).return) await nextRound()
    await syncToChain()

    // the depositor's first buy: on 1.1 the deposit box becomes the balance box (nothing to pay);
    // on v2 the share keeps vesting in its box and the balance needs its own, in the payment
    const b1 = await run('buy', { launchId: l1.toString(), factoryAppId: v1.appId.toString(), algoIn: algo(2).microAlgo.toString() }, buyer)
    expect(paidTo(b1.quote as Json, v1.appAddress)).toBe(algo(2).microAlgo)
    const b2 = await run('buy', { launchId: l2.toString(), factoryAppId: v2.appId.toString(), algoIn: algo(2).microAlgo.toString() }, buyer)
    expect(b2.state).toBe('confirmed')
    expect(paidTo(b2.quote as Json, v2.appAddress)).toBe(algo(2).microAlgo + holderMbr)
    // the buy got what the quote showed (the box came out of the payment, not out of the trade)
    expect(BigInt(b2.result as string)).toBeGreaterThanOrEqual(BigInt((b2.quote as Json).minOut as string))
    const balance = (await v2.send.balanceOf({ args: { launchId: l2, holder: buyer.addr.toString() } })).return!
    expect(balance).toBe(BigInt(b2.result as string))

    // the buy opened the share: right after the settlement a quarter of it is unlocked, the rest vests
    const v = (await v2.send.vestingOf({ args: { launchId: l2, holder: buyer.addr.toString() } })).return!
    expect(v.opened).toBe(true)
    expect(v.share).toBeGreaterThan(0n)
    expect(v.available).toBeGreaterThanOrEqual((v.share * 2_500n) / 10_000n)
    expect(v.available).toBeLessThan(v.share)
    // more than the balance and the unlocked part: refused before anything is signed, in the v2 artifact's words
    const tooMuch = await post('/v1/tx/sell', { sender: buyer.addr.toString(), launchId: l2.toString(), factoryAppId: v2.appId.toString(), tokensIn: (balance + v.share).toString() })
    expect(tooMuch).toEqual({ status: 422, body: { error: 'refused', message: 'insufficient balance' } })
    // the balance and the unlocked part sell
    const s = await run('sell', { launchId: l2.toString(), factoryAppId: v2.appId.toString(), tokensIn: (balance + v.available).toString() }, buyer)
    expect(s.state).toBe('confirmed')
    const after = (await v2.send.vestingOf({ args: { launchId: l2, holder: buyer.addr.toString() } })).return!
    expect(after.released).toBe(v.available)
    await syncToChain()
    // the indexer counts the share still vesting as the holder's in-app position
    const pos = (await get(`/v1/accounts/${buyer.addr}/positions`)).body.positions as Json[]
    const p2 = pos.find((p) => p.factoryAppId === v2.appId.toString() && p.launchId === l2.toString())!
    expect(BigInt(p2.inApp as string)).toBe(v.share - v.available)

    // the launch pages: v2 states its vesting from the settlement's block time, 1.1 has none
    const page2 = (await get(`/v1/launches/${l2}?factory=${v2.appId}`)).body
    expect(page2.factoryVersion).toBe('2')
    const vesting = (page2.window as Json).vesting as Json
    expect(vesting).toMatchObject({ instantBps: 2_500, seconds: 172_800 })
    expect(typeof vesting.startsAt).toBe('number')
    expect(vesting.endsAt).toBe((vesting.startsAt as number) + 172_800)
    expect(BigInt(vesting.startsAt as number)).toBe(v.vestStart)
    const page1 = (await get(`/v1/launches/${l1}?factory=${v1.appId}`)).body
    expect([page1.factoryVersion, (page1.window as Json).vesting]).toEqual(['1.1', null])

  })
})
