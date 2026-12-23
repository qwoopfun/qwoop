import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import lockerSpec from '@qwoop/contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json' with { type: 'json' }
import rewardsV2Spec from '@qwoop/contracts/artifacts/qwoop_rewards_v2/QwoopRewardsV2.arc56.json' with { type: 'json' }
import { createDb, createPool, parseFactoryAppIds } from '@qwoop/db'
import { MAINNET_GENESIS_HASH, NODE_WAIT_TIMEOUT_MS, REAL_ASSETS, nodeClient, publicCommitUrl, railwayCommit, withRetry } from '@qwoop/market'
import algosdk from 'algosdk'
import { CashbackJob, adoptLegacyRewardRows, factoryRewardsAddress, groupFactoriesByRewards } from './cashback.js'
import { HolderSync } from './holders.js'
import { QwoopIndexer } from './indexer.js'
import { type KeeperSigner, QwoopKeeper, buybackV2Problem } from './keeper.js'
import { Leader } from './leader.js'
import { OrdersKeeper, ordersProblem, pausedFromDb } from './orders.js'
import { LogoFinder } from './logos.js'
import { AssetUses } from './assetuse.js'
import { AssetWatch } from './assetwatch.js'
import { MARKET_MAX_ROUNDS, MarketIndexer, SwapFeed, pruneMarket, roundsAgo } from './market.js'
import { alertSinkFromEnv } from './alert.js'
import { PactIndexer } from './pact.js'
import { PoolSweep } from './poolsweep.js'
import { PoolWatch } from './poolwatch.js'
import type { FactoryVersion } from './factories.js'
import { appProblem, factoryVersions, readStartupFacts, startupProblems } from './startup.js'
import { SyncWatch } from './syncwatch.js'
import { Mutex, SideLoop } from './loops.js'

/**
 * The long-running process (Railway "indexer" service). Everything comes from the environment:
 *   QWOOP_DATABASE_URL     the qwoop_indexer login (never the owner)
 *   ALGOD_SERVER, ALGOD_TOKEN, INDEXER_SERVER, INDEXER_TOKEN   (Nodely; tokens only on Boost)
 *   QWOOP_FACTORY_APP_IDS  every QwoopFactory, comma-separated, oldest first (the last one is the
 *                          current factory); the single QWOOP_FACTORY_APP_ID still works as a list of one.
 *                          Versions mix freely (1.1 and 2): each one's version is read from its code
 *                          on chain at start (src/factories.ts), never configured
 *   QWOOP_BUYBACK_APP_ID, QWOOP_TINYMAN_APP_ID
 *   QWOOP_BUYBACK_V2_APP_ID optional: QwoopBuybackV2. The indexer reads its pokes (into qwoop.pokes)
 *                          and harvests (qwoop.buyback_harvests). With a keeper key, the keeper pokes it on its
 *                          pacing, harvests its locked LP's fees every ~4 hours and restarts its price
 *                          average when that went stale. The app must run this build's code.
 *   QWOOP_START_ROUND      the round the oldest factory was created in (one watermark for all of them)
 *   QWOOP_TIP_LAG          rounds to stay behind the indexer's tip (default 2: Nodely balances its nodes)
 *   QWOOP_RESCAN_ROUNDS    rounds before the watermark read again each pass (default 8), for events a
 *                          lagging node left out
 *   QWOOP_KEEPER_MNEMONIC  optional: the keeper's hot account (a Railway secret, never in git;
 *                          it holds only fee money, ~20 ALGO). Without it, the keeper is off.
 *   QWOOP_REWARDS_APP_ID   optional: QwoopRewards. With it the indexer reads its Claimed events (the
 *                          cashback paid), and with a poster key the process posts the weekly cashback
 *                          root (the key must be the app's poster, else it only reconciles).
 *   QWOOP_REWARDS_V2_APP_ID optional: QwoopRewardsV2, the second factory's rewards app. Read and posted
 *                          like the first; each rewards app's cashback counts the trades of the
 *                          factories that pay it (their 'rw'), with its own weeks. The app must run
 *                          this build's code. Needs migration 0028.
 *   QWOOP_LOCKER_APP_ID    optional: QwoopLocker. With it the indexer reads its Locked / Extended /
 *                          Unlocked events into qwoop.locks (one more indexer search per pass), and
 *                          the holder snapshots count its account as an app, not a wallet. Set it
 *                          before the first lock (or rebuild): rounds already passed are not read again.
 *                          The process refuses to start when that app does not run this build's locker.
 *   QWOOP_ORDERS_APP_ID    optional: QwoopOrders (qwoop-orders/2); the process refuses to start when that
 *                          app does not run this build's QwoopOrders. With it and the keeper's key, the
 *                          process that holds the keeper lock fills the limit orders the pool now pays
 *                          and expires those past their date (each pays the caller its 0.01 ALGO
 *                          deposit). Buys wait in pools the reserve watch flagged; sells never do.
 *   QWOOP_ORDERS_EVERY_S   the least seconds between two passes over the orders (default 15). With no
 *                          open order a pass is one algod request (the box list), plus three every
 *                          5 minutes for the solvency (orders_underfunded) and treasury alerts.
 *                          qwoop-orders/2 keeps no opt-in reserve, so there is no reserve alert.
 *   QWOOP_ORDERS_TREASURY_LOW_ALGO under this balance of the orders app's treasury the keeper raises
 *                          orders_treasury_low (default 0.2 ALGO): an empty treasury refuses every fee
 *                          under 0.1 ALGO, so fills under 10 ALGO stop.
 *   QWOOP_POSTER_MNEMONIC  optional: the cashback poster's own key (a Railway secret, never in git);
 *                          unset, the keeper's key posts.
 *   QWOOP_MARKET           the Terminal for every Algorand token: every Tinyman v2 ASA/ALGO pool
 *                          (default on; "off" turns it off). Its own watermark, so it never holds
 *                          back the launchpad's indexing.
 *   QWOOP_MARKET_START_ROUND  where it starts on its first run (default: QWOOP_MARKET_DAYS back from
 *                          the tip, 7 days). Ignored once it has a watermark.
 *   QWOOP_MARKET_MAX_ROUNDS  rounds the Terminal covers per sync while it catches up (default 300), so
 *                          its first catch-up never holds the launchpad's indexing and the keeper back.
 *   QWOOP_MARKET_EVERY_S   the least seconds between two syncs of the Terminal's pools (default 10). A
 *                          sync takes the Tinyman swaps the launchpad's pass just read (SwapFeed): no
 *                          indexer request at all. Only when that feed does not hold its rounds (its own
 *                          first catch-up, a launchpad down for 30 s) does it search by itself, ~2-3
 *                          requests. A sync starts only at a launchpad pass, so with passes every ~8 s it
 *                          runs every second pass (~16 s). The logo search keeps the same pace.
 *   QWOOP_WATCH_PER_PASS   the reserve watch: Tinyman v2 pools read per pass (default 8; 0 turns it off).
 *                          A drained pool is an alert; several at once hold the keeper's Tinyman jobs.
 *   QWOOP_WATCH_EVERY_S    seconds between two passes of the reserve watch (default 60), run in the
 *                          Terminal's loop after its sync. A pass per block would be ~250,000 algod
 *                          requests a day, twice Nodely's free daily quota; one a minute is ~11,500.
 *   QWOOP_ALERT_TG_TOKEN, QWOOP_ALERT_TG_CHAT  optional, both or neither: every alert also goes to
 *                          this Telegram chat (same kind at most every 10 min, 20 an hour); the
 *                          log line is written either way.
 *   QWOOP_GENESIS_HASH     optional: the network's genesis hash (base64; mainnet
 *                          wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=). Set, the process refuses to start
 *                          on a node of another network.
 *   QWOOP_SYNC_EVERY_S     the least time between two passes of the launchpad's indexing (default 8).
 *                          A pass costs one indexer request for the tip plus one or two per app it
 *                          reads (the factories, the locker, Tinyman), whatever the number of rounds it
 *                          covers. So a trade or a Window close shows up at most ~8 s (plus
 *                          QWOOP_TIP_LAG rounds) after its block.
 *   QWOOP_QUIET_EVERY_S    the least seconds between two passes over the buybacks and the rewards apps
 *                          (default 45; 0 reads them in every launchpad pass, as before). Keeper pokes,
 *                          buyback harvests and reward claims show on the stats pages up to that much
 *                          later; nothing a user waits for after signing is among them (the claim
 *                          screens read the chain). Their own watermark (indexer_state '<name>-quiet'),
 *                          never past the launchpad's, so ~4 requests every 45 s instead of every 8 s.
 *   QWOOP_DB_POOL_MAX      Postgres connections the process may open (default 7): one for the keeper's
 *                          lock, one for each loop below, so the launchpad's loop never queues for one.
 * At start it refuses to run (an alert, then exit) when the node is on another network than
 * QWOOP_GENESIS_HASH, when a factory of QWOOP_FACTORY_APP_IDS is missing or runs code that is no
 * factory version this build knows, or when QWOOP_TINYMAN_APP_ID does not exist.
 * No cron. The launchpad's loop does one thing: it indexes the factories' (and the buyback's, the
 * rewards', the locker's, our pools') events, writes the heartbeat, then waits for the next block and
 * at least QWOOP_SYNC_EVERY_S since the pass began. Everything else runs in side loops (src/loops.ts)
 * that it ticks after each pass and never waits for:
 *   market        the Terminal's sync, its new assets, then the reserve watch when due (QWOOP_MARKET_EVERY_S)
 *   quiet         the buybacks' and the rewards apps' events (QWOOP_QUIET_EVERY_S)
 *   logos         Tinyman's list hourly, then two tokens' logos (same pace as the market)
 *   holders       the holder snapshots that are due (every pass)
 *   keeper        the keeper's lock, its jobs, the weekly cashback once a minute (every pass)
 *   housekeeping  the outbox and Terminal prunes (hourly)
 * The market and logos loops are ticked only by passes that indexed (as before: a failing launchpad
 * stops the Terminal too); the others by every pass, so a stuck indexing does not stop the keeper's
 * settles, the cashback or the holders. A loop still running skips its tick; one that runs for
 * LOOP_STALL_MS is an alert. A holder snapshot's write and the launchpad's write of a batch never overlap
 * (one lock). Only one process sends transactions at a time (a Postgres advisory lock); a second one
 * pointed at the same database keeps indexing and sends nothing. SIGTERM stops every loop: the
 * launchpad's after its pass, the side loops after their current run.
 */
function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback
  if (v === undefined || v === '') throw new Error(`${name} is not set`)
  return v
}

const alert = alertSinkFromEnv()

const poolMax = Number(process.env.QWOOP_DB_POOL_MAX ?? '7')
if (!Number.isInteger(poolMax) || poolMax < 2 || poolMax > 60) throw new Error('QWOOP_DB_POOL_MAX must be a whole number, 2..60')
const pool = createPool({ connectionString: env('QWOOP_DATABASE_URL'), applicationName: 'qwoop-indexer', max: poolMax })
const db = createDb(pool)
// the node tokens may be empty (Nodely's free tier has none): read them as they are, never through env()
// algosdk takes the port apart: with port '' it would drop one written in the URL and use 80/443
const node = (url: string) => {
  const u = new URL(url)
  return [`${u.protocol}//${u.hostname}`, u.port] as const
}
// every node request has a deadline (@qwoop/market nodeClient, 20 s; 30 s for statusAfterBlock): a
// stalled connection at the provider ends in an error the loops log and retry, never in a loop that
// hangs with no alert (the launchpad's wait for the next block included)
// (algosdk's types want a server next to a client of its own; it is not read then)
const algod = new algosdk.Algodv2(nodeClient('X-Algo-API-Token', process.env.ALGOD_TOKEN ?? '', ...node(env('ALGOD_SERVER'))), env('ALGOD_SERVER'))
const indexer = new algosdk.Indexer(nodeClient('X-Indexer-API-Token', process.env.INDEXER_TOKEN ?? '', ...node(env('INDEXER_SERVER'))))
const apps = {
  factories: parseFactoryAppIds(process.env.QWOOP_FACTORY_APP_IDS, process.env.QWOOP_FACTORY_APP_ID),
  buyback: BigInt(env('QWOOP_BUYBACK_APP_ID')),
  tinyman: BigInt(env('QWOOP_TINYMAN_APP_ID')),
  // the cashback claims, for the numbers page (the posting job below needs a poster key too)
  ...(process.env.QWOOP_REWARDS_APP_ID ? { rewards: BigInt(process.env.QWOOP_REWARDS_APP_ID) } : {}),
  ...(process.env.QWOOP_REWARDS_V2_APP_ID ? { rewardsV2: BigInt(process.env.QWOOP_REWARDS_V2_APP_ID) } : {}),
  // the token locks (QwoopLocker): off until it is deployed and set
  ...(process.env.QWOOP_LOCKER_APP_ID ? { locker: BigInt(process.env.QWOOP_LOCKER_APP_ID) } : {}),
  // the second buyback: its pokes and harvests (checked at start against this build's code)
  ...(process.env.QWOOP_BUYBACK_V2_APP_ID ? { buybackV2: BigInt(process.env.QWOOP_BUYBACK_V2_APP_ID) } : {}),
}
const buybackV2AppId = apps.buybackV2
// before anything else: the right network, every factory on code this build knows, Tinyman there.
// The versions found decide which ARC-56 the keeper and the cashback job call each factory through
let versions: Map<bigint, FactoryVersion>
/** Whether the node is on mainnet (Pact V2 is read there only). */
let onMainnet = false
{
  // the public commit this was built from, in the log (the API shows its own in /v1/status)
  const release = railwayCommit(process.env)
  console.info(release !== undefined ? `release: ${publicCommitUrl(release)}` : 'release: not a build of the public repository')
  // the start's node reads are retried (withRetry: not a 404): a rate limit or a 5xx from Nodely while
  // Railway redeploys must not turn into a crash loop
  const facts = await readStartupFacts(algod, { expectedGenesisHash: process.env.QWOOP_GENESIS_HASH, factoryAppIds: apps.factories, tinymanAppId: apps.tinyman, retry: {} })
  onMainnet = Buffer.from(facts.nodeGenesisHash).toString('base64') === MAINNET_GENESIS_HASH
  const problems = startupProblems(facts)
  versions = factoryVersions(facts)
  // the locker, when set, must be the real one: any app can log what looks like a Locked event
  const lockerAppId = apps.locker
  const lockerBad = lockerAppId !== undefined ? await withRetry(() => appProblem(algod, lockerAppId, lockerSpec.byteCode.approval, `locker ${lockerAppId} (QWOOP_LOCKER_APP_ID)`, 'QwoopLocker')) : null
  if (lockerBad !== null) problems.push(lockerBad)
  // the second buyback, when set, must be the real one too
  const buybackV2Bad = buybackV2AppId !== undefined ? await withRetry(() => buybackV2Problem(algod, buybackV2AppId)) : null
  if (buybackV2Bad !== null) problems.push(buybackV2Bad)
  // and so must the second rewards app: the poster posts roots to it
  const rewardsV2AppId = apps.rewardsV2
  const rewardsV2Bad = rewardsV2AppId !== undefined ? await withRetry(() => appProblem(algod, rewardsV2AppId, rewardsV2Spec.byteCode!.approval, `rewards v2 ${rewardsV2AppId} (QWOOP_REWARDS_V2_APP_ID)`, 'QwoopRewardsV2')) : null
  if (rewardsV2Bad !== null) problems.push(rewardsV2Bad)
  // and so must the orders app: the keeper pays fees to fill what it holds
  const ordersAppId = process.env.QWOOP_ORDERS_APP_ID ? BigInt(process.env.QWOOP_ORDERS_APP_ID) : undefined
  const ordersBad = ordersAppId !== undefined ? await withRetry(() => ordersProblem(algod, ordersAppId)) : null
  if (ordersBad !== null) problems.push(ordersBad)
  if (problems.length > 0) {
    const message = `the indexer refuses to start: ${problems.join('; ')}`
    alert({ kind: 'indexer_start_refused', message, problems })
    // the Telegram send is not awaited by the sink: give it a moment before the process exits
    await new Promise((res) => setTimeout(res, 3_000))
    throw new Error(message)
  }
}
/** A holder snapshot's write and the launchpad's write of a batch with events never overlap (the snapshot reads the balances outside it). */
const holdersLane = new Mutex()
const marketOn = (process.env.QWOOP_MARKET ?? 'on') !== 'off'
/** The Tinyman swaps the launchpad's pass read, handed to the Terminal so they are downloaded once (market.ts). */
const swapFeed = marketOn ? new SwapFeed() : undefined
const quietEveryS = Number(process.env.QWOOP_QUIET_EVERY_S ?? '45')
if (!Number.isFinite(quietEveryS) || quietEveryS < 0 || quietEveryS > 600) throw new Error('QWOOP_QUIET_EVERY_S must be 0..600 seconds')
const lanes = {
  db, algod, indexer, apps,
  startRound: BigInt(env('QWOOP_START_ROUND')),
  tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')),
  rescanRounds: Number(env('QWOOP_RESCAN_ROUNDS', '8')),
}
const qi = new QwoopIndexer({
  ...lanes, applyLock: holdersLane.run, lane: quietEveryS > 0 ? 'launchpad' : 'all',
  ...(swapFeed !== undefined ? { swapFeed } : {}),
})
/** The buybacks and the rewards apps, in their own slower loop (none of their events takes a holder snapshot's lock). */
const quiet = quietEveryS > 0 ? new QwoopIndexer({ ...lanes, lane: 'quiet' }) : undefined
// the Terminal: every Tinyman v2 pool, its own watermark and start round
let market: MarketIndexer | undefined
let pact: PactIndexer | undefined
let logos: LogoFinder | undefined
let watch: PoolWatch | undefined
let sweep: PoolSweep | undefined
let logoListAt = 0
let watchAt = 0
const marketEveryMs = Number(process.env.QWOOP_MARKET_EVERY_S ?? '10') * 1000
const watchEveryMs = Number(process.env.QWOOP_WATCH_EVERY_S ?? '60') * 1000
const sweepEveryMs = Number(process.env.QWOOP_POOL_SWEEP_H ?? '0') * 3_600_000
if (!Number.isFinite(sweepEveryMs) || sweepEveryMs < 0 || (sweepEveryMs > 0 && sweepEveryMs < 3_600_000)) throw new Error('QWOOP_POOL_SWEEP_H must be 0 (off) or at least 1 hour')
const syncEveryS = Number(process.env.QWOOP_SYNC_EVERY_S ?? '8')
if (!Number.isFinite(syncEveryS) || syncEveryS < 0 || syncEveryS > 120) throw new Error('QWOOP_SYNC_EVERY_S must be 0..120 seconds')
const syncEveryMs = syncEveryS * 1000
if (marketOn) {
  const startRound = process.env.QWOOP_MARKET_START_ROUND
    ? BigInt(process.env.QWOOP_MARKET_START_ROUND)
    : roundsAgo(BigInt((await withRetry(() => indexer.makeHealthCheck().do())).round), Number(process.env.QWOOP_MARKET_DAYS ?? '7'))
  const marketMaxRounds = Number(process.env.QWOOP_MARKET_MAX_ROUNDS ?? MARKET_MAX_ROUNDS)
  if (!Number.isInteger(marketMaxRounds) || marketMaxRounds < 1) throw new Error('QWOOP_MARKET_MAX_ROUNDS must be a whole number of rounds, at least 1')
  market = new MarketIndexer({ db, algod, indexer, tinyman: apps.tinyman, startRound, ...(onMainnet ? { tracked: REAL_ASSETS.map((a) => a.id) } : {}), maxIndexerRoundsToSync: marketMaxRounds, ...(swapFeed !== undefined ? { feed: swapFeed } : {}), tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')), rescanRounds: Number(env('QWOOP_RESCAN_ROUNDS', '8')) })
  logos = new LogoFinder({ db, algod, indexer, ...(process.env.QWOOP_IPFS_GATEWAYS ? { gateways: process.env.QWOOP_IPFS_GATEWAYS.split(',').map((g) => g.trim().replace(/\/$/, '')).filter(Boolean) } : {}) })
  const perPass = Number(process.env.QWOOP_WATCH_PER_PASS ?? '8')
  if (perPass > 0) watch = new PoolWatch({ db, algod, tinyman: apps.tinyman, perPass })
  console.info(`market on: every Tinyman v2 pool of app ${apps.tinyman} (watermark ${await market.watermark()})`)
  // every pool's own state, read again this often (hours): a price for tokens nobody trades. 0 (the default): off
  if (sweepEveryMs > 0) {
    sweep = new PoolSweep({ db, indexer, tinyman: apps.tinyman, ...(onMainnet && (process.env.QWOOP_PACT ?? 'on') !== 'off' ? {} : { pact: null }) })
    console.info(`pool reads on: every ${sweepEveryMs / 3_600_000} h (last ${(await sweep.lastAt())?.toISOString() ?? 'never'})`)
  }
  // Pact V2 pools (7 Dec), mainnet only; QWOOP_PACT=off turns them off. A fresh start reads
  // QWOOP_PACT_DAYS back (default 2): only tokens without a Tinyman pool chart from these trades
  if (onMainnet && (process.env.QWOOP_PACT ?? 'on') !== 'off') {
    const pactStart = process.env.QWOOP_PACT_START_ROUND
      ? BigInt(process.env.QWOOP_PACT_START_ROUND)
      : roundsAgo(BigInt((await withRetry(() => indexer.makeHealthCheck().do())).round), Number(process.env.QWOOP_PACT_DAYS ?? '2'))
    pact = new PactIndexer({ db, algod, indexer, startRound: pactStart, maxRounds: marketMaxRounds, tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')), rescanRounds: Number(env('QWOOP_RESCAN_ROUNDS', '8')) })
    console.info(`market on: Pact V2 pools (watermark ${await pact.watermark()})`)
  }
}
const holders = new HolderSync({ db, algod, indexer, factoryAppIds: apps.factories, buybackAppId: apps.buyback, ...(buybackV2AppId !== undefined ? { buybackV2AppId } : {}), lock: holdersLane.run, ...(apps.locker !== undefined ? { lockerAppId: apps.locker } : {}) })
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
if (keeperSigner !== undefined) {
  keeper = new QwoopKeeper({ db, algorand, factoryAppIds: apps.factories, factoryVersions: versions, buybackAppId: apps.buyback, ...(buybackV2AppId !== undefined ? { buybackV2AppId } : {}), tinymanAppId: apps.tinyman, signer: keeperSigner, alert })
  console.info(`keeper on, account ${keeperSigner.toString()}${buybackV2AppId !== undefined ? `, buyback v2 ${buybackV2AppId}` : ''}`)
}
let orders: OrdersKeeper | undefined
if (keeperSigner !== undefined && process.env.QWOOP_ORDERS_APP_ID) {
  const algoEnv = (name: string, fallback: string): bigint => {
    const v = Number(env(name, fallback))
    if (!Number.isFinite(v) || v < 0 || v > 1_000_000) throw new Error(`${name} must be an amount of ALGO, 0..1000000`)
    return BigInt(Math.round(v * 1e6))
  }
  orders = new OrdersKeeper({
    algorand, ordersAppId: BigInt(process.env.QWOOP_ORDERS_APP_ID), tinymanAppId: apps.tinyman, signer: keeperSigner, paused: () => pausedFromDb(db), alert,
    treasuryLow: algoEnv('QWOOP_ORDERS_TREASURY_LOW_ALGO', '0.2'),
  })
  console.info(`orders keeper on, app ${process.env.QWOOP_ORDERS_APP_ID}`)
}
// the weeks and claims from before migration 0028 belong to the first rewards app
if (apps.rewards !== undefined) {
  const adopted = await adoptLegacyRewardRows(db, apps.rewards)
  if (adopted.weeks + adopted.claims > 0) console.info(`rewards app ${apps.rewards}: adopted ${adopted.weeks} cashback weeks and ${adopted.claims} claims from before migration 0028`)
}
// one cashback per rewards app, over the factories that pay it (read from each factory's 'rw')
const cashbacks: CashbackJob[] = []
const rewardsApps = [apps.rewards, apps.rewardsV2].filter((a): a is bigint => a !== undefined)
if (rewardsApps.length > 0 && posterSigner !== undefined) {
  const payees = new Map<bigint, string | null>()
  for (const f of apps.factories) payees.set(f, await withRetry(() => factoryRewardsAddress(algod, f)))
  const { byRewards, unmatched } = groupFactoriesByRewards(rewardsApps, payees)
  if (unmatched.length > 0) alert({ kind: 'factory_rewards_unknown', message: `factories ${unmatched.join(', ')} pay a rewards app that is not configured: their traders earn no cashback`, factories: unmatched.map(String) })
  for (const rewardsAppId of rewardsApps) {
    const factoryAppIds = byRewards.get(rewardsAppId) ?? []
    const version = rewardsAppId === apps.rewardsV2 ? 2 : 1
    cashbacks.push(
      new CashbackJob({
        db, algorand, factoryAppIds, factoryVersions: versions, rewardsAppId, rewardsVersion: version,
        excludedAppIds: [...apps.factories, ...rewardsApps],
        buybackAppId: apps.buyback, ...(buybackV2AppId !== undefined ? { buybackV2AppId } : {}), signer: posterSigner, alert,
      }),
    )
    console.info(`cashback on, rewards app ${rewardsAppId} (v${version}) for factories ${factoryAppIds.join(', ') || 'none'}, poster ${posterSigner.toString()}${posterSigner === keeperSigner ? ' (the keeper)' : ''}`)
  }
}
// one process at a time sends transactions; the lock lives on its own connection
const leader = keeper !== undefined || cashbacks.length > 0 ? new Leader(pool) : undefined
let leading: boolean = false
let cashbackAt = 0


/** A side loop running this long is stuck (a request with no timeout): an alert, once per run. */
const LOOP_STALL_MS = 15 * 60_000

let stopping = false
/** Aborts the launchpad's wait for the next block on SIGTERM / SIGINT (the side loops' requests run to their end). */
const halt = new AbortController()
let wake: () => void = () => {}
/** Resolves on SIGTERM / SIGINT: the launchpad's loop stops waiting and every loop winds down. */
const stopped = new Promise<void>((res) => (wake = res))
const stop = () => {
  stopping = true
  halt.abort()
  wake()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
/** Waits `ms`, or less when the process is asked to stop. */
const sleep = (ms: number) => Promise.race([new Promise<void>((res) => setTimeout(res, ms)), stopped])

/** The round the last statusAfterBlock returned: the keeper and the cashback reuse it. */
let chainRound: bigint | undefined

// The side loops: each one's failures are logged as before and never stop another loop.
const loops: SideLoop[] = []
/** Ticked only after a pass that indexed. */
const afterIndexed: SideLoop[] = []
/** Ticked after every pass, failed or not. */
const afterEvery: SideLoop[] = []

let reservesAt = 0
let controlAt = 0
let controlFailed = 0
// who controls each listed ASA (assetwatch.ts): one search every 30 s, and two assets' histories a run until all are read
const control = market !== undefined ? new AssetWatch({ db, indexer, tipLagRounds: Number(env('QWOOP_TIP_LAG', '2')) }) : undefined
// the Terminal's pools, then the reserve watch: a few pools read from the chain, once every QWOOP_WATCH_EVERY_S
const m = market
if (m !== undefined) {
  const w = watch
  afterIndexed.push(
    new SideLoop('market', marketEveryMs, async () => {
      try {
        const t = await m.syncOnce()
        if (t.trades > 0) console.info(`market rounds ${t.from}..${t.to}: ${t.trades} trades`)
        await m.enrich()
        // the reserve balances behind the market caps: at most 25 node reads, once a minute
        if (Date.now() - reservesAt >= 60_000) {
          reservesAt = Date.now()
          await m.refreshReserves()
        }
      } catch (e) {
        console.error('market sync failed:', (e as Error).message)
      }
      if (pact !== undefined) {
        try {
          const t = await pact.syncOnce()
          if (t.trades > 0) console.info(`pact rounds ${t.from}..${t.to}: ${t.trades} trades`)
        } catch (e) {
          console.error('pact sync failed:', (e as Error).message)
        }
      }
      if (w !== undefined && Date.now() - watchAt >= watchEveryMs) {
        watchAt = Date.now()
        try {
          for (const a of await w.pass()) alert({ kind: 'pool_drain', message: `Tinyman v2 pool ${a.pool} (asset ${a.assetId}): LP share value fell ${a.dropBps / 100}%`, pool: a.pool, assetId: a.assetId, dropBps: a.dropBps })
        } catch (e) {
          console.error('reserve watch failed:', (e as Error).message)
        }
      }
    }),
  )
}
// every pool's own state (poolsweep.ts): checked every 10 minutes against the last full read, so a restart
// never reads them again early; a failed read is tried again 10 minutes later
const sw = sweep
if (sw !== undefined) {
  afterIndexed.push(
    new SideLoop('pools', 600_000, async () => {
      try {
        const last = await sw.lastAt()
        if (last !== null && Date.now() - last.getTime() < sweepEveryMs) return
        const s = await sw.run()
        console.info(`pool reads: ${s.pools} pools, ${s.added} listed for the first time, ${s.requests} requests`)
      } catch (e) {
        console.error('pool reads failed:', (e as Error).message)
      }
    }),
  )
}
if (control !== undefined) {
  afterIndexed.push(
    new SideLoop('control', marketEveryMs, async () => {
      try {
        if (Date.now() - controlAt >= 30_000) {
          controlAt = Date.now()
          for (const c of await control.pass()) console.info(`control: asset ${c.asset_id} ${c.field} ${c.old ?? '-'} -> ${c.new ?? 'none'} (${c.txid})`)
        }
        await control.backfill(2)
        controlFailed = 0
      } catch (e) {
        // Nodely refusing a search now and then is ordinary; the same failure for minutes is not
        if (++controlFailed % 20 === 1) console.error(`asset watch failed (${controlFailed} in a row):`, (e as Error).message)
      }
    }),
  )
}
// what was done with those addresses (assetuse.ts): one asset a run, each read again every six hours
if (market !== undefined) {
  const uses = new AssetUses({ db, indexer })
  let failed = 0
  afterIndexed.push(
    new SideLoop('uses', marketEveryMs, async () => {
      try {
        const u = await uses.pass()
        if (u !== null && u.added > 0) console.info(`uses: asset ${u.assetId} +${u.added}${u.complete ? '' : ' (catching up)'}`)
        failed = 0
      } catch (e) {
        if (++failed % 20 === 1) console.error(`asset uses failed (${failed} in a row):`, (e as Error).message)
      }
    }),
  )
}
// logos: Tinyman's list once an hour, then a few tokens per run (each is looked at once), at the market's pace
const lf = logos
if (lf !== undefined) {
  afterIndexed.push(
    new SideLoop('logos', marketEveryMs, async () => {
      try {
        if (Date.now() - logoListAt > 3_600_000) {
          logoListAt = Date.now()
          console.info(`logos: ${await lf.refreshList()} from Tinyman's list`)
        }
        // two per run: an ARC-69 lookup is an indexer request (Nodely's quota); an unpinned CID costs
        // gateway timeouts, but only this loop waits for them
        await lf.resolve(2)
      } catch (e) {
        console.error('logo pass failed:', (e as Error).message)
      }
    }),
  )
}
// wallet balances of graduated tokens, re-read soon after activity
afterEvery.push(
  new SideLoop('holders', 0, async () => {
    try {
      await holders.pass()
    } catch (e) {
      console.error('holder snapshot failed:', (e as Error).message)
    }
  }),
)
// the keeper acts on what was just indexed (it is ticked right after the pass); ensure() checks the
// lock on its own connection every time (concurrent calls share one check)
const ld = leader
if (ld !== undefined) {
  afterEvery.push(
    new SideLoop('keeper', 0, async () => {
      const was: boolean = leading
      leading = await ld.ensure()
      if (leading !== was) console.info(leading ? 'keeper lock taken: this process sends the transactions' : 'keeper lock not held: another process sends the transactions, this one only indexes')
      if (keeper !== undefined && leading) {
        try {
          for (const j of await keeper.tick(chainRound)) if (j.note !== 'already handled') console.info(`keeper ${j.kind} ${j.factoryAppId}/#${j.launchId} @${j.dueRound}: ${j.state}${j.txid ? ` ${j.txid}` : ''}${j.note ? ` (${j.note})` : ''}`)
        } catch (e) {
          console.error('keeper pass failed:', (e as Error).message)
        }
      }
      // the weekly cashback root: three algod reads once a minute, a post once a week
      if (cashbacks.length > 0 && leading && Date.now() - cashbackAt > 60_000) {
        cashbackAt = Date.now()
        // each rewards app on its own: one that fails does not hold the other back
        for (const cashback of cashbacks) {
          try {
            for (const c of await cashback.tick(chainRound)) console.info(`cashback ${cashback.rewardsAppId} ${c.step}${c.week ? ` ${c.week}` : ''}: ${c.state}${c.txid ? ` ${c.txid}` : ''}${c.note ? ` (${c.note})` : ''}`)
          } catch (e) {
            console.error(`cashback ${cashback.rewardsAppId} pass failed:`, (e as Error).message)
          }
        }
      }
    }),
  )
}
// the limit orders: only the process that holds the keeper lock sends, checked live on every run (the
// keeper loop's `leading` can be up to a pass old, and the lock's connection may have gone since)
const ok = orders
if (ok !== undefined) {
  // skipped orders come back every pass: their summary is logged only when it changes
  let skippedLine = ''
  afterEvery.push(
    new SideLoop('orders', Number(env('QWOOP_ORDERS_EVERY_S', '15')) * 1_000, async () => {
      if (ld === undefined || !(await ld.ensure())) return
      try {
        const rs = await ok.tick()
        for (const r of rs) if (r.state !== 'refused' && r.state !== 'skipped') console.info(`orders ${r.act} #${r.id}: ${r.state}${r.txid ? ` ${r.txid}` : ''}${r.note ? ` (${r.note})` : ''}`)
        const why = new Map<string, number>()
        for (const r of rs) if (r.state === 'skipped') why.set(r.note ?? '', (why.get(r.note ?? '') ?? 0) + 1)
        const line = [...why].map(([note, n]) => `${n} ${note}`).join('; ')
        if (line !== skippedLine) {
          skippedLine = line
          if (line !== '') console.info(`orders skipped: ${line}`)
        }
      } catch (e) {
        console.error('orders pass failed:', (e as Error).message)
      }
    }),
  )
}
// once an hour: the outbox only needs its last seconds (the WebSocket's cursor), the Terminal its retention
afterEvery.push(
  new SideLoop('housekeeping', 3_600_000, async () => {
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
  }),
)
// the buybacks' and the rewards apps' events: never past the launchpad's watermark, so only after a pass that indexed
if (quiet !== undefined) {
  afterIndexed.push(
    new SideLoop('quiet', quietEveryS * 1000, async () => {
      try {
        const q = await quiet.syncOnce()
        if (q.events > 0) console.info(`quiet rounds ${q.from}..${q.to}: ${q.events} events`)
      } catch (e) {
        console.error('quiet sync failed:', (e as Error).message)
      }
    }),
  )
}
loops.push(...afterIndexed, ...afterEvery)

let backoff = 1_000
/** Failed passes for too long (indexer_stuck) and a watermark far behind the chain (indexer_lag). */
const syncWatch = new SyncWatch()
// The launchpad's loop: its pass, the heartbeat, then the wait for the next block. Nothing else runs
// here, so a slow logo gateway, a big holder list or a keeper's confirmation never delays a trade.
while (!stopping) {
  const passAt = Date.now()
  /** The launchpad's pass, undefined when it failed. */
  let r: Awaited<ReturnType<typeof qi.syncOnce>> | undefined
  try {
    r = await qi.syncOnce()
    syncWatch.ok()
    if (r.events > 0) console.info(`rounds ${r.from}..${r.to}: ${r.events} events`)
  } catch (e) {
    // a batch that keeps failing (an event a lagging node left out) never heals by itself: alert
    console.error('sync failed, retrying:', (e as Error).message)
    const a = syncWatch.failed(e)
    if (a !== null) alert(a)
    chainRound = undefined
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
  // the side loops start on their own (a stuck indexing must not also stop the keeper's settles, the
  // cashback, the holders); none is awaited
  if (!stopping) {
    if (r !== undefined) for (const l of afterIndexed) l.tick()
    for (const l of afterEvery) l.tick()
  }
  for (const l of loops) {
    const ms = l.stalledFor(LOOP_STALL_MS)
    if (ms !== null) alert({ kind: 'indexer_loop_stalled', message: `the indexer's ${l.name} loop has been running for ${Math.round(ms / 60_000)} min: it looks stuck (the launchpad's indexing goes on; this loop skips its turns until the run ends)`, loop: l.name, busyMs: ms })
  }
  if (stopping) break
  try {
    if (r === undefined) throw new Error('the launchpad pass failed')
    // pace: at least QWOOP_SYNC_EVERY_S per pass (the Nodely quota), then the next block past the lag
    const rest = syncEveryMs - (Date.now() - passAt)
    if (rest > 0) await sleep(rest)
    if (stopping) break
    // its own deadline (a stalled wait is an error, then the backoff), and cut short by SIGTERM
    const status = await Promise.race([algod.statusAfterBlock(Number(r.to) + qi.lag).do(undefined, { signal: halt.signal, timeoutMs: NODE_WAIT_TIMEOUT_MS }), stopped])
    if (status === undefined) break
    chainRound = BigInt(status.lastRound)
    backoff = 1_000
    const a = syncWatch.lag(r.to, chainRound)
    if (a !== null) alert(a)
  } catch (e) {
    if (r !== undefined) console.error('waiting for the next block failed:', (e as Error).message)
    chainRound = undefined
    await sleep(backoff)
    backoff = Math.min(backoff * 2, 60_000)
  }
}
// every side loop finishes its current run (the keeper's transaction, a snapshot's write) before the
// lock and the pool go; one that hangs is given up after 30 s
const done = await Promise.race([Promise.all(loops.map((l) => l.stop())).then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), 30_000).unref())])
if (!done) console.error(`stopping: still running after 30 s: ${loops.filter((l) => l.busy).map((l) => l.name).join(', ')}`)
await leader?.release()
await pool.end()
