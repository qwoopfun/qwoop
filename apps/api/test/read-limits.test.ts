import rateLimit from '@fastify/rate-limit'
import algosdk from 'algosdk'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

/** The cheap limits on the heavy public reads, without Postgres: the leaderboard query is faked. */

const calls: { kind: string; period: string; limit: number }[] = []
vi.mock('../src/social.js', () => ({
  PERIODS: ['24h', '1w', '1m', 'all'],
  leaderboard: async (_db: unknown, kind: string, period: string, limit: number) => {
    calls.push({ kind, period, limit })
    return Array.from({ length: limit }, (_, i) => ({ rank: i + 1, address: `A${i}`, profit: BigInt(1_000 - i) }))
  },
}))

const { leaderboardRoutes } = await import('../src/routes/leaderboard.js')
const { rewardsRoutes } = await import('../src/routes/rewards.js')
const { toJson } = await import('../src/json.js')

async function appWith(register: (app: ReturnType<typeof Fastify>) => Promise<void>) {
  const app = Fastify()
  app.decorate('deps', { db: {} } as never)
  app.setReplySerializer((p) => toJson(p))
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' })
  await register(app)
  return app
}

describe('the leaderboard memo', () => {
  it('computes the top 100 once per kind and period and cuts it to each limit', async () => {
    const app = await appWith(async (a) => void (await a.register(leaderboardRoutes, { prefix: '/v1' })))
    try {
      const five = (await app.inject({ method: 'GET', url: '/v1/leaderboard?kind=traders&period=1w&limit=5' })).json() as { rows: { address: string }[] }
      const fifty = (await app.inject({ method: 'GET', url: '/v1/leaderboard?kind=traders&period=1w&limit=50' })).json() as { rows: { address: string }[] }
      for (let l = 1; l <= 20; l++) await app.inject({ method: 'GET', url: `/v1/leaderboard?kind=traders&period=1w&limit=${l}` })
      expect(five.rows).toHaveLength(5)
      expect(fifty.rows).toHaveLength(50)
      expect(fifty.rows.slice(0, 5)).toEqual(five.rows)
      // one computation for every limit
      expect(calls).toEqual([{ kind: 'traders', period: '1w', limit: 100 }])
    } finally {
      await app.close()
    }
  })
})

describe('the rewards view', () => {
  it('answers 30 requests a minute per client, below the global 300', async () => {
    const app = await appWith(async (a) => void (await a.register(rewardsRoutes(undefined), { prefix: '/v1' })))
    try {
      const url = `/v1/rewards/${algosdk.generateAccount().addr}`
      const codes: number[] = []
      for (let i = 0; i < 31; i++) codes.push((await app.inject({ method: 'GET', url, remoteAddress: '198.51.100.7' })).statusCode)
      expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true)
      expect(codes[30]).toBe(429)
      // another client is counted apart
      expect((await app.inject({ method: 'GET', url, remoteAddress: '198.51.100.8' })).statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })
})
