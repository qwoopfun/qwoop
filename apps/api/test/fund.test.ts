import { createPublicKey, verify as edVerify } from 'node:crypto'
import rateLimit from '@fastify/rate-limit'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { fundRoutes } from '../src/routes/fund.js'
import { SideShift, findDeposit, refundAddressFits } from '../src/sideshift.js'
import { toJson } from '../src/json.js'

/** /v1/fund and the SideShift client, with SideShift faked: no network, no real key. */

const SEED = '11'.repeat(32)
const ALGO_ADDR = 'AEBR4GJBCZNDIRH4EHLXGC3J6IYXBH74REONLBCWBSNHIV62RS7RHNH7RE'
const EVM_ADDR = '0x' + 'ab'.repeat(20)

interface Seen {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function fakeFetch(answer: (s: Seen) => { status: number; json: unknown }) {
  const seen: Seen[] = []
  const f = (async (url: string, init: RequestInit) => {
    const s: Seen = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: (init.body as string) ?? '' }
    seen.push(s)
    const a = answer(s)
    return new Response(JSON.stringify(a.json), { status: a.status })
  }) as unknown as typeof fetch
  return { f, seen }
}

const SHIFT = {
  id: 'abc123def',
  createdAt: '2026-12-18T10:00:00Z',
  depositCoin: 'USDC',
  depositNetwork: 'base',
  settleCoin: 'ALGO',
  settleNetwork: 'algorand',
  depositAddress: EVM_ADDR,
  settleAddress: ALGO_ADDR,
  depositMin: '3',
  depositMax: '12000',
  refundAddress: EVM_ADDR,
  type: 'variable',
  expiresAt: '2026-12-25T10:00:00Z',
  status: 'waiting',
  affiliateId: 'secret-ish',
}

async function appWith(sideshift: SideShift | undefined, optedIn = true) {
  const app = Fastify()
  const algod = { accountAssetInformation: () => ({ do: () => (optedIn ? Promise.resolve({}) : Promise.reject(new Error('not opted in'))) }) }
  app.decorate('deps', { db: {}, algorand: { client: { algod } } } as never)
  app.decorateRequest('clientIp', '')
  app.addHook('onRequest', async (req) => {
    req.clientIp = '203.0.113.7'
  })
  app.setReplySerializer((p) => toJson(p))
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' })
  await app.register(fundRoutes(sideshift), { prefix: '/v1' })
  return app
}

describe('the SideShift client', () => {
  it('signs with an Ed25519 seed: timestamp + METHOD + path + body, with the user IP and commission 0', async () => {
    const { f, seen } = fakeFetch(() => ({ status: 201, json: SHIFT }))
    const ss = new SideShift({ affiliateId: 'AFF', secret: SEED, fetch: f, now: () => 1_700_000_000_000 })
    await ss.createShift(findDeposit('usdc-base')!, 'algo', ALGO_ADDR, EVM_ADDR, '203.0.113.7')
    const s = seen[0]!
    expect(s.url).toBe('https://sideshift.ai/api/v2/shifts/variable')
    expect(s.headers['x-user-ip']).toBe('203.0.113.7')
    expect(s.headers['x-sideshift-secret']).toBeUndefined()
    expect(s.headers['x-sideshift-timestamp']).toBe('1700000000000')
    const body = JSON.parse(s.body)
    expect(body).toMatchObject({ depositCoin: 'USDC', depositNetwork: 'base', settleCoin: 'ALGO', settleNetwork: 'algorand', settleAddress: ALGO_ADDR, refundAddress: EVM_ADDR, affiliateId: 'AFF', commissionRate: '0' })
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(s.headers['x-sideshift-key']!, 'hex')])
    const pub = createPublicKey({ key: spki, format: 'der', type: 'spki' })
    const msg = Buffer.from('1700000000000' + 'POST' + '/api/v2/shifts/variable' + s.body)
    expect(edVerify(null, msg, pub, Buffer.from(s.headers['x-sideshift-signature']!, 'hex'))).toBe(true)
  })

  it('sends the legacy account secret as x-sideshift-secret, and asks pairs at commission 0', async () => {
    const { f, seen } = fakeFetch(() => ({ status: 200, json: { min: '3', max: '100', rate: '9.3' } }))
    const ss = new SideShift({ affiliateId: 'AFF', secret: 'abcdef0123456789abcdef0123456789', fetch: f })
    await ss.pair(findDeposit('eth-base')!, 'usdc', '203.0.113.7')
    expect(seen[0]!.headers['x-sideshift-secret']).toBe('abcdef0123456789abcdef0123456789')
    expect(seen[0]!.headers['x-sideshift-signature']).toBeUndefined()
    expect(seen[0]!.url).toBe('https://sideshift.ai/api/v2/pair/eth-base/usdc-algorand?affiliateId=AFF&commissionRate=0')
  })

  it('checks refund addresses against the deposit network', () => {
    expect(refundAddressFits(findDeposit('usdc-base')!, EVM_ADDR)).toBe(true)
    expect(refundAddressFits(findDeposit('usdc-base')!, 'not-an-address-at-all-000000')).toBe(false)
    expect(refundAddressFits(findDeposit('sol-solana')!, EVM_ADDR)).toBe(false)
    expect(refundAddressFits(findDeposit('usdt-tron')!, 'T' + 'A'.repeat(33))).toBe(true)
  })
})

describe('/v1/fund', () => {
  it('is off without SideShift configured', async () => {
    const app = await appWith(undefined)
    try {
      expect((await app.inject({ method: 'GET', url: '/v1/fund/options' })).json()).toMatchObject({ enabled: false })
      expect((await app.inject({ method: 'GET', url: '/v1/fund/pair?from=usdc-base&to=algo' })).statusCode).toBe(503)
    } finally {
      await app.close()
    }
  })

  it('creates a shift and shows only what the order needs (no affiliate id)', async () => {
    const { f } = fakeFetch(() => ({ status: 201, json: SHIFT }))
    const app = await appWith(new SideShift({ affiliateId: 'AFF', secret: SEED, fetch: f }))
    try {
      const r = await app.inject({ method: 'POST', url: '/v1/fund/shifts', payload: { from: 'usdc-base', to: 'algo', settleAddress: ALGO_ADDR, refundAddress: EVM_ADDR } })
      expect(r.statusCode).toBe(200)
      const v = r.json()
      expect(v).toMatchObject({ id: 'abc123def', depositAddress: EVM_ADDR, status: 'waiting', settleAddress: ALGO_ADDR })
      expect(v.affiliateId).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('refuses a refund address of another chain and USDC to an account without the opt-in', async () => {
    const { f, seen } = fakeFetch(() => ({ status: 201, json: SHIFT }))
    const app = await appWith(new SideShift({ affiliateId: 'AFF', secret: SEED, fetch: f }), false)
    try {
      const bad = await app.inject({ method: 'POST', url: '/v1/fund/shifts', payload: { from: 'sol-solana', to: 'algo', settleAddress: ALGO_ADDR, refundAddress: EVM_ADDR } })
      expect(bad.json()).toMatchObject({ error: 'bad_refund_address' })
      const usdc = await app.inject({ method: 'POST', url: '/v1/fund/shifts', payload: { from: 'usdc-base', to: 'usdc', settleAddress: ALGO_ADDR, refundAddress: EVM_ADDR } })
      expect(usdc.json()).toMatchObject({ error: 'usdc_not_opted_in' })
      expect(seen).toHaveLength(0)
    } finally {
      await app.close()
    }
  })

  it('says so when SideShift refuses the region', async () => {
    const { f } = fakeFetch(() => ({ status: 403, json: { error: { code: 'ACCESS_DENIED', message: 'Access denied' } } }))
    const app = await appWith(new SideShift({ affiliateId: 'AFF', secret: SEED, fetch: f }))
    try {
      expect((await app.inject({ method: 'GET', url: '/v1/fund/options' })).json()).toMatchObject({ enabled: true, permitted: false })
      const r = await app.inject({ method: 'POST', url: '/v1/fund/shifts', payload: { from: 'usdc-base', to: 'algo', settleAddress: ALGO_ADDR, refundAddress: EVM_ADDR } })
      expect(r.statusCode).toBe(403)
      expect(r.json()).toMatchObject({ error: 'fund_not_available' })
    } finally {
      await app.close()
    }
  })
})
