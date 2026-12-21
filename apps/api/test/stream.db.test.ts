import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { type MarketTrade, type QwoopDb, createDb, createPool, loadMigrations, migrateUp, recordMarketTrade } from '@qwoop/db'
import type { FastifyInstance } from 'fastify'
import { type AddressInfo, connect } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { StreamHub, type StreamOptions } from '../src/stream.js'

/**
 * GET /v1/stream against a throwaway Postgres and a real socket: events go in the way the indexers
 * write them (recordMarketTrade, outbox rows), and a client reads them as a bot would.
 */
const DB_URL = process.env.QWOOP_TEST_DATABASE_URL ?? 'postgres://postgres:qwoop_test@127.0.0.1:54329/qwoop'
if (!/127\.0\.0\.1|localhost/.test(DB_URL)) throw new Error('QWOOP_TEST_DATABASE_URL must be a local database: the tests drop schema qwoop')

const A = (c: string) => c.repeat(58)
const OCAT = 501n // 8 decimals, not a launch
const KOI = 502n // a Qwoop launch
const BAD = 503n // a Qwoop launch, hidden by moderation

const pool = createPool({ connectionString: DB_URL, max: 4, applicationName: 'qwoop-stream-test' })
let db: QwoopDb
let app: FastifyInstance
let base: string

let n = 0
const trade = (t: Partial<MarketTrade>): MarketTrade => ({
  txid: `ST${n}`, event_index: 0, app_id: 9n, round: BigInt(5_000 + n), intra_round_offset: n++, reserve_asset: null, reserve_algo: null, via: 'extern', signer: 'sig',
  asset_id: OCAT, pool: A('O'), trader: A('T'), side: 'buy', algo_micro: 30_000_000n, tokens: 60n * 10n ** 8n, price_after: '0.005', block_time: new Date(), ...t,
})
const chain = (topic: string, payload: Record<string, unknown>) =>
  db.insertInto('outbox').values({ topic: `chain.${topic}`, payload: JSON.stringify({ txid: `C${n++}`, eventIndex: 0, round: '6000', time: new Date().toISOString(), ...payload }) }).execute()

interface Sse {
  id?: string
  event?: string
  data?: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  retry?: string
}

let clients = 0
/** A client of the stream, each from an address of its own (12 opens a minute per address): its status, headers, and the events as they arrive. */
async function open(path: string, headers: Record<string, string> = {}) {
  headers = { 'x-forwarded-for': `10.0.0.${++clients}`, ...headers }
  const ac = new AbortController()
  const res = await fetch(base + path, { headers, signal: ac.signal })
  const got: Sse[] = []
  // the places the stream gives between events (event: ping), kept apart from the events
  const pings: string[] = []
  const retries: number[] = []
  // the first block names the reconnect delay; a later retry is the shutdown's
  let opened = false
  let ended = false
  let buf = ''
  if (res.ok && res.body) {
    void (async () => {
      const dec = new TextDecoder()
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true })
          let i: number
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i)
            buf = buf.slice(i + 2)
            const e: Sse = {}
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) continue
              const k = line.slice(0, line.indexOf(':'))
              const v = line.slice(line.indexOf(':') + 1).trimStart()
              if (k === 'data') e.data = JSON.parse(v)
              else if (k === 'id' || k === 'event' || k === 'retry') e[k] = v
            }
            if (e.event === 'ping') pings.push(e.id!)
            else if (e.event) got.push(e)
            else if (e.retry && !opened) opened = true
            else if (e.retry) retries.push(Number(e.retry))
          }
        }
      } catch {
        // aborted
      }
      ended = true
    })()
  }
  const until = async (pred: (g: Sse[]) => boolean, ms = 3_000) => {
    const t = Date.now()
    while (!pred(got)) {
      if (Date.now() - t > ms) throw new Error(`timed out; got ${JSON.stringify(got)}`)
      await new Promise((r) => setTimeout(r, 20))
    }
    return got
  }
  return { res, got, pings, retries, until, ended: () => ended, close: () => ac.abort() }
}
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  await pool.query(`drop schema if exists qwoop cascade; drop schema if exists qwoop_meta cascade`)
  const c = await pool.connect()
  try {
    await migrateUp(c, await loadMigrations())
  } finally {
    c.release()
  }
  db = createDb(pool)
  await db.insertInto('market_assets').values([
    { asset_id: OCAT, name: 'Outside Cat', unit_name: 'OCAT', decimals: 8, total: (10n ** 17n).toString(), creator: A('C'), manager: null, clawback: null, freeze: null },
  ]).execute()
  for (const [asset, id, name] of [[KOI, 3n, 'Lucky Amber Koi'], [BAD, 4n, 'Bad']] as const) {
    await db.insertInto('launches').values({ factory_app_id: 7n, launch_id: id, asset_id: asset, creator: A('Q'), name, unit_name: name.slice(0, 3).toUpperCase(), url: '', creator_deposit: 0n, launch_round: 1n, launch_txid: `L${id}`, launched_at: new Date(), status: 'curve' }).execute()
  }
  await db.insertInto('moderation').values({ target: 'launch', target_id: BAD.toString(), action: 'hide', label: null, reason: 'test', moderator: A('M') }).execute()
  app = await buildApp({
    db,
    algorand: AlgorandClient.defaultLocalNet(),
    config: { origins: ['http://localhost:3000'], domain: 'qwoop.test', genesisHash: 'x', factoryAppIds: [7n], buybackAppId: 2n, tinymanAppId: 9n, secureCookies: false, ipSalt: 'test-salt', readCacheMs: 0 },
    stream: new StreamHub(db, { pollMs: 40, heartbeatMs: 200, maxPerIp: 2 }),
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
}, 60_000)

afterAll(async () => {
  await app?.close()
  await pool.end()
})

describe('/v1/stream', () => {
  it('refuses a query it cannot take, before opening anything', async () => {
    const r = await fetch(`${base}/v1/stream?topics=whales`)
    expect(r.status).toBe(400)
    expect(await r.json()).toMatchObject({ error: 'bad_request', message: expect.stringContaining('whales') })
    const id = await fetch(`${base}/v1/stream`, { headers: { 'last-event-id': 'abc' } })
    expect(id.status).toBe(400)
  })

  let lastId = ''
  it('sends live events with the SSE headers: trades from the minimum, creator trades, launches, locks; nothing hidden', async () => {
    const s = await open('/v1/stream?minAlgo=25', { origin: 'https://somebot.example' })
    expect(s.res.status).toBe(200)
    expect(s.res.headers.get('content-type')).toContain('text/event-stream')
    expect(s.res.headers.get('cache-control')).toBe('no-cache, no-transform')
    expect(s.res.headers.get('x-accel-buffering')).toBe('no')
    expect(s.res.headers.get('access-control-allow-origin')).toBe('*')
    await settle()

    await recordMarketTrade(db, trade({ algo_micro: 30_000_000n, tokens: 60n * 10n ** 8n }))
    await recordMarketTrade(db, trade({ algo_micro: 20_000_000n })) // under 25: left out of this stream
    await recordMarketTrade(db, trade({ asset_id: KOI, pool: A('P'), trader: A('Q'), side: 'sell', algo_micro: 6_000_000n, tokens: 1_000_000n, via: 'qwoop' })) // the creator, 6 ALGO
    await chain('Launched', { asset: KOI.toString(), creator: A('Q'), creatorBuy: '2000000', launchId: '3', factoryAppId: '7' })
    await chain('Traded', { asset: BAD.toString(), trader: A('T'), isBuy: true, algo: '90000000', tokens: '1' }) // hidden
    await chain('PoolSwap', { asset: KOI.toString() }) // not a stream event
    await chain('LockerLocked', { id: '9', owner: A('O'), asset: OCAT.toString(), amount: '100000000', unlockAt: '1798761600' })

    const got = await s.until((g) => g.length >= 4)
    await settle(200)
    expect(s.got.map((e) => e.event)).toEqual(['trade', 'creator.trade', 'launch.created', 'lock.created'])
    const [t, ct, l, k] = s.got
    expect(t!.data).toMatchObject({ v: 1, type: 'trade', txid: expect.any(String), data: { assetId: '501', unitName: 'OCAT', decimals: 8, side: 'buy', algo: '30', tokens: '60', priceAlgo: '0.5', venue: 'tinyman_v2', viaQwoopTerminal: false, url: 'https://qwoop.fun/m/501' } })
    expect(ct!.data).toMatchObject({ type: 'creator.trade', data: { assetId: '502', side: 'sell', algo: '6', isCreator: true, viaQwoopTerminal: true, url: 'https://qwoop.fun/t/502' } })
    expect(l!.data).toMatchObject({ type: 'launch.created', data: { assetId: '502', name: 'Lucky Amber Koi', creatorBuyAlgo: '2' } })
    expect(k!.data).toMatchObject({ type: 'lock.created', data: { lockId: '9', amount: '1', unlockAt: '2027-01-01T00:00:00.000Z' } })
    // ids only go forward
    const ids = got.map((e) => e.id!)
    expect(ids.every((id) => /^\d+-\d+$/.test(id))).toBe(true)
    lastId = ids[0]!
    s.close()
  })

  it('a reconnect with Last-Event-ID gets what it missed, then the live feed', async () => {
    await settle()
    const s = await open('/v1/stream?topics=trade,launch,lock', { 'last-event-id': lastId })
    await s.until((g) => g.length >= 2)
    expect(s.got.map((e) => e.event)).toEqual(['launch.created', 'lock.created'])
    await recordMarketTrade(db, trade({ algo_micro: 40_000_000n }))
    await s.until((g) => g.length >= 3)
    expect(s.got[2]!.data).toMatchObject({ type: 'trade', data: { algo: '40' } })
    s.close()
  })

  it('an id from before the oldest kept event gets a reset, with the round to resync from', async () => {
    await settle()
    const s = await open('/v1/stream?lastEventId=0-0')
    await s.until((g) => g.length >= 1)
    expect(s.got[0]).toMatchObject({ event: 'reset', data: { v: 1, type: 'reset', reason: 'too_old' } })
    s.close()
  })

  it('takes at most the set number of streams per address', async () => {
    await settle()
    const one = { 'x-forwarded-for': '10.9.9.9' }
    const a = await open('/v1/stream', one)
    const b = await open('/v1/stream', one)
    const c = await fetch(`${base}/v1/stream`, { headers: one })
    expect(c.status).toBe(429)
    expect(c.headers.get('retry-after')).toBe('10')
    a.close()
    b.close()
    await settle()
    const d = await open('/v1/stream', one)
    expect(d.res.status).toBe(200)
    d.close()
  })

  it('ends a stream itself before the host would, and the client resumes where it was', async () => {
    const hub = new StreamHub(db, { pollMs: 40, heartbeatMs: 50, maxAgeMs: 300 })
    const res = { writeHead() {}, write: () => true, end(s: string) { this.ended = s; this.writableEnded = true }, on() {}, destroy() {}, destroyed: false, writableEnded: false, ended: '' }
    await hub.open(res as never, 'x', { topics: new Set(['trade']), assets: null, minAlgoMicro: 25_000_000n }, null)
    await settle(500)
    expect(res.ended).toMatch(/^(id: \d+-\d+\n)?retry: \d+\n\n$/)
    hub.stop()
  })

  /** A response as the hub sees it, with what was written to it; `stuck`: the client reads nothing. */
  const fakeRes = (stuck = false) => {
    const on = new Map<string, () => void>()
    const r = {
      text: '', ends: 0, destroyed: false, writableEnded: false,
      writeHead() {},
      on(e: string, fn: () => void) { on.set(e, fn) },
      write(x: string) { r.text += x; return true },
      end(x: string) { r.ends++; r.text += x; r.writableEnded = true; if (!stuck) r.destroy() },
      destroy() { if (r.destroyed) return; r.destroyed = true; on.get('close')?.() },
      listens: (e: string) => on.has(e),
    }
    return r
  }
  const all = { topics: new Set(['trade'] as const), assets: null, minAlgoMicro: 25_000_000n }
  const hubWith = (o: StreamOptions = {}) => new StreamHub(db, { pollMs: 40, heartbeatMs: 40, ...o })

  it('a client that reads nothing is ended once, then cut: a second end would throw in the whole process', async () => {
    const hub = hubWith({ maxAgeMs: 100, slowMs: 300 })
    const res = fakeRes(true)
    await hub.open(res as never, 'stuck', all, null)
    expect(res.listens('error')).toBe(true)
    await settle(250)
    expect(res.ends).toBe(1)
    await settle(400)
    expect(res.ends).toBe(1)
    expect(res.destroyed).toBe(true)
    expect(hub.size).toBe(0)
    hub.stop()
  })

  it('a client gone before its stream opens takes no place', async () => {
    const hub = hubWith({ maxPerIp: 1, maxTotal: 1 })
    const res = fakeRes()
    res.destroyed = true
    await hub.open(res as never, 'gone', all, null)
    expect(hub.size).toBe(0)
    expect(hub.refuse('gone')).toBeNull()
    hub.stop()
  })

  it('streams still opening count in the total', async () => {
    const hub = hubWith({ maxTotal: 1 })
    const opening = hub.open(fakeRes() as never, 'a', all, null)
    expect(hub.refuse('b')).toMatchObject({ status: 503 })
    await opening
    hub.stop()
  })

  it('a stream opening while the server stops is ended too', async () => {
    const hub = hubWith()
    const res = fakeRes()
    const opening = hub.open(res as never, 'a', all, null)
    hub.stop()
    await opening
    expect(res.ends).toBe(1)
    expect(hub.size).toBe(0)
  })

  it('a quiet stream keeps getting its place, so coming back after hours of other events is no reset', async () => {
    await settle()
    // follows one token nothing happens to
    const s = await open('/v1/stream?assets=999')
    await settle(100)
    const first = s.pings.at(-1)!
    expect(first).toMatch(/^\d+-\d+$/)
    await recordMarketTrade(db, trade({ algo_micro: 40_000_000n }))
    await settle(500)
    expect(s.got).toEqual([])
    const place = s.pings.at(-1)!
    expect(place).not.toBe(first)
    s.close()
    await settle()
    const again = await open('/v1/stream?assets=999', { 'last-event-id': place })
    await settle(300)
    expect(again.got).toEqual([])
    again.close()
  })

  it('a place whose row was pruned is a reset even when every row left is recent, and the reset gives a new place', async () => {
    await settle()
    const s = await open('/v1/stream')
    await settle(100)
    const place = s.pings.at(-1)!
    s.close()
    await db.deleteFrom('outbox').where('id', '=', BigInt(place.split('-')[1]!)).execute()
    await recordMarketTrade(db, trade({ algo_micro: 40_000_000n }))
    // the oldest row left is from before that place: only the row itself tells
    const back = await open('/v1/stream', { 'last-event-id': place })
    await back.until((g) => g.length >= 1)
    expect(back.got[0]).toMatchObject({ event: 'reset', id: expect.stringMatching(/^\d+-\d+$/), data: { reason: 'too_old' } })
    back.close()
  })

  it('HEAD opens no stream', async () => {
    const port = (app.server.address() as AddressInfo).port
    const c = connect(port, '127.0.0.1')
    let head = ''
    c.on('data', (d) => (head += d.toString()))
    c.write('HEAD /v1/stream HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n')
    await settle(300)
    c.destroy()
    expect(head).toMatch(/^HTTP\/1\.1 404/)
  })

  it('on shutdown each stream is told when to come back', async () => {
    await settle()
    const s = await open('/v1/stream')
    await settle()
    await app.close()
    const t = Date.now()
    while (s.retries.length === 0 && Date.now() - t < 3_000) await settle(20)
    const r = s.retries[0]!
    expect(r).toBeGreaterThanOrEqual(3_000)
    expect(r).toBeLessThan(10_000)
  })
})
