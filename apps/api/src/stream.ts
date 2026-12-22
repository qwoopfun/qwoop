import { cursorText, outboxHead, outboxTimeAt, readOutbox, after, type OutboxCursor, type OutboxRow, type QwoopDb } from '@qwoop/db'
import { sql } from 'kysely'
import type { ServerResponse } from 'node:http'

/**
 * The public event stream for bots (GET /v1/stream, Server-Sent Events; Neon I, 21 Dec): confirmed
 * on-chain events only, read from the outbox the indexer writes in the same transaction as the data.
 * Launches (created, Window settled, curve completed, graduated), trades (Qwoop's curves and every
 * swap the Terminal indexes on Tinyman v2 and Pact, from 5 ALGO), the creator's own trades, and the
 * Qwoop Locker's locks, and every change of an ASA's manager, reserve, freeze or clawback. No key; amounts in whole units as plain decimal strings, as on the MCP server.
 *
 * One poller reads the outbox for every stream and fans out in memory. A reconnect with Last-Event-ID
 * gets what it missed, back to REPLAY_MS and REPLAY_MAX events; past that, an `event: reset` and the
 * bot resyncs over REST. Replays and polls run one after the other, so nothing falls between them.
 *
 * An `event: ping` gives each stream the feed's place (its id) when it moved, matching events or not.
 * Without it a stream of a quiet token would come back with an id hours old and get a reset for
 * nothing. A ping carries data because several SSE clients keep only the ids of blocks that have some.
 */

export const STREAM_TOPICS = ['launch', 'trade', 'creator', 'lock', 'asset'] as const
export type StreamTopic = (typeof STREAM_TOPICS)[number]

/** The outbox's own floor (packages/db market.ts): no swap under it is ever published. */
export const DUST_ALGO_MICRO = 5_000_000n
/** A stream of every token's trades (no `assets`) starts here and cannot go below FIREHOSE_MIN. */
export const FIREHOSE_DEFAULT_MICRO = 25_000_000n
export const FIREHOSE_MIN_MICRO = 10_000_000n
export const MAX_ASSETS = 50

const SITE = 'https://qwoop.fun'
/** Qwoop's launches are all minted with 6 decimals (packages/curve). */
const LAUNCH_DECIMALS = 6

export interface StreamFilter {
  topics: ReadonlySet<StreamTopic>
  /** Only these assets; null for all. */
  assets: ReadonlySet<string> | null
  /** Trades under this many microALGO are left out (creator trades too, down to the dust floor). */
  minAlgoMicro: bigint
}

const ALGO = /^\d{1,12}(\.\d{1,6})?$/

/** The query of GET /v1/stream, checked; a message on anything it cannot take. */
export function parseStreamQuery(q: Record<string, unknown>): { ok: true; filter: StreamFilter } | { ok: false; message: string } {
  const one = (k: string) => (typeof q[k] === 'string' ? (q[k] as string).trim() : q[k] === undefined ? undefined : null)
  const known = new Set(['topics', 'assets', 'minAlgo', 'lastEventId'])
  for (const k of Object.keys(q)) if (!known.has(k)) return { ok: false, message: `unknown parameter: ${k}` }
  const t = one('topics')
  if (t === null) return { ok: false, message: 'topics: one comma-separated list' }
  const topics = new Set<StreamTopic>()
  for (const x of (t ?? STREAM_TOPICS.join(',')).split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!(STREAM_TOPICS as readonly string[]).includes(x)) return { ok: false, message: `unknown topic: ${x.slice(0, 20)} (topics: ${STREAM_TOPICS.join(', ')})` }
    topics.add(x as StreamTopic)
  }
  if (topics.size === 0) return { ok: false, message: 'topics: at least one' }
  const a = one('assets')
  if (a === null) return { ok: false, message: 'assets: one comma-separated list' }
  let assets: Set<string> | null = null
  if (a !== undefined && a !== '') {
    const ids = a.split(',').map((s) => s.trim()).filter(Boolean)
    if (ids.length > MAX_ASSETS) return { ok: false, message: `assets: at most ${MAX_ASSETS}` }
    for (const id of ids) if (!/^\d{1,20}$/.test(id) || BigInt(id) >= 2n ** 64n) return { ok: false, message: `assets: not an asset id: ${id.slice(0, 24)}` }
    assets = new Set(ids.map((id) => BigInt(id).toString()))
  }
  const m = one('minAlgo')
  if (m === null) return { ok: false, message: 'minAlgo: one number' }
  const floor = assets === null ? FIREHOSE_MIN_MICRO : DUST_ALGO_MICRO
  let minAlgoMicro = assets === null ? FIREHOSE_DEFAULT_MICRO : DUST_ALGO_MICRO
  if (m !== undefined && m !== '') {
    if (!ALGO.test(m)) return { ok: false, message: 'minAlgo: ALGO as a plain decimal, for example 25 or 12.5' }
    const [w, f = ''] = m.split('.')
    minAlgoMicro = BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, '0'))
    if (minAlgoMicro < floor) return { ok: false, message: `minAlgo: at least ${Number(floor) / 1e6} ${assets === null ? 'for every token (name up to 50 assets to go down to 5)' : ''}`.trim() }
  }
  return { ok: true, filter: { topics, assets, minAlgoMicro } }
}

/** What the stream says about an asset, read once and kept a while. */
export interface AssetInfo {
  name: string
  unitName: string
  /** Null while the Terminal has not read the asset's parameters yet. */
  decimals: number | null
  creator: string | null
  launched: boolean
  /** Hidden by moderation: its events are left out. */
  hidden: boolean
  /** Destroyed on chain: only that is told. */
  deleted?: boolean
}

/** One event as the stream sends it, before the filter of each stream. */
export interface StreamEvent {
  type: string
  topic: Exclude<StreamTopic, 'creator'>
  assetId: string | null
  algoMicro: bigint | null
  isCreator: boolean
  body: { v: 1; type: string; round: number | null; ts: string | null; txid: string | null; inner: string | null; data: Record<string, unknown> }
}

/** `v` base units in whole units of `decimals`, a plain decimal string; null when unknown. */
export function wholeUnits(v: unknown, decimals: number | null): string | null {
  if (decimals === null || (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'bigint')) return null
  const s = String(v)
  if (!/^\d+$/.test(s)) return null
  if (decimals === 0) return BigInt(s).toString()
  const p = s.padStart(decimals + 1, '0')
  const w = p.slice(0, -decimals).replace(/^0+(?=\d)/, '')
  const f = p.slice(-decimals).replace(/0+$/, '')
  return f ? `${w}.${f}` : w
}

/** `num / den` as a plain decimal with up to `scale` decimals (trailing zeros cut); null when den is 0. */
export function ratio(num: bigint, den: bigint, scale = 18): string | null {
  if (den <= 0n || num < 0n) return null
  const q = (num * 10n ** BigInt(scale)) / den
  return wholeUnits(q, scale)
}

const big = (v: unknown): bigint | null => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : null)
const isoOf = (v: unknown): string | null => {
  const d = typeof v === 'string' ? new Date(v) : null
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null
}
const secondsIso = (v: unknown): string | null => {
  const n = big(v)
  return n === null || n > 253_402_300_799n ? null : new Date(Number(n) * 1000).toISOString()
}
const pageOf = (assetId: string, info: AssetInfo | undefined) => `${SITE}/${info?.launched ? 't' : 'm'}/${assetId}`

/** The assets an outbox row is about (to read their details before mapping it). */
export function assetsOf(row: OutboxRow): string[] {
  const p = row.payload
  const a = str(p.assetId) ?? str(p.asset)
  return a !== null && /^\d+$/.test(a) ? [a] : []
}

/**
 * An outbox row as stream events: none for a row the stream does not carry (or of a hidden asset),
 * otherwise one. `lockAsset` names the asset of a lock that is extended (the event has only the lock id).
 */
export function toEvents(row: OutboxRow, info: (assetId: string) => AssetInfo | undefined, lockAsset?: (lockId: string) => string | undefined): StreamEvent[] {
  const p = row.payload
  const round = big(p.round)
  // a swap made by a contract is named "<txid>/inner/<n>" in our tables: the stream gives the transaction an
  // explorer finds, and the inner one's place apart
  const [txid = null, inner = null] = (str(p.txid) ?? '').split('/inner/')
  const head = { round: round === null || round > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(round), ts: isoOf(p.time), txid: txid || null, inner }
  const name = row.topic.startsWith('chain.') ? row.topic.slice(6) : row.topic
  const ev = (type: string, topic: StreamEvent['topic'], assetId: string, data: Record<string, unknown>, algoMicro: bigint | null = null, isCreator = false): StreamEvent[] => {
    const i = info(assetId)
    if (i?.hidden || (i?.deleted && topic !== 'asset')) return []
    return [{ type, topic, assetId, algoMicro, isCreator, body: { v: 1, type, ...head, data: { assetId, ...data, url: pageOf(assetId, i) } } }]
  }
  const launchRef = { launchId: str(p.launchId), factoryAppId: str(p.factoryAppId) }

  if (name === 'market.trade' || name === 'Traded' || name === 'CreatorBought') {
    const assetId = str(p.assetId) ?? str(p.asset)
    if (assetId === null) return []
    const i = info(assetId)
    const curve = name !== 'market.trade'
    const decimals = curve ? LAUNCH_DECIMALS : (i?.decimals ?? null)
    const algo = big(p.algo)
    const tokens = big(p.tokens)
    const side = curve ? (name === 'CreatorBought' || p.isBuy === true ? 'buy' : 'sell') : p.side === 'sell' ? 'sell' : 'buy'
    const trader = str(p.trader) ?? str(p.creator)
    const isCreator = name === 'CreatorBought' || (trader !== null && i?.creator === trader)
    const price = algo !== null && tokens !== null && tokens > 0n && decimals !== null ? ratio(algo * 10n ** BigInt(decimals), tokens * 1_000_000n) : null
    return ev('trade', 'trade', assetId, {
      name: i?.name ?? null,
      unitName: i?.unitName ?? null,
      decimals,
      side,
      algo: wholeUnits(algo, 6),
      tokens: wholeUnits(tokens, decimals),
      priceAlgo: price,
      venue: curve ? 'qwoop_curve' : p.amm === 'pact' ? 'pact' : 'tinyman_v2',
      viaQwoopTerminal: curve || p.via === 'qwoop',
      trader,
      isCreator,
      ...(curve ? launchRef : {}),
    }, algo, isCreator)
  }
  if (name === 'market.asset_changed') {
    const id = str(p.assetId)
    if (id === null) return []
    const i = info(id)
    // null in `to` is final: the protocol never lets that address be set again
    return ev('asset.changed', 'asset', id, { name: i?.name ?? null, unitName: i?.unitName ?? null, field: str(p.field), from: str(p.from), to: str(p.to), sender: str(p.sender) })
  }
  const assetId = str(p.asset)
  switch (name) {
    case 'Launched': {
      if (assetId === null) return []
      const i = info(assetId)
      return ev('launch.created', 'launch', assetId, { ...launchRef, name: i?.name ?? null, unitName: i?.unitName ?? null, creator: str(p.creator), creatorBuyAlgo: wholeUnits(big(p.creatorBuy), 6) })
    }
    case 'WindowSettled':
      return assetId === null ? [] : ev('launch.window_settled', 'launch', assetId, { ...launchRef, deposits: big(p.deposits)?.toString() ?? null, algoSpent: wholeUnits(big(p.algoSpent), 6), tokens: wholeUnits(big(p.tokens), LAUNCH_DECIMALS), refundAlgo: wholeUnits(big(p.refund), 6) })
    case 'CurveCompleted':
      return assetId === null ? [] : ev('launch.curve_completed', 'launch', assetId, { ...launchRef })
    case 'Graduated':
      return assetId === null ? [] : ev('launch.graduated', 'launch', assetId, { ...launchRef, pool: str(p.pool), lpAsset: str(p.lpAsset), poolAlgo: wholeUnits(big(p.poolAlgo), 6), poolTokens: wholeUnits(big(p.poolTokens), LAUNCH_DECIMALS) })
    case 'LockerLocked':
    case 'LockerUnlocked': {
      if (assetId === null) return []
      const d = info(assetId)?.decimals ?? null
      const type = name === 'LockerLocked' ? 'lock.created' : 'lock.unlocked'
      return ev(type, 'lock', assetId, { lockId: str(p.id), owner: str(p.owner), amount: wholeUnits(big(p.amount), d), ...(name === 'LockerLocked' ? { unlockAt: secondsIso(p.unlockAt) } : {}) })
    }
    case 'LockerExtended': {
      const lockId = str(p.id)
      const a = lockId === null ? undefined : lockAsset?.(lockId)
      if (a === undefined) return []
      return ev('lock.extended', 'lock', a, { lockId, owner: str(p.owner), unlockAt: secondsIso(p.unlockAt), previousUnlockAt: secondsIso(p.previousUnlockAt) })
    }
    default:
      return []
  }
}

/** The events of `e` one stream gets: the event itself if its filter takes it, and `creator.trade` for a creator's trade. */
export function forStream(f: StreamFilter, e: StreamEvent): Array<StreamEvent['body']> {
  if (f.assets !== null && (e.assetId === null || !f.assets.has(e.assetId))) return []
  const out: Array<StreamEvent['body']> = []
  if (e.topic === 'trade') {
    const algo = e.algoMicro ?? 0n
    if (f.topics.has('trade') && algo >= f.minAlgoMicro) out.push(e.body)
    // a creator's trade: those who follow creators get it from the dust floor, with the same txid
    if (e.isCreator && f.topics.has('creator') && algo >= DUST_ALGO_MICRO) out.push({ ...e.body, type: 'creator.trade' })
    return out
  }
  if (f.topics.has(e.topic)) out.push(e.body)
  return out
}

interface Client {
  res: ServerResponse
  ip: string
  filter: StreamFilter
  /** Set while the socket's buffer is full: a stream that stays full is dropped. */
  blockedSince: number | null
  /** Counted in perIp until it closes. */
  counted: boolean
  /** When we close it ourselves, before the host's own cut (Railway ends any HTTP request at 15 minutes). */
  endAt: number
  /** Ended by us (end()): nothing may be written after that. */
  ended: boolean
  /** The last place it was given, as an event's id or a ping's. */
  place: string | null
}

export interface StreamOptions {
  pollMs?: number
  heartbeatMs?: number
  maxTotal?: number
  maxPerIp?: number
  replayMs?: number
  replayMax?: number
  /** A stream whose buffer stays full this long is closed. */
  slowMs?: number
  /** Asset details are read again after this long (a moderation decision shows within it). */
  infoMs?: number
  /** A stream is ended (and the client comes back with Last-Event-ID) after about this long. */
  maxAgeMs?: number
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
  connection: 'keep-alive',
  // public data, no cookie: any page may read it (EventSource sends no credentials by default)
  'access-control-allow-origin': '*',
}

export class StreamHub {
  private readonly clients = new Set<Client>()
  private readonly perIp = new Map<string, number>()
  /** Every stream not closed yet, those still opening included. */
  private held = 0
  private readonly info = new Map<string, { at: number; v: AssetInfo }>()
  private readonly lockAssets = new Map<string, string>()
  private cursor: OutboxCursor | null = null
  private timer: NodeJS.Timeout | null = null
  private beat: NodeJS.Timeout | null = null
  private polling: Promise<void> | null = null
  /** Polls and replays run one after the other on this chain. */
  private chain: Promise<void> = Promise.resolve()
  private stopped = false
  private readonly o: Required<StreamOptions>

  constructor(private readonly db: QwoopDb, o: StreamOptions = {}) {
    this.o = {
      pollMs: o.pollMs ?? 1_000,
      heartbeatMs: o.heartbeatMs ?? 15_000,
      maxTotal: o.maxTotal ?? 300,
      maxPerIp: o.maxPerIp ?? 3,
      replayMs: o.replayMs ?? 2 * 3_600_000,
      replayMax: o.replayMax ?? 1_000,
      slowMs: o.slowMs ?? 10_000,
      infoMs: o.infoMs ?? 10 * 60_000,
      maxAgeMs: o.maxAgeMs ?? 14 * 60_000,
    }
  }

  get size(): number {
    return this.clients.size
  }

  /** Why a new stream from `ip` would be refused, or null when it may open. */
  refuse(ip: string): { status: 429 | 503; message: string } | null {
    if (this.stopped || this.held >= this.o.maxTotal) return { status: 503, message: 'The stream is full right now: try again in a minute.' }
    if ((this.perIp.get(ip) ?? 0) >= this.o.maxPerIp) return { status: 429, message: `At most ${this.o.maxPerIp} streams per address: close one first.` }
    return null
  }

  private run(fn: () => Promise<void>): Promise<void> {
    const p = this.chain.then(fn)
    this.chain = p.catch(() => undefined)
    return p
  }

  /** Opens a stream on a response that is the hub's from now on (the route hijacked it). */
  async open(res: ServerResponse, ip: string, filter: StreamFilter, last: OutboxCursor | null): Promise<void> {
    // gone before it opened: its 'close' has passed, so nothing would ever give the place back
    if (res.destroyed) return
    const c: Client = { res, ip, filter, blockedSince: null, counted: true, ended: false, place: null, endAt: Date.now() + this.o.maxAgeMs - Math.floor(Math.random() * this.o.maxAgeMs * 0.1) }
    res.writeHead(200, SSE_HEADERS)
    res.write(`retry: 5000\n: qwoop event stream. Confirmed on-chain events only; no mempool, no priority lane.\n\n`)
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1)
    this.held++
    let open = true
    res.on('close', () => {
      open = false
      this.drop(c)
    })
    // an 'error' nobody listens for would take the whole process down; 'close' does the cleaning
    res.on('error', () => undefined)
    res.on('drain', () => {
      c.blockedSince = null
    })
    this.start()
    await this.run(async () => {
      if (!open) return
      const from = (this.cursor ??= await outboxHead(this.db))
      if (last !== null && !this.stopped) await this.replay(c, last, from)
      if (!open) return
      // stopped while it was opening: stop() did not see it
      if (this.stopped) return this.end(c, 3_000, 7_000)
      this.clients.add(c)
      this.ping(c)
    })
  }

  /** What `c` missed since `last`, up to where the live feed is; a reset when that is too far back. */
  private async replay(c: Client, last: OutboxCursor, upTo: OutboxCursor): Promise<void> {
    if (!after(upTo, last)) {
      // nothing since (or a place this server never gave out): live from here
      if (after(last, upTo)) await this.reset(c, 'unknown_event_id')
      return
    }
    const seen = await outboxTimeAt(this.db, last)
    if (seen === null || seen.getTime() < Date.now() - this.o.replayMs) return this.reset(c, 'too_old')
    const rows = await readOutbox(this.db, last, this.o.replayMax + 1, { upTo })
    if (rows.length > this.o.replayMax) return this.reset(c, 'too_many')
    await this.load(rows)
    for (const row of rows) this.deliver([c], row)
  }

  private async reset(c: Client, reason: string): Promise<void> {
    const s = await this.db.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirst()
    const body = { v: 1, type: 'reset', reason, currentRound: s ? Number(s.last_round) : null, resync: 'https://api.qwoop.fun/v1/trades/recent' }
    const at = this.placeText()
    if (at !== null) c.place = at
    this.write(c, `${at === null ? '' : `id: ${at}\n`}event: reset\ndata: ${JSON.stringify(body)}\n\n`)
  }

  private start(): void {
    if (this.timer) return
    // a poll in flight when the last stream closed may have set it since: old by now
    this.cursor = null
    this.timer = setInterval(() => void this.poll(), this.o.pollMs)
    this.beat = setInterval(() => this.heartbeat(), this.o.heartbeatMs)
  }

  private pause(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.beat) clearInterval(this.beat)
    this.timer = null
    this.beat = null
    // nobody listens: the next stream starts from the newest row
    this.cursor = null
  }

  /** One read of what committed since the last; public for the tests. */
  poll(): Promise<void> {
    // one at a time: with a slow database, ticks would pile up on the chain
    if (this.polling) return this.polling
    const p = this.run(async () => {
      if (this.clients.size === 0) return
      for (let i = 0; i < 10; i++) {
        if (this.cursor === null) return
        const rows = await readOutbox(this.db, this.cursor, 500)
        if (rows.length === 0) return
        await this.load(rows)
        for (const row of rows) {
          this.cursor = { xid: row.xid, id: row.id }
          this.deliver([...this.clients], row)
        }
        if (rows.length < 500) return
      }
    })
      .catch(() => undefined) // the next tick tries again; a dead database shows in /status
      .finally(() => {
        this.polling = null
      })
    this.polling = p
    return p
  }

  /** Reads the details of the assets (and locks) of `rows` that are not known yet, in two queries at most. */
  private async load(rows: readonly OutboxRow[]): Promise<void> {
    // emptied before the reads, never after: every asset of these rows must be known when they are sent (hidden ones too)
    if (this.info.size > 50_000) this.info.clear()
    if (this.lockAssets.size > 50_000) this.lockAssets.clear()
    const now = Date.now()
    const want = new Set<string>()
    const locks = new Set<string>()
    for (const r of rows) {
      for (const a of assetsOf(r)) {
        const k = this.info.get(a)
        if (k === undefined || now - k.at > this.o.infoMs) want.add(a)
      }
      if (r.topic === 'chain.LockerExtended') {
        const id = str(r.payload.id)
        if (id !== null && /^\d+$/.test(id) && !this.lockAssets.has(id)) locks.add(id)
      }
    }
    if (locks.size > 0) {
      const ls = await this.db.selectFrom('locks').select(['lock_id', 'asset_id']).where('lock_id', 'in', [...locks].map(BigInt)).execute()
      for (const l of ls) {
        this.lockAssets.set(l.lock_id.toString(), l.asset_id.toString())
        const a = l.asset_id.toString()
        if (!this.info.has(a)) want.add(a)
      }
    }
    if (want.size === 0) return
    const ids = [...want].map(BigInt)
    const r = await sql<{ asset_id: string; name: string | null; unit_name: string | null; decimals: number | null; creator: string | null; launched: boolean; hidden: boolean; deleted: boolean }>`
      select x.asset_id::text as asset_id, coalesce(l.name, a.name) as name, coalesce(l.unit_name, a.unit_name) as unit_name,
        case when l.asset_id is not null then ${LAUNCH_DECIMALS} else a.decimals end as decimals,
        coalesce(l.creator, a.creator) as creator, (l.asset_id is not null) as launched,
        coalesce(a.deleted, false) as deleted, (exists (
          select 1 from (
            select m.action from qwoop.moderation m
            where m.target = 'launch' and m.target_id = x.asset_id::text and m.action in ('hide', 'unhide')
            order by m.created_at desc limit 1
          ) last where last.action = 'hide')) as hidden
      from unnest(${ids}::bigint[]) as x(asset_id)
      left join qwoop.launches l on l.asset_id = x.asset_id
      left join qwoop.market_assets a on a.asset_id = x.asset_id`.execute(this.db)
    for (const row of r.rows) {
      const v: AssetInfo = { name: row.name ?? '', unitName: row.unit_name ?? '', decimals: row.decimals, creator: row.creator, launched: row.launched, hidden: row.hidden, deleted: row.deleted }
      // an asset whose parameters are not read yet is asked again on its next event
      this.info.set(row.asset_id, { at: v.decimals === null ? 0 : now, v })
    }
  }

  private deliver(to: readonly Client[], row: OutboxRow): void {
    const events = toEvents(row, (a) => this.info.get(a)?.v, (id) => this.lockAssets.get(id))
    if (events.length === 0) return
    const id = cursorText({ xid: row.xid, id: row.id })
    for (const c of to) {
      for (const e of events) {
        for (const body of forStream(c.filter, e)) {
          c.place = id
          this.write(c, `id: ${id}\nevent: ${body.type}\ndata: ${JSON.stringify(body)}\n\n`)
        }
      }
    }
  }

  /** Where the feed is, as an id; null before the outbox has any row. */
  private placeText(): string | null {
    return this.cursor === null || this.cursor.xid === '0' ? null : cursorText(this.cursor)
  }

  /** Gives the stream the feed's place when it moved since its last id (everything up to it was looked at); false when it did not. */
  private ping(c: Client): boolean {
    const at = this.placeText()
    if (at === null || at === c.place) return false
    c.place = at
    this.write(c, `id: ${at}\nevent: ping\ndata: {"v":1,"type":"ping"}\n\n`)
    return true
  }

  /** Ends a stream cleanly, once, with when to come back; one that does not take even that is cut after slowMs. */
  private end(c: Client, minMs: number, spreadMs: number): void {
    if (c.ended || c.res.destroyed || c.res.writableEnded) return
    c.ended = true
    c.res.end(`retry: ${minMs + Math.floor(Math.random() * spreadMs)}\n\n`)
    setTimeout(() => {
      if (!c.res.destroyed) c.res.destroy()
    }, this.o.slowMs).unref()
  }

  private write(c: Client, s: string): void {
    if (c.ended || c.res.destroyed || c.res.writableEnded) return
    if (!c.res.write(s) && c.blockedSince === null) c.blockedSince = Date.now()
  }

  private heartbeat(): void {
    const now = Date.now()
    for (const c of this.clients) {
      // a stream that reads nothing fills our memory: closed once its buffer stays full
      if (c.blockedSince !== null && now - c.blockedSince > this.o.slowMs) {
        c.res.destroy()
        continue
      }
      // ended by us, cleanly, before the host cuts it: the client is back in a second, loses nothing
      if (now > c.endAt) {
        this.end(c, 500, 1_500)
        continue
      }
      if (!this.ping(c)) this.write(c, ': hb\n\n')
    }
  }

  private drop(c: Client): void {
    this.clients.delete(c)
    if (c.counted) {
      c.counted = false
      this.held--
      const n = (this.perIp.get(c.ip) ?? 1) - 1
      if (n <= 0) this.perIp.delete(c.ip)
      else this.perIp.set(c.ip, n)
    }
    if (this.held === 0) this.pause()
  }

  /** On shutdown: each stream is told to come back after its own few seconds, so they do not all return at once. */
  stop(): void {
    this.stopped = true
    for (const c of this.clients) this.end(c, 3_000, 7_000)
    this.clients.clear()
    this.pause()
  }
}
