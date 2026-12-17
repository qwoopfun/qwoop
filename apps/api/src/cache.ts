import type { FastifyInstance, FastifyRequest } from 'fastify'

/**
 * Results kept for `ttl` ms and shared by everyone who asks meanwhile (the same promise while one is
 * being built). A failed build is not kept; at most `max` entries, the oldest go first.
 */
export function makeMemo(max = 500) {
  const memos = new Map<string, { at: number; value: Promise<unknown> }>()
  return function memo<T>(key: string, ttl: number, build: () => Promise<T>): Promise<T> {
    const hit = memos.get(key)
    if (hit && Date.now() - hit.at < ttl) return hit.value as Promise<T>
    const value = build()
    memos.delete(key)
    memos.set(key, { at: Date.now(), value })
    value.catch(() => {
      if (memos.get(key)?.value === value) memos.delete(key)
    })
    while (memos.size > max) memos.delete(memos.keys().next().value!)
    return value
  }
}

/**
 * One answer per URL and data version (the live hub's version: anything the indexer writes starts a
 * new one), reused for at most `ttlMs`: a 200 JSON answer to a GET that `cacheable` accepts is kept as
 * sent, cache-control included, and served again with x-qwoop-cache: hit. A `ttlMs` of 0 turns it
 * off (tests that change the data between reads). Past `max` answers the whole cache is dropped.
 */
export function registerReadCache(app: FastifyInstance, o: { ttlMs: number; max: number; cacheable: (req: FastifyRequest) => boolean }): void {
  const reads = new Map<string, { at: number; body: string; cc: string | undefined }>()
  const keyOf = (req: FastifyRequest): string | null => (o.ttlMs > 0 && req.method === 'GET' && o.cacheable(req) ? `${app.hub?.version ?? 0}|${req.url}` : null)
  app.addHook('onRequest', async (req, reply) => {
    const k = keyOf(req)
    if (k === null) return
    const c = reads.get(k)
    if (c === undefined || Date.now() - c.at > o.ttlMs) return
    if (c.cc !== undefined) reply.header('cache-control', c.cc)
    reply.header('x-qwoop-cache', 'hit').type('application/json; charset=utf-8').send(c.body)
    return reply
  })
  app.addHook('onSend', async (req, reply, payload) => {
    const k = keyOf(req)
    if (k === null || reply.statusCode !== 200 || typeof payload !== 'string' || reply.getHeader('x-qwoop-cache') === 'hit') return payload
    if (reads.size >= o.max) reads.clear()
    const cc = reply.getHeader('cache-control')
    reads.set(k, { at: Date.now(), body: payload, cc: typeof cc === 'string' ? cc : undefined })
    return payload
  })
}
