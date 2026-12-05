import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool, parseFactoryAppIds } from '@qwoop/db'
import algosdk from 'algosdk'
import { buildApp } from './app.js'
import { parsePause } from './pause.js'
import { housekeeping } from './housekeeping.js'
import { Sponsor, sponsorAccountFromSecret } from './sponsor.js'

/**
 * The "api" service (Railway). Everything comes from the environment:
 *   QWOOP_DATABASE_URL      the qwoop_api login (never the owner)
 *   ALGOD_SERVER, ALGOD_TOKEN, INDEXER_SERVER, INDEXER_TOKEN   (Nodely)
 *   QWOOP_FACTORY_APP_IDS   every QwoopFactory, comma-separated, oldest first; the last one takes the new
 *                           launches (the single QWOOP_FACTORY_APP_ID still works as a list of one)
 *   QWOOP_BUYBACK_APP_ID, QWOOP_TINYMAN_APP_ID
 *   QWOOP_REWARDS_APP_ID    optional: QwoopRewards (the cashback card and its claim)
 *   QWOOP_ORIGINS           comma-separated web origins (https://qwoop.fun,https://www.qwoop.fun)
 *   QWOOP_PROXY_HOPS        proxies in front of the API (default 1, Railway's edge); 0 when exposed directly
 *   QWOOP_TRUST_CF          optional, 1 behind Cloudflare: the client IP comes from CF-Connecting-IP on
 *                           requests that carry QWOOP_ORIGIN_SECRET in x-qwoop-origin (default off)
 *   QWOOP_ORIGIN_SECRET     the secret a Cloudflare transform rule adds to every request (a Railway
 *                           secret, never in git; at least 32 characters); required with QWOOP_TRUST_CF=1
 *   QWOOP_PAUSE             optional incident switch: all, sponsor, or methods (buy,sell,...); docs/INCIDENT.md
 *   QWOOP_SIMULATE_CONCURRENCY  optional: simulations the transaction builder runs at once (default 8)
 *   QWOOP_DOMAIN            the sign-in domain (qwoop.fun)
 *   QWOOP_COOKIE_DOMAIN     optional (.qwoop.fun)
 *   QWOOP_IP_SALT           random string; IPs are stored only hashed with it
 *   QWOOP_SPONSOR_SK        optional: the fee sponsor's raw 64-byte secret key, base64 (a Railway
 *                           secret, never in git; the account holds a week of fees). Without it,
 *                           users pay their own network fees.
 *   QWOOP_SPONSOR_DAILY_ALGO  optional daily budget in ALGO (default 10)
 *   PORT                    (Railway sets it)
 *   QWOOP_HOST              optional listen address (default 0.0.0.0 for Railway; 127.0.0.1 to keep it on this computer)
 *   QWOOP_IPFS_GATEWAYS     optional, comma-separated gateway origins for token images (a dedicated one first)
 *   QWOOP_PINATA_JWT        optional: Pinata JWT for the creator's image upload (a Railway secret, never in git)
 *   QWOOP_UPLOADS_PER_DAY   optional: image uploads by everyone in a day (default 200; Pinata's free plan holds 500 files)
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

const pool = createPool({ connectionString: env('QWOOP_DATABASE_URL'), applicationName: 'qwoop-api' })
const db = createDb(pool)
// the node tokens may be empty (Nodely's free tier has none): read them as they are, never through env()
// algosdk takes the port apart: with port '' it would drop one written in the URL and use 80/443
const node = (url: string) => {
  const u = new URL(url)
  return [`${u.protocol}//${u.hostname}`, u.port] as const
}
const algod = new algosdk.Algodv2(process.env.ALGOD_TOKEN ?? '', ...node(env('ALGOD_SERVER')))
const indexer = new algosdk.Indexer(process.env.INDEXER_TOKEN ?? '', ...node(env('INDEXER_SERVER')))
const algorand = AlgorandClient.fromClients({ algod, indexer })
const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')

const trustCloudflare = process.env.QWOOP_TRUST_CF === '1' || process.env.QWOOP_TRUST_CF === 'true'
const originSecret = process.env.QWOOP_ORIGIN_SECRET ?? ''
// trusting CF-Connecting-IP without a secret would let anyone who reaches the origin pick their IP
if (trustCloudflare && originSecret.length < 32) throw new Error('QWOOP_TRUST_CF=1 needs QWOOP_ORIGIN_SECRET (at least 32 characters)')

const sk = process.env.QWOOP_SPONSOR_SK
const sponsor =
  sk !== undefined && sk !== ''
    ? new Sponsor(db, algorand, sponsorAccountFromSecret(sk), { dailyBudgetMicro: BigInt(Math.round(Number(env('QWOOP_SPONSOR_DAILY_ALGO', '10')) * 1e6)) })
    : undefined

const app = await buildApp({
  db,
  algorand,
  logger: true,
  ...(sponsor ? { sponsor } : {}),
  config: {
    origins: env('QWOOP_ORIGINS').split(',').map((s) => s.trim()).filter(Boolean),
    domain: env('QWOOP_DOMAIN'),
    genesisHash,
    factoryAppIds: parseFactoryAppIds(process.env.QWOOP_FACTORY_APP_IDS, process.env.QWOOP_FACTORY_APP_ID),
    buybackAppId: BigInt(env('QWOOP_BUYBACK_APP_ID')),
    tinymanAppId: BigInt(env('QWOOP_TINYMAN_APP_ID')),
    ...(process.env.QWOOP_TERMINAL_FEE_BPS ? { terminalFeeBps: Number(process.env.QWOOP_TERMINAL_FEE_BPS) } : {}),
    ...(process.env.QWOOP_REWARDS_APP_ID ? { rewardsAppId: BigInt(process.env.QWOOP_REWARDS_APP_ID) } : {}),
    secureCookies: true,
    ...(process.env.QWOOP_COOKIE_DOMAIN ? { cookieDomain: process.env.QWOOP_COOKIE_DOMAIN } : {}),
    ipSalt: env('QWOOP_IP_SALT'),
    trustedProxyHops: intEnv('QWOOP_PROXY_HOPS', 1, 0, 5),
    ...(trustCloudflare ? { trustCloudflare, originSecret } : {}),
    pause: parsePause(process.env.QWOOP_PAUSE),
    ...(process.env.QWOOP_SIMULATE_CONCURRENCY ? { simulateConcurrency: intEnv('QWOOP_SIMULATE_CONCURRENCY', 8, 1, 64) } : {}),
    ...(process.env.QWOOP_NFD_API ? { nfdApi: process.env.QWOOP_NFD_API.replace(/\/$/, '') } : {}),
    ...(process.env.QWOOP_IPFS_GATEWAYS ? { ipfsGateways: process.env.QWOOP_IPFS_GATEWAYS.split(',').map((g) => g.trim().replace(/\/$/, '')).filter(Boolean) } : {}),
    ...(process.env.QWOOP_PINATA_JWT ? { pinataJwt: process.env.QWOOP_PINATA_JWT } : {}),
    ...(process.env.QWOOP_UPLOADS_PER_DAY ? { uploadsPerDayTotal: intEnv('QWOOP_UPLOADS_PER_DAY', 50, 0, 10_000) } : {}),
    ...(process.env.QWOOP_UPLOADS_TOTAL ? { uploadsTotal: intEnv('QWOOP_UPLOADS_TOTAL', 450, 0, 1_000_000) } : {}),
  },
})
if (sponsor) app.log.info(`sponsor on, account ${sponsor.address}`)

const close = async () => {
  await app.close()
  await pool.end()
  process.exit(0)
}
process.on('SIGTERM', () => void close())
process.on('SIGINT', () => void close())

await app.listen({ host: env('QWOOP_HOST', '0.0.0.0'), port: Number(env('PORT', '8787')) })

// once an hour, in this process: expired nonces, old sessions and sponsor requests
const trim = () => housekeeping(db).catch((e: unknown) => app.log.error({ err: (e as Error).message }, 'housekeeping failed'))
setInterval(() => void trim(), 3_600_000).unref()
void trim()
