/**
 * One run: the Terminal's candles for the days before its live start (see src/backfill.ts).
 *
 *   npx tsx apps/indexer/scripts/market-backfill.ts --days 7 [--dry-run]
 *
 * Reads QWOOP_DATABASE_URL (the indexer's role), INDEXER_SERVER (+ INDEXER_TOKEN, empty on Nodely's
 * free tier) and QWOOP_TINYMAN_APP_ID from the environment; prints none of them. It reads the swaps
 * of `--days` before the oldest live trade, in chunks of rounds, builds the candles in memory and
 * writes them once, in one transaction (nothing is written with --dry-run). Cost: about one indexer
 * request per page of Tinyman calls, a few thousand for a week, against Nodely's free daily quota.
 */
import { getSubscribedTransactions } from '@algorandfoundation/algokit-subscriber'
import { createDb, createPool } from '@qwoop/db'
import algosdk from 'algosdk'
import { BACKFILL_STATE, CandleBuilder, keptAt, listedAssets, liveStartRound, writeBackfill } from '../src/backfill.js'
import { isTinymanSwap } from '../src/events.js'
import { decodeMarketTrades, roundsAgo } from '../src/market.js'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : fallback
}
const env = (name: string) => {
  const v = process.env[name]
  if (v === undefined || v === '') throw new Error(`${name} is not set`)
  return v
}

const days = Number(opt('--days', '7'))
if (!Number.isFinite(days) || days <= 0 || days > 365) throw new Error('--days must be between 0 and 365')
const chunk = Number(opt('--chunk', '2000'))
const dryRun = flag('--dry-run')
const tinyman = BigInt(env('QWOOP_TINYMAN_APP_ID'))
const node = (url: string) => {
  const u = new URL(url)
  return [`${u.protocol}//${u.hostname}`, u.port] as const
}
const indexer = new algosdk.Indexer(process.env.INDEXER_TOKEN ?? '', ...node(env('INDEXER_SERVER')))
const algod = new algosdk.Algodv2(process.env.ALGOD_TOKEN ?? '', ...node(process.env.ALGOD_SERVER || 'https://mainnet-api.4160.nodely.dev'))
const pool = createPool({ connectionString: env('QWOOP_DATABASE_URL'), applicationName: 'qwoop-market-backfill' })
const db = createDb(pool)

try {
  const done = await db.selectFrom('indexer_state').select('last_round').where('name', '=', BACKFILL_STATE).executeTakeFirst()
  if (done !== undefined) throw new Error(`a backfill already ran (up to round ${done.last_round})`)
  const liveStart = await liveStartRound(db)
  if (liveStart === null) throw new Error('no live trade yet: nothing to go back from')
  const to = liveStart - 1n
  const from = roundsAgo(liveStart, days)
  const assets = await listedAssets(db)
  console.info(`rounds ${from}..${to} (${days} days before the live start ${liveStart}), ${assets.size} listed tokens, chunks of ${chunk} rounds${dryRun ? ', dry run' : ''}`)
  const builder = new CandleBuilder(assets, keptAt(new Date()))
  let watermark = from - 1n
  let seen = 0
  const startedAt = Date.now()
  while (watermark < to) {
    const r = await getSubscribedTransactions(
      {
        filters: [{ name: 'market', filter: { appId: tinyman, customFilter: (t) => isTinymanSwap(t.applicationTransaction?.applicationArgs) } }],
        watermark,
        currentRound: to,
        syncBehaviour: 'catchup-with-indexer',
        maxRoundsToSync: 0,
        maxIndexerRoundsToSync: chunk,
      },
      algod,
      indexer,
    )
    const trades = decodeMarketTrades(r.subscribedTransactions, tinyman)
    seen += trades.length
    builder.add(trades)
    if (r.newWatermark <= watermark) throw new Error(`the watermark did not move (${watermark})`)
    watermark = r.newWatermark
    const pct = Number(((watermark - from) * 1000n) / (to - from + 1n)) / 10
    console.info(`${pct.toFixed(1)}%  round ${watermark}  swaps ${seen}  kept ${builder.trades}  candles ${builder.size}  ${Math.round((Date.now() - startedAt) / 1000)} s`)
    // gentle with the free indexer
    await new Promise((res) => setTimeout(res, 200))
  }
  const candles = builder.candles()
  const bySpan = new Map<string, number>()
  for (const c of candles) bySpan.set(c.span, (bySpan.get(c.span) ?? 0) + 1)
  console.info(`built ${candles.length} candles (${[...bySpan].map(([s, n]) => `${s} ${n}`).join(', ')}) from ${builder.trades} swaps of listed tokens`)
  if (dryRun) console.info('dry run: nothing written')
  else {
    const w = await writeBackfill(db, candles, builder.firsts(), { from, to, liveStart })
    console.info(`written: ${w.candles} candles, ${w.pools} pools' first trade moved back`)
  }
} finally {
  await pool.end()
}
