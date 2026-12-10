import { poolProgram } from '@qwoop/market'
import algosdk from 'algosdk'
import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { cache } from './public.js'

/** What the buyback app says about itself (its global state), read again at most every 30 s. */
interface BuybackFacts {
  asset: bigint | null
  burnVault: string | null
  lastPoke: bigint
  budget: bigint
  inVault: bigint | null
}
/**
 * The second buyback's liquidity, from its state and the pool's: the LP tokens it holds and the
 * share of the pool's reserves they stand for now. It keeps them for good; a harvest takes out only
 * what the trading fees added.
 */
interface LiquidityFacts {
  lpAsset: bigint
  pool: string
  lpHeld: bigint
  algo: bigint
  tokens: bigint
  budget: bigint
  lastPoke: bigint
}
const FACTS_TTL_MS = 30_000
/** A poke may run once every this many rounds (QwoopBuyback POKE_INTERVAL). */
const POKE_INTERVAL = 300n

const query = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.bigint().positive().optional(),
})

/**
 * GET /v1/burns   the $QWOOP buybacks' burns: each poke that bought on the pool and sent the tokens to
 *                 the BurnVault (newest first, ?before=<round> for older ones), the totals, burns per
 *                 hour for the chart, what the BurnVault holds on chain, and the second buyback's
 *                 liquidity locked in the pool (its share now, what it added, what its harvests paid).
 */
export const burnsRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand } = app.deps
  const algod = algorand.client.algod
  const buybackAppId = app.deps.config.buybackAppId
  let facts: { at: number; value: BuybackFacts } | null = null
  const buybackV2AppId = app.deps.config.buybackV2AppId
  let liquidityFacts: { at: number; value: LiquidityFacts | null } | null = null

  /** Null before the second buyback holds its token. */
  async function readLiquidity(appId: bigint): Promise<LiquidityFacts | null> {
    if (liquidityFacts && Date.now() - liquidityFacts.at < FACTS_TTL_MS) return liquidityFacts.value
    const info = await algod.getApplicationByID(appId).do()
    const state = new Map<string, bigint>()
    for (const kv of info.params?.globalState ?? []) if (kv.value.type === 2) state.set(Buffer.from(kv.key).toString('latin1'), BigInt(kv.value.uint))
    const asset = state.get('a') ?? 0n
    const lpAsset = state.get('la') ?? 0n
    const tinyman = state.get('t') ?? 0n
    let value: LiquidityFacts | null = null
    if (asset > 0n && lpAsset > 0n && tinyman > 0n) {
      const pool = algorand.account.logicsig(poolProgram(tinyman, asset)).addr.toString()
      const [ls, holding] = await Promise.all([
        algod.accountApplicationInformation(pool, tinyman).do(),
        algod.accountAssetInformation(algosdk.getApplicationAddress(appId), lpAsset).do(),
      ])
      let r1 = 0n
      let r2 = 0n
      let issued = 0n
      for (const kv of ls.appLocalState?.keyValue ?? []) {
        const k = Buffer.from(kv.key).toString()
        if (k === 'asset_1_reserves') r1 = BigInt(kv.value.uint)
        if (k === 'asset_2_reserves') r2 = BigInt(kv.value.uint)
        if (k === 'issued_pool_tokens') issued = BigInt(kv.value.uint)
      }
      const lpHeld = BigInt(holding.assetHolding?.amount ?? 0)
      value = {
        lpAsset, pool, lpHeld,
        algo: issued > 0n ? (lpHeld * r2) / issued : 0n,
        tokens: issued > 0n ? (lpHeld * r1) / issued : 0n,
        budget: state.get('b') ?? 0n,
        lastPoke: state.get('lp') ?? 0n,
      }
    }
    liquidityFacts = { at: Date.now(), value }
    return value
  }

  async function readFacts(): Promise<BuybackFacts> {
    if (facts && Date.now() - facts.at < FACTS_TTL_MS) return facts.value
    const info = await algod.getApplicationByID(buybackAppId).do()
    const state = new Map<string, bigint>()
    for (const kv of info.params?.globalState ?? []) state.set(Buffer.from(kv.key).toString('latin1'), BigInt(kv.value.uint))
    const asset = state.get('a') ?? null
    const vaultApp = state.get('v') ?? null
    const burnVault = vaultApp ? algosdk.getApplicationAddress(vaultApp).toString() : null
    let inVault: bigint | null = null
    if (asset && burnVault) {
      try {
        inVault = BigInt((await algod.accountAssetInformation(burnVault, asset).do()).assetHolding?.amount ?? 0)
      } catch {
        inVault = null
      }
    }
    const value = { asset: asset && asset > 0n ? asset : null, burnVault, lastPoke: state.get('lp') ?? 0n, budget: state.get('b') ?? 0n, inVault }
    facts = { at: Date.now(), value }
    return value
  }

  app.get('/burns', async (req, reply) => {
    const q = query.parse(req.query)
    const [rows, totals, hourly, f, harvests, lq] = await Promise.all([
      db
        .selectFrom('pokes')
        .select(['txid', 'round', 'block_time', 'spent', 'burned', 'treasury_cut', 'on_curve', 'caller', 'buyback_app_id', 'burn_spend', 'lp_spend'])
        .where('burned', '>', 0n)
        .$if(q.before !== undefined, (b) => b.where('round', '<', q.before!))
        .orderBy('round', 'desc')
        .orderBy('event_index', 'desc')
        .limit(q.limit)
        .execute(),
      db
        .selectFrom('pokes')
        .select([sql<number>`(count(*) filter (where burned > 0))::int`.as('n'), sql<bigint>`coalesce(sum(spent), 0)::bigint`.as('spent'), sql<bigint>`coalesce(sum(burned), 0)::bigint`.as('burned'), sql<bigint>`coalesce(sum(treasury_cut), 0)::bigint`.as('treasury'), sql<bigint>`coalesce(sum(lp_spend), 0)::bigint`.as('lp_spend'), sql<bigint>`coalesce(sum(lp_added), 0)::bigint`.as('lp_added')])
        .executeTakeFirstOrThrow(),
      sql<{ hour: Date; burned: string; spent: string }>`
        select date_trunc('hour', block_time) as hour, sum(burned)::text as burned, sum(spent)::text as spent
        from qwoop.pokes where block_time > now() - interval '30 days'
        group by 1 order by 1`.execute(db),
      readFacts().catch(() => null),
      buybackV2AppId === undefined
        ? null
        : db
            .selectFrom('buyback_harvests')
            .select([sql<number>`count(*)::int`.as('n'), sql<bigint>`coalesce(sum(algo), 0)::bigint`.as('algo'), sql<bigint>`coalesce(sum(burned), 0)::bigint`.as('burned'), sql<Date | null>`max(block_time)`.as('last')])
            .where('buyback_app_id', '=', buybackV2AppId)
            .executeTakeFirstOrThrow(),
      buybackV2AppId === undefined ? null : readLiquidity(buybackV2AppId).catch(() => null),
    ])
    cache(reply, 10)
    return {
      asset: f?.asset ?? null,
      burnVault: f?.burnVault ?? null,
      inVault: f?.inVault ?? null,
      buybackAppId,
      // ALGO waiting for the next buy, and the first round it may run
      budget: f?.budget ?? null,
      nextPokeRound: f && f.lastPoke > 0n ? f.lastPoke + POKE_INTERVAL : null,
      // spent counts both buybacks; of it, lpSpend went into the pool as liquidity instead of a burn
      totals: { burns: totals.n, spent: totals.spent, burned: totals.burned, treasuryCut: totals.treasury, lpSpend: totals.lp_spend },
      // the second buyback's liquidity in the $QWOOP pool, kept for good (null: no second buyback)
      liquidity:
        buybackV2AppId === undefined || harvests === null
          ? null
          : {
              buybackAppId: buybackV2AppId,
              pool: lq?.pool ?? null,
              lpAsset: lq?.lpAsset ?? null,
              lpHeld: lq?.lpHeld ?? null,
              // the share of the pool's reserves its LP tokens stand for now
              algo: lq?.algo ?? null,
              tokens: lq?.tokens ?? null,
              budget: lq?.budget ?? null,
              nextPokeRound: lq && lq.lastPoke > 0n ? lq.lastPoke + POKE_INTERVAL : null,
              added: { algo: totals.lp_spend, lp: totals.lp_added },
              harvested: { count: harvests.n, algo: harvests.algo, burned: harvests.burned, last: harvests.last },
            },
      hourly: hourly.rows.map((h) => ({ hour: h.hour.toISOString(), burned: h.burned, spent: h.spent })),
      burns: rows.map((r) => ({
        txid: r.txid, round: r.round, at: r.block_time, spent: r.spent, burned: r.burned, treasuryCut: r.treasury_cut, onCurve: r.on_curve, caller: r.caller,
        // the second buyback's: of spent, what bought the burn and what went into the pool
        buybackAppId: r.buyback_app_id, burnSpend: r.burn_spend, lpSpend: r.lp_spend,
      })),
      next: rows.length === q.limit ? rows[rows.length - 1]!.round : null,
    }
  })
}
