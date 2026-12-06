import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import type { NameService } from '../names.js'
import { readProfiles } from './profiles.js'
import { address } from './public.js'

/** Addresses one call may ask about (a feed page, a leaderboard, a holders list). */
const MAX = 60

/**
 * GET /v1/names?address=A&address=B…  →  { names: { A: "patrick.algo" } }
 * Verified NFD names only; an address without one is left out. Cached here and at the CDN.
 * `profiles` carries the names and pictures wallets set themselves (PUT /v1/me/profile), shown over
 * the NFD; the CDN keeps the answer a minute so an edit shows soon.
 */
export function namesRoutes(names: NameService): FastifyPluginAsync {
  return async (app) => {
    app.get('/names', async (req, reply) => {
      const raw = (req.query as { address?: string | string[] }).address
      const list = z.array(address).min(1).max(MAX).parse(raw === undefined ? [] : Array.isArray(raw) ? raw : [raw])
      const [found, own] = await Promise.all([names.lookup(list), readProfiles(app.deps.db, list)])
      reply.header('cache-control', 'public, max-age=60, s-maxage=60')
      const profiles = Object.fromEntries([...own].filter(([, p]) => p.name || p.avatarCid).map(([a, p]) => [a, { name: p.name, avatarCid: p.avatarCid }]))
      return { names: Object.fromEntries([...found].map(([a, n]) => [a, n.name])), profiles }
    })
  }
}
