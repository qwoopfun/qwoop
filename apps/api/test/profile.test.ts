import rateLimit from '@fastify/rate-limit'
import algosdk from 'algosdk'
import Fastify from 'fastify'
import { ZodError } from 'zod'
import { describe, expect, it, vi } from 'vitest'

/** The profile summary route without Postgres: the query is faked, the validation, cache and limit are real. */

const asked: string[] = []
vi.mock('../src/profile.js', () => ({
  accountSummary: async (_db: unknown, address: string) => {
    asked.push(address)
    return { address, trades: 3, volume: 12_000_000n, launches: 1, graduated: 0, calls: 2, followers: 0, following: 1, firstSeen: 1_765_000_000, pnl: { '24h': null, '1w': { profit: -5n, trades: 1 }, '1m': null, all: null }, basis: 'b' }
  },
}))

const { profileRoutes } = await import('../src/routes/profile.js')
const { toJson } = await import('../src/json.js')

async function app() {
  const a = Fastify()
  a.decorate('deps', { db: {} } as never)
  a.setReplySerializer((p) => toJson(p))
  a.setErrorHandler((err, _req, reply) => (err instanceof ZodError ? reply.code(400).send({ error: 'invalid_request' }) : reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: 'error' })))
  await a.register(rateLimit, { max: 300, timeWindow: '1 minute' })
  await a.register(profileRoutes, { prefix: '/v1' })
  return a
}

describe('GET /v1/accounts/:address/summary', () => {
  it('answers for a valid address, amounts as strings, cached at the CDN', async () => {
    const a = await app()
    try {
      const who = algosdk.generateAccount().addr.toString()
      const r = await a.inject({ method: 'GET', url: `/v1/accounts/${who}/summary` })
      expect(r.statusCode).toBe(200)
      expect(String(r.headers['cache-control'])).toContain('s-maxage=30')
      const body = r.json() as Record<string, unknown>
      expect(body).toMatchObject({ address: who, trades: 3, volume: '12000000', pnl: { '24h': null, '1w': { profit: '-5', trades: 1 } } })
      expect(asked).toContain(who)
    } finally {
      await a.close()
    }
  })

  it('refuses what is not an Algorand address, a bad checksum included, before any query', async () => {
    const a = await app()
    try {
      const before = asked.length
      const good = algosdk.generateAccount().addr.toString()
      // a character in the middle: the last one carries 2 padding bits, so A -> B there can decode to the same key
      const badSum = good.slice(0, 10) + (good[10] === 'A' ? 'B' : 'A') + good.slice(11)
      for (const bad of ['abc', good.toLowerCase(), badSum, `${good}A`]) {
        expect((await a.inject({ method: 'GET', url: `/v1/accounts/${bad}/summary` })).statusCode).toBe(400)
      }
      expect(asked.length).toBe(before)
    } finally {
      await a.close()
    }
  })

  it('answers 30 requests a minute per client, below the global 300', async () => {
    const a = await app()
    try {
      const url = `/v1/accounts/${algosdk.generateAccount().addr}/summary`
      const codes: number[] = []
      for (let i = 0; i < 31; i++) codes.push((await a.inject({ method: 'GET', url, remoteAddress: '198.51.100.9' })).statusCode)
      expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true)
      expect(codes[30]).toBe(429)
      expect((await a.inject({ method: 'GET', url, remoteAddress: '198.51.100.10' })).statusCode).toBe(200)
    } finally {
      await a.close()
    }
  })
})
