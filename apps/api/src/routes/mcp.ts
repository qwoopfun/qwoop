import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { describeMcp, handleMcp, type ReadRoute } from '../mcp.js'

/** Requests a minute per client on /mcp; every tool call also counts once on the route it reads. */
export const MCP_RATE_PER_MINUTE = 60

// what the route a tool reads needs to see the same client: the Cloudflare secret and client IP,
// Railway's proxy headers and the host (never the cookie: no tool acts as a signed-in user)
const FORWARD = ['x-qwoop-origin', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-for', 'host'] as const

function reader(app: FastifyInstance, req: FastifyRequest): ReadRoute {
  const headers: Record<string, string> = { accept: 'application/json' }
  for (const h of FORWARD) {
    const v = req.headers[h]
    if (typeof v === 'string') headers[h] = v
  }
  return async (path) => {
    const r = await app.inject({ method: 'GET', url: path, headers, remoteAddress: req.ip })
    let body: unknown = null
    try {
      body = r.body === '' ? null : JSON.parse(r.body)
    } catch {
      body = null
    }
    return { status: r.statusCode, body }
  }
}

/**
 * POST /mcp: the MCP server (src/mcp.ts), Streamable HTTP without sessions or a stream. GET and
 * DELETE answer 405, as the transport allows for a server that opens no stream. Any site may call it
 * (CORS *, never with cookies: app.ts), so browser tools like the MCP Inspector work; the app's
 * origin check leaves /mcp out, since nothing here reads the session.
 *
 * One log line per request: the method, the tool, the client it named at initialize, the error and
 * the time, never the arguments or the address (what agents use, to decide what to build next).
 */
export function mcpRoutes(o: { risk: boolean }) {
  return async (app: FastifyInstance) => {
    app.post('/mcp', { config: { rateLimit: { max: MCP_RATE_PER_MINUTE, timeWindow: '1 minute' } }, bodyLimit: 16 * 1024 }, async (req, reply) => {
      const started = performance.now()
      const out = await handleMcp(req.body, reader(app, req), { risk: o.risk, onError: (e) => req.log.error({ err: e }, 'mcp tool failed') })
      const ua = req.headers['user-agent']
      req.log.info({ mcp: { ...describeMcp(req.body, out), ms: Math.round(performance.now() - started), ua: typeof ua === 'string' ? ua.slice(0, 120) : null } }, 'mcp')
      reply.header('cache-control', 'no-store')
      if (out === undefined) return reply.code(202).send()
      return reply.type('application/json').send(out)
    })
    const notAStream = async (_req: FastifyRequest, reply: FastifyReply) => reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed' })
    app.get('/mcp', notAStream)
    app.delete('/mcp', notAStream)
  }
}
