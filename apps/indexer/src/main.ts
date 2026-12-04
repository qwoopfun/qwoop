import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool, parseFactoryAppIds } from '@qwoop/db'
import algosdk from 'algosdk'
import { CashbackJob } from './cashback.js'
import { HolderSync } from './holders.js'
import { QwoopIndexer } from './indexer.js'
import { type KeeperSigner, QwoopKeeper } from './keeper.js'
import { Leader } from './leader.js'

/**
 * The long-running process (Railway "indexer" service). Everything comes from the environment:
 *   QWOOP_DATABASE_URL     the qwoop_indexer login (never the owner)
 *   ALGOD_SERVER, ALGOD_TOKEN, INDEXER_SERVER, INDEXER_TOKEN   (Nodely; tokens only on Boost)
 *   QWOOP_FACTORY_APP_IDS  every QwoopFactory, comma-separated, oldest first (the last one is the
 *                          current factory); the single QWOOP_FACTORY_APP_ID still works as a list of one
 *   QWOOP_BUYBACK_APP_ID, QWOOP_TINYMAN_APP_ID
 *   QWOOP_START_ROUND      the round the oldest factory was created in (one watermark for all of them)
 *   QWOOP_TIP_LAG          rounds to stay behind the indexer's tip (default 2: Nodely balances its nodes)
 *   QWOOP_RESCAN_ROUNDS    rounds before the watermark read again each pass (default 8), for events a
 *                          lagging node left out
 *   QWOOP_KEEPER_MNEMONIC  optional: the keeper's hot account (a Railway secret, never in git;
 *                          it holds only fee money, ~20 ALGO). Without it, the keeper is off.
 *   QWOOP_REWARDS_APP_ID   optional: QwoopRewards. With it the indexer reads its Claimed events (the
 *                          cashback paid), and with a poster key the process posts the weekly cashback
 *                          root (the key must be the app's poster, else it only reconciles).
 *   QWOOP_POSTER_MNEMONIC  optional: the cashback poster's own key (a Railway secret, never in git);
 *                          unset, the keeper's key posts.
 * No cron: it long-polls algod for the next block, syncs, re-reads the holders that are due, then
 * runs the keeper. Only one process sends transactions at a time (a Postgres advisory lock); a
 * second one pointed at the same database keeps indexing and sends nothing.
 */
function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback
  if (v === undefined || v === '') throw new Error(`${name} is not set`)
  return v
}

const pool = createPool({ connectionString: env('QWOOP_DATABASE_URL'), applicationName: 'qwoop-indexer' })
const db = createDb(pool)
// the node tokens may be empty (Nodely's free tier has none): read them as they are, never through env()
// algosdk takes the port apart: with port '' it would drop one written in the URL and use 80/443
const node = (url: string) => {
  const u = new URL(url)
  return [`${u.protocol}//${u.hostname}`, u.port] as const
}
const algod = new algosdk.Algodv2(process.env.ALGOD_TOKEN ?? '', ...node(env('ALGOD_SERVER')))
const indexer = new algosdk.Indexer(process.env.INDEXER_TOKEN ?? '', ...node(env('INDEXER_SERVER')))
const apps = {
  factories: parseFactoryAppIds(process.env.QWOOP_FACTORY_APP_IDS, process.env.QWOOP_FACTORY_APP_ID),
  buyback: BigInt(env('QWOOP_BUYBACK_APP_ID')),
  tinyman: BigInt(env('QWOOP_TINYMAN_APP_ID')),
  // the cashback claims, for the numbers page (the posting job below needs a poster key too)
  ...(process.env.QWOOP_REWARDS_APP_ID ? { rewards: BigInt(process.env.QWOOP_REWARDS_APP_ID) } : {}),
}
const qi = new QwoopIndexer({
  db, algod, indexer, apps,
  startRound: BigInt(env('QWOOP_START_ROUND')),
  tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')),
  rescanRounds: Number(env('QWOOP_RESCAN_ROUNDS', '8')),
})
const holders = new HolderSync({ db, algod, indexer, factoryAppIds: apps.factories, buybackAppId: apps.buyback })
console.info(`factories ${apps.factories.join(', ')} (new launches: ${apps.factories.at(-1)})`)

const signerOf = (mnemonic: string | undefined): KeeperSigner | undefined => {
  if (mnemonic === undefined || mnemonic.trim() === '') return undefined
  const account = algosdk.mnemonicToSecretKey(mnemonic.trim())
  return Object.assign(account.addr, { signer: algosdk.makeBasicAccountTransactionSigner(account) })
}
const algorand = AlgorandClient.fromClients({ algod, indexer })
const keeperSigner = signerOf(process.env.QWOOP_KEEPER_MNEMONIC)
const posterSigner = signerOf(process.env.QWOOP_POSTER_MNEMONIC) ?? keeperSigner
let keeper: QwoopKeeper | undefined
let cashback: CashbackJob | undefined
if (keeperSigner !== undefined) {
  keeper = new QwoopKeeper({ db, algorand, factoryAppIds: apps.factories, buybackAppId: apps.buyback, tinymanAppId: apps.tinyman, signer: keeperSigner })
  console.info(`keeper on, account ${keeperSigner.toString()}`)
}
const rewardsAppId = process.env.QWOOP_REWARDS_APP_ID
if (rewardsAppId !== undefined && rewardsAppId !== '' && posterSigner !== undefined) {
  cashback = new CashbackJob({ db, algorand, factoryAppIds: apps.factories, rewardsAppId: BigInt(rewardsAppId), buybackAppId: apps.buyback, signer: posterSigner })
  console.info(`cashback on, rewards app ${rewardsAppId}, poster ${posterSigner.toString()}${posterSigner === keeperSigner ? ' (the keeper)' : ''}`)
}
// one process at a time sends transactions; the lock lives on its own connection
const leader = keeper !== undefined || cashback !== undefined ? new Leader(pool) : undefined
let leading: boolean = false
let cashbackAt = 0

let stopping = false
process.on('SIGTERM', () => (stopping = true))
process.on('SIGINT', () => (stopping = true))

let backoff = 1_000
let pruned = 0
/** The round the last statusAfterBlock returned: the keeper and the cashback reuse it. */
let chainRound: bigint | undefined
while (!stopping) {
  try {
    const r = await qi.syncOnce()
    if (r.events > 0) console.info(`rounds ${r.from}..${r.to}: ${r.events} events`)
    // wallet balances of graduated tokens, re-read soon after activity; failures never stop the indexing
    try {
      await holders.pass()
    } catch (e) {
      console.error('holder snapshot failed:', (e as Error).message)
    }
    if (leader !== undefined) {
      const was: boolean = leading
      leading = await leader.ensure()
      if (leading !== was) console.info(leading ? 'keeper lock taken: this process sends the transactions' : 'keeper lock not held: another process sends the transactions, this one only indexes')
    }
    // the keeper acts on what was just indexed; its failures never stop the indexing
    if (keeper !== undefined && leading) {
      try {
        for (const j of await keeper.tick(chainRound)) if (j.note !== 'already handled') console.info(`keeper ${j.kind} ${j.factoryAppId}/#${j.launchId} @${j.dueRound}: ${j.state}${j.txid ? ` ${j.txid}` : ''}${j.note ? ` (${j.note})` : ''}`)
      } catch (e) {
        console.error('keeper pass failed:', (e as Error).message)
      }
    }
    // the weekly cashback root: three algod reads once a minute, a post once a week
    if (cashback !== undefined && leading && Date.now() - cashbackAt > 60_000) {
      cashbackAt = Date.now()
      try {
        for (const c of await cashback.tick(chainRound)) console.info(`cashback ${c.step}${c.week ? ` ${c.week}` : ''}: ${c.state}${c.txid ? ` ${c.txid}` : ''}${c.note ? ` (${c.note})` : ''}`)
      } catch (e) {
        console.error('cashback pass failed:', (e as Error).message)
      }
    }
    // once an hour: the outbox only needs its last seconds (the WebSocket's cursor)
    if (Date.now() - pruned > 3_600_000) {
      pruned = Date.now()
      try {
        await qi.pruneOutbox()
      } catch (e) {
        console.error('outbox prune failed:', (e as Error).message)
      }
    }
    // liveness: a monitor alerts when this stops moving (/v1/status heartbeatAgeSeconds)
    try {
      await qi.heartbeat()
    } catch (e) {
      console.error('heartbeat failed:', (e as Error).message)
    }
    backoff = 1_000
    // wait for the next block past the lag (returns as soon as it exists, at most ~1 minute)
    chainRound = BigInt((await algod.statusAfterBlock(Number(r.to) + qi.lag).do()).lastRound)
  } catch (e) {
    console.error('sync failed, retrying:', (e as Error).message)
    chainRound = undefined
    await new Promise((res) => setTimeout(res, backoff))
    backoff = Math.min(backoff * 2, 60_000)
  }
}
await leader?.release()
await pool.end()
