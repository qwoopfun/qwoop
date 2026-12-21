import { parseCursor, type OutboxCursor } from '@qwoop/db'
import type { FastifyPluginAsync } from 'fastify'
import { ipGroup } from '../ip.js'
import { parseStreamQuery, type StreamHub } from '../stream.js'

/**
 * GET /v1/stream   the public event stream for bots (Server-Sent Events, src/stream.ts): no key, no
 *                  cookie, any site. `?topics=launch,trade,creator,lock&assets=..&minAlgo=..`; a
 *                  reconnect sends Last-Event-ID (or `?lastEventId=`, for clients that cannot set it).
 * Opening a stream is limited apart from the API's own limit (12 a minute per address), so a bot that
 * crashes and reconnects in a loop cannot make every open a replay.
 */
export function streamRoutes(hub: StreamHub): FastifyPluginAsync {
  return async (app) => {
    // no HEAD twin: it would hold a place for 14 minutes and never show an event
    app.get('/stream', { exposeHeadRoute: false, config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (req, reply) => {
      const query = (req.query ?? {}) as Record<string, unknown>
      const q = parseStreamQuery(query)
      if (!q.ok) return reply.code(400).header('cache-control', 'no-store').send({ error: 'bad_request', message: q.message })
      const raw = req.headers['last-event-id'] ?? query.lastEventId
      let last: OutboxCursor | null = null
      if (raw !== undefined && raw !== '') {
        last = typeof raw === 'string' ? parseCursor(raw) : null
        if (last === null) return reply.code(400).header('cache-control', 'no-store').send({ error: 'bad_request', message: 'Last-Event-ID: not an id this stream gave out (<xid>-<id>)' })
      }
      const ip = ipGroup(req.clientIp)
      const no = hub.refuse(ip)
      if (no) return reply.code(no.status).header('retry-after', no.status === 503 ? '30' : '10').header('cache-control', 'no-store').send({ error: no.status === 503 ? 'busy' : 'too_many_streams', message: no.message })
      // the response is the hub's from here: Fastify sends nothing more on it
      reply.hijack()
      try {
        await hub.open(reply.raw, ip, q.filter, last)
      } catch (e) {
        req.log.warn({ err: e }, 'stream open failed')
        reply.raw.destroy()
      }
    })
  }
}
