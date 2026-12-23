import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { createDb, createPool } from '@qwoop/db'
import { afterAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { VESTIGE_HEAVY_RATE_PER_MINUTE, VESTIGE_RATE_PER_MINUTE } from '../src/routes/vestige.js'
import { ALGO_RATES, assetDetail, type CompatAsset, NULL_FIELDS, paginated, SUPPORTED_ENDPOINTS } from '../src/vestige.js'
import { vestigeOpenApi } from '../src/vestige-openapi.js'
import { SCHEMAS } from './vestige-schema.js'

type Schema = { type?: string | string[]; required?: string[]; properties?: Record<string, Schema>; items?: Schema; enum?: unknown[]; $ref?: string; additionalProperties?: boolean }
type Spec = { openapi: string; servers: { url: string }[]; paths: Record<string, { get: { parameters: { name: string; in: string; required?: boolean }[]; responses: Record<string, { content?: Record<string, { schema: Schema }> }> } }>; components: { schemas: Record<string, Schema> } }

const spec = vestigeOpenApi({ servers: ['https://vestige.example'], ratePerMinute: VESTIGE_RATE_PER_MINUTE, heavyPerMinute: VESTIGE_HEAVY_RATE_PER_MINUTE }) as unknown as Spec
const schemas = spec.components.schemas

/** The problems with `v` as an instance of `s` (types, required fields, no extra fields, enums), refs resolved. */
function problems(s: Schema, v: unknown, at = '$'): string[] {
  if (s.$ref) return problems(schemas[s.$ref.replace('#/components/schemas/', '')]!, v, at)
  const types = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type]
  const is = (t: string) =>
    t === 'null' ? v === null : t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' : t === 'array' ? Array.isArray(v) : t === 'object' ? typeof v === 'object' && v !== null && !Array.isArray(v) : typeof v === t
  if (types.length > 0 && !types.some(is)) return [`${at}: ${JSON.stringify(v)} is not ${types.join(' | ')}`]
  if (s.enum && !s.enum.includes(v)) return [`${at}: ${JSON.stringify(v)} not in ${JSON.stringify(s.enum)}`]
  const out: string[] = []
  if (Array.isArray(v) && s.items) v.forEach((x, i) => out.push(...problems(s.items!, x, `${at}[${i}]`)))
  if (typeof v === 'object' && v !== null && !Array.isArray(v) && s.properties) {
    const o = v as Record<string, unknown>
    for (const k of s.required ?? []) if (!(k in o)) out.push(`${at}.${k}: missing`)
    // the published spec leaves additionalProperties open (a field added later must not break strict
    // clients); what the routes send today must still be exactly what it describes
    for (const k of Object.keys(o)) if (!(k in s.properties)) out.push(`${at}.${k}: not in the spec`)
    for (const [k, p] of Object.entries(s.properties)) if (k in o) out.push(...problems(p, o[k], `${at}.${k}`))
  }
  return out
}

const TOKEN: CompatAsset = {
  rank: 12, amm: 'tinyman', id: 3802719869n, name: 'Qwoop', ticker: 'QWOOP', decimals: 6, createdAt: null,
  priceAlgo: 0.0004, volume1hAlgo: 10, volume1dAlgo: 200, volume7dAlgo: 900, swaps1h: 2, swaps1d: 40, swaps7d: 300,
  tvlAlgo: 5000, reserveWhole: 6_000_000, bondProgress: null,
  supply: { total: 1_000_000_000_000_000n, circulating: 900_000_000_000_000n, burned: 1_000_000_000n, locked: 0n } as unknown as CompatAsset['supply'],
  image: null, lastTradeAt: 1_766_000_000, readAt: Math.floor(Date.now() / 1000),
}

describe('the OpenAPI description of the Vestige-compatible API', () => {
  it('describes exactly the endpoints the API serves', () => {
    const served = SUPPORTED_ENDPOINTS.map((e) => e.replace(/^GET /, '').replace(/\?.*$/, '')).sort()
    expect(Object.keys(spec.paths).sort()).toEqual(served)
    for (const p of Object.values(spec.paths)) expect(Object.keys(p)).toEqual(['get'])
    expect(spec.openapi).toBe('3.1.0')
  })

  it('names every path parameter of a path, and only those', () => {
    for (const [p, item] of Object.entries(spec.paths)) {
      const inPath = [...p.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
      expect(item.get.parameters.filter((x) => x.in === 'path').map((x) => x.name).sort(), p).toEqual(inPath)
      expect(item.get.parameters.filter((x) => x.in === 'path').every((x) => x.required), p).toBe(true)
    }
  })

  it('resolves every reference', () => {
    const refs = [...JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)].map((m) => m[1]!)
    expect(refs.length).toBeGreaterThan(10)
    for (const r of refs) expect(schemas[r], r).toBeDefined()
  })

  it("keeps Vestige's serializer names and their fields, so a client generated from Vestige's spec reads ours", () => {
    for (const [name, theirs] of Object.entries(SCHEMAS)) {
      const ours = schemas[name]
      // Vestige's pools and history are not served here, so not described
      if (name === 'PoolSerializer' || name === 'AssetHistorySerializer') {
        expect(ours, name).toBeUndefined()
        continue
      }
      expect(ours, name).toBeDefined()
      expect(Object.keys(ours!.properties!).sort(), name).toEqual(Object.keys(theirs.properties).sort())
      for (const k of theirs.required ?? []) expect(ours!.required, `${name}.${k}`).toContain(k)
    }
  })

  it('says null for every field we always send as null', () => {
    const detail = schemas.AssetDetailSerializer!.properties!
    for (const k of Object.keys(NULL_FIELDS).filter((k) => k in detail)) expect(detail[k]!.type, k).toContain('null')
  })

  it('matches what the routes build: an asset row in ALGO and in USDC, and a page of them', () => {
    const ago = { price1h: 0.0003, price1d: null, price7d: 0.0005 }
    const algo = assetDetail(TOKEN, ago, { id: 0, perAlgo: 1 }, ALGO_RATES)
    const usdc = assetDetail(TOKEN, ago, { id: 31566704, perAlgo: 0.4 })
    // bigints go out as JSON numbers (compatJson): as numbers here
    const asJson = (x: unknown) => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)))
    expect(problems(schemas.AssetDetailSerializer!, asJson(algo))).toEqual([])
    expect(problems(schemas.AssetDetailSerializer!, asJson(usdc))).toEqual([])
    const page = paginated([algo, usdc], { count: 2, limit: 50, offset: 0, orderBy: 'id', orderDir: 'desc' })
    expect(problems(schemas.PaginatedResponse_AssetDetailSerializer_NoneType_!, asJson(page))).toEqual([])
    // and the check itself catches a wrong row
    expect(problems(schemas.AssetDetailSerializer!, { ...asJson(algo), swaps1h: 1.5, extra: 1 })).toEqual(expect.arrayContaining(['$.swaps1h: 1.5 is not integer', '$.extra: not in the spec']))
  })

  it('types every integer as int64 (Algorand ids and raw amounts overflow int32), and no response forbids new fields', () => {
    const ints = [...JSON.stringify(spec).matchAll(/\{"type":(?:"integer"|\["integer","null"\])(,"format":"(\w+)")?/g)]
    expect(ints.length).toBeGreaterThan(30)
    for (const m of ints) expect(m[2], m[0]).toBe('int64')
    expect(JSON.stringify(spec)).not.toContain('additionalProperties')
    expect(JSON.stringify(spec)).not.toContain('"const"')
    for (const [p, item] of Object.entries(spec.paths)) for (const x of item.get.parameters) expect((x as { description?: string }).description, `${p} ${x.name}`).toBeTruthy()
  })

  it('carries the limits the routes enforce', () => {
    expect(JSON.stringify(spec)).toContain(`${VESTIGE_RATE_PER_MINUTE} requests a minute per client, of which ${VESTIGE_HEAVY_RATE_PER_MINUTE}`)
  })
})

describe('GET /openapi.json', () => {
  // nothing here reaches the database: the pool connects lazily, and the freshness headers give up quietly
  const pool = createPool({ connectionString: 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop', max: 1 })
  afterAll(async () => pool.end())
  const config = { origins: ['http://localhost'], domain: 'qwoop.test', genesisHash: '', factoryAppIds: [1n], buybackAppId: 2n, tinymanAppId: 3n, secureCookies: false, ipSalt: 's', publicApiUrl: 'https://api.qwoop.test', vestigeHosts: ['Vestige.Qwoop.Test'] }

  it('serves the description under the prefix and at the Vestige host root, cached, with both servers', async () => {
    const app = await buildApp({ db: createDb(pool), algorand: AlgorandClient.defaultLocalNet(), config })
    try {
      // a browser tool on another site (Swagger UI, Scalar) must be able to load it
      const viaTool = await app.inject({ method: 'GET', url: '/vestige/v4/openapi.json', headers: { origin: 'https://editor.swagger.io' } })
      expect(viaTool.headers['access-control-allow-origin']).toBe('*')
      for (const r of [await app.inject({ method: 'GET', url: '/vestige/v4/openapi.json' }), await app.inject({ method: 'GET', url: '/openapi.json', headers: { host: 'vestige.qwoop.test' } })]) {
        expect(r.statusCode).toBe(200)
        expect(r.headers['content-type']).toMatch(/^application\/json/)
        expect(r.headers['cache-control']).toContain('s-maxage=3600')
        const body = r.json() as Spec
        expect(body.servers.map((s) => s.url)).toEqual(['https://vestige.qwoop.test', 'https://api.qwoop.test/vestige/v4'])
        expect(Object.keys(body.paths)).toContain('/assets/price')
      }
    } finally {
      await app.close()
    }
  })
})
