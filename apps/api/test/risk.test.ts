import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRestReader, type RiskReport } from '@qwoop/asa-risk'
import type { FastifyRequest } from 'fastify'
import { createHash } from 'node:crypto'
import { RISK_STALE_MAX, RISK_TTL, RiskService, scanLabeled, staleMaxFor, ttlFor } from '../src/risk.js'
import { riskClient, riskRoutes } from '../src/routes/risk.js'

const DAY = 24 * 3600_000

function report(o: { degraded?: boolean; createdAt?: string; manager?: string | null; destroyed?: boolean } = {}): RiskReport {
  return {
    assetId: '1',
    assetState: o.destroyed ? 'destroyed' : 'active',
    facts: [
      { code: 'manager', status: 'ok', level: 'info', value: { address: o.manager === undefined ? null : o.manager }, evidence: [], degraded: o.degraded ?? false },
      { code: 'age', status: 'ok', level: 'info', value: { assetCreatedAt: o.createdAt ?? '2025-01-01T00:00:00.000Z' }, evidence: [], degraded: false },
    ],
  } as unknown as RiskReport
}

function service(o: { scansPerMinute?: number; perClient?: number; scanner?: (id: string) => Promise<RiskReport | null> } = {}) {
  let now = Date.parse('2026-12-21T08:00:00Z')
  let calls = 0
  const s = new RiskService({
    algod: 'http://algod.test',
    indexer: 'http://indexer.test',
    scansPerMinute: o.scansPerMinute ?? 100,
    perClientPerMinute: o.perClient ?? 100,
    now: () => now,
    scanner:
      o.scanner ??
      (async () => {
        calls++
        return report()
      }),
  })
  return { s, tick: (ms: number) => (now += ms), calls: () => calls }
}

describe('ttlFor', () => {
  const now = Date.parse('2026-12-21T08:00:00Z')
  it('keeps a destroyed asset longest, one with no manager a few minutes (its pool can still move), a young or degraded one shortest', () => {
    expect(ttlFor(report({ destroyed: true, manager: 'X' }), now)).toBe(RISK_TTL.destroyedMs)
    expect(ttlFor(report(), now)).toBe(RISK_TTL.noManagerMs)
    expect(RISK_TTL.noManagerMs).toBeLessThanOrEqual(5 * 60_000)
    expect(ttlFor(report({ manager: 'X' }), now)).toBe(RISK_TTL.otherMs)
    expect(ttlFor(report({ createdAt: new Date(now - DAY / 2).toISOString() }), now)).toBe(RISK_TTL.youngMs)
    expect(ttlFor(report({ degraded: true }), now)).toBe(RISK_TTL.degradedMs)
  })
})

describe('staleMaxFor', () => {
  const now = Date.parse('2026-12-21T08:00:00Z')
  it('serves an old read of a young asset for minutes only, of an active one for hours, of a destroyed one for a day', () => {
    expect(staleMaxFor(report({ createdAt: new Date(now - DAY / 2).toISOString() }), now)).toBe(RISK_STALE_MAX.youngMs)
    expect(RISK_STALE_MAX.youngMs).toBeLessThanOrEqual(15 * 60_000)
    expect(staleMaxFor(report(), now)).toBe(RISK_STALE_MAX.activeMs)
    expect(staleMaxFor(report({ destroyed: true }), now)).toBe(RISK_STALE_MAX.destroyedMs)
  })
})

describe('RiskService', () => {
  it('refuses an id that is not canonical, before any read', async () => {
    const { s, calls } = service()
    for (const id of ['01', '-1', '1.0', ' 1', '18446744073709551616', 'abc']) expect((await s.get(id, 'c')).kind).toBe('bad_id')
    expect(calls()).toBe(0)
  })

  it('scans once for everyone asking at the same time, then serves the kept report', async () => {
    let release!: () => void
    let calls = 0
    const { s } = service({
      scanner: () => {
        calls++
        return new Promise((r) => (release = () => r(report())))
      },
    })
    const a = s.get('31566704', 'c1')
    const b = s.get('31566704', 'c2')
    release()
    expect((await a).kind).toBe('report')
    expect(await b).toMatchObject({ kind: 'report', cache: 'miss' })
    expect(await s.get('31566704', 'c3')).toMatchObject({ kind: 'report', cache: 'hit' })
    expect(calls).toBe(1)
  })

  it('reads again once the report has expired', async () => {
    const { s, tick, calls } = service()
    await s.get('5', 'c')
    tick(RISK_TTL.noManagerMs + 1)
    expect(await s.get('5', 'c')).toMatchObject({ cache: 'miss' })
    expect(calls()).toBe(2)
  })

  it('remembers an asset that does not exist for a while', async () => {
    let calls = 0
    const { s, tick } = service({
      scanner: async () => {
        calls++
        return null
      },
    })
    expect(await s.get('9', 'c')).toEqual({ kind: 'not_found', cache: 'miss' })
    expect(await s.get('9', 'c')).toEqual({ kind: 'not_found', cache: 'hit' })
    tick(RISK_TTL.missingMs + 1)
    await s.get('9', 'c')
    expect(calls).toBe(2)
  })

  it('rations new scans per client, and serves an older report rather than none', async () => {
    const { s, tick } = service({ perClient: 2 })
    await s.get('1', 'c')
    await s.get('2', 'c')
    const busy = await s.get('3', 'c')
    expect(busy.kind).toBe('busy')
    if (busy.kind === 'busy') expect(busy.retryAfterS).toBeGreaterThan(0)
    // another client is not held back by this one
    expect((await s.get('3', 'other')).kind).toBe('report')
    // a kept report is never rationed
    expect(await s.get('1', 'c')).toMatchObject({ cache: 'hit' })
    // expired but under a day old: stale while this client is over its quota
    tick(RISK_TTL.noManagerMs + 1)
    await s.get('4', 'c')
    await s.get('5', 'c')
    expect(await s.get('1', 'c')).toMatchObject({ kind: 'report', cache: 'stale' })
    tick(60_000)
    expect(await s.get('1', 'c')).toMatchObject({ kind: 'report', cache: 'miss' })
  })

  it('caps new scans for the whole process', async () => {
    const { s } = service({ scansPerMinute: 2 })
    await s.get('1', 'a')
    await s.get('2', 'b')
    expect((await s.get('3', 'c')).kind).toBe('busy')
  })

  it('a node failure gives the older report, or failed, and is not kept', async () => {
    let fail = false
    const { s, tick } = service({
      scanner: async () => {
        if (fail) throw new Error('node down')
        return report()
      },
    })
    expect((await s.get('7', 'c')).kind).toBe('report')
    fail = true
    tick(RISK_TTL.noManagerMs + 1)
    expect(await s.get('7', 'c')).toMatchObject({ kind: 'report', cache: 'stale' })
    expect((await s.get('8', 'c')).kind).toBe('failed')
  })
})

describe('GET /v1/risk/:assetId', () => {
  async function app(risk?: RiskService) {
    const a = Fastify()
    a.decorateRequest('clientIp', '')
    a.addHook('onRequest', async (req) => {
      req.clientIp = '203.0.113.7'
    })
    await a.register(riskRoutes(risk), { prefix: '/v1' })
    return a
  }

  it('is off without a service', async () => {
    const r = await (await app()).inject('/v1/risk/1')
    expect(r.statusCode).toBe(404)
    expect(r.json()).toEqual({ enabled: false })
  })

  it('answers a report, 400 on a bad id and 404 on a missing asset, errors never cached', async () => {
    const { s } = service({ scanner: async (id) => (id === '404' ? null : report()) })
    const a = await app(s)
    const ok = await a.inject('/v1/risk/31566704')
    expect(ok.statusCode).toBe(200)
    expect(ok.headers['cache-control']).toContain('s-maxage=30')
    expect(ok.json()).toMatchObject({ assetId: '1', stale: false })
    const bad = await a.inject('/v1/risk/0031566704')
    expect(bad.statusCode).toBe(400)
    expect(bad.headers['cache-control']).toBe('no-store')
    const missing = await a.inject('/v1/risk/404')
    expect(missing.statusCode).toBe(404)
    expect(missing.headers['cache-control']).toBe('no-store')
  })

  it('503 with Retry-After when over quota and nothing is kept', async () => {
    const { s } = service({ perClient: 1 })
    const a = await app(s)
    await a.inject('/v1/risk/1')
    const r = await a.inject('/v1/risk/2')
    expect(r.statusCode).toBe(503)
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0)
    expect(r.headers['cache-control']).toBe('no-store')
  })
})

describe('RiskService quotas', () => {
  it('an id that does not exist costs the whole process one call, not a full scan', async () => {
    let now = 0
    const kept = { facts: [], assetState: 'active' } as unknown as RiskReport
    // 2 scans a minute are 50 calls; a scan reserves 25 and a missing id gives back the 24 it did not use
    const s = new RiskService({ algod: '', indexer: '', scansPerMinute: 2, perClientPerMinute: 100, scan: async (id) => (id.startsWith('9') ? { report: null, calls: 1 } : { report: kept, calls: 25 }), now: () => now })
    for (let i = 10; i < 36; i++) expect((await s.get(`9${i}`, `c${i}`)).kind).toBe('not_found')
    // 26 missing ids (26 calls) where counting scans would have allowed 2: a full scan (25 more) no longer fits
    expect((await s.get('5', 'x')).kind).toBe('busy')
    now = 61_000
    expect((await s.get('5', 'x')).kind).toBe('report')
  })

  it('caps the scans running at once', async () => {
    const release: (() => void)[] = []
    const kept = { facts: [], assetState: 'active' } as unknown as RiskReport
    const s = new RiskService({ algod: '', indexer: '', scansPerMinute: 100, perClientPerMinute: 100, maxInFlight: 2, scanner: () => new Promise((ok) => release.push(() => ok(kept))) })
    const a = s.get('1', 'a')
    const b = s.get('2', 'b')
    expect(await s.get('3', 'c')).toEqual({ kind: 'busy', retryAfterS: 2 })
    // one more asking for a scan already running waits for it, at no cost
    const a2 = s.get('1', 'd')
    release.forEach((r) => r())
    expect((await a).kind).toBe('report')
    expect((await b).kind).toBe('report')
    expect((await a2).kind).toBe('report')
    // room again once they are done
    const c = s.get('3', 'c')
    release[2]!()
    expect((await c).kind).toBe('report')
  })

  it("a scan the whole process refuses does not use up the client's own quota", async () => {
    let now = 0
    const report = { facts: [], assetState: 'live' } as unknown as RiskReport
    const s = new RiskService({ algod: '', indexer: '', scansPerMinute: 1, perClientPerMinute: 2, scanner: async () => report, now: () => now })
    expect((await s.get('1', 'a')).kind).toBe('report')
    // the process is full until 60 s: b is refused twice at 30 s, without its own quota counting either
    now = 30_000
    expect((await s.get('2', 'b')).kind).toBe('busy')
    expect((await s.get('3', 'b')).kind).toBe('busy')
    // at 61 s the process has room again, and b's quota (2 a minute) was never touched
    now = 61_000
    expect((await s.get('4', 'b')).kind).toBe('report')
  })

  it('an old read of a young asset is not served past its short limit', async () => {
    const t0 = Date.parse('2026-12-21T08:00:00Z')
    let now = t0
    const youngReport = report({ createdAt: new Date(t0 - 3600_000).toISOString(), manager: 'X' })
    const s = new RiskService({ algod: '', indexer: '', scansPerMinute: 100, perClientPerMinute: 1, scanner: async () => youngReport, now: () => now })
    await s.get('1', 'c')
    // 14 minutes on, c uses its one scan of the minute: the read of 1 is 14 minutes old, still served
    now = t0 + 14 * 60_000
    await s.get('2', 'c')
    expect(await s.get('1', 'c')).toMatchObject({ kind: 'report', cache: 'stale' })
    // past 15 minutes it is not: 503 rather than an old picture of a token a day old
    now = t0 + RISK_STALE_MAX.youngMs + 2 * 60_000
    await s.get('3', 'c')
    expect((await s.get('1', 'c')).kind).toBe('busy')
  })
})

describe('riskClient', () => {
  const KEY = 'k'.repeat(40)
  const HASH = createHash('sha256').update(KEY).digest('hex')
  const req = (headers: Record<string, string>) => ({ headers, clientIp: '198.51.100.1' }) as unknown as FastifyRequest
  it("counts the web's server rendering by the visitor it forwards, only with a valid key", () => {
    expect(riskClient(req({ 'x-qwoop-ssr-key': KEY, 'x-qwoop-client-ip': '203.0.113.9' }), [HASH])).toBe('203.0.113.9')
    expect(riskClient(req({ 'x-qwoop-ssr-key': KEY, 'x-qwoop-client-ip': '2001:db8:1:2:3:4:5:6' }), [HASH])).toBe('2001:db8:1:2::/64')
  })
  it('ignores a forwarded address without the key, with a wrong key, or when it is not an address', () => {
    expect(riskClient(req({ 'x-qwoop-client-ip': '203.0.113.9' }), [HASH])).toBe('198.51.100.1')
    expect(riskClient(req({ 'x-qwoop-ssr-key': 'x'.repeat(40), 'x-qwoop-client-ip': '203.0.113.9' }), [HASH])).toBe('198.51.100.1')
    expect(riskClient(req({ 'x-qwoop-ssr-key': KEY, 'x-qwoop-client-ip': 'everyone' }), [HASH])).toBe('198.51.100.1')
    expect(riskClient(req({ 'x-qwoop-ssr-key': '', 'x-qwoop-client-ip': '203.0.113.9' }), [''])).toBe('198.51.100.1')
    // the key itself in place of its hash matches nothing: only the hash is configured
    expect(riskClient(req({ 'x-qwoop-ssr-key': KEY, 'x-qwoop-client-ip': '203.0.113.9' }), [KEY])).toBe('198.51.100.1')
    // a short key is refused before hashing
    expect(riskClient(req({ 'x-qwoop-ssr-key': 'k', 'x-qwoop-client-ip': '203.0.113.9' }), [createHash('sha256').update('k').digest('hex')])).toBe('198.51.100.1')
    expect(riskClient(req({ 'x-qwoop-ssr-key': KEY, 'x-qwoop-client-ip': '203.0.113.9' }), undefined)).toBe('198.51.100.1')
  })
})

describe('scanLabeled', () => {
  // a recorded mainnet scan (packages/asa-risk/test/fixtures), replayed without a network
  type Recorded = { now: string; responses: Record<string, string | null> }
  const fixtures = JSON.parse(readFileSync(new URL('../../../packages/asa-risk/test/fixtures/scans.json', import.meta.url), 'utf8')) as Record<string, Recorded>
  const reader = (rec: Recorded) =>
    createRestReader({
      algod: 'https://algod.test',
      indexer: 'https://indexer.test',
      maxCalls: 25,
      maxMs: 30_000,
      fetch: async (input) => {
        const key = String(input).replace('https://algod.test', 'algod:').replace('https://indexer.test', 'indexer:')
        const body = rec.responses[key]
        if (body === undefined) return new Response('{}', { status: 503 })
        return body === null ? new Response('{}', { status: 404 }) : new Response(body, { status: 200 })
      },
    })

  it("labels the report with the scanned asset, not the pool's LP token it also reads", async () => {
    const r = await scanLabeled(reader(fixtures['31566704']!), '31566704')
    expect(r?.facts.find((f) => f.code === 'lpLock')?.status).toBe('ok')
    expect(r?.asset).toEqual({ name: 'USDC', unitName: 'USDC', decimals: 6 })
  })

  it('has no label for an asset that does not exist', async () => {
    const r = await scanLabeled(reader({ now: '', responses: { 'indexer:/v2/assets/999999999999?include-all=true': null } }), '999999999999')
    expect(r).toBeNull()
  })
})
