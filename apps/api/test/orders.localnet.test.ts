import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import { type QwoopDb, createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { POOL_BOOTSTRAP_FUNDING, poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QwoopOrdersFactory, type QwoopOrdersClient } from '../../../contracts/clients/QwoopOrdersClient'
import { type Signer, deployTinymanLocal } from '../../../contracts/deploy/deploy'
import { checkOrdersGroup, ordersIntent } from '../../web/lib/ordersGuard'
import { buildApp } from '../src/app.js'
import { PROTOCOL_OPT_IN_COST, PROTOCOL_PLACE_COST } from '../src/orders.js'
import { Sponsor } from '../src/sponsor.js'

/**
 * Limit orders through the API on LocalNet: QwoopOrders (qwoop-orders/2) and the Tinyman v2 mainnet
 * bytecode deployed here, the API building the placeOrder / cancelOrder groups (the fee sponsor paying
 * them), every group checked by the browser's own guard (apps/web/lib/ordersGuard.ts) before it is
 * signed, and the open-order reads on top, straight from the contract's boxes. The first order on a
 * token carries the user's 0.1 ALGO for the contract's opt-in (no reserve since v2). The refusals a
 * user meets most get a plain answer before anything is simulated.
 *
 * Run: npx vitest run test/orders.localnet.test.ts (in apps/api; LocalNet up, the test database on 54329)
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

Config.configure({ logger: nullLogger })
const ORIGIN = 'http://localhost:3000'
const DAY = 86_400
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 6, applicationName: 'qwoop-api-orders-test' })
let db: QwoopDb
let app: FastifyInstance
let dispenser: Signer
let deployer: Signer
let tinyman: { appId: bigint; appAddress: algosdk.Address }
let orders: QwoopOrdersClient
let token: bigint
let flagged: bigint
let frozen: bigint
let n = 0
const note = (tag = 'o') => `api orders ${tag} ${n++} ${Date.now()}`
const utf8 = (s: string) => new TextEncoder().encode(s)

type Json = Record<string, unknown>
async function wallet(amount: bigint): Promise<algosdk.Account> {
  const a = algosdk.generateAccount()
  await algorand.send.payment({ sender: dispenser, receiver: a.addr, amount: microAlgo(amount), note: note('fund') })
  return a
}
const signerOf = (a: algosdk.Account) => algosdk.makeBasicAccountTransactionSigner(a)
async function post(url: string, payload: unknown) {
  const r = await app.inject({ method: 'POST', url, payload: payload as Json, headers: { origin: ORIGIN } })
  return { status: r.statusCode, body: r.json() as Json }
}
async function get(url: string): Promise<Json> {
  const r = await app.inject({ method: 'GET', url })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as Json
}
const b64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
const decoded = (q: Json) => (q.txns as string[]).map((b) => algosdk.decodeUnsignedTransaction(b64(b)))
function sign(q: Json, who: algosdk.Account): string[] {
  const txns = q.txns as string[]
  return (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(b64(txns[i]!)).signTxn(who.sk)).toString('base64'))
}
/** The browser's guard on the group the API built: what the form sent, and nothing else. */
function guard(q: Json, who: algosdk.Account, method: string, body: Json): void {
  checkOrdersGroup((q.txns as string[]).map(b64), q.signIndexes as number[], who.addr.toString(), ordersIntent(method, method === 'placeOrder' ? { decimals: 6, ...body } : body), { orders: orders.appId, market: null })
}
/** Builds a group through the API, has the browser guard check it, signs it and sends it; returns the quote and the submit answer. */
async function run(method: string, who: algosdk.Account, body: Json): Promise<{ q: Json; s: Json }> {
  const q = await post(`/v1/tx/${method}`, { sender: who.addr.toString(), ...body })
  expect(q.status, JSON.stringify(q.body)).toBe(200)
  guard(q.body, who, method, body)
  const s = await post('/v1/tx/submit', { quoteId: q.body.quoteId, signed: sign(q.body, who) })
  expect(s.status, JSON.stringify(s.body)).toBe(200)
  return { q: q.body, s: s.body }
}
async function refused(method: string, who: algosdk.Account, body: Json): Promise<string> {
  const q = await post(`/v1/tx/${method}`, { sender: who.addr.toString(), ...body })
  expect(q.status, JSON.stringify(q.body)).toBe(422)
  return String(q.body.message)
}
const balance = async (a: algosdk.Account) => (await algorand.account.getInformation(a.addr)).balance.microAlgo
/** The orders app's ALGO above its minimum balance. */
const free = async () => {
  const i = await algorand.account.getInformation(orders.appAddress)
  return i.balance.microAlgo - i.minBalance.microAlgo
}
const tokens = async (a: string | algosdk.Address, id: bigint) => (await algorand.asset.getAccountInformation(a, id)).balance
const optedIn = async (a: algosdk.Account, id: bigint) => algorand.asset.getAccountInformation(a.addr, id).then(() => true, () => false)
const latest = async () => {
  const s = await algod.status().do()
  return Number((await algod.block(s.lastRound).do()).block.header.timestamp)
}
const poolOf = (asset: bigint) => algorand.account.logicsig(poolProgram(tinyman.appId, asset)).addr

async function makePool(who: Signer, asset: bigint, tokenAmount: bigint, algoAmount: bigint): Promise<void> {
  const lsig = algorand.account.logicsig(poolProgram(tinyman.appId, asset))
  await algorand
    .newGroup()
    .addPayment({ sender: who, receiver: lsig.addr, amount: microAlgo(POOL_BOOTSTRAP_FUNDING), note: note('boot') })
    .addAppCall({ sender: lsig, appId: tinyman.appId, onComplete: algosdk.OnApplicationComplete.OptInOC, args: [utf8('bootstrap')], assetReferences: [asset, 0n], rekeyTo: tinyman.appAddress, staticFee: microAlgo(0) })
    .addPayment({ sender: who, receiver: who, amount: microAlgo(0), extraFee: microAlgo(6_000), note: note('boot') })
    .send()
  const local = await algorand.app.getLocalState(tinyman.appId, lsig.addr)
  const lp = (local.pool_token_asset_id as { value: bigint }).value
  await algorand.send.assetOptIn({ sender: who, assetId: lp, note: note() })
  await algorand
    .newGroup()
    .addAssetTransfer({ sender: who, receiver: lsig.addr, assetId: asset, amount: tokenAmount, note: note('add') })
    .addPayment({ sender: who, receiver: lsig.addr, amount: microAlgo(algoAmount), note: note('add') })
    .addAppCall({ sender: who, appId: tinyman.appId, args: [utf8('add_initial_liquidity')], accountReferences: [lsig.addr], assetReferences: [lp], extraFee: microAlgo(1_000), note: note('add') })
    .send()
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
  deployer = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: deployer, amount: algo(30_000), note: note('deployer') })
  tinyman = await deployTinymanLocal(algorand, deployer)
  token = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'ORD', assetName: 'Order Test', note: note() })).assetId
  flagged = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'FLG', note: note() })).assetId
  frozen = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'FRZ', freeze: deployer.addr, note: note() })).assetId
  // 1 token = 0.00001 ALGO on the main pool
  await makePool(deployer, token, 10n ** 15n / 2n, algo(5_000).microAlgo)
  await makePool(deployer, flagged, 10n ** 12n, algo(1_000).microAlgo)
  await makePool(deployer, frozen, 10n ** 12n, algo(1_000).microAlgo)

  orders = (
    await algorand.client.getTypedAppFactory(QwoopOrdersFactory, { defaultSender: deployer }).send.create.createApplication({
      args: { tinyman: tinyman.appId, treasury: deployer.addr.toString() },
      note: 'qwoop:orders:1',
    })
  ).appClient
  // the app's own minimum balance only (qwoop-orders/2 has no reserve); it holds no token yet: the first order on each pays its opt-in
  await algorand.send.payment({ sender: deployer, receiver: orders.appAddress, amount: algo(0.1), note: note() })

  const sponsorAcct = await wallet(algo(10).microAlgo)
  const sponsor = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) }, { nonTradePerAddressDaily: 20 })
  const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
  app = await buildApp({
    db,
    algorand,
    sponsor,
    config: { origins: [ORIGIN], domain: 'qwoop.test', genesisHash, factoryAppIds: [1n], buybackAppId: 1n, tinymanAppId: tinyman.appId, ordersAppId: orders.appId, secureCookies: false, ipSalt: 'test-salt' },
  })
}, 300_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('limit orders through the API', () => {
  let alice: algosdk.Account
  let bob: algosdk.Account
  let buyId: bigint
  let sellId: bigint
  let expiresAt: number

  it('answers the config: the app, its limits and the exact payment an order takes', async () => {
    const c = await get('/v1/orders/config')
    expect(c.enabled).toBe(true)
    expect(String(c.appId)).toBe(orders.appId.toString())
    expect(String(c.placeCost)).toBe(PROTOCOL_PLACE_COST.toString())
    expect(BigInt(String(c.placeCost))).toBe((await orders.send.placeCost({ sender: deployer, args: [] })).return)
    expect(String(c.optInCost)).toBe(PROTOCOL_OPT_IN_COST.toString())
    expect(BigInt(String(c.optInCost))).toBe((await orders.send.optInCost({ sender: deployer, args: [] })).return)
  })

  it('places a first limit buy with the owner opt-in and the contract opt-in (paid by alice) in the group, checked by the browser guard', async () => {
    alice = await wallet(algo(100).microAlgo)
    bob = await wallet(algo(10).microAlgo)
    await algorand.send.assetOptIn({ sender: bob.addr, signer: signerOf(bob), assetId: token, note: note() })
    await algorand.send.assetTransfer({ sender: deployer, receiver: bob.addr, assetId: token, amount: 10n ** 12n, note: note() })
    expect(await optedIn(alice, token)).toBe(false)
    expiresAt = (await latest()) + 7 * DAY
    const before = await balance(alice)
    const appFree = await free()
    // 10 ALGO for at least 900,000 tokens: 0.0000111 ALGO a token, above the pool's 0.00001
    const body = { assetId: token.toString(), side: 'buy', amountIn: '10000000', minOut: '900000000000', expiresAt: String(expiresAt) }
    const { q, s } = await run('placeOrder', alice, body)
    const t = decoded(q)
    expect(t[0]!.type).toBe(algosdk.TransactionType.axfer) // alice's opt-in
    // alice's 0.1 ALGO right before the contract's optIn, then the order's payment and placeBuy
    expect(t[1]!.type).toBe(algosdk.TransactionType.pay)
    expect(t[1]!.payment!.amount).toBe(PROTOCOL_OPT_IN_COST)
    expect(t[1]!.payment!.receiver.toString()).toBe(orders.appAddress.toString())
    expect(t.filter((x) => x.type === algosdk.TransactionType.appl).length).toBe(2) // the contract's optIn and placeBuy
    // the build answer says what the opt-in costs, for the site to show
    expect(String(q.contractOptInMicro)).toBe(PROTOCOL_OPT_IN_COST.toString())
    expect(s.state).toBe('confirmed')
    buyId = BigInt(String(s.result))
    expect(await optedIn(alice, token)).toBe(true)
    // sponsored: alice paid the order (10 ALGO + its deposit), the contract's opt-in and her own holding's minimum stays hers
    expect(q.sponsored).toBe(true)
    expect(before - (await balance(alice))).toBe(10_000_000n + PROTOCOL_PLACE_COST + PROTOCOL_OPT_IN_COST)
    // the app's free ALGO grew by the order's funds only: the opt-in's 0.1 ALGO went into its new minimum balance
    expect((await free()) - appFree).toBe(10_000_000n + 10_000n)
    const rec = (await orders.send.getOrder({ sender: deployer, args: [buyId] })).return!
    expect(rec.owner).toBe(alice.addr.toString())
    expect(rec.minOut).toBe(900_000_000_000n)
    expect(Number(rec.expiresAt)).toBe(expiresAt)
  })

  it('places a limit sell: the contract holds the token now, so no opt-in this time', async () => {
    const body = { assetId: token.toString(), side: 'sell', amountIn: '200000000000', minOut: '3000000', expiresAt: String(expiresAt) }
    const held = await tokens(bob.addr, token)
    const { q, s } = await run('placeOrder', bob, body)
    expect(decoded(q).filter((x) => x.type === algosdk.TransactionType.appl).length).toBe(1)
    expect(decoded(q).filter((x) => x.type === algosdk.TransactionType.pay && x.payment!.amount === PROTOCOL_OPT_IN_COST).length).toBe(0)
    expect(q.contractOptInMicro).toBeUndefined()
    sellId = BigInt(String(s.result))
    expect(sellId).toBe(buyId + 1n)
    expect(held - (await tokens(bob.addr, token))).toBe(200_000_000_000n)
  })

  it("lists a wallet's open orders, newest first, and counts a token's by side", async () => {
    const a = await get(`/v1/orders/accounts/${alice.addr}`)
    const list = a.orders as Json[]
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ orderId: buyId.toString(), side: 'buy', assetId: token.toString(), amountIn: '10000000', minOut: '900000000000', expiresAt })
    expect(((await get(`/v1/orders/accounts/${bob.addr}?asset=${token}`)).orders as Json[])[0]).toMatchObject({ orderId: sellId.toString(), side: 'sell' })
    expect((await get(`/v1/orders/accounts/${bob.addr}?asset=${flagged}`)).orders).toEqual([])
    expect(await get(`/v1/orders/assets/${token}`)).toMatchObject({ buys: 1, sells: 1 })
  })

  it('refuses the common mistakes in plain words, before anything is simulated', async () => {
    const soon = String((await latest()) + DAY)
    expect(await refused('placeOrder', alice, { assetId: token.toString(), side: 'buy', amountIn: '999999', minOut: '1', expiresAt: soon })).toMatch(/at least 1 ALGO/)
    expect(await refused('placeOrder', alice, { assetId: token.toString(), side: 'buy', amountIn: '5000000', minOut: '1', expiresAt: String((await latest()) + 31 * DAY) })).toMatch(/at most 30 days/)
    expect(await refused('placeOrder', alice, { assetId: token.toString(), side: 'buy', amountIn: '5000000', minOut: '1', expiresAt: String((await latest()) - 10) })).toMatch(/in the future/)
    expect(await refused('placeOrder', bob, { assetId: token.toString(), side: 'sell', amountIn: (10n ** 13n).toString(), minOut: '5000000', expiresAt: soon })).toMatch(/more than you hold/)
    expect(await refused('placeOrder', bob, { assetId: token.toString(), side: 'sell', amountIn: '1000000', minOut: '999999', expiresAt: soon })).toMatch(/at least 1 ALGO/)
    expect(await refused('placeOrder', bob, { assetId: frozen.toString(), side: 'sell', amountIn: '1000000', minOut: '1000000', expiresAt: soon })).toMatch(/freeze address/)
    expect(await refused('cancelOrder', bob, { orderId: buyId.toString() })).toMatch(/Only the wallet that placed/)
    expect(await refused('cancelOrder', bob, { orderId: '999' })).toMatch(/not open any more/)
  })

  it('holds a limit buy into a pool the reserve watch flagged, as the Terminal does', async () => {
    const p = poolOf(flagged).toString()
    await db
      .insertInto('market_pool_watch')
      .values({ pool: p, asset_id: flagged, app_id: tinyman.appId, checked_at: new Date(), reserve_algo: '0', reserve_asset: '0', issued: '0', share_value: '0', peak_value: '0', alert_at: new Date(), alert_drop_bps: 2_500 })
      .execute()
    expect(await refused('placeOrder', alice, { assetId: flagged.toString(), side: 'buy', amountIn: '2000000', minOut: '1', expiresAt: String((await latest()) + DAY) })).toMatch(/Buys into this pool are paused/)
  })

  it('cancels: the buy pays alice back to the microALGO, the sell gives bob his tokens back', async () => {
    const before = await balance(alice)
    const { s } = await run('cancelOrder', alice, { orderId: buyId.toString(), assetId: token.toString() })
    expect(s.state).toBe('confirmed')
    expect((await balance(alice)) - before).toBe(10_000_000n + PROTOCOL_PLACE_COST)
    const held = await tokens(bob.addr, token)
    await run('cancelOrder', bob, { orderId: sellId.toString(), assetId: token.toString() })
    expect((await tokens(bob.addr, token)) - held).toBe(200_000_000_000n)
    expect((await get(`/v1/orders/accounts/${alice.addr}`)).orders).toEqual([])
    expect(await get(`/v1/orders/assets/${token}`)).toMatchObject({ buys: 0, sells: 0 })
  })

  it('a sell whose owner left the token gets the opt-in back in its cancel', async () => {
    const carol = await wallet(algo(10).microAlgo)
    await algorand.send.assetOptIn({ sender: carol.addr, signer: signerOf(carol), assetId: token, note: note() })
    await algorand.send.assetTransfer({ sender: deployer, receiver: carol.addr, assetId: token, amount: 200_000_000_000n, note: note() })
    const { s } = await run('placeOrder', carol, { assetId: token.toString(), side: 'sell', amountIn: '200000000000', minOut: '5000000', expiresAt: String((await latest()) + DAY) })
    const id = String(s.result)
    // carol sold everything into the order and leaves the token
    await algorand.send.assetOptOut({ sender: carol.addr, signer: signerOf(carol), assetId: token, creator: deployer.addr, ensureZeroBalance: true, note: note() })
    const { q } = await run('cancelOrder', carol, { orderId: id, assetId: token.toString() })
    expect(decoded(q)[0]!.type).toBe(algosdk.TransactionType.axfer)
    expect(await tokens(carol.addr, token)).toBe(200_000_000_000n)
  })

  it('a first limit sell on a token pays the contract opt-in too; a tampered opt-in payment is refused by the guard', async () => {
    const erin = await wallet(algo(10).microAlgo)
    const fresh = (await algorand.send.assetCreate({ sender: deployer, total: 10n ** 15n, decimals: 6, unitName: 'FRS', note: note() })).assetId
    await makePool(deployer, fresh, 10n ** 12n, algo(1_000).microAlgo)
    await algorand.send.assetOptIn({ sender: erin.addr, signer: signerOf(erin), assetId: fresh, note: note() })
    await algorand.send.assetTransfer({ sender: deployer, receiver: erin.addr, assetId: fresh, amount: 10n ** 9n, note: note() })
    const body = { assetId: fresh.toString(), side: 'sell', amountIn: '1000000000', minOut: '50000000', expiresAt: String((await latest()) + DAY) }

    // what a compromised API could try: 0.2 ALGO for the opt-in; the guard says no before the wallet opens
    const q = await post('/v1/tx/placeOrder', { sender: erin.addr.toString(), ...body })
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    const txns = decoded(q.body)
    expect(txns[0]!.type).toBe(algosdk.TransactionType.pay)
    expect(txns[0]!.payment!.amount).toBe(PROTOCOL_OPT_IN_COST)
    // the same group with the opt-in's payment doubled, grouped again (a group id over the new bytes)
    const rebuilt = txns.map((t) => {
      const o = algosdk.decodeUnsignedTransaction(algosdk.encodeUnsignedTransaction(t))
      Reflect.deleteProperty(o, 'group')
      return o
    })
    rebuilt[0] = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: erin.addr,
      receiver: orders.appAddress,
      amount: 2n * PROTOCOL_OPT_IN_COST,
      suggestedParams: { fee: rebuilt[0]!.fee, flatFee: true, minFee: 1_000n, firstValid: rebuilt[0]!.firstValid, lastValid: rebuilt[0]!.lastValid, genesisHash: rebuilt[0]!.genesisHash!, genesisID: rebuilt[0]!.genesisID ?? '' },
    })
    algosdk.assignGroupID(rebuilt)
    const tampered = rebuilt.map((t) => algosdk.encodeUnsignedTransaction(t))
    expect(() =>
      checkOrdersGroup(tampered, q.body.signIndexes as number[], erin.addr.toString(), ordersIntent('placeOrder', { decimals: 6, ...body }), { orders: orders.appId, market: null }),
    ).toThrow(/not the 0.1 ALGO it takes/)

    // the real group goes through: erin pays the opt-in, the app's free ALGO grows by the deposit only
    const appFree = await free()
    const before = await balance(erin)
    const { q: q2, s } = await run('placeOrder', erin, body)
    expect(String(q2.contractOptInMicro)).toBe(PROTOCOL_OPT_IN_COST.toString())
    expect(s.state).toBe('confirmed')
    expect((await orders.send.isOptedIn({ sender: deployer, args: { asset: fresh } })).return).toBe(true)
    expect(before - (await balance(erin))).toBe(PROTOCOL_PLACE_COST + PROTOCOL_OPT_IN_COST)
    expect((await free()) - appFree).toBe(10_000n)
    await run('cancelOrder', erin, { orderId: String(s.result), assetId: fresh.toString() })
  })

  it('an order filled by anyone leaves the lists', async () => {
    const dave = await wallet(algo(20).microAlgo)
    // 5 ALGO for at least 1 token: the pool pays far more, so it fills at once
    const { s } = await run('placeOrder', dave, { assetId: token.toString(), side: 'buy', amountIn: '5000000', minOut: '1000000', expiresAt: String((await latest()) + DAY) })
    const id = BigInt(String(s.result))
    expect(((await get(`/v1/orders/accounts/${dave.addr}`)).orders as Json[]).length).toBe(1)
    await orders.send.fill({ sender: deployer, args: [id], populateAppCallResources: true, coverAppCallInnerTransactionFees: true, maxFee: microAlgo(20_000), note: note('fill') })
    expect(await tokens(dave.addr, token)).toBeGreaterThan(1_000_000n)
    // the list is read again after a few seconds at most
    await new Promise((r) => setTimeout(r, 3_100))
    expect((await get(`/v1/orders/accounts/${dave.addr}`)).orders).toEqual([])
  })
})
