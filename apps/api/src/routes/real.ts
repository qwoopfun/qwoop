import { REAL_ASSETS } from '@qwoop/market'
import type { FastifyPluginAsync } from 'fastify'
import { sql } from 'kysely'
import { USE_COLUMNS, type UseRow, used } from './control.js'
import { PRIMARY_POOL } from './market.js'
import { cache } from './public.js'

/**
 * GET /v1/real-assets: real-world assets on Algorand (packages/market/src/real.ts: who issues each, what
 * it stands for, what the issuer says about redeeming, with its sources and the day they were read), and
 * from the chain: the supply in circulation (the total minus what its reserve address holds), who controls
 * it, whether that ever changed, how often a wallet was frozen or tokens taken back, and its ALGO pool here.
 * `chain` is null until the indexer has read the asset.
 */
interface Row {
  asset_id: string
  name: string
  unit_name: string
  decimals: number
  circulating: string | null
  manager: boolean
  freeze: boolean
  clawback: boolean
  default_frozen: boolean
  history: boolean
  last_change: Date | null
  price: string | null
  reserve_algo: string | null
}

export const realRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app.deps
  app.get('/real-assets', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (_req, reply) => {
    const ids = REAL_ASSETS.map((a) => a.id)
    const [chain, uses] = await Promise.all([
      sql<Row>`
        select a.asset_id::text, a.name, a.unit_name, a.decimals,
          -- unknown until the reserve's balance is read: the whole total would be a wrong number
          case when a.reserve is not null and a.reserve_balance is null then null
            else trim_scale(greatest(a.total - coalesce(case when a.reserve is not null then a.reserve_balance end, 0), 0) / power(10::numeric, a.decimals))::text end as circulating,
          a.manager is not null as manager, a."freeze" is not null as "freeze", a.clawback is not null as clawback, a.default_frozen,
          a.history_at is not null as history,
          (select max(c.block_time) from qwoop.market_asset_changes c where c.asset_id = a.asset_id) as last_change,
          trim_scale(p.price * power(10::numeric, a.decimals - 6))::text as price, p.reserve_algo::text
        from qwoop.market_assets a
        left join qwoop.market_pools p on p.asset_id = a.asset_id and ${PRIMARY_POOL}
        where a.asset_id = any(${ids}::bigint[]) and not a.deleted`.execute(db),
      sql<UseRow & { asset_id: string }>`select u.asset_id::text, ${USE_COLUMNS} from qwoop.market_asset_use u where u.asset_id = any(${ids}::bigint[])`.execute(db),
    ])
    const byId = new Map(chain.rows.map((r) => [r.asset_id, r]))
    const useOf = new Map(uses.rows.map((r) => [r.asset_id, r]))
    cache(reply, 60)
    return {
      assets: REAL_ASSETS.map((a) => {
        const id = a.id.toString()
        const c = byId.get(id)
        return {
          assetId: id, kind: a.kind, issuer: a.issuer, stands: a.stands, status: a.status, note: a.note, idSource: a.idSource, factsUrl: a.factsUrl, checkedOn: a.checkedOn,
          chain:
            c === undefined
              ? null
              : {
                  name: c.name, unitName: c.unit_name, decimals: c.decimals, circulating: c.circulating,
                  now: { manager: c.manager, freeze: c.freeze, clawback: c.clawback, defaultFrozen: c.default_frozen },
                  historyRead: c.history,
                  lastChange: c.last_change?.toISOString() ?? null,
                  // whole ALGO per whole token, and the ALGO side of the pool in microALGO; null: no ALGO pool here
                  pool: c.price === null ? null : { price: c.price, reserveAlgo: c.reserve_algo },
                  used: c.freeze || c.clawback || useOf.has(id) ? used(useOf.get(id)) : null,
                },
        }
      }),
    }
  })
}
