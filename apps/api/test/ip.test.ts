import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool } from '@qwoop/db'
import { afterAll, describe, expect, it } from 'vitest'
import { buildApp, requestLogFields } from '../src/app.js'
import { ORIGIN_SECRET_HEADER, clientIp, ipGroup } from '../src/ip.js'
import { concurrencyLimit } from '../src/routes/tx.js'
import { hashIp } from '../src/session.js'

const SECRET = 'a-long-origin-secret-for-the-tests-0123456789'
const req = (ip: string, headers: Record<string, string> = {}) => ({ ip, headers })

describe('the client IP', () => {
  it('ignores CF-Connecting-IP unless Cloudflare trust is on and the origin secret matches', () => {
    const cf = { 'cf-connecting-ip': '203.0.113.7' }
    expect(clientIp(req('10.0.0.1', cf), {})).toBe('10.0.0.1')
    expect(clientIp(req('10.0.0.1', cf), { trustCloudflare: true })).toBe('10.0.0.1') // no secret configured
    expect(clientIp(req('10.0.0.1', cf), { trustCloudflare: true, originSecret: SECRET })).toBe('10.0.0.1') // no secret sent
    expect(clientIp(req('10.0.0.1', { ...cf, [ORIGIN_SECRET_HEADER]: `${SECRET}x` }), { trustCloudflare: true, originSecret: SECRET })).toBe('10.0.0.1')
    expect(clientIp(req('10.0.0.1', { ...cf, [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: false, originSecret: SECRET })).toBe('10.0.0.1')
    expect(clientIp(req('10.0.0.1', { ...cf, [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: true, originSecret: SECRET })).toBe('203.0.113.7')
    // a header that is not an IP falls back
    expect(clientIp(req('10.0.0.1', { 'cf-connecting-ip': 'evil', [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: true, originSecret: SECRET })).toBe('10.0.0.1')
  })

  it("reads the edge's client IP header only when configured, and falls back to req.ip on a bad value", () => {
    const h = { 'x-real-ip': '203.0.113.50', 'x-forwarded-for': '198.51.100.1, 198.51.100.2, 10.0.0.9' }
    // (a) configured: x-real-ip wins over an X-Forwarded-For of several entries (req.ip is what the hops gave)
    expect(clientIp(req('198.51.100.2', h), { clientIpHeader: 'x-real-ip' })).toBe('203.0.113.50')
    expect(clientIp(req('198.51.100.2', { 'x-real-ip': ' 2001:db8::7 ' }), { clientIpHeader: 'x-real-ip' })).toBe('2001:db8::7')
    // (b) not configured: x-real-ip is ignored
    expect(clientIp(req('198.51.100.2', h), {})).toBe('198.51.100.2')
    // (c) missing, empty or not an IP: req.ip
    expect(clientIp(req('198.51.100.2', { 'x-real-ip': 'evil' }), { clientIpHeader: 'x-real-ip' })).toBe('198.51.100.2')
    expect(clientIp(req('198.51.100.2', { 'x-real-ip': '' }), { clientIpHeader: 'x-real-ip' })).toBe('198.51.100.2')
    expect(clientIp(req('198.51.100.2'), { clientIpHeader: 'x-real-ip' })).toBe('198.51.100.2')
    // Cloudflare with the secret still comes first
    expect(clientIp(req('10.0.0.1', { ...h, 'cf-connecting-ip': '203.0.113.7', [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: true, originSecret: SECRET, clientIpHeader: 'x-real-ip' })).toBe('203.0.113.7')
  })

  it('groups IPv6 by its /64, keeps IPv4 as it is, and reads IPv4-mapped IPv6 as IPv4', () => {
    expect(ipGroup('198.51.100.4')).toBe('198.51.100.4')
    expect(ipGroup('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64')
    expect(ipGroup('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(ipGroup('2001:0DB8:0001:0002:0:0:0:ffff')).toBe('2001:db8:1:2::/64')
    expect(ipGroup('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(ipGroup('::1')).toBe('0:0:0:0::/64')
    expect(ipGroup('::ffff:198.51.100.4')).toBe('198.51.100.4')
    expect(ipGroup('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(ipGroup('not an ip')).toBe('not an ip')
  })

  it('hashes every address of one IPv6 /64 the same, and different /64s apart', () => {
    const a = hashIp('2001:db8:1:2::1', 's')
    expect(hashIp('2001:db8:1:2:ffff::9', 's').equals(a)).toBe(true)
    expect(hashIp('2001:db8:1:3::1', 's').equals(a)).toBe(false)
    expect(hashIp('198.51.100.4', 's').equals(hashIp('198.51.100.5', 's'))).toBe(false)
    expect(hashIp('::ffff:198.51.100.4', 's').equals(hashIp('198.51.100.4', 's'))).toBe(true)
  })
})


describe('the simulation limit', () => {
  it('runs at most max at once, queues a few more, and answers busy past that', async () => {
    const limit = concurrencyLimit(2, 1)
    let active = 0
    let peak = 0
    const release: (() => void)[] = []
    const job = () =>
      limit(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise<void>((r) => release.push(r))
        active--
        return 'ok'
      })
    const a = job()
    const b = job()
    const c = job() // queued
    await expect(job()).rejects.toMatchObject({ statusCode: 503, publicError: 'busy' })
    await new Promise((r) => setTimeout(r, 0))
    expect(release).toHaveLength(2)
    release.shift()!()
    await a
    await new Promise((r) => setTimeout(r, 0))
    expect(release).toHaveLength(2) // c took a's slot
    release.splice(0).forEach((r) => r())
    expect(await Promise.all([b, c])).toEqual(['ok', 'ok'])
    expect(peak).toBe(2)
  })
})

describe('the app behind Cloudflare', () => {
  // nothing here touches the database or the node: the pool and the client connect lazily
  const pool = createPool({ connectionString: 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop', max: 1 })
  afterAll(async () => pool.end())
  const config = { origins: ['http://localhost'], domain: 'qwoop.test', genesisHash: '', factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 's' }

  async function seen(trust: boolean, headers: Record<string, string>): Promise<string> {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: trust, originSecret: SECRET } })
    app.get('/test/ip', async (r) => ({ ip: r.clientIp }))
    try {
      const r = await app.inject({ method: 'GET', url: '/test/ip', remoteAddress: '10.1.1.1', headers })
      return (r.json() as { ip: string }).ip
    } finally {
      await app.close()
    }
  }

  it('lets any site read (GET, no cookies) but only our own site write or send cookies', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config })
    app.get('/test/cors', async () => ({ ok: true }))
    try {
      const elsewhere = await app.inject({ method: 'GET', url: '/test/cors', headers: { origin: 'https://someone.example' } })
      expect(elsewhere.headers['access-control-allow-origin']).toBe('*')
      expect(elsewhere.headers['access-control-allow-credentials']).toBeUndefined()
      const ours = await app.inject({ method: 'GET', url: '/test/cors', headers: { origin: 'http://localhost' } })
      expect(ours.headers['access-control-allow-origin']).toBe('http://localhost')
      expect(ours.headers['access-control-allow-credentials']).toBe('true')
      // a write from elsewhere fails its preflight
      const pre = await app.inject({ method: 'OPTIONS', url: '/test/cors', headers: { origin: 'https://someone.example', 'access-control-request-method': 'POST' } })
      expect(pre.headers['access-control-allow-origin']).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('logs requests without the IP, the query or the headers', async () => {
    expect(requestLogFields({ method: 'GET', url: '/v1/launches?q=secret', id: 'req-1' })).toEqual({ method: 'GET', url: '/v1/launches', reqId: 'req-1' })
    const lines: string[] = []
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config, logger: true, logStream: { write: (l) => void lines.push(l) } })
    app.get('/test/ip', async () => ({ ok: true }))
    await app.inject({ method: 'GET', url: '/test/ip?q=secret', remoteAddress: '10.1.1.1', headers: { 'x-forwarded-for': '198.51.100.9', [ORIGIN_SECRET_HEADER]: SECRET } })
    await app.close()
    const log = lines.join('')
    expect(log).toContain('/test/ip')
    for (const leak of ['10.1.1.1', '198.51.100.9', 'remoteAddress', 'q=secret', SECRET]) expect(log).not.toContain(leak)
  })

  it('takes CF-Connecting-IP only with the origin secret, else the proxy hops', async () => {
    const xff = { 'x-forwarded-for': '198.51.100.9' }
    expect(await seen(true, { ...xff, 'cf-connecting-ip': '203.0.113.7', [ORIGIN_SECRET_HEADER]: SECRET })).toBe('203.0.113.7')
    expect(await seen(false, { ...xff, 'cf-connecting-ip': '203.0.113.7', [ORIGIN_SECRET_HEADER]: SECRET })).toBe('198.51.100.9')
  })

  it('behind Cloudflare, refuses every request without the origin secret but the Railway healthcheck (A5)', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecret: SECRET } })
    app.get('/test/ip', async (r) => ({ ip: r.clientIp }))
    try {
      const at = (url: string, headers: Record<string, string>, method: 'GET' | 'POST' = 'GET') => app.inject({ method, url, remoteAddress: '10.1.1.1', headers })
      for (const h of [{}, { [ORIGIN_SECRET_HEADER]: 'wrong' }, { [ORIGIN_SECRET_HEADER]: '' }]) {
        expect((await at('/test/ip', h)).statusCode).toBe(403)
        expect((await at('/v1/launches', h)).statusCode).toBe(403)
        expect((await at('/v1/auth/nonce', h, 'POST')).statusCode).toBe(403)
        // the healthcheck answers whatever the status is (no database here): never 403
        expect((await at('/v1/status', h)).statusCode).not.toBe(403)
        expect((await at('/v1/status?x=1', h)).statusCode).not.toBe(403)
        expect((await at('/v1/health', h)).statusCode).not.toBe(403)
      }
      expect((await at('/test/ip', { [ORIGIN_SECRET_HEADER]: SECRET })).statusCode).toBe(200)
      // only the exact path: not a lookalike
      expect((await at('/v1/status/../launches', {})).statusCode).toBe(403)
      expect((await at('/v1/statusx', {})).statusCode).toBe(403)
      expect((await at('/v1/health/../launches', {})).statusCode).toBe(403)
    } finally {
      await app.close()
    }
    // without Cloudflare (or without a secret), nothing is gated
    const open = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config })
    open.get('/test/ip', async (r) => ({ ip: r.clientIp }))
    try {
      expect((await open.inject({ method: 'GET', url: '/test/ip', remoteAddress: '10.1.1.1' })).statusCode).toBe(200)
    } finally {
      await open.close()
    }
  })

  it("takes the client IP from QWOOP_CLIENT_IP_HEADER's header when configured, for every limit (req.clientIp)", async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, clientIpHeader: 'x-real-ip' } })
    app.get('/test/ip', async (r) => ({ ip: r.clientIp }))
    try {
      const ip = async (headers: Record<string, string>) => ((await app.inject({ method: 'GET', url: '/test/ip', remoteAddress: '10.1.1.1', headers })).json() as { ip: string }).ip
      expect(await ip({ 'x-real-ip': '203.0.113.50', 'x-forwarded-for': '198.51.100.1, 198.51.100.9' })).toBe('203.0.113.50')
      expect(await ip({ 'x-real-ip': 'nonsense', 'x-forwarded-for': '198.51.100.9' })).toBe('198.51.100.9')
    } finally {
      await app.close()
    }
  })
})
