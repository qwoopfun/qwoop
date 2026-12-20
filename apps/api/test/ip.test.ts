import { connect as netConnect } from 'node:net'
import WebSocket from 'ws'
import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool } from '@qwoop/db'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { buildApp, requestLogFields } from '../src/app.js'
import { ORIGIN_SECRET_HEADER, clientIp, ipGroup } from '../src/ip.js'
import { concurrencyLimit } from '../src/routes/tx.js'
import { hashIp } from '../src/session.js'
import type { LiveHub } from '../src/ws.js'

const SECRET = 'a-long-origin-secret-for-the-tests-0123456789'
const req = (ip: string, headers: Record<string, string> = {}) => ({ ip, headers })

describe('the client IP', () => {
  it('ignores CF-Connecting-IP unless Cloudflare trust is on and the origin secret matches', () => {
    const cf = { 'cf-connecting-ip': '203.0.113.7' }
    expect(clientIp(req('10.0.0.1', cf), {})).toBe('10.0.0.1')
    expect(clientIp(req('10.0.0.1', cf), { trustCloudflare: true })).toBe('10.0.0.1') // no secret configured
    expect(clientIp(req('10.0.0.1', cf), { trustCloudflare: true, originSecrets: [SECRET] })).toBe('10.0.0.1') // no secret sent
    expect(clientIp(req('10.0.0.1', { ...cf, [ORIGIN_SECRET_HEADER]: `${SECRET}x` }), { trustCloudflare: true, originSecrets: [SECRET] })).toBe('10.0.0.1')
    expect(clientIp(req('10.0.0.1', { ...cf, [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: false, originSecrets: [SECRET] })).toBe('10.0.0.1')
    expect(clientIp(req('10.0.0.1', { ...cf, [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: true, originSecrets: [SECRET] })).toBe('203.0.113.7')
    // a header that is not an IP falls back
    expect(clientIp(req('10.0.0.1', { 'cf-connecting-ip': 'evil', [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: true, originSecrets: [SECRET] })).toBe('10.0.0.1')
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
    expect(clientIp(req('10.0.0.1', { ...h, 'cf-connecting-ip': '203.0.113.7', [ORIGIN_SECRET_HEADER]: SECRET }), { trustCloudflare: true, originSecrets: [SECRET], clientIpHeader: 'x-real-ip' })).toBe('203.0.113.7')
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
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: trust, originSecrets: [SECRET] } })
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

  /** A raw HTTP/1.1 exchange on a real socket: the request line and headers exactly as written. */
  function rawHttp(port: number, lines: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port }, () => sock.write(`${lines.join('\r\n')}\r\nConnection: close\r\n\r\n`))
      let out = ''
      sock.on('data', (c: Buffer) => { out += c.toString() })
      sock.on('end', () => resolve(out))
      sock.on('error', reject)
    })
  }
  const statusOf = (raw: string) => Number(raw.slice(9, 12))
  const locationOf = (raw: string) => /\r\nlocation: ([^\r]*)/i.exec(raw)?.[1]

  it('trusting Cloudflare alone refuses nobody, and takes the client IP from it only with a secret (either of two)', async () => {
    const OLD = 'o'.repeat(40)
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecrets: [SECRET, OLD] } })
    app.get('/test/ip', async (r) => ({ ip: r.clientIp }))
    try {
      const at = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/test/ip', remoteAddress: '10.1.1.1', headers: { 'x-forwarded-for': '198.51.100.9', 'cf-connecting-ip': '203.0.113.7', ...headers } })
      // straight to the origin (an old DNS answer): answered, the IP from the proxy hops
      const direct = await at({})
      expect(direct.statusCode).toBe(200)
      expect(direct.json()).toEqual({ ip: '198.51.100.9' })
      expect((await at({ [ORIGIN_SECRET_HEADER]: 'wrong' })).json()).toEqual({ ip: '198.51.100.9' })
      // through Cloudflare, with the new secret or the old one (a rotation)
      expect((await at({ [ORIGIN_SECRET_HEADER]: SECRET })).json()).toEqual({ ip: '203.0.113.7' })
      expect((await at({ [ORIGIN_SECRET_HEADER]: OLD })).json()).toEqual({ ip: '203.0.113.7' })
      // /v1/status is not gated in this mode either
      expect((await app.inject({ method: 'GET', url: '/v1/status', remoteAddress: '10.1.1.1' })).statusCode).not.toBe(403)
    } finally {
      await app.close()
    }
  })

  it('enforcing: a Vestige host (DNS only) needs no secret, but only GET/HEAD reach its routes, and nothing else', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecrets: [SECRET], enforceOrigin: true, vestigeHosts: ['Vestige.api.qwoop.test'] } })
    app.get('/test/ip', async (r) => ({ ip: r.clientIp, route: 'api' }))
    app.get('/vestige/v4/test/ip', async (r) => ({ ip: r.clientIp, route: 'vestige' }))
    try {
      const at = (url: string, host: string, headers: Record<string, string> = {}, method: 'GET' | 'POST' | 'OPTIONS' | 'HEAD' = 'GET') =>
        app.inject({ method, url, remoteAddress: '10.1.1.1', headers: { host, 'x-forwarded-for': '198.51.100.9', ...headers } })
      // the Vestige host: no secret needed, the client IP from the proxy hops (CF-Connecting-IP ignored)
      const v = await at('/test/ip', 'vestige.api.qwoop.test', { 'cf-connecting-ip': '203.0.113.7' })
      expect(v.statusCode).toBe(200)
      expect(v.json()).toEqual({ ip: '198.51.100.9', route: 'vestige' })
      expect((await at('/test/ip', 'VESTIGE.api.qwoop.test:443')).json()).toMatchObject({ route: 'vestige' })
      expect((await at('/test/ip', 'vestige.api.qwoop.test', {}, 'HEAD')).statusCode).toBe(200)
      // the host root and its query are the prefix itself
      const root = await at('/?x=1', 'vestige.api.qwoop.test')
      expect(root.statusCode).not.toBe(403)
      expect(root.statusCode).not.toBe(307)
      // writes and other methods: refused before any body is read
      expect((await at('/v1/auth/nonce', 'vestige.api.qwoop.test', {}, 'POST')).statusCode).toBe(403)
      expect((await at('/test/ip', 'vestige.api.qwoop.test', {}, 'POST')).statusCode).toBe(403)
      // the CORS preflight is answered
      const pre = await at('/test/ip', 'vestige.api.qwoop.test', { origin: 'https://someone.example', 'access-control-request-method': 'GET' }, 'OPTIONS')
      expect(pre.statusCode).not.toBe(403)
      // every path on it stays under the Vestige prefix: a 404 of the Vestige API, never another route
      for (const url of ['/../test/ip', '/vestige/v4/../../test/ip', '/vestige/v4/%2e%2e/%2e%2e/test/ip', '/v1/launches', '//test/ip']) {
        const r = await at(url, 'vestige.api.qwoop.test')
        expect(r.statusCode === 404 || (r.statusCode === 200 && (r.json() as { route?: string }).route === 'vestige')).toBe(true)
      }
      // the API host, or a lookalike of the Vestige host, still needs the secret
      expect((await at('/test/ip', 'api.qwoop.test')).statusCode).toBe(403)
      expect((await at('/test/ip', 'vestige.api.qwoop.test.evil')).statusCode).toBe(403)
      expect((await at('/test/ip', 'xvestige.api.qwoop.test')).statusCode).toBe(403)
      expect((await at('/test/ip', 'vestige.api.qwoop.test.')).statusCode).toBe(403)
      expect((await at('/test/ip', 'api.qwoop.test', { 'x-forwarded-host': 'vestige.api.qwoop.test' })).statusCode).toBe(403)
      expect((await at('/test/ip', 'api.qwoop.test', { [ORIGIN_SECRET_HEADER]: SECRET })).statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('enforcing, over a real socket: raw paths, absolute targets and redirects never leave the Vestige routes', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecrets: [SECRET], enforceOrigin: true, vestigeHosts: ['vestige.api.qwoop.test'] } })
    app.get('/test/ip', async () => ({ route: 'api' }))
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const port = (app.server.address() as { port: number }).port
      const get = (target: string, host = 'vestige.api.qwoop.test', extra: string[] = []) => rawHttp(port, [`GET ${target} HTTP/1.1`, `Host: ${host}`, ...extra])
      for (const target of ['/../test/ip', '/vestige/v4/../../test/ip', '/vestige/v4/%2e%2e/%2e%2e/test/ip', '/vestige/v4/..%2f..%2ftest/ip', '//test/ip', 'http://api.qwoop.test/test/ip']) {
        const r = await get(target)
        expect(r).not.toContain('"route":"api"')
        // a 404 of the Vestige API, a 400 from Node, or a 403 (an absolute target matches no Vestige route)
        expect([400, 403, 404]).toContain(statusOf(r))
      }
      // a trailing slash redirects on this host, but never to another one
      for (const target of ['//evil.example/', '/\\evil.example/', '/vestige/v4//evil.example/', '/%2F%2Fevil.example/']) {
        const r = await get(target)
        const loc = locationOf(r)
        if (loc !== undefined) {
          expect(loc.startsWith('/')).toBe(true)
          expect(loc.startsWith('//')).toBe(false)
          expect(loc.includes('\\')).toBe(false)
        }
      }
      expect(locationOf(await get('/assets/list/?x=1'))).toBe('/vestige/v4/assets/list?x=1')
      // two Host headers: Node keeps the first, so this is a Vestige path (a 404), never the other route
      const twice = await get('/test/ip', 'vestige.api.qwoop.test', ['Host: api.qwoop.test'])
      expect(twice).not.toContain('"route":"api"')
      expect([400, 404]).toContain(statusOf(twice))
      // the API host without the secret, even naming the Vestige host elsewhere
      expect(statusOf(await get('/test/ip', 'api.qwoop.test', ['X-Forwarded-Host: vestige.api.qwoop.test']))).toBe(403)
      expect(statusOf(await get('http://vestige.api.qwoop.test/test/ip', 'api.qwoop.test'))).toBe(403)
    } finally {
      await app.close()
    }
  })

  it('enforcing: the WebSocket opens only through Cloudflare, with the client IP from it, and never on a Vestige host', async () => {
    const seen: string[] = []
    const hub = { connect: (socket: { close: () => void }, ip: string) => { seen.push(ip); socket.close() }, stop: async () => {}, fast: () => {} } as unknown as LiveHub
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), hub, config: { ...config, trustCloudflare: true, originSecrets: [SECRET], enforceOrigin: true, vestigeHosts: ['vestige.api.qwoop.test'] } })
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const port = (app.server.address() as { port: number }).port
      // resolves once the socket is gone, so nothing is left open when the app closes
      const open = (headers: Record<string, string>) => new Promise<{ opened: boolean; status?: number }>((resolve) => {
        const out: { opened: boolean; status?: number } = { opened: false }
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers, handshakeTimeout: 3000 })
        ws.on('open', () => { out.opened = true; ws.close() })
        ws.on('unexpected-response', (_req, res) => { out.status = res.statusCode ?? 0; res.resume(); ws.terminate() })
        ws.on('error', () => {})
        ws.on('close', () => resolve(out))
      })
      expect(await open({ host: 'api.qwoop.test' })).toEqual({ opened: false, status: 403 })
      expect(await open({ host: 'api.qwoop.test', [ORIGIN_SECRET_HEADER]: 'wrong' })).toEqual({ opened: false, status: 403 })
      expect(await open({ host: 'vestige.api.qwoop.test' })).toEqual({ opened: false, status: 403 })
      expect(await open({ host: 'vestige.api.qwoop.test', [ORIGIN_SECRET_HEADER]: SECRET })).toEqual({ opened: false, status: 403 })
      expect(seen).toEqual([])
      expect((await open({ host: 'api.qwoop.test', [ORIGIN_SECRET_HEADER]: SECRET, 'cf-connecting-ip': '203.0.113.7' })).opened).toBe(true)
      expect(seen).toEqual(['203.0.113.7'])
    } finally {
      // a refused upgrade left no socket open: the server closes at once (it waited for good before)
      const t = Date.now()
      await app.close()
      expect(Date.now() - t).toBeLessThan(3000)
    }
  })

  it('enforcing, refuses every request without the origin secret but the Railway healthcheck (A5)', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecrets: [SECRET], enforceOrigin: true } })
    app.get('/test/ip', async (r) => ({ ip: r.clientIp }))
    try {
      const at = (url: string, headers: Record<string, string>, method: 'GET' | 'POST' = 'GET') => app.inject({ method, url, remoteAddress: '10.1.1.1', headers })
      for (const h of [{}, { [ORIGIN_SECRET_HEADER]: 'wrong' }, { [ORIGIN_SECRET_HEADER]: '' }]) {
        expect((await at('/test/ip', h)).statusCode).toBe(403)
        expect((await at('/v1/launches', h)).statusCode).toBe(403)
        expect((await at('/v1/auth/nonce', h, 'POST')).statusCode).toBe(403)
        // the status page's source goes through Cloudflare like the rest
        expect((await at('/v1/status', h)).statusCode).toBe(403)
        // the healthcheck answers whatever the status is (no database here): never 403
        expect((await at('/v1/health', h)).statusCode).not.toBe(403)
        expect((await at('/v1/health?x=1', h)).statusCode).not.toBe(403)
      }
      expect((await at('/test/ip', { [ORIGIN_SECRET_HEADER]: SECRET })).statusCode).toBe(200)
      // only the exact path: not a lookalike
      expect((await at('/v1/healthx', {})).statusCode).toBe(403)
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

  /** Opens a WebSocket and resolves once its socket is gone: opened, or the status of a refused handshake. */
  function wsOpen(port: number, path: string, headers: Record<string, string>) {
    return new Promise<{ opened: boolean; status?: number }>((resolve) => {
      const out: { opened: boolean; status?: number } = { opened: false }
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers, handshakeTimeout: 3000 })
      ws.on('open', () => { out.opened = true; ws.close() })
      ws.on('unexpected-response', (_req, res) => { out.status = res.statusCode ?? 0; res.resume(); ws.terminate() })
      ws.on('error', () => {})
      ws.on('close', () => resolve(out))
    })
  }
  const recordingHub = (seen: string[]) => ({ connect: (socket: { close: () => void }, ip: string) => { seen.push(ip); socket.close() }, stop: async () => {}, fast: () => {} }) as unknown as LiveHub

  it('enforcing: on a Vestige host, HEAD on an unknown path is its 404, other methods, bare OPTIONS and upgrades are refused', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecrets: [SECRET], enforceOrigin: true, vestigeHosts: ['vestige.api.qwoop.test'] } })
    app.get('/vestige/v4/test/ip', async () => ({ route: 'vestige' }))
    try {
      const at = (url: string, method: 'GET' | 'HEAD' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS', headers: Record<string, string> = {}) =>
        app.inject({ method, url, remoteAddress: '10.1.1.1', headers: { host: 'vestige.api.qwoop.test', ...headers } })
      expect((await at('/nope', 'HEAD')).statusCode).toBe(404)
      expect((await at('/', 'HEAD')).statusCode).not.toBe(403)
      for (const m of ['PUT', 'PATCH', 'DELETE'] as const) expect((await at('/test/ip', m)).statusCode).toBe(403)
      // an OPTIONS that is not a CORS preflight has nothing to reach here
      expect((await at('/test/ip', 'OPTIONS')).statusCode).toBe(403)
      const preflight = { origin: 'https://someone.example', 'access-control-request-method': 'GET' }
      expect((await at('/test/ip', 'OPTIONS', preflight)).statusCode).not.toBe(403)
      // an upgrade, whatever the method
      expect((await at('/test/ip', 'GET', { connection: 'upgrade', upgrade: 'websocket' })).statusCode).toBe(403)
      expect((await at('/test/ip', 'OPTIONS', { ...preflight, connection: 'upgrade', upgrade: 'websocket' })).statusCode).toBe(403)
    } finally {
      await app.close()
    }
  })

  it('keeps a keep-alive connection open after a plain request that carries an Upgrade header', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config: { ...config, trustCloudflare: true, originSecrets: [SECRET] } })
    app.get('/test/ip', async () => ({ route: 'api' }))
    app.post('/test/echo', async () => ({ route: 'echo' }))
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const port = (app.server.address() as { port: number }).port
      // an Upgrade without "Connection: upgrade" is an ordinary request: three of them on one socket
      const out = await new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port }, () => sock.write([
          'GET /test/ip HTTP/1.1\r\nHost: api.qwoop.test\r\nUpgrade: h2c\r\n\r\n',
          'POST /test/echo HTTP/1.1\r\nHost: api.qwoop.test\r\nUpgrade: foo\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
          'GET /test/ip HTTP/1.1\r\nHost: api.qwoop.test\r\nConnection: close\r\n\r\n',
        ].join('')))
        let s = ''
        sock.on('data', (c: Buffer) => { s += c.toString() })
        sock.on('end', () => resolve(s))
        sock.on('error', reject)
      })
      expect(out.match(/HTTP\/1\.1 200/g)?.length).toBe(3)
      expect(out).toContain('"route":"echo"')
    } finally {
      await app.close()
    }
  })

  it('enforcing: the healthcheck path is no way around the gate for a WebSocket upgrade', async () => {
    const seen: string[] = []
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), hub: recordingHub(seen), config: { ...config, trustCloudflare: true, originSecrets: [SECRET], enforceOrigin: true } })
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const port = (app.server.address() as { port: number }).port
      expect(await wsOpen(port, '/v1/health', { host: 'api.qwoop.test' })).toEqual({ opened: false, status: 403 })
      expect(seen).toEqual([])
    } finally {
      const t = Date.now()
      await app.close()
      expect(Date.now() - t).toBeLessThan(3000)
    }
  })

  it('trusting only: the WebSocket opens with or without the secret, with the client IP from Cloudflare only with it; a rate-limited handshake is closed', async () => {
    const seen: string[] = []
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), hub: recordingHub(seen), config: { ...config, trustCloudflare: true, originSecrets: [SECRET], rateLimitPerMinute: 1 } })
    try {
      await app.listen({ port: 0, host: '127.0.0.1' })
      const port = (app.server.address() as { port: number }).port
      const base = { host: 'api.qwoop.test', 'x-forwarded-for': '198.51.100.9', 'cf-connecting-ip': '203.0.113.7' }
      expect((await wsOpen(port, '/v1/ws', base)).opened).toBe(true)
      expect((await wsOpen(port, '/v1/ws', { ...base, [ORIGIN_SECRET_HEADER]: SECRET })).opened).toBe(true)
      expect(seen).toEqual(['198.51.100.9', '203.0.113.7'])
      // one a minute per client: the second handshake from the same IP is a 429, and its socket closes
      expect(await wsOpen(port, '/v1/ws', base)).toEqual({ opened: false, status: 429 })
      expect(seen).toHaveLength(2)
    } finally {
      const t = Date.now()
      await app.close()
      expect(Date.now() - t).toBeLessThan(3000)
    }
  })

  it('trusting only: logs its mode at start, then the unsigned requests by host once a minute, without the secret', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const lines: string[] = []
    try {
      const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), logger: true, logStream: { write: (l) => void lines.push(l) }, config: { ...config, trustCloudflare: true, originSecrets: [SECRET], vestigeHosts: ['vestige.api.qwoop.test'] } })
      app.get('/test/ip', async () => ({ ok: true }))
      try {
        const at = (host: string, headers: Record<string, string> = {}, url = '/test/ip') => app.inject({ method: 'GET', url, remoteAddress: '10.1.1.1', headers: { host, ...headers } })
        await at('api.qwoop.test')
        await at('api.qwoop.test')
        await at('qwoop-api.up.railway.app')
        await at('api.qwoop.test', { [ORIGIN_SECRET_HEADER]: SECRET })
        await at('vestige.api.qwoop.test')
        await at('api.qwoop.test', {}, '/v1/health')
        vi.advanceTimersByTime(60_000)
        // past 16 host names, and a name longer than any real one, the count goes under "other"
        for (let i = 0; i < 20; i++) await at(`h${i}.example`)
        await at('x'.repeat(300))
        vi.advanceTimersByTime(60_000)
      } finally {
        await app.close()
      }
    } finally {
      vi.useRealTimers()
    }
    const log = lines.map((l) => JSON.parse(l) as { msg: string; originGate?: string; secrets?: number; byHost?: Record<string, number> })
    expect(log.find((l) => l.msg === 'origin gate')).toMatchObject({ originGate: 'trust', secrets: 1 })
    const counted = log.filter((l) => l.byHost !== undefined)
    expect(counted).toHaveLength(2)
    expect(counted[0]?.byHost).toEqual({ 'api.qwoop.test': 2, 'qwoop-api.up.railway.app': 1 })
    expect(Object.keys(counted[1]?.byHost ?? {})).toHaveLength(17)
    expect(counted[1]?.byHost?.other).toBe(5)
    expect(lines.join('')).not.toContain('x'.repeat(254))
    expect(lines.join('')).not.toContain(SECRET)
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
