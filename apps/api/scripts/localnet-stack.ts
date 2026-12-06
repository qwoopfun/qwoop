/**
 * The whole backend on AlgoKit LocalNet, for looking at the web app on chain data:
 * deploys Tinyman v2 and Qwoop, runs the indexer, holder snapshots and keeper in a loop, serves the
 * API on :8787 with a fee sponsor, and seeds three tokens through the API itself (one in its
 * Window, one on the curve with the creator's first buy at launch, trades and theses, one graduated
 * with pool swaps).
 *
 *   npx tsx apps/api/scripts/localnet-stack.ts
 *   NEXT_PUBLIC_QWOOP_API=http://127.0.0.1:8787 NEXT_PUBLIC_QWOOP_NETWORK=localnet npm run dev -w apps/web
 *
 * Local only: it drops schema qwoop in the test database. Never point it at a real one.
 */
import { randomUUID } from 'node:crypto'
import { AlgorandClient, Config, algo, microAlgo } from '@algorandfoundation/algokit-utils'
import { nullLogger } from '@algorandfoundation/algokit-utils/types/logging'
import * as C from '@qwoop/curve'
import { createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import algosdk from 'algosdk'
import { deployQwoop, deployTinymanLocal, type Signer } from '../../../contracts/deploy/deploy'
import { HolderSync } from '../../indexer/src/holders.js'
import { QwoopIndexer } from '../../indexer/src/indexer.js'
import { QwoopKeeper } from '../../indexer/src/keeper.js'
import { buildApp } from '../src/app.js'
import { Sponsor } from '../src/sponsor.js'

const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('local database only')
const ORIGINS = ['http://127.0.0.1:3117', 'http://localhost:3117', 'http://localhost:3000']

Config.configure({ logger: nullLogger })
const algorand = AlgorandClient.defaultLocalNet()
const algod = algorand.client.algod
const pool = createPool({ connectionString: DB_URL, max: 8, applicationName: 'qwoop-localnet-stack' })
await pool.query('drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade')
{
  const c = await pool.connect()
  await migrateUp(c, await loadMigrations())
  c.release()
}
const db = createDb(pool)
const dispenser = await algorand.account.localNetDispenser()
const funded = async (amount: bigint): Promise<Signer> => {
  const a = algorand.account.random()
  await algorand.send.payment({ sender: dispenser, receiver: a, amount: microAlgo(amount) })
  return a
}
const wallet = async (amount: bigint): Promise<algosdk.Account> => {
  const a = algosdk.generateAccount()
  await algorand.send.payment({ sender: dispenser, receiver: a.addr, amount: microAlgo(amount) })
  return a
}

const deployer = await funded(algo(100).microAlgo)
const startRound = BigInt((await algod.status().do()).lastRound)
const tinyman = (await deployTinymanLocal(algorand, deployer)).appId
const d = await deployQwoop(algorand, { deployer, treasury: (await funded(algo(1).microAlgo)).toString(), treasuryBps: 2_000n, tinyman, nfdRegistry: 0n })
const apps = { factories: [d.factory.appId], buyback: d.buyback.appId, tinyman, rewards: d.rewards.appId }
console.log('apps', apps)

const qi = new QwoopIndexer({ db, algod, indexer: algorand.client.indexer, apps, startRound, maxIndexerRoundsToSync: 1_000 })
const holders = new HolderSync({ db, algod, indexer: algorand.client.indexer, factoryAppIds: apps.factories, buybackAppId: apps.buyback, minIntervalMs: 2_000 })
const keeperAcct = await funded(algo(50).microAlgo)
const keeper = new QwoopKeeper({ db, algorand, factoryAppIds: apps.factories, buybackAppId: apps.buyback, tinymanAppId: tinyman, signer: keeperAcct, harvestEveryRounds: 50n, harvestMinAlgo: 10_000n })

const sponsorAcct = await wallet(algo(50).microAlgo)
const sponsor = new Sponsor(db, algorand, { addr: sponsorAcct.addr, sign: (t) => t.signTxn(sponsorAcct.sk) })
const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
const app = await buildApp({
  db,
  algorand,
  sponsor,
  config: { origins: ORIGINS, domain: 'localhost', genesisHash, factoryAppIds: apps.factories, buybackAppId: apps.buyback, tinymanAppId: tinyman, rewardsAppId: apps.rewards, secureCookies: false, ipSalt: 'local', rateLimitPerMinute: 5_000 },
})
const PORT = Number(process.env.QWOOP_STACK_PORT ?? 8787)
await app.listen({ host: '127.0.0.1', port: PORT })
console.log(`API on http://127.0.0.1:${PORT}`)

let syncing = false
async function sync(): Promise<void> {
  if (syncing) return
  syncing = true
  try {
    await qi.syncOnce()
    await holders.pass().catch(() => undefined)
    await keeper.tick().catch(() => undefined)
    await app.hub.poll()
  } finally {
    syncing = false
  }
}
async function syncToChain(): Promise<void> {
  const target = BigInt((await algod.status().do()).lastRound)
  for (let i = 0; i < 100 && (await qi.watermark()) < target; i++) {
    await sync()
    await new Promise((r) => setTimeout(r, 200))
  }
}

/** Through the API, like the web app: build, sign the user's part, submit. */
async function run(method: string, body: Record<string, unknown>, who: algosdk.Account): Promise<Record<string, unknown>> {
  const post = async (url: string, payload: unknown) => {
    // the per-IP limits are real: the seed spreads its requests over made-up local IPs
    const r = await app.inject({ method: 'POST', url, payload: payload as Record<string, unknown>, headers: { origin: ORIGINS[0]! }, remoteAddress: `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` })
    const json = r.json() as Record<string, unknown>
    if (r.statusCode !== 200) throw new Error(`${url}: ${r.statusCode} ${JSON.stringify(json)}`)
    return json
  }
  const q = await post(`/v1/tx/${method}`, { sender: who.addr.toString(), ...body })
  const txns = q.txns as string[]
  const signed = (q.signIndexes as number[]).map((i) => Buffer.from(algosdk.decodeUnsignedTransaction(Buffer.from(txns[i]!, 'base64')).signTxn(who.sk)).toString('base64'))
  return post('/v1/tx/submit', { quoteId: q.quoteId, signed })
}
const tick = async (n: number) => {
  for (let i = 0; i < n; i++) await algorand.send.payment({ sender: dispenser, receiver: dispenser, amount: microAlgo(0), note: `stack ${Date.now()} ${i}` })
}
const hash = Buffer.alloc(32).toString('base64')
/** `creatorBuy`: the creator's first buy in microAlgo, made in the launch call before the Window (0: none). */
const launch = async (who: algosdk.Account, name: string, ticker: string, about: string, creatorBuy = 0n) => {
  const launchId = ((await d.factory.state.global.launches()) ?? 0n).toString()
  const r = await run('launch', { name, unitName: ticker, url: `ipfs://bafy${ticker.toLowerCase()}`, metadataHash: hash, creatorBuy: creatorBuy.toString(), thesis: about }, who)
  await syncToChain()
  return { launchId, asset: String(r.result) }
}

// 1. on the curve: the creator's first buy at launch (before the Window, at the start price, locked
// until graduation), a Window, then trades with theses
const alice = await wallet(algo(20_000).microAlgo)
const bob = await wallet(algo(20_000).microAlgo)
const carol = await wallet(algo(20_000).microAlgo)
const frog = await launch(alice, 'Slow Neon Frog', 'FROG', 'I bought 50 ALGO first, at the start price, locked until graduation. The Window is next.', algo(50).microAlgo)
await run('deposit', { launchId: frog.launchId, amount: algo(200).microAlgo.toString(), thesis: 'Same price as the bots, finally.' }, bob)
await run('deposit', { launchId: frog.launchId, amount: algo(120).microAlgo.toString() }, carol)
await tick(Number(C.WINDOW_ROUNDS) + 1)
await run('buy', { launchId: frog.launchId, algoIn: algo(300).microAlgo.toString(), thesis: 'Bought after the Window: the curve is still early.' }, carol)
for (let i = 0; i < 12; i++) {
  const who = [alice, bob, carol][i % 3]!
  if (i % 4 === 3) {
    const held = (await d.factory.send.balanceOf({ args: { launchId: BigInt(frog.launchId), holder: who.addr.toString() } })).return!
    if (held > 0n) await run('sell', { launchId: frog.launchId, tokensIn: (held / 5n).toString() }, who)
  } else await run('buy', { launchId: frog.launchId, algoIn: algo(40 + i * 15).microAlgo.toString() }, who)
}
await syncToChain()
console.log('FROG on the curve', frog)

// 2. graduated: a whale fills the curve, the keeper graduates it, then pool swaps
const otter = await launch(bob, 'Brave Mint Otter', 'OTTER', 'Fills its curve fast, then lives on Tinyman.')
await run('deposit', { launchId: otter.launchId, amount: algo(300).microAlgo.toString() }, carol)
await tick(Number(C.WINDOW_ROUNDS) + 1)
const s = (await d.factory.send.getCurve({ args: { launchId: BigInt(otter.launchId) } })).return!
const toComplete = C.grossForNet(C.DEFAULT_PARAMS.targetAlgo - s.realAlgo, C.DEFAULT_FEES.feeBps) + algo(10).microAlgo
const whale = await wallet(toComplete + algo(500).microAlgo)
await run('buy', { launchId: otter.launchId, algoIn: toComplete.toString(), slippageBps: 5_000, thesis: 'Taking it to Tinyman.' }, whale)
for (let i = 0; i < 6; i++) {
  await syncToChain()
  await tick(1)
}
await syncToChain()
const fresh = await wallet(algo(500).microAlgo)
await run('buy', { launchId: otter.launchId, algoIn: algo(50).microAlgo.toString(), thesis: 'Bought on the pool, liquidity locked forever.' }, fresh)
await run('claimTokens', { launchId: otter.launchId }, carol)
await syncToChain()
console.log('OTTER graduated', otter)

// 3. in its Window right now (LocalNet makes blocks only on transactions, so it stays open)
const koi = await launch(carol, 'Lucky Amber Koi', 'KOI', 'Join the Window: everyone pays the same price.')
await run('deposit', { launchId: koi.launchId, amount: algo(80).microAlgo.toString() }, alice)
await syncToChain()
console.log('KOI in its Window', koi)

// 4. calls, likes and follows from the seeded wallets (written straight to the database: signing in
// needs a wallet, and the feed only reads what is there)
{
  const ago = (min: number) => new Date(Date.now() - min * 60_000)
  const who = { alice: alice.addr.toString(), bob: bob.addr.toString(), carol: carol.addr.toString(), whale: whale.addr.toString(), fresh: fresh.addr.toString() }
  await db.insertInto('accounts').values(Object.values(who).map((address) => ({ address }))).onConflict((oc) => oc.column('address').doNothing()).execute()
  const calls = [
    { launch: frog, author: who.bob, body: 'In from the Window at the same price as every other depositor. The creator bought first, and that is locked until graduation. Holding.', at: 42 },
    { launch: frog, author: who.carol, body: 'Bought after the Window closed. Many small wallets trade it, not one.', at: 25 },
    { launch: otter, author: who.whale, body: 'Filled the curve so it could graduate. Liquidity is locked for good on Tinyman.', at: 14 },
    { launch: otter, author: who.fresh, body: 'Bought on the pool after graduation.', at: 6 },
    { launch: koi, author: who.alice, body: 'Deposited in the Window: nobody gets a better price than anyone else.', at: 2 },
  ]
  const ids: string[] = []
  for (const c of calls) {
    const id = randomUUID()
    ids.push(id)
    await db.insertInto('posts').values({ id, factory_app_id: d.factory.appId, launch_id: BigInt(c.launch.launchId), author: c.author, parent_id: null, body: c.body, created_at: ago(c.at) }).execute()
  }
  const likes: [number, string][] = [[0, who.carol], [0, who.alice], [2, who.bob], [2, who.alice], [2, who.carol], [1, who.bob]]
  await db.insertInto('reactions').values(likes.map(([i, address]) => ({ post_id: ids[i]!, address, kind: 'like' as const }))).execute()
  await db.insertInto('follows').values([{ follower: who.alice, followee: who.bob }, { follower: who.carol, followee: who.whale }]).execute()
  console.log('calls seeded', ids.length)
}

console.log('READY')
setInterval(() => void sync(), 1_500)
