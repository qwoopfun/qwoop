import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { z } from 'zod'
import { makeMemo } from '../cache.js'
import { address } from '../schemas.js'
import { ALGORAND_USDC_ASSET_ID, FUND_DEPOSITS, type FundSettle, type SideShift, SideShiftError, type SideShiftShift, depositKey, findDeposit, refundAddressFits } from '../sideshift.js'

/**
 * "Fund from any chain" (/fund on the site), through SideShift (src/sideshift.ts):
 *
 * GET  /v1/fund/options          whether funding is on and allowed for this visitor, and what can be sent
 * GET  /v1/fund/pair?from=&to=   rate, minimum and maximum for one deposit coin → ALGO or USDC
 * POST /v1/fund/shifts           a deposit address that pays the given Algorand account
 * GET  /v1/fund/shifts/:id       the shift's status, for the page to follow
 *
 * Nothing is stored here: the shift lives at SideShift and the page keeps its id. The visitor's IP goes
 * to SideShift (x-user-ip), never to our database or logs. Off (503 fund_off) without SIDESHIFT_* set.
 */

const pairQuery = z.object({ from: z.string().max(40), to: z.enum(['algo', 'usdc']), amount: z.string().regex(/^\d{1,12}(\.\d{1,18})?$/).optional() })
const shiftBody = z.object({ from: z.string().max(40), to: z.enum(['algo', 'usdc']), settleAddress: address, refundAddress: z.string().trim().min(26).max(64) })
const shiftId = z.object({ id: z.string().regex(/^[A-Za-z0-9]{6,40}$/) })

/** What the page shows of a shift: never more than the user's own order needs. */
function view(s: SideShiftShift) {
  return {
    id: s.id,
    status: s.status,
    depositCoin: s.depositCoin,
    depositNetwork: s.depositNetwork,
    depositAddress: s.depositAddress,
    depositMemo: s.depositMemo ?? null,
    depositMin: s.depositMin ?? null,
    depositMax: s.depositMax ?? null,
    depositAmount: s.depositAmount ?? null,
    settleCoin: s.settleCoin,
    settleAddress: s.settleAddress,
    settleAmount: s.settleAmount ?? null,
    settleHash: s.settleHash ?? null,
    refundAddress: s.refundAddress ?? null,
    expiresAt: s.expiresAt,
    averageShiftSeconds: s.averageShiftSeconds ?? null,
  }
}

function upstream(reply: FastifyReply, e: unknown) {
  if (e instanceof SideShiftError) {
    if (e.code === 'ACCESS_DENIED' || e.status === 403) return reply.code(403).send({ error: 'fund_not_available', message: 'SideShift does not serve your region.' })
    if (e.status === 429) return reply.code(429).send({ error: 'fund_busy', message: 'Too many requests to SideShift. Try again in a minute.' })
    if (e.status >= 400 && e.status < 500) return reply.code(400).send({ error: 'fund_refused', code: e.code, message: e.message })
  }
  return reply.code(502).send({ error: 'fund_upstream', message: 'SideShift did not answer. Try again in a moment.' })
}

export const fundRoutes =
  (sideshift: SideShift | undefined): FastifyPluginAsync =>
  async (app) => {
    const { algorand } = app.deps
    const memo = makeMemo(500)
    const off = (reply: FastifyReply) => reply.code(503).send({ error: 'fund_off', message: 'Funding from other chains is not switched on.' })

    app.get('/fund/options', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
      reply.header('cache-control', 'private, no-store')
      if (sideshift === undefined) return { enabled: false, permitted: false, deposits: [] }
      let permitted = false
      try {
        permitted = await sideshift.permitted(req.clientIp)
      } catch (e) {
        if (!(e instanceof SideShiftError && e.status === 403)) return upstream(reply, e)
      }
      return { enabled: true, permitted, provider: 'SideShift', commission: '0', deposits: FUND_DEPOSITS.map((d) => ({ key: depositKey(d), coin: d.coin, network: d.network, label: d.label })), settles: ['algo', 'usdc'], usdcAssetId: ALGORAND_USDC_ASSET_ID }
    })

    app.get('/fund/pair', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
      if (sideshift === undefined) return off(reply)
      const q = pairQuery.parse(req.query)
      const d = findDeposit(q.from)
      if (d === undefined) return reply.code(400).send({ error: 'unknown_deposit' })
      reply.header('cache-control', 'private, max-age=15')
      try {
        // the rate is the same for everyone: shared for 15 s per pair and amount
        return await memo(`pair:${q.from}:${q.to}:${q.amount ?? ''}`, 15_000, () => sideshift.pair(d, q.to as FundSettle, req.clientIp, q.amount))
      } catch (e) {
        return upstream(reply, e)
      }
    })

    app.post('/fund/shifts', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
      if (sideshift === undefined) return off(reply)
      const b = shiftBody.parse(req.body)
      const d = findDeposit(b.from)
      if (d === undefined) return reply.code(400).send({ error: 'unknown_deposit' })
      if (!refundAddressFits(d, b.refundAddress)) return reply.code(400).send({ error: 'bad_refund_address', message: `Not a ${d.network} address.` })
      if (b.to === 'usdc') {
        // USDC sent to an account without the opt-in would bounce at SideShift: say so before the deposit
        const optedIn = await algorand.client.algod
          .accountAssetInformation(b.settleAddress, ALGORAND_USDC_ASSET_ID)
          .do()
          .then(
            () => true,
            () => false,
          )
        if (!optedIn) return reply.code(400).send({ error: 'usdc_not_opted_in', message: 'This account has not opted in to USDC (ASA 31566704). Receive ALGO instead, or opt in first.' })
      }
      reply.header('cache-control', 'private, no-store')
      try {
        return view(await sideshift.createShift(d, b.to as FundSettle, b.settleAddress, b.refundAddress, req.clientIp))
      } catch (e) {
        return upstream(reply, e)
      }
    })

    app.get('/fund/shifts/:id', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      if (sideshift === undefined) return off(reply)
      const { id } = shiftId.parse(req.params)
      reply.header('cache-control', 'private, no-store')
      try {
        return view(await sideshift.shift(id, req.clientIp))
      } catch (e) {
        if (e instanceof SideShiftError && e.status === 404) return reply.code(404).send({ error: 'shift_not_found' })
        return upstream(reply, e)
      }
    })
  }
