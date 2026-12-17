import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { makeMemo } from '../cache.js'
import { assetIdField } from '../schemas.js'
import { readSupplies, wholeUnits } from '../supply.js'

/**
 * GET /v1/supply/:assetId              a token's supply, split as listing sites ask for it (src/supply.ts
 *                                      says how each number is computed): base units and whole tokens
 * GET /v1/supply/:assetId?q=circulating  one number as text/plain, in whole tokens, the form CoinGecko and
 *     (or q=total, burned, locked)      CoinMarketCap read from a supply URL
 *
 * Public and read-only: from our database only (no node request), never the session cookie, the same
 * answer for everyone (one build per asset every 30 s in this process), cached at the CDN for a minute.
 */

const TEXT_FIELDS = ['circulating', 'total', 'burned', 'locked'] as const
const SUPPLY_TTL_MS = 30_000
const CACHE = 'public, max-age=60, s-maxage=60, stale-while-revalidate=300'

export const supplyRoutes: FastifyPluginAsync = async (app) => {
  const { db, config } = app.deps
  const memo = makeMemo(2_000)
  const ttl = config.readCacheMs ?? SUPPLY_TTL_MS

  app.get('/supply/:assetId', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { assetId } = z.object({ assetId: assetIdField }).parse(req.params)
    const { q } = z.object({ q: z.enum(TEXT_FIELDS).optional() }).parse(req.query)
    const s = await memo(`supply:${assetId}`, ttl, async () => (await readSupplies(db, [assetId], config.lockerAppId)).get(assetId.toString()) ?? null)
    if (s === null) {
      reply.header('cache-control', 'public, max-age=60, s-maxage=60')
      return reply.code(404).send({ error: 'token_not_found', message: 'Not a Qwoop launch, and no token the Terminal has read.' })
    }
    reply.header('cache-control', CACHE)
    const whole = (v: bigint | null) => (v === null ? null : wholeUnits(v, s.decimals))
    if (q !== undefined) {
      const v = q === 'circulating' ? s.circulating : q === 'total' ? s.total : q === 'burned' ? s.burned : s.locked
      // a number we cannot give is not guessed: the listing site keeps its last good value
      if (v === null) return reply.code(503).type('text/plain; charset=utf-8').header('cache-control', 'public, max-age=60, s-maxage=60').send(q === 'burned' ? 'not tracked for this token' : 'not read yet')
      return reply.type('text/plain; charset=utf-8').send(whole(v))
    }
    return {
      assetId: s.assetId,
      decimals: s.decimals,
      // base units (strings: they can pass 2^53)
      total: s.total,
      burned: s.burned,
      locked: s.locked,
      reserve: s.reserve,
      unsold: s.unsold,
      circulating: s.circulating,
      // the same numbers in whole tokens
      whole: { total: whole(s.total), burned: whole(s.burned), locked: whole(s.locked), reserve: whole(s.reserve), unsold: whole(s.unsold), circulating: whole(s.circulating) },
      lockedTrusted: s.lockedTrusted,
      qwoop: s.qwoop,
      method: {
        total: "the ASA's total supply",
        burned: s.qwoop !== null ? 'tokens held by the BurnVault (an app with no way out)' : 'not tracked for tokens launched outside Qwoop (null)',
        locked: 'active QwoopLocker locks (not withdrawn, unlock date ahead), capped at the total; 0 for a token with a clawback; plus, before graduation, the creator buy locked in the curve',
        reserve: "what the ASA's reserve address holds (null while unread)",
        unsold: 'before graduation: tokens the bonding curve has not sold yet',
        circulating: 'total - burned - locked - reserve - unsold, never below 0',
      },
    }
  })
}
