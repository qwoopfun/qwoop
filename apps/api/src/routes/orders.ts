import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { z } from 'zod'
import { CAP_MARGIN_SECONDS, EXEC_DEPOSIT, FEE_BPS, MAX_ORDER_SECONDS, MIN_ORDER_AHEAD_SECONDS, MIN_ORDER_ALGO, ORDER_BOX_MBR, PROTOCOL_OPT_IN_COST, PROTOCOL_PLACE_COST, ordersReader } from '../orders.js'
import { assetIdField } from '../schemas.js'
import { address, cache } from './public.js'

/**
 * Limit orders (QwoopOrders), public and read-only. The open orders are read from the contract's own
 * boxes (src/orders.ts OrdersReader: one algod call every few seconds, each box once), so a list is
 * what the chain holds, never a copy that could lag behind a fill. A closed order (filled, cancelled,
 * expired) has no box any more and leaves the lists. The groups that place and cancel are built by the
 * transaction builder (routes/tx.ts, methods placeOrder / cancelOrder). Without QWOOP_ORDERS_APP_ID
 * every route here answers { enabled: false }.
 *
 *   GET /v1/orders/config                  the app id, its limits and the exact payment an order takes
 *   GET /v1/orders/accounts/:address       a wallet's open orders, newest first (?asset= one token's)
 *   GET /v1/orders/assets/:assetId         how many orders are open on a token, by side (no owners, no limits)
 */

/** Open orders one wallet list returns at most. */
const LIST_MAX = 200

export const ordersRoutes: FastifyPluginAsync = async (app) => {
  const { db, algorand, config } = app.deps
  const reader = config.ordersAppId !== undefined ? ordersReader(algorand, config.ordersAppId) : null

  const disabled = (reply: FastifyReply) => {
    cache(reply, 60)
    return { enabled: false }
  }

  /** Name, ticker and decimals of the tokens a list shows: a Qwoop launch's from the launches table, any other from the Terminal's copy. */
  async function labels(assets: bigint[]): Promise<Map<bigint, { name: string | null; ticker: string | null; decimals: number | null; qwoop: boolean }>> {
    const out = new Map<bigint, { name: string | null; ticker: string | null; decimals: number | null; qwoop: boolean }>()
    if (assets.length === 0) return out
    const [market, launches] = await Promise.all([
      db.selectFrom('market_assets').select(['asset_id', 'name', 'unit_name', 'decimals']).where('asset_id', 'in', assets).execute(),
      db.selectFrom('launches').select(['asset_id', 'name', 'unit_name']).where('asset_id', 'in', assets).execute(),
    ])
    for (const m of market) out.set(m.asset_id, { name: m.name, ticker: m.unit_name, decimals: m.decimals, qwoop: false })
    for (const l of launches) out.set(l.asset_id, { name: l.name, ticker: l.unit_name, decimals: 6, qwoop: true })
    return out
  }

  app.get('/orders/config', async (_req, reply) => {
    if (reader === null) return disabled(reply)
    cache(reply, 60)
    return {
      enabled: true,
      appId: reader.appId,
      address: reader.address,
      // the exact payment on top of a buy's ALGO (all of a sell's): the order's box, refunded at the end, and the execution deposit
      placeCost: (await reader.knownPlaceCost()) ?? PROTOCOL_PLACE_COST,
      boxMbr: ORDER_BOX_MBR,
      execDeposit: EXEC_DEPOSIT,
      // paid once per token, by the first order on it: the contract's holding of the token (qwoop-orders/2)
      optInCost: PROTOCOL_OPT_IN_COST,
      feeBps: FEE_BPS,
      minOrderAlgo: MIN_ORDER_ALGO,
      maxOrderSeconds: MAX_ORDER_SECONDS - CAP_MARGIN_SECONDS,
      minOrderSeconds: MIN_ORDER_AHEAD_SECONDS,
    }
  })

  app.get('/orders/accounts/:address', async (req, reply) => {
    if (reader === null) return disabled(reply)
    const { address: owner } = z.object({ address }).parse(req.params)
    const { asset } = z.object({ asset: assetIdField.optional() }).parse(req.query)
    const mine = (await reader.open()).filter((o) => o.owner === owner && (asset === undefined || o.asset === asset)).reverse().slice(0, LIST_MAX)
    const names = await labels([...new Set(mine.map((o) => o.asset))])
    cache(reply, 3)
    return {
      enabled: true,
      ordersAppId: reader.appId,
      address: owner,
      orders: mine.map((o) => {
        const l = names.get(o.asset)
        return {
          orderId: o.id,
          side: o.side,
          assetId: o.asset,
          amountIn: o.amountIn,
          minOut: o.minOut,
          expiresAt: Number(o.expiresAt),
          createdAt: Number(o.createdAt),
          name: l?.name ?? null,
          ticker: l?.ticker ?? null,
          decimals: l?.decimals ?? null,
          qwoop: l?.qwoop ?? false,
        }
      }),
    }
  })

  app.get('/orders/assets/:assetId', async (req, reply) => {
    if (reader === null) return disabled(reply)
    const { assetId } = z.object({ assetId: assetIdField }).parse(req.params)
    const open = (await reader.open()).filter((o) => o.asset === assetId)
    cache(reply, 5)
    return { enabled: true, ordersAppId: reader.appId, assetId, buys: open.filter((o) => o.side === 'buy').length, sells: open.filter((o) => o.side === 'sell').length }
  })
}
