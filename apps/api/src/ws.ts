import { outboxHead, readOutbox, type OutboxCursor, type QwoopDb } from '@qwoop/db'
import type { WebSocket } from 'ws'
import { toJson } from './json.js'
import type { LaunchRef } from './launch.js'
import { getLaunch } from './views.js'

const MAX_PER_IP = 5
/** All connections together: past this the API sheds new sockets (the page falls back to polling). */
const MAX_TOTAL = 5_000
/** A launch's snapshot is shared by everyone who subscribes within this long. */
const SNAPSHOT_TTL_MS = 1_000
const MAX_CHANNELS = 20
/** Client messages per second (token bucket). */
const MSG_RATE = 10
/** Snapshot reads that miss the shared cache, per IP: a burst, then this many per second. */
const SNAP_BURST = 10
const SNAP_RATE = 2
const PING_MS = 25_000
/** A client whose send buffer grows past this is too slow and is dropped. */
const MAX_BUFFERED = 1 << 20
/** The outbox is read this often while anyone is connected (one indexed query; nothing when idle). */
const POLL_MS = 1_000
/** `launch:<factory>:<id>`, or the older `launch:<id>` (a launch of the current factory). */
const CHANNEL = /^(round|feed|launch:\d{1,20}(:\d{1,20})?)$/
/** Events that matter to the feed (new tokens, Window results, graduations). */
const FEED_EVENTS = new Set(['Launched', 'WindowSettled', 'CurveCompleted', 'Graduated'])

interface Client {
  socket: WebSocket
  ip: string
  channels: Set<string>
  tokens: number
  last: number
  alive: boolean
}

/**
 * The live channels: `round`, `feed` and `launch:<factory>:<id>` (each factory numbers its launches
 * from 0). `launch:<id>` still works and means a launch of the current factory, for clients written
 * before a second factory existed; events of the current factory's launches go to both names.
 * A client sends `{op:'sub', ch}` / `{op:'unsub', ch}`; a `launch:` subscription answers with a
 * snapshot (the launch and its last 50 trades), then deltas as the indexer commits them. Deltas
 * come from qwoop.outbox, read by its (xid, id) cursor (packages/db outbox.ts; the Terminal's trades are
 * skipped here, they are for the event stream): the indexer writes it in the same transaction as the
 * data, so nothing is published that was rolled back, and no Redis is needed for one API instance.
 * The submit route also pushes a "confirmed" message straight away (the fast path), before the
 * indexer has the block. Each message carries `seq`; after a gap the client refetches over REST.
 */
export class LiveHub {
  private readonly clients = new Set<Client>()
  private readonly perIp = new Map<string, number>()
  /** Per-IP budget for snapshot reads that reach the database (a token bucket shared by its sockets). */
  private readonly snapBudget = new Map<string, { tokens: number; last: number }>()
  private cursor: OutboxCursor | null = null
  /** Moves whenever the indexer committed something new (a public read cache keys on it). */
  version = 0
  private lastRound: bigint | null = null
  private seq = 0
  private timer: NodeJS.Timeout | null = null
  private pinger: NodeJS.Timeout | null = null
  private polling = false
  /** The first read after the hub wakes up: it fixes the cursor, so snapshots wait for it. */
  private ready: Promise<void> = Promise.resolve()

  constructor(
    private readonly db: QwoopDb,
    private readonly origins: readonly string[],
    private readonly pollMs = POLL_MS,
    /** The factory a bare `launch:<id>` names. */
    private readonly currentFactory = 0n,
    /** The factories whose launches can be subscribed to; empty means any. */
    private readonly factories: readonly bigint[] = [],
  ) {}

  connect(socket: WebSocket, ip: string, origin: string | undefined): void {
    if (origin !== undefined && !this.origins.includes(origin)) {
      socket.close(1008, 'origin not allowed')
      return
    }
    const n = this.perIp.get(ip) ?? 0
    if (n >= MAX_PER_IP || this.clients.size >= MAX_TOTAL) {
      socket.close(1013, 'too many connections')
      return
    }
    this.perIp.set(ip, n + 1)
    const c: Client = { socket, ip, channels: new Set(), tokens: MSG_RATE, last: Date.now(), alive: true }
    this.clients.add(c)
    this.start()

    socket.on('pong', () => {
      c.alive = true
    })
    socket.on('message', (data, isBinary) => void this.onMessage(c, data.toString(), isBinary))
    socket.on('close', () => this.drop(c))
    socket.on('error', () => this.drop(c))
    this.send(c, { type: 'hello', round: this.lastRound })
  }

  get size(): number {
    return this.clients.size
  }

  private drop(c: Client): void {
    if (!this.clients.delete(c)) return
    const n = (this.perIp.get(c.ip) ?? 1) - 1
    if (n <= 0) this.perIp.delete(c.ip)
    else this.perIp.set(c.ip, n)
    if (this.clients.size === 0) this.pause()
  }

  private async onMessage(c: Client, text: string, isBinary: boolean): Promise<void> {
    const now = Date.now()
    c.tokens = Math.min(MSG_RATE, c.tokens + ((now - c.last) / 1000) * MSG_RATE)
    c.last = now
    if (c.tokens < 1) {
      c.socket.close(1008, 'too many messages')
      return
    }
    c.tokens -= 1
    if (isBinary || text.length > 512) return this.send(c, { type: 'error', error: 'bad_message' })
    let msg: { op?: unknown; ch?: unknown }
    try {
      msg = JSON.parse(text) as { op?: unknown; ch?: unknown }
    } catch {
      return this.send(c, { type: 'error', error: 'bad_message' })
    }
    if (msg.op === 'ping') return this.send(c, { type: 'pong' })
    const ch = typeof msg.ch === 'string' ? msg.ch : ''
    if (!CHANNEL.test(ch)) return this.send(c, { type: 'error', error: 'bad_channel' })
    if (msg.op === 'unsub') {
      c.channels.delete(ch)
      return this.send(c, { type: 'unsubscribed', ch })
    }
    if (msg.op !== 'sub') return this.send(c, { type: 'error', error: 'bad_op' })
    // subscribing again is a no-op: no second snapshot, no second query
    if (c.channels.has(ch)) return this.send(c, { type: 'subscribed', ch, seq: this.seq })
    if (c.channels.size >= MAX_CHANNELS) return this.send(c, { type: 'error', error: 'too_many_channels' })
    let k: LaunchRef | null = null
    if (ch.startsWith('launch:')) {
      const parts = ch.slice(7).split(':')
      k = parts.length === 2 ? { factory: BigInt(parts[0]!), launchId: BigInt(parts[1]!) } : { factory: this.currentFactory, launchId: BigInt(parts[0]!) }
      // a factory we don't serve has no launches: answer without touching the database
      if (this.factories.length > 0 && !this.factories.includes(k.factory)) return this.send(c, { type: 'error', ch, error: 'launch_not_found' })
    }
    c.channels.add(ch)
    this.send(c, { type: 'subscribed', ch, seq: this.seq })
    if (k !== null) await this.snapshot(c, ch, k)
  }

  private readonly snapshots = new Map<string, { at: number; data: Promise<{ launch: unknown; trades: unknown } | null> }>()

  private async snapshot(c: Client, ch: string, k: LaunchRef): Promise<void> {
    try {
      // after the cursor is set: every event after the snapshot then arrives as a delta
      await this.ready
      const seq = this.seq
      const now = Date.now()
      const key = `${k.factory}:${k.launchId}`
      let cached = this.snapshots.get(key)
      if (cached === undefined || now - cached.at > SNAPSHOT_TTL_MS) {
        // a read that reaches the database spends the IP's budget; sub/unsub loops over fresh ids stop here
        if (!this.spendSnapshot(c.ip, now)) {
          c.channels.delete(ch)
          return this.send(c, { type: 'error', ch, error: 'slow_down' })
        }
        cached = { at: now, data: this.readSnapshot(k) }
        this.snapshots.set(key, cached)
        if (this.snapshots.size > 2_000) for (const [k, v] of this.snapshots) if (now - v.at > SNAPSHOT_TTL_MS) this.snapshots.delete(k)
      }
      const data = await cached.data
      if (data === null) return this.send(c, { type: 'error', ch, error: 'launch_not_found' })
      this.send(c, { type: 'snapshot', ch, seq, ...data })
    } catch {
      this.snapshots.delete(`${k.factory}:${k.launchId}`)
      this.send(c, { type: 'error', ch, error: 'snapshot_failed' })
    }
  }

  private spendSnapshot(ip: string, now: number): boolean {
    const b = this.snapBudget.get(ip) ?? { tokens: SNAP_BURST, last: now }
    b.tokens = Math.min(SNAP_BURST, b.tokens + ((now - b.last) / 1000) * SNAP_RATE)
    b.last = now
    if (b.tokens < 1) {
      this.snapBudget.set(ip, b)
      return false
    }
    b.tokens -= 1
    this.snapBudget.set(ip, b)
    if (this.snapBudget.size > 10_000) for (const [k, v] of this.snapBudget) if (now - v.last > 60_000) this.snapBudget.delete(k)
    return true
  }

  protected async readSnapshot(k: LaunchRef): Promise<{ launch: unknown; trades: unknown } | null> {
    {
      const launch = await getLaunch(this.db, k)
      if (launch === undefined) return null
      const trades = await this.db
        .selectFrom('trades')
        .select(['txid', 'event_index', 'trader', 'side', 'algo_micro', 'tokens', 'price_after', 'phase', 'via', 'round', 'block_time'])
        .where('factory_app_id', '=', k.factory)
        .where('launch_id', '=', k.launchId)
        .orderBy('round', 'desc')
        .orderBy('intra_round_offset', 'desc')
        .limit(50)
        .execute()
      return { launch, trades }
    }
  }

  private send(c: Client, msg: unknown): void {
    if (c.socket.readyState !== 1) return
    if (c.socket.bufferedAmount > MAX_BUFFERED) {
      c.socket.terminate()
      this.drop(c)
      return
    }
    c.socket.send(toJson(msg))
  }

  private broadcast(ch: string, msg: Record<string, unknown>): void {
    const text = toJson({ ...msg, ch, seq: ++this.seq })
    for (const c of this.clients) {
      if (!c.channels.has(ch) || c.socket.readyState !== 1) continue
      this.write(c, text)
    }
  }

  /** A launch's message, to its `launch:<factory>:<id>` channel and, on the current factory, to `launch:<id>`. */
  private toLaunch(k: LaunchRef, msg: Record<string, unknown>): void {
    const full = `launch:${k.factory}:${k.launchId}`
    const bare = k.factory === this.currentFactory ? `launch:${k.launchId}` : null
    const seq = ++this.seq
    const texts = new Map<string, string>()
    for (const c of this.clients) {
      if (c.socket.readyState !== 1) continue
      // a client on both names gets the message once, on the full one
      const ch = c.channels.has(full) ? full : bare !== null && c.channels.has(bare) ? bare : null
      if (ch === null) continue
      let text = texts.get(ch)
      if (text === undefined) texts.set(ch, (text = toJson({ ...msg, ch, seq })))
      this.write(c, text)
    }
  }

  /** Drops a client whose send buffer is past MAX_BUFFERED instead of queueing more. */
  private write(c: Client, text: string): void {
    if (c.socket.bufferedAmount > MAX_BUFFERED) {
      c.socket.terminate()
      this.drop(c)
      return
    }
    c.socket.send(text)
  }

  /** The fast path: a group the API just saw confirmed, before the indexer has the block. */
  fast(k: LaunchRef, payload: Record<string, unknown>): void {
    this.version++
    this.toLaunch(k, { type: 'confirmed', ...payload })
  }

  private start(): void {
    if (this.timer !== null) return
    // a poll in flight when the last client left may have set it since: old by now, and its events with it
    this.cursor = null
    this.ready = this.poll()
    this.timer = setInterval(() => void this.poll(), this.pollMs)
    this.timer.unref()
    this.pinger = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) {
          c.socket.terminate()
          this.drop(c)
          continue
        }
        c.alive = false
        c.socket.ping()
      }
    }, PING_MS)
    this.pinger.unref()
  }

  private pause(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.pinger) clearInterval(this.pinger)
    this.timer = null
    this.pinger = null
    // resume from the newest row next time: nobody was listening to what came in between
    this.cursor = null
  }

  /** One read of what the indexer committed since the last one. Public for the tests. */
  async poll(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      if (this.cursor === null) this.cursor = await outboxHead(this.db)
      const rows = await readOutbox(this.db, this.cursor, 500)
      for (const row of rows) {
        this.cursor = { xid: row.xid, id: row.id }
        // the Terminal's trades are the event stream's (stream.ts): no page listens for them here
        if (row.topic.startsWith('market.')) continue
        this.version++
        const p = row.payload
        const name = row.topic.startsWith('chain.') ? row.topic.slice(6) : row.topic
        const msg = { type: 'event', event: name, data: p }
        if (typeof p.launchId === 'string' && typeof p.factoryAppId === 'string') this.toLaunch({ factory: BigInt(p.factoryAppId), launchId: BigInt(p.launchId) }, msg)
        if (FEED_EVENTS.has(name)) this.broadcast('feed', msg)
      }
      const s = await this.db.selectFrom('indexer_state').select('last_round').where('name', '=', 'main').executeTakeFirst()
      if (s && s.last_round !== this.lastRound) {
        this.lastRound = s.last_round
        this.version++
        this.broadcast('round', { type: 'round', round: s.last_round })
      }
    } catch {
      // the next tick tries again; a dead database shows up in /status, not as a crash here
    } finally {
      this.polling = false
    }
  }

  stop(): void {
    this.pause()
    for (const c of this.clients) c.socket.close(1001, 'server shutting down')
    this.clients.clear()
    this.perIp.clear()
  }
}
