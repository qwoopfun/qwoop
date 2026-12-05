/**
 * The Terminal on real data, for design and review work on this machine: reads the last stretch of
 * mainnet's Tinyman v2 swaps into a local Postgres (read-only on the chain: no account, no key, no
 * transaction), keeps reading every few seconds, and serves the API's market routes for the site.
 *
 *   npx tsx apps/api/scripts/market-preview.ts            # API on :8790, about 2 hours of history
 *   QWOOP_PREVIEW_ROUNDS=6000 npx tsx apps/api/scripts/market-preview.ts
 *
 * then the site:  NEXT_PUBLIC_QWOOP_API=http://127.0.0.1:8790 NEXT_PUBLIC_QWOOP_NETWORK=mainnet npx next dev -p 3002
 *
 * Nodely's free mainnet endpoints, no token. The database must be local (it is dropped and rebuilt).
 */
import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool, loadMigrations, migrateUp } from '@qwoop/db'
import { LogoFinder } from '../../indexer/src/logos.js'
import { PoolWatch } from '../../indexer/src/poolwatch.js'
import { MarketIndexer } from '../../indexer/src/market.js'
import { buildApp } from '../src/app.js'

const ADMIN_URL = process.env.QWOOP_PREVIEW_ADMIN_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/postgres'
const DB_NAME = 'qwoop_market_preview'
const DB_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`)
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('the preview database must be local: it is dropped and rebuilt')
const ROUNDS = BigInt(process.env.QWOOP_PREVIEW_ROUNDS ?? '2500')
const PORT = Number(process.env.PORT ?? '8790')
const TINYMAN = 1002541853n

const admin = createPool({ connectionString: ADMIN_URL, max: 1, applicationName: 'qwoop-market-preview-admin' })
await admin.query(`drop database if exists ${DB_NAME} with (force)`)
await admin.query(`create database ${DB_NAME}`)
await admin.end()

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-market-preview' })
const c = await pool.connect()
try {
  await migrateUp(c, await loadMigrations())
} finally {
  c.release()
}
const db = createDb(pool)

const algorand = AlgorandClient.fromConfig({
  algodConfig: { server: 'https://mainnet-api.4160.nodely.dev', token: '' },
  indexerConfig: { server: 'https://mainnet-idx.4160.nodely.dev', token: '' },
})
const algod = algorand.client.algod
const tip = BigInt((await algod.status().do()).lastRound)
const mi = new MarketIndexer({ db, algod, indexer: algorand.client.indexer, tinyman: TINYMAN, startRound: tip - ROUNDS, maxIndexerRoundsToSync: 500, tipLagRounds: 2 })

console.log(`reading mainnet rounds ${tip - ROUNDS}..${tip}`)
while ((await mi.watermark()) < tip - 2n) {
  const r = await mi.syncOnce()
  console.log(`  ${r.from} -> ${r.to}: ${r.trades} trades`)
}
let n = 0
while ((n = await mi.enrich(100)) > 0) console.log(`  read ${n} assets`)
const logos = new LogoFinder({ db, algod, indexer: algorand.client.indexer })
const watch = new PoolWatch({ db, algod, tinyman: TINYMAN, perPass: 8 })
console.log(`  ${await logos.refreshList()} logos from Tinyman's list`)

const genesisHash = Buffer.from((await algod.getTransactionParams().do()).genesisHash ?? new Uint8Array()).toString('base64')
const app = await buildApp({
  db,
  algorand,
  config: { origins: ['http://localhost:3002', 'http://127.0.0.1:3002'], domain: 'localhost', genesisHash, factoryAppIds: [1n], buybackAppId: 1n, tinymanAppId: TINYMAN, secureCookies: false, ipSalt: 'preview' },
})
await app.listen({ host: '127.0.0.1', port: PORT })
console.log(`market API on http://127.0.0.1:${PORT}/v1/market/tokens`)

// keep up with the chain, quietly
setInterval(() => {
  void mi
    .syncOnce()
    .then(() => mi.enrich(50))
    .then(() => logos.resolve(15))
    .then(() => watch.pass())
    .then((alerts) => alerts.forEach((a) => console.log(`  POOL ALERT ${a.pool} asset ${a.assetId}: -${a.dropBps / 100}%`)))
    .catch((e: unknown) => console.error('sync failed:', (e as Error).message))
}, 8_000)
process.on('SIGINT', () => void app.close().then(() => pool.end()).then(() => process.exit(0)))
