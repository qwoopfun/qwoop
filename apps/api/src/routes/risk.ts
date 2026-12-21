import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { isIP } from 'node:net'
import { ipGroup, matchesSecretHash } from '../ip.js'
import { riskJson, type RiskService } from '../risk.js'

/**
 * GET /v1/risk/:assetId   the risk report of any Algorand ASA (packages/asa-risk): on-chain facts,
 *                         each with its evidence, never a score.
 *
 * Public and read-only, the same answer for everyone and never the session cookie. A new report reads
 * algod and the indexer, so new scans are rationed per client and for the whole process (src/risk.ts);
 * past that an older report (15 min to 24 h, by the asset) is served with stale: true, or 503 with
 * Retry-After. Unset
 * (deps.risk): every path answers 404 { enabled: false }.
 */

const OK_CACHE = 'public, max-age=30, s-maxage=30, stale-while-revalidate=60'

/**
 * Who a request counts as: its own address, or, from the web's server rendering (a key in
 * x-qwoop-ssr-key whose SHA-256 is one of `ssrKeyHashes`, compared in constant time), the visitor's
 * address it forwards in x-qwoop-client-ip. Without a valid key that header is ignored.
 */
export function riskClient(req: FastifyRequest, ssrKeyHashes: readonly string[] | undefined): string {
  const key = req.headers['x-qwoop-ssr-key']
  const ip = req.headers['x-qwoop-client-ip']
  if (typeof key === 'string' && key.length >= 32 && typeof ip === 'string' && ssrKeyHashes) {
    let ok = false
    for (const h of ssrKeyHashes) if (matchesSecretHash(key, h)) ok = true
    const visitor = ip.trim()
    if (ok && isIP(visitor) !== 0) return ipGroup(visitor)
  }
  return ipGroup(req.clientIp)
}

export function riskRoutes(risk: RiskService | undefined, ssrKeyHashes?: readonly string[]): FastifyPluginAsync {
  return async (app) => {
    // 60 a minute per visitor, kept reports included (they cost nothing; new scans have their own quota)
    app.get('/risk/:assetId', { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => riskClient(req, ssrKeyHashes) } } }, async (req, reply) => {
      if (!risk) return reply.code(404).header('cache-control', 'no-store').send({ enabled: false })
      const { assetId } = req.params as { assetId: string }
      const a = await risk.get(assetId, riskClient(req, ssrKeyHashes))
      reply.header('x-qwoop-cache', a.kind === 'report' || a.kind === 'not_found' ? a.cache : 'none')
      switch (a.kind) {
        case 'bad_id':
          return reply.code(400).header('cache-control', 'no-store').send({ error: 'bad_asset_id', message: 'An asset id is a whole number in canonical form, like 31566704.' })
        case 'not_found':
          return reply.code(404).header('cache-control', 'no-store').send({ error: 'asset_not_found', message: 'No asset with this id on Algorand mainnet.' })
        case 'busy':
          return reply.code(503).header('cache-control', 'no-store').header('retry-after', String(a.retryAfterS)).send({ error: 'busy', message: 'Too many new scans right now. Try again in a moment.' })
        case 'failed':
          return reply.code(503).header('cache-control', 'no-store').header('retry-after', '10').send({ error: 'chain_unavailable', message: 'The Algorand node did not answer. Try again in a moment.' })
        case 'report':
          reply.header('cache-control', a.cache === 'stale' ? 'no-store' : OK_CACHE)
          return reply.type('application/json; charset=utf-8').send(riskJson({ ...a.report, stale: a.cache === 'stale', servedAgeSeconds: Math.floor(a.ageMs / 1000) }))
      }
    })
  }
}
