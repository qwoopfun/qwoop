import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import type { NameService } from '../names.js'
import { address } from './public.js'

/** Addresses one call may ask about (a feed page, a leaderboard, a holders list). */
const MAX = 60

/**
 * GET /v1/names?address=A&address=B…  →  { names: { A: "patrick.algo" } }
 * Verified NFD names only; an address without one is left out. Cached here and at the CDN.
 */
export function namesRoutes(names: NameService): FastifyPluginAsync {
  return async (app) => {
    app.get('/names', async (req, reply) => {
      const raw = (req.query as { address?: string | string[] }).address
      const list = z.array(address).min(1).max(MAX).parse(raw === undefined ? [] : Array.isArray(raw) ? raw : [raw])
      const found = await names.lookup(list)
      reply.header('cache-control', 'public, max-age=300, s-maxage=600')
      return { names: Object.fromEntries([...found].map(([a, n]) => [a, n.name])) }
    })
  }
}
