import { AlgorandClient, microAlgo } from '@algorandfoundation/algokit-utils'
import { createDb, createPool, currentFactory, parseFactoryAppIds } from '@qwoop/db'
import { nodeClient, railwayCommit } from '@qwoop/market'
import algosdk from 'algosdk'
import { buildApp } from './app.js'
import { alertSinkFromEnv, watchOps } from './ops.js'
import { factoryKind } from './factories.js'
import { parsePause } from './pause.js'
import { housekeeping } from './housekeeping.js'
import { SideShift } from './sideshift.js'
import { RiskService } from './risk.js'
import { custodyAt, scanCustody } from './custody.js'
import { Sponsor, sponsorAccountFromSecret } from './sponsor.js'
import lockerSpec from '@qwoop/contracts/artifacts/qwoop_locker/QwoopLocker.arc56.json' with { type: 'json' }
import ordersSpec from '@qwoop/contracts/artifacts/qwoop_orders/QwoopOrders.arc56.json' with { type: 'json' }
import rewardsV2Spec from '@qwoop/contracts/artifacts/qwoop_rewards_v2/QwoopRewardsV2.arc56.json' with { type: 'json' }
import { MAINNET_GENESIS_HASH, appStartupCheck, startupChecks, withRetry } from './startup.js'
import { governanceStartupCheck, parseGovTeam } from './governance.js'
import { parseAddressList } from './stats.js'

/**
 * The "api" service (Railway). Everything comes from the environment:
 *   QWOOP_DATABASE_URL      the qwoop_api login (never the owner)
 *   ALGOD_SERVER, ALGOD_TOKEN, INDEXER_SERVER, INDEXER_TOKEN   (Nodely)
 *   QWOOP_RISK_SCANS_PER_MINUTE  optional: turns on /v1/risk/:assetId (the ASA risk scanner) with at most this
 *                           many new scans a minute for the whole process (each up to 25 node reads);
 *                           QWOOP_RISK_PER_CLIENT_PER_MINUTE (default 6) per client. Unset: the route 404s
 *   QWOOP_FACTORY_APP_IDS   every QwoopFactory, comma-separated, oldest first; the last one takes the new
 *                           launches (the single QWOOP_FACTORY_APP_ID still works as a list of one).
 *                           Versions are mixed freely (1.1 and 2): each factory's version is read from
 *                           its code on chain at start, never configured
 *   QWOOP_BUYBACK_APP_ID, QWOOP_TINYMAN_APP_ID
 *   QWOOP_REWARDS_APP_ID    optional: QwoopRewards (the cashback card and its claim)
 *   QWOOP_REWARDS_V2_APP_ID optional: QwoopRewardsV2, the second factory's cashback: an address's cashback
 *                           is summed over both and one claim pays both; the API does not start when that
 *                           app is not this build's QwoopRewardsV2. Needs migration 0028
 *   QWOOP_LOCKER_APP_ID     optional: QwoopLocker (token locks: the /v1/locks reads and the lock, withdrawLock
 *                           and extendLock groups); the API does not start when that app is not this build's locker
 *   QWOOP_GOV_TEAM          optional: the team's wallets, comma-separated: their proposals open at once. Anyone
 *                           else submits one for review with 1% of the vote token's supply locked
 *                           (apps/api/scripts/gov-review.ts approves or rejects it)
 *   QWOOP_STATS_EXCLUDE     optional: more of the team's own wallets, comma-separated: left out of the user
 *                           counts of /stats' network section, with QWOOP_GOV_TEAM, the treasury and the
 *                           profiles' team wallets (public addresses, but not published by the API)
 *   QWOOP_PROPOSAL_MIN_LOCKED  testnet rehearsal only: the locked amount (base units) that replaces the 1% for
 *                           a submission (refused on mainnet)
 *                           Governance (holder voting) runs when the locker and the vote token ($QWOOP,
 *                           QWOOP_ASSET_ID) are both set, and stays off with an error in the log when the
 *                           token has a clawback address (src/governance.ts)
 *   QWOOP_ORDERS_APP_ID     optional: QwoopOrders (limit orders: the /v1/orders reads and the placeOrder and
 *                           cancelOrder groups); the API does not start when that app is not this build's QwoopOrders
 *   QWOOP_ORIGINS           comma-separated web origins (https://qwoop.fun,https://www.qwoop.fun)
 *   QWOOP_PROXY_HOPS        proxies in front of the API (default 1, Railway's edge); 0 when exposed directly
 *   QWOOP_CLIENT_IP_HEADER  optional: the header the edge overwrites with the client IP (Railway: x-real-ip);
 *                           when set and valid it wins over X-Forwarded-For. Only behind that edge.
 *   QWOOP_GENESIS_HASH      optional: the network's genesis hash, base64 (mainnet:
 *                           wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=); the API does not start on another node
 *   QWOOP_TRUST_CF          optional, 1 behind Cloudflare: the client IP comes from CF-Connecting-IP on
 *                           requests that carry QWOOP_ORIGIN_SECRET in x-qwoop-origin; the others are
 *                           still answered (counted in the log once a minute) unless QWOOP_ORIGIN_ENFORCE
 *   QWOOP_ORIGIN_SECRET     the secret a Cloudflare transform rule adds to every request (a Railway
 *                           secret, never in git; at least 32 characters); required with QWOOP_TRUST_CF=1.
 *                           Two, comma-separated, while it is rotated (new added, rule switched, old dropped)
 *   QWOOP_ORIGIN_ENFORCE    optional, 1 with QWOOP_TRUST_CF: refuse (403) every request without the secret but
 *                           Railway's healthcheck (GET /v1/health) and the Vestige hosts (GET/HEAD there).
 *                           Only once the log shows no request without it (old DNS answers expired)
 *   QWOOP_PAUSE             optional incident switch: all, sponsor, or methods (buy,sell,...); docs/INCIDENT.md
 *   QWOOP_SIMULATE_CONCURRENCY  optional: simulations the transaction builder runs at once (default 8)
 *   QWOOP_DOMAIN            the sign-in domain (qwoop.fun)
 *   QWOOP_COOKIE_DOMAIN     optional; unset = the API host only (since 16 Dec 2026, decided by Lucian)
 *   QWOOP_COOKIE_LEGACY_DOMAIN  optional: a domain the cookie was set on before (.qwoop.fun); its old
 *                           copy is cleared at every sign-in and sign-out
 *   QWOOP_IP_SALT           random string; IPs are stored only hashed with it
 *   QWOOP_SPONSOR_SK        optional: the fee sponsor's raw 64-byte secret key, base64 (a Railway
 *                           secret, never in git; the account holds a week of fees). Without it,
 *                           users pay their own network fees.
 *   QWOOP_SPONSOR_DAILY_ALGO  optional daily budget in ALGO (default 10)
 *   PORT                    (Railway sets it)
 *   QWOOP_ALERT_TG_TOKEN, QWOOP_ALERT_TG_CHAT  optional, both or neither (the indexer's, as Railway references):
 *                           server-error bursts, refused sign-ins and a database pool that keeps requests
 *                           waiting also go to the team's Telegram chat (src/ops.ts); else the log only
 *   QWOOP_HOST              optional listen address (default 0.0.0.0 for Railway; 127.0.0.1 to keep it on this computer)
 *   QWOOP_IPFS_GATEWAYS     optional, comma-separated gateway origins for token images (a dedicated one first)
 *   QWOOP_PINATA_JWT        optional: Pinata JWT for the creator's image upload (a Railway secret, never in git)
 *   QWOOP_PUBLIC_API_URL    optional: the API's public origin, for the image links of the Vestige-compatible API
 *                           (/vestige/v4); default https://api.qwoop.fun on mainnet, none elsewhere
 *   QWOOP_UPLOADS_PER_DAY   optional: image uploads by everyone in a day (default 50; Pinata's free plan holds 500 files)
 *
 * At start, the API refuses to serve when the node is on another network than QWOOP_GENESIS_HASH, when
 * a configured factory runs code that is no factory version this build knows (src/factories.ts), or
 * when the Tinyman app is missing.
 */
function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback
  if (v === undefined || v === '') throw new Error(`${name} is not set`)
  return v
}

/** A whole number from the environment, within bounds: a typo stops the start instead of turning a limit off. */
function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const v = Number(raw)
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`)
  return v
}

const pool = createPool({ connectionString: env('QWOOP_DATABASE_URL'), applicationName: 'qwoop-api', max: intEnv('QWOOP_DB_POOL_MAX', 5, 1, 60) })
const db = createDb(pool)
// the Vestige-compatible API's own few connections: a flood of public reads waits there, not on the Terminal's
const publicPool = createPool({ connectionString: env('QWOOP_DATABASE_URL'), applicationName: 'qwoop-api-public', max: intEnv('QWOOP_PUBLIC_DB_POOL_MAX', 3, 1, 20), statementTimeoutMs: 3_000 })
const publicDb = createDb(publicPool)
// the node tokens may be empty (Nodely's free tier has none): read them as they are, never through env()
// algosdk takes the port apart: with port '' it would drop one written in the URL and use 80/443
const node = (url: string) => {
  const u = new URL(url)
  return [`${u.protocol}//${u.hostname}`, u.port] as const
}
// every node request has a deadline (@qwoop/market nodeClient): a stalled connection at the provider
// ends in an error the route answers, instead of a request that never returns
// (algosdk's types want a server next to a client of its own; it is not read then)
const algod = new algosdk.Algodv2(nodeClient('X-Algo-API-Token', process.env.ALGOD_TOKEN ?? '', ...node(env('ALGOD_SERVER'))), env('ALGOD_SERVER'))
const indexer = new algosdk.Indexer(nodeClient('X-Indexer-API-Token', process.env.INDEXER_TOKEN ?? '', ...node(env('INDEXER_SERVER'))))
const algorand = AlgorandClient.fromClients({ algod, indexer })
// retried like the checks below: a rate limit or a timeout from the node during a redeploy is not a reason to stop
const genesisHash = Buffer.from((await withRetry(() => algod.getTransactionParams().do())).genesisHash ?? new Uint8Array()).toString('base64')
const factoryAppIds = parseFactoryAppIds(process.env.QWOOP_FACTORY_APP_IDS, process.env.QWOOP_FACTORY_APP_ID)
const tinymanAppId = BigInt(env('QWOOP_TINYMAN_APP_ID'))
// the wrong network, or a factory this build does not know: stop before serving. The versions found
// (by each factory's code on chain) decide how each one is called
const factoryVersions = await startupChecks(algod, { genesisHash, expectedGenesisHash: process.env.QWOOP_GENESIS_HASH?.trim(), factoryAppIds, tinymanAppId })
// the token locks: off until QwoopLocker is deployed and its id set
const lockerAppId = process.env.QWOOP_LOCKER_APP_ID ? BigInt(process.env.QWOOP_LOCKER_APP_ID) : undefined
if (lockerAppId !== undefined) await appStartupCheck(algod, lockerAppId, lockerSpec.byteCode.approval, `locker ${lockerAppId} (QWOOP_LOCKER_APP_ID)`, 'QwoopLocker')
// the testnet rehearsal lowers the 1% a submission needs, so a Pera test account can reach it; never on mainnet
const proposalMinLocked = process.env.QWOOP_PROPOSAL_MIN_LOCKED ? BigInt(process.env.QWOOP_PROPOSAL_MIN_LOCKED) : undefined
if (proposalMinLocked !== undefined && (genesisHash === MAINNET_GENESIS_HASH || proposalMinLocked <= 0n)) {
  throw new Error('QWOOP_PROPOSAL_MIN_LOCKED is for the testnet rehearsal only, and above 0')
}
if (process.env.QWOOP_PROPOSAL_MIN_POWER) throw new Error('QWOOP_PROPOSAL_MIN_POWER is gone (17 Dec): the team posts, others need 1% of the supply locked (QWOOP_PROPOSAL_MIN_LOCKED on testnet)')
// the team's wallets: their proposals open at once (a malformed address stops the start)
const govTeam = parseGovTeam(process.env.QWOOP_GOV_TEAM)
// more of the team's wallets, left out of the stats page's user counts (a malformed address stops the start)
const statsExclude = parseAddressList(process.env.QWOOP_STATS_EXCLUDE, 'QWOOP_STATS_EXCLUDE')
// $QWOOP (ASA 3802719869 on mainnet): its holders trade the Terminal at a lower fee, and its locks vote
const qwoopAssetId = process.env.QWOOP_ASSET_ID ? BigInt(process.env.QWOOP_ASSET_ID) : genesisHash === MAINNET_GENESIS_HASH ? 3_802_719_869n : undefined
// voting counts locks of the vote token: a clawback could take locked tokens back while they still vote
// and its total supply (1% of it lets a wallet outside the team submit a proposal)
const voteToken = lockerAppId !== undefined && qwoopAssetId !== undefined ? await governanceStartupCheck(algod, qwoopAssetId) : undefined
const governanceOffReason = voteToken?.offReason ?? undefined
// limit orders: off until QwoopOrders is deployed and its id set
const ordersAppId = process.env.QWOOP_ORDERS_APP_ID ? BigInt(process.env.QWOOP_ORDERS_APP_ID) : undefined
if (ordersAppId !== undefined) await appStartupCheck(algod, ordersAppId, ordersSpec.byteCode.approval, `orders app ${ordersAppId} (QWOOP_ORDERS_APP_ID)`, 'QwoopOrders')
const rewardsV2AppId = process.env.QWOOP_REWARDS_V2_APP_ID ? BigInt(process.env.QWOOP_REWARDS_V2_APP_ID) : undefined
if (rewardsV2AppId !== undefined) await appStartupCheck(algod, rewardsV2AppId, rewardsV2Spec.byteCode!.approval, `rewards v2 ${rewardsV2AppId} (QWOOP_REWARDS_V2_APP_ID)`, 'QwoopRewardsV2')

// the public commit Railway built this from, shown in /v1/status (none for a build of another repository)
const releaseCommit = railwayCommit(process.env)

// a typo (TRUE, "1 ", yes) must not read as off without a word: the origin gate is a security setting
const flag = (name: string) => {
  const v = (process.env[name] ?? '').trim().toLowerCase()
  if (v === '' || v === '0' || v === 'false') return false
  if (v === '1' || v === 'true') return true
  throw new Error(`${name}: expected 1 or 0, got ${JSON.stringify(process.env[name])}`)
}
const trustCloudflare = flag('QWOOP_TRUST_CF')
const enforceOrigin = flag('QWOOP_ORIGIN_ENFORCE')
const originSecrets = (process.env.QWOOP_ORIGIN_SECRET ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '')
// trusting CF-Connecting-IP without a secret would let anyone who reaches the origin pick their IP
if (trustCloudflare && (originSecrets.length === 0 || originSecrets.length > 2 || originSecrets.some((x) => x.length < 32))) {
  throw new Error('QWOOP_TRUST_CF=1 needs QWOOP_ORIGIN_SECRET: one secret (two while rotating), each at least 32 characters')
}
if (enforceOrigin && !trustCloudflare) throw new Error('QWOOP_ORIGIN_ENFORCE=1 needs QWOOP_TRUST_CF=1')

// the image links of the Vestige-compatible API point here
const publicApiUrl = process.env.QWOOP_PUBLIC_API_URL ? process.env.QWOOP_PUBLIC_API_URL.trim().replace(/\/$/, '') : genesisHash === MAINNET_GENESIS_HASH ? 'https://api.qwoop.fun' : undefined
if (publicApiUrl !== undefined && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(publicApiUrl)) throw new Error('QWOOP_PUBLIC_API_URL must be an https origin, like https://api.qwoop.fun')
// hosts that serve the Vestige-compatible API at their root, comma-separated (vestige.api.qwoop.fun)
const vestigeHosts = (process.env.QWOOP_VESTIGE_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== '')
for (const h of vestigeHosts) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) throw new Error(`QWOOP_VESTIGE_HOSTS: ${h} is not a host name`)

const sk = process.env.QWOOP_SPONSOR_SK
const sponsor =
  sk !== undefined && sk !== ''
    ? new Sponsor(db, algorand, sponsorAccountFromSecret(sk), { dailyBudgetMicro: BigInt(Math.round(Number(env('QWOOP_SPONSOR_DAILY_ALGO', '10')) * 1e6)) })
    : undefined

// SideShift for /v1/fund: both values only from the environment (Railway), never in the repo
const sideshiftId = process.env.SIDESHIFT_AFFILIATE_ID?.trim() ?? ''
const sideshiftKey = process.env.SIDESHIFT_PRIVATE_KEY?.trim() ?? ''
const sideshift = sideshiftId !== '' && sideshiftKey !== '' ? new SideShift({ affiliateId: sideshiftId, secret: sideshiftKey }) : undefined

// the ASA risk scanner (/v1/risk): off unless a scan rate is set, since every new scan reads Nodely
const riskLockerAddress = lockerAppId === undefined ? null : algosdk.getApplicationAddress(lockerAppId).toString()
const riskRate = Number(process.env.QWOOP_RISK_SCANS_PER_MINUTE ?? '0')
const risk =
  Number.isInteger(riskRate) && riskRate > 0
    ? new RiskService({
        algod: env('ALGOD_SERVER').replace(/\/+$/, ''),
        indexer: env('INDEXER_SERVER').replace(/\/+$/, ''),
        ...(process.env.ALGOD_TOKEN ? { token: process.env.ALGOD_TOKEN } : {}),
        scansPerMinute: riskRate,
        perClientPerMinute: Number(process.env.QWOOP_RISK_PER_CLIENT_PER_MINUTE ?? '6') || 6,
        // the Locker's locks and a launch's unclaimed curve tokens, from Qwoop's database at the scan's round
        custody: scanCustody({
          launchOf: async (assetId) => {
            const l = await db.selectFrom('launches').select(['factory_app_id', 'launch_id']).where('asset_id', '=', assetId).executeTakeFirst()
            return l ? { factory: l.factory_app_id, launchId: l.launch_id } : null
          },
          readAt: (assetId, launch, round) => custodyAt(db, { lockerAppId, lockerAddress: riskLockerAddress }, assetId, launch, round),
          lockerAddress: riskLockerAddress,
          factoryAddress: (factory) => algosdk.getApplicationAddress(factory).toString(),
        }),
      })
    : undefined

// the web's server rendering of /scan forwards each visitor's address with a key (QWOOP_SSR_KEY on Vercel);
// only its SHA-256 (hex) is set here, one or two while it is rotated
const riskSsrKeyHashes = (process.env.QWOOP_RISK_SSR_KEY_SHA256 ?? '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => /^[0-9a-f]{64}$/.test(x))

const app = await buildApp({
  db,
  publicDb,
  algorand,
  logger: true,
  ...(sponsor ? { sponsor } : {}),
  ...(sideshift ? { sideshift } : {}),
  ...(risk ? { risk } : {}),
  config: {
    origins: env('QWOOP_ORIGINS').split(',').map((s) => s.trim()).filter(Boolean),
    domain: env('QWOOP_DOMAIN'),
    genesisHash,
    factoryAppIds,
    factoryVersions,
    buybackAppId: BigInt(env('QWOOP_BUYBACK_APP_ID')),
    ...(process.env.QWOOP_BUYBACK_V2_APP_ID ? { buybackV2AppId: BigInt(process.env.QWOOP_BUYBACK_V2_APP_ID) } : {}),
    tinymanAppId,
    ...(process.env.QWOOP_TERMINAL_FEE_BPS ? { terminalFeeBps: Number(process.env.QWOOP_TERMINAL_FEE_BPS) } : {}),
    ...(process.env.QWOOP_TERMINAL_FEE_TO === 'treasury' ? { terminalFeeTo: 'treasury' as const } : {}),
    ...(qwoopAssetId !== undefined ? { qwoopAssetId } : {}),
    ...(process.env.QWOOP_REWARDS_APP_ID ? { rewardsAppId: BigInt(process.env.QWOOP_REWARDS_APP_ID) } : {}),
    ...(rewardsV2AppId !== undefined ? { rewardsV2AppId } : {}),
    ...(lockerAppId !== undefined ? { lockerAppId } : {}),
    ...(voteToken !== undefined ? { governanceSupply: voteToken.supply } : {}),
    ...(proposalMinLocked !== undefined ? { proposalMinLocked } : {}),
    govTeam,
    statsExclude,
    ...(governanceOffReason !== undefined ? { governanceOffReason } : {}),
    ...(ordersAppId !== undefined ? { ordersAppId } : {}),
    secureCookies: true,
    ...(process.env.QWOOP_COOKIE_DOMAIN ? { cookieDomain: process.env.QWOOP_COOKIE_DOMAIN } : {}),
    ...(process.env.QWOOP_COOKIE_LEGACY_DOMAIN ? { legacyCookieDomain: process.env.QWOOP_COOKIE_LEGACY_DOMAIN } : {}),
    ipSalt: env('QWOOP_IP_SALT'),
    trustedProxyHops: intEnv('QWOOP_PROXY_HOPS', 1, 0, 5),
    ...(trustCloudflare ? { trustCloudflare, originSecrets, enforceOrigin } : {}),
    ...(riskSsrKeyHashes.length ? { riskSsrKeyHashes } : {}),
    ...(releaseCommit !== undefined ? { releaseCommit } : {}),
    ...(process.env.QWOOP_CLIENT_IP_HEADER ? { clientIpHeader: process.env.QWOOP_CLIENT_IP_HEADER.trim().toLowerCase() } : {}),
    pause: parsePause(process.env.QWOOP_PAUSE),
    ...(process.env.QWOOP_SIMULATE_CONCURRENCY ? { simulateConcurrency: intEnv('QWOOP_SIMULATE_CONCURRENCY', 8, 1, 64) } : {}),
    ...(process.env.QWOOP_NFD_API ? { nfdApi: process.env.QWOOP_NFD_API.replace(/\/$/, '') } : {}),
    ...(process.env.QWOOP_IPFS_GATEWAYS ? { ipfsGateways: process.env.QWOOP_IPFS_GATEWAYS.split(',').map((g) => g.trim().replace(/\/$/, '')).filter(Boolean) } : {}),
    ...(publicApiUrl !== undefined ? { publicApiUrl } : {}),
    ...(vestigeHosts.length > 0 ? { vestigeHosts } : {}),
    ...(process.env.QWOOP_PINATA_JWT ? { pinataJwt: process.env.QWOOP_PINATA_JWT } : {}),
    ...(process.env.QWOOP_UPLOADS_PER_DAY ? { uploadsPerDayTotal: intEnv('QWOOP_UPLOADS_PER_DAY', 50, 0, 10_000) } : {}),
    ...(process.env.QWOOP_UPLOADS_TOTAL ? { uploadsTotal: intEnv('QWOOP_UPLOADS_TOTAL', 450, 0, 1_000_000) } : {}),
  },
})
// what a person must look at: 5xx bursts, refused sign-ins, a pool with requests waiting (src/ops.ts)
watchOps(app, alertSinkFromEnv(), [
  { name: 'main', pool },
  { name: 'public', pool: publicPool },
])
if (sponsor) app.log.info(`sponsor on, account ${sponsor.address}`)
if (governanceOffReason !== undefined) app.log.error(`governance off: ${governanceOffReason}`)
if (voteToken !== undefined && governanceOffReason === undefined) app.log.info(`governance on: ${govTeam.length} team wallet(s), others submit for review`)
app.log.info(`factories ${factoryAppIds.map((f) => `${f} (v${factoryVersions.get(f)})`).join(', ')}; new launches: ${currentFactory(factoryAppIds)}`)

// what the current factory says it is (a simulated readonly call, nothing is sent); a log line only
try {
  const current = currentFactory(factoryAppIds)
  const client = algorand.client.getAppClientById({ appSpec: JSON.stringify(factoryKind(factoryVersions.get(current)!).spec), appId: current })
  const sender = sponsor?.address ?? client.appAddress.toString()
  const r = await algorand
    .newGroup()
    .addAppCallMethodCall(await client.params.call({ method: 'version', args: [], sender, staticFee: microAlgo(1_000) }))
    .simulate({ skipSignatures: true, allowUnnamedResources: true })
  app.log.info(`factory ${current} (code matches this build) reports version ${String(r.returns?.[0]?.returnValue)}`)
} catch (e) {
  app.log.warn({ err: (e as Error).message }, 'could not read the factory version')
}

const close = async () => {
  await app.close()
  await pool.end()
  await publicPool.end()
  process.exit(0)
}
process.on('SIGTERM', () => void close())
process.on('SIGINT', () => void close())

await app.listen({ host: env('QWOOP_HOST', '0.0.0.0'), port: Number(env('PORT', '8787')) })

// once an hour, in this process: expired nonces, old sessions and sponsor requests
const trim = () => housekeeping(db).catch((e: unknown) => app.log.error({ err: (e as Error).message }, 'housekeeping failed'))
setInterval(() => void trim(), 3_600_000).unref()
void trim()
