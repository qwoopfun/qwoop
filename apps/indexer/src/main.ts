import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool, parseFactoryAppIds } from '@qwoop/db'
import algosdk from 'algosdk'
import { CashbackJob } from './cashback.js'
import { HolderSync } from './holders.js'
import { QwoopIndexer } from './indexer.js'
import { type KeeperSigner, QwoopKeeper } from './keeper.js'
import { Leader } from './leader.js'
import { LogoFinder } from './logos.js'
import { MARKET_MAX_ROUNDS, MarketIndexer, pruneMarket, roundsAgo } from './market.js'
import { alertSinkFromEnv } from './alert.js'
import { PoolWatch } from './poolwatch.js'
import type { FactoryVersion } from './factories.js'
import { factoryVersions, readStartupFacts, startupProblems } from './startup.js'
import { lockerProblem } from './locker.js'
import { SyncWatch } from './syncwatch.js'

/**
 * The long-running process (Railway "indexer" service). Everything comes from the environment:
 *   QWOOP_DATABASE_URL     the qwoop_indexer login (never the owner)
 *   ALGOD_SERVER, ALGOD_TOKEN, INDEXER_SERVER, INDEXER_TOKEN   (Nodely; tokens only on Boost)
 *   QWOOP_FACTORY_APP_IDS  every QwoopFactory, comma-separated, oldest first (the last one is the
 *                          current factory); the single QWOOP_FACTORY_APP_ID still works as a list of one.
 *                          Versions mix freely (1.1 and 2): each one's version is read from its code
 *                          on chain at start (src/factories.ts), never configured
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
 *   QWOOP_LOCKER_APP_ID    optional: QwoopLocker. With it the indexer reads its Locked / Extended /
 *                          Unlocked events into qwoop.locks (one more indexer search per pass), and
 *                          the holder snapshots count its account as an app, not a wallet. Set it
 *                          before the first lock (or rebuild): rounds already passed are not read again.
 *                          The process refuses to start when that app does not run this build's locker.
 *   QWOOP_POSTER_MNEMONIC  optional: the cashback poster's own key (a Railway secret, never in git);
 *                          unset, the keeper's key posts.
 *   QWOOP_MARKET           the Terminal for every Algorand token: every Tinyman v2 ASA/ALGO pool
 *                          (default on; "off" turns it off). Its own watermark, so it never holds
 *                          back the launchpad's indexing.
 *   QWOOP_MARKET_START_ROUND  where it starts on its first run (default: QWOOP_MARKET_DAYS back from
 *                          the tip, 7 days). Ignored once it has a watermark.
 *   QWOOP_MARKET_MAX_ROUNDS  rounds the Terminal covers per sync while it catches up (default 300), so
 *                          its first catch-up never holds the launchpad's indexing and the keeper back.
 *   QWOOP_MARKET_EVERY_S   seconds between two syncs of the Terminal's pools (default 10). Each sync is
 *                          ~2 indexer requests whatever the number of rounds it covers: one per block
 *                          would be ~62,000 a day, half of Nodely's free daily quota; one per 10 s ~17,000.
 *   QWOOP_WATCH_PER_PASS   the reserve watch: Tinyman v2 pools read per pass (default 8; 0 turns it off).
 *                          A drained pool is an alert; several at once hold the keeper's Tinyman jobs.
 *   QWOOP_WATCH_EVERY_S    seconds between two passes of the reserve watch (default 60). The loop runs
 *                          every block (~2.8 s): a pass per block would be ~250,000 algod requests a
 *                          day, twice Nodely's free daily quota; one a minute is ~11,500.
 *   QWOOP_ALERT_TG_TOKEN, QWOOP_ALERT_TG_CHAT  optional, both or neither: every alert also goes to
 *                          this Telegram chat (same kind at most every 10 min, 20 an hour); the
 *                          log line is written either way.
 *   QWOOP_GENESIS_HASH     optional: the network's genesis hash (base64; mainnet
 *                          wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=). Set, the process refuses to start
 *                          on a node of another network.
 *   QWOOP_SYNC_EVERY_S     the least time between two passes of the launchpad's indexing (default 8).
 *                          A pass costs ~5 indexer requests (one search per app, plus the indexer's
 *                          tip) whatever the number of rounds it covers: one per block (~2.8 s) is
 *                          ~155,000 a day, over Nodely's free 128,000 alone; one per 8 s is ~54,000.
 *                          So a trade or a Window close shows up at most ~8 s after its block.
 * At start it refuses to run (an alert, then exit) when the node is on another network than
 * QWOOP_GENESIS_HASH, when a factory of QWOOP_FACTORY_APP_IDS is missing or runs code that is no
 * factory version this build knows, or when QWOOP_TINYMAN_APP_ID does not exist.
 * No cron: it syncs, re-reads the holders that are due, runs the keeper, then waits for the next
 * block and at least QWOOP_SYNC_EVERY_S since the pass began. Only one process sends transactions at a time (a Postgres advisory lock); a
 * second one pointed at the same database keeps indexing and sends nothing.
 */
function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback
  if (v === undefined || v === '') throw new Error(`${name} is not set`)
  return v
}

const alert = alertSinkFromEnv()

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
  // the token locks (QwoopLocker): off until it is deployed and set
  ...(process.env.QWOOP_LOCKER_APP_ID ? { locker: BigInt(process.env.QWOOP_LOCKER_APP_ID) } : {}),
}
// before anything else: the right network, every factory on code this build knows, Tinyman there.
// The versions found decide which ARC-56 the keeper and the cashback job call each factory through
let versions: Map<bigint, FactoryVersion>
{
  const facts = await readStartupFacts(algod, { expectedGenesisHash: process.env.QWOOP_GENESIS_HASH, factoryAppIds: apps.factories, tinymanAppId: apps.tinyman })
  const problems = startupProblems(facts)
  versions = factoryVersions(facts)
  // the locker, when set, must be the real one: any app can log what looks like a Locked event
  const lockerBad = apps.locker !== undefined ? await lockerProblem(algod, apps.locker) : null
  if (lockerBad !== null) problems.push(lockerBad)
  if (problems.length > 0) {
    const message = `the indexer refuses to start: ${problems.join('; ')}`
    alert({ kind: 'indexer_start_refused', message, problems })
    // the Telegram send is not awaited by the sink: give it a moment before the process exits
    await new Promise((res) => setTimeout(res, 3_000))
    throw new Error(message)
  }
}
const qi = new QwoopIndexer({
  db, algod, indexer, apps,
  startRound: BigInt(env('QWOOP_START_ROUND')),
  tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')),
  rescanRounds: Number(env('QWOOP_RESCAN_ROUNDS', '8')),
})
// the Terminal: every Tinyman v2 pool, its own watermark and start round
let market: MarketIndexer | undefined
let logos: LogoFinder | undefined
let watch: PoolWatch | undefined
let logoListAt = 0
let watchAt = 0
let marketAt = 0
const marketEveryMs = Number(process.env.QWOOP_MARKET_EVERY_S ?? '10') * 1000
const watchEveryMs = Number(process.env.QWOOP_WATCH_EVERY_S ?? '60') * 1000
const syncEveryS = Number(process.env.QWOOP_SYNC_EVERY_S ?? '8')
if (!Number.isFinite(syncEveryS) || syncEveryS < 0 || syncEveryS > 120) throw new Error('QWOOP_SYNC_EVERY_S must be 0..120 seconds')
const syncEveryMs = syncEveryS * 1000
if ((process.env.QWOOP_MARKET ?? 'on') !== 'off') {
  const startRound = process.env.QWOOP_MARKET_START_ROUND
    ? BigInt(process.env.QWOOP_MARKET_START_ROUND)
    : roundsAgo(BigInt((await indexer.makeHealthCheck().do()).round), Number(process.env.QWOOP_MARKET_DAYS ?? '7'))
  const marketMaxRounds = Number(process.env.QWOOP_MARKET_MAX_ROUNDS ?? MARKET_MAX_ROUNDS)
  if (!Number.isInteger(marketMaxRounds) || marketMaxRounds < 1) throw new Error('QWOOP_MARKET_MAX_ROUNDS must be a whole number of rounds, at least 1')
  market = new MarketIndexer({ db, algod, indexer, tinyman: apps.tinyman, startRound, maxIndexerRoundsToSync: marketMaxRounds, tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')), rescanRounds: Number(env('QWOOP_RESCAN_ROUNDS', '8')) })
  logos = new LogoFinder({ db, algod, indexer, ...(process.env.QWOOP_IPFS_GATEWAYS ? { gateways: process.env.QWOOP_IPFS_GATEWAYS.split(',').map((g) => g.trim().replace(/\/$/, '')).filter(Boolean) } : {}) })
  const perPass = Number(process.env.QWOOP_WATCH_PER_PASS ?? '8')
  if (perPass > 0) watch = new PoolWatch({ db, algod, tinyman: apps.tinyman, perPass })
  console.info(`market on: every Tinyman v2 pool of app ${apps.tinyman} (watermark ${await market.watermark()})`)
}
const holders = new HolderSync({ db, algod, indexer, factoryAppIds: apps.factories, buybackAppId: apps.buyback, ...(apps.locker !== undefined ? { lockerAppId: apps.locker } : {}) })
console.info(`factories ${apps.factories.map((f) => `${f} (v${versions.get(f)})`).join(', ')} (new launches: ${apps.factories.at(-1)})`)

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
  keeper = new QwoopKeeper({ db, algorand, factoryAppIds: apps.factories, factoryVersions: versions, buybackAppId: apps.buyback, tinymanAppId: apps.tinyman, signer: keeperSigner, alert })
  console.info(`keeper on, account ${keeperSigner.toString()}`)
}
const rewardsAppId = process.env.QWOOP_REWARDS_APP_ID
if (rewardsAppId !== undefined && rewardsAppId !== '' && posterSigner !== undefined) {
  cashback = new CashbackJob({ db, algorand, factoryAppIds: apps.factories, factoryVersions: versions, rewardsAppId: BigInt(rewardsAppId), buybackAppId: apps.buyback, signer: posterSigner, alert })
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
/** Failed passes for too long (indexer_stuck) and a watermark far behind the chain (indexer_lag). */
const syncWatch = new SyncWatch()
while (!stopping) {
  const passAt = Date.now()
  /** The launchpad's pass, undefined when it failed. */
  let r: Awaited<ReturnType<typeof qi.syncOnce>> | undefined
  try {
    r = await qi.syncOnce()
    syncWatch.ok()
    if (r.events > 0) console.info(`rounds ${r.from}..${r.to}: ${r.events} events`)
    // the Terminal's pools: a failure here never stops the launchpad's indexing
    if (market !== undefined && Date.now() - marketAt >= marketEveryMs) {
      marketAt = Date.now()
      try {
        const m = await market.syncOnce()
        if (m.trades > 0) console.info(`market rounds ${m.from}..${m.to}: ${m.trades} trades`)
        await market.enrich()
      } catch (e) {
        console.error('market sync failed:', (e as Error).message)
      }
      // the reserve watch: a few pools read from the chain, once every QWOOP_WATCH_EVERY_S
      if (watch !== undefined && Date.now() - watchAt >= watchEveryMs) {
        watchAt = Date.now()
        try {
          for (const a of await watch.pass()) alert({ kind: 'pool_drain', message: `Tinyman v2 pool ${a.pool} (asset ${a.assetId}): LP share value fell ${a.dropBps / 100}%`, pool: a.pool, assetId: a.assetId, dropBps: a.dropBps })
        } catch (e) {
          console.error('reserve watch failed:', (e as Error).message)
        }
      }
      // logos: Tinyman's list once an hour, then a few tokens per pass (each is looked at once)
      if (logos !== undefined) {
        try {
          if (Date.now() - logoListAt > 3_600_000) {
            logoListAt = Date.now()
            console.info(`logos: ${await logos.refreshList()} from Tinyman's list`)
          }
          // few per pass: each unpinned CID can cost a gateway timeout, and this runs in the launchpad's loop
          await logos.resolve(2)
        } catch (e) {
          console.error('logo pass failed:', (e as Error).message)
        }
      }
    }
  } catch (e) {
    // a batch that keeps failing (an event a lagging node left out) never heals by itself: alert
    console.error('sync failed, retrying:', (e as Error).message)
    const a = syncWatch.failed(e)
    if (a !== null) alert(a)
    chainRound = undefined
  }
  // the rest runs whether or not the launchpad's pass went through: a stuck indexing must not also
  // stop the keeper's settles, the cashback, the holders and the heartbeat
  try {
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
      if (market !== undefined) {
        try {
          const p = await pruneMarket(db)
          if (p.trades + p.candles > 0n) console.info(`market prune: ${p.trades} trades, ${p.candles} candles`)
        } catch (e) {
          console.error('market prune failed:', (e as Error).message)
        }
      }
    }
    // liveness: a monitor alerts when this stops moving (/v1/status heartbeatAgeSeconds). Only after a
    // pass that indexed: a process that runs but cannot index must look stale from outside
    if (r !== undefined) {
      try {
        await qi.heartbeat()
      } catch (e) {
        console.error('heartbeat failed:', (e as Error).message)
      }
    }
  } catch (e) {
    console.error('pass failed:', (e as Error).message)
  }
  try {
    if (r === undefined) throw new Error('the launchpad pass failed')
    // pace: at least QWOOP_SYNC_EVERY_S per pass (the Nodely quota), then the next block past the lag
    const rest = syncEveryMs - (Date.now() - passAt)
    if (rest > 0) await new Promise((res) => setTimeout(res, rest))
    chainRound = BigInt((await algod.statusAfterBlock(Number(r.to) + qi.lag).do()).lastRound)
    backoff = 1_000
    const a = syncWatch.lag(r.to, chainRound)
    if (a !== null) alert(a)
  } catch (e) {
    if (r !== undefined) console.error('waiting for the next block failed:', (e as Error).message)
    chainRound = undefined
    await new Promise((res) => setTimeout(res, backoff))
    backoff = Math.min(backoff * 2, 60_000)
  }
}
await leader?.release()
await pool.end()
