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
const FACTS_TTL_MS = 30_000
/** A poke may run once every this many rounds (QwoopBuyback POKE_INTERVAL). */
const POKE_INTERVAL = 300n

const query = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.bigint().positive().optional(),
})

/**
 * GET /v1/burns   the $QWOOP buyback's burns: each poke that bought on the pool and sent the tokens to
 *                 the BurnVault (newest first, ?before=<round> for older ones), the totals, burns per
 *                 hour for the chart, and what the BurnVault holds on chain.
 */
export const burnsRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand } = app.deps
  const algod = algorand.client.algod
  const buybackAppId = app.deps.config.buybackAppId
  let facts: { at: number; value: BuybackFacts } | null = null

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
    const [rows, totals, hourly, f] = await Promise.all([
      db
        .selectFrom('pokes')
        .select(['txid', 'round', 'block_time', 'spent', 'burned', 'treasury_cut', 'on_curve', 'caller'])
        .where('burned', '>', 0n)
        .$if(q.before !== undefined, (b) => b.where('round', '<', q.before!))
        .orderBy('round', 'desc')
        .orderBy('event_index', 'desc')
        .limit(q.limit)
        .execute(),
      db
        .selectFrom('pokes')
        .select([sql<number>`(count(*) filter (where burned > 0))::int`.as('n'), sql<bigint>`coalesce(sum(spent), 0)::bigint`.as('spent'), sql<bigint>`coalesce(sum(burned), 0)::bigint`.as('burned'), sql<bigint>`coalesce(sum(treasury_cut), 0)::bigint`.as('treasury')])
        .executeTakeFirstOrThrow(),
      sql<{ hour: Date; burned: string; spent: string }>`
        select date_trunc('hour', block_time) as hour, sum(burned)::text as burned, sum(spent)::text as spent
        from qwoop.pokes where block_time > now() - interval '30 days'
        group by 1 order by 1`.execute(db),
      readFacts().catch(() => null),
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
      totals: { burns: totals.n, spent: totals.spent, burned: totals.burned, treasuryCut: totals.treasury },
      hourly: hourly.rows.map((h) => ({ hour: h.hour.toISOString(), burned: h.burned, spent: h.spent })),
      burns: rows.map((r) => ({ txid: r.txid, round: r.round, at: r.block_time, spent: r.spent, burned: r.burned, treasuryCut: r.treasury_cut, onCurve: r.on_curve, caller: r.caller })),
      next: rows.length === q.limit ? rows[rows.length - 1]!.round : null,
    }
  })
}
