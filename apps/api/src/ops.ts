import type { FastifyInstance } from 'fastify'

/**
 * Something a person must look at, from the API: the same shape and the same Telegram sink as the
 * indexer's (apps/indexer/src/alert.ts; the two apps deploy apart, so the sink is kept in each). One JSON
 * line on stderr with `level: 'alert'` and a stable `kind`, plus the team's Telegram chat when the
 * environment names it.
 */
export type Alert = { kind: string; message: string } & Record<string, unknown>
export type AlertSink = (a: Alert) => void

const json = (a: unknown) => JSON.stringify(a, (_, v) => (typeof v === 'bigint' ? v.toString() : v))

export const consoleAlert: AlertSink = (a) => {
  console.error(json({ level: 'alert', time: new Date().toISOString(), ...a }))
}

export interface TelegramAlertOptions {
  /** The bot token (a Railway secret, never in git). */
  readonly token: string
  /** The private chat or group the team reads. */
  readonly chatId: string
  /** The same kind is sent at most once in this window (default 10 minutes); the log keeps every one. */
  readonly repeatMs?: number
  /** At most this many messages an hour in all (default 20), so an incident cannot flood the chat. */
  readonly perHour?: number
  readonly fetch?: typeof fetch
  readonly now?: () => number
}

/** Logs every alert and sends it to Telegram; never throws and never blocks the caller. */
export function telegramAlert(o: TelegramAlertOptions): AlertSink {
  const repeatMs = o.repeatMs ?? 10 * 60_000
  const perHour = o.perHour ?? 20
  const doFetch = o.fetch ?? fetch
  const now = o.now ?? Date.now
  const lastByKind = new Map<string, number>()
  let sent: number[] = []
  return (a) => {
    consoleAlert(a)
    const t = now()
    const last = lastByKind.get(a.kind)
    if (last !== undefined && t - last < repeatMs) return
    sent = sent.filter((x) => t - x < 3_600_000)
    if (sent.length >= perHour) return
    lastByKind.set(a.kind, t)
    sent.push(t)
    const { kind, message, ...rest } = a
    const extra = Object.keys(rest).length > 0 ? `\n${json(rest).slice(0, 1500)}` : ''
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 8_000)
    timer.unref()
    void doFetch(`https://api.telegram.org/bot${o.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: o.chatId, text: `Qwoop API alert: ${kind}\n${message}${extra}`, disable_web_page_preview: true }),
      signal: ctrl.signal,
    })
      .then((r) => {
        if (!r.ok) console.error(json({ level: 'warn', msg: 'telegram alert not sent', status: r.status, kind }))
      })
      .catch((e: unknown) => console.error(json({ level: 'warn', msg: 'telegram alert not sent', error: String((e as Error)?.message ?? e).replaceAll(o.token, '<token>'), cause: String((e as Error)?.cause ?? '').replaceAll(o.token, '<token>'), kind })))
      .finally(() => clearTimeout(timer))
  }
}

/** Telegram when QWOOP_ALERT_TG_TOKEN and QWOOP_ALERT_TG_CHAT are both set, else the log only. */
export function alertSinkFromEnv(env: NodeJS.ProcessEnv = process.env): AlertSink {
  const token = env.QWOOP_ALERT_TG_TOKEN?.trim()
  const chatId = env.QWOOP_ALERT_TG_CHAT?.trim()
  if (token && chatId) return telegramAlert({ token, chatId })
  if (token || chatId) {
    console.error(json({ level: 'warn', msg: `only ${token ? 'QWOOP_ALERT_TG_TOKEN' : 'QWOOP_ALERT_TG_CHAT'} is set: set both, or neither; API alerts go to the log only` }))
  }
  return consoleAlert
}

/** What the watch counts, and when it speaks up (tuned for a small API: tens of requests a minute). */
export const OPS = {
  /** Server errors are counted over this window. */
  windowMs: 5 * 60_000,
  /** Server errors: this many whatever the traffic, or errorsMin when they are also errorShare of the answers. */
  errorsAlways: 25,
  errorsMin: 8,
  errorShare: 0.05,
  /** Refused wallet sign-ins (POST /v1/auth/verify answered 401) over a longer window: few people sign in a minute. */
  signInWindowMs: 30 * 60_000,
  signInRefusals: 5,
  /** ...and at least this share of the sign-in attempts, so one client sending junk cannot page the team. */
  signInShare: 0.5,
  /** A database pool with requests waiting on this many samples in a row (one every sampleMs). */
  poolWaitSamples: 4,
  sampleMs: 15_000,
} as const

/** The few numbers a database pool exposes (pg.Pool). */
export interface PoolGauge {
  readonly name: string
  readonly pool: { readonly waitingCount: number; readonly totalCount: number; readonly idleCount: number }
}

const BUCKET_MS = 10_000
interface Bucket {
  total: number
  errors: number
  signIns: number
  refused: number
  /** Server errors by route pattern (`/v1/launches/:launchId/trades`), never by raw URL. */
  byRoute: Map<string, number>
}

/**
 * The counting, apart from Fastify and the clock, so a test can drive it: `answer` for each response,
 * `sample` and `check` on timers. Everything is counted in 10 s buckets (a few dozen numbers, whatever the
 * traffic or the URLs sent). Each finding goes to the sink once per window at most (the Telegram sink
 * also holds back a repeat of the same kind for ten minutes).
 */
export function opsWatch(alert: AlertSink, pools: readonly PoolGauge[], o: Partial<typeof OPS> = {}) {
  const c = { ...OPS, ...o }
  const keepMs = Math.max(c.windowMs, c.signInWindowMs)
  const buckets = new Map<number, Bucket>()
  const waiting = new Map<string, number>()
  const saidAt = new Map<string, number>()
  const say = (now: number, a: Alert, quietMs = c.windowMs) => {
    const last = saidAt.get(a.kind)
    if (last !== undefined && now - last < quietMs) return
    saidAt.set(a.kind, now)
    alert(a)
  }
  const sum = (now: number, windowMs: number) => {
    const t: Bucket = { total: 0, errors: 0, signIns: 0, refused: 0, byRoute: new Map() }
    for (const [k, b] of buckets) {
      if (now - (k + 1) * BUCKET_MS >= windowMs) continue
      t.total += b.total
      t.errors += b.errors
      t.signIns += b.signIns
      t.refused += b.refused
      for (const [r, n] of b.byRoute) t.byRoute.set(r, (t.byRoute.get(r) ?? 0) + n)
    }
    return t
  }
  return {
    /** `route`: the matched route pattern, or null for a URL no route matched. */
    answer(now: number, method: string, route: string | null, status: number) {
      const k = Math.floor(now / BUCKET_MS)
      let b = buckets.get(k)
      if (b === undefined) {
        b = { total: 0, errors: 0, signIns: 0, refused: 0, byRoute: new Map() }
        buckets.set(k, b)
      }
      b.total++
      if (status >= 500) {
        b.errors++
        const r = route ?? '(no route)'
        b.byRoute.set(r, (b.byRoute.get(r) ?? 0) + 1)
      }
      // a sign-in answered for real: signed in, or refused (a rate limit or a malformed body is neither)
      if (method === 'POST' && route === '/v1/auth/verify' && (status < 300 || status === 401)) {
        b.signIns++
        if (status === 401) b.refused++
      }
    },
    sample(now: number) {
      for (const g of pools) {
        const run = g.pool.waitingCount > 0 ? (waiting.get(g.name) ?? 0) + 1 : 0
        waiting.set(g.name, run)
        if (run >= c.poolWaitSamples) {
          say(now, { kind: `db_pool_wait:${g.name}`, message: `The ${g.name} database pool has had requests waiting for a connection on ${run} checks in a row, ${c.sampleMs / 1000} s apart: every connection busy (a slow query, or the pool too small for the traffic).`, pool: g.name, waiting: g.pool.waitingCount, total: g.pool.totalCount, idle: g.pool.idleCount })
        }
      }
    },
    check(now: number) {
      for (const k of buckets.keys()) if (now - (k + 1) * BUCKET_MS >= keepMs) buckets.delete(k)
      const w = sum(now, c.windowMs)
      if (w.errors >= c.errorsAlways || (w.errors >= c.errorsMin && w.errors / Math.max(1, w.total) >= c.errorShare)) {
        const top = [...w.byRoute.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p, n]) => `${p} ${n}`)
        say(now, { kind: 'api_5xx_burst', message: `${w.errors} server errors in ${w.total} answers over the last ${c.windowMs / 60_000} minutes.`, top })
      }
      const s = sum(now, c.signInWindowMs)
      if (s.refused >= c.signInRefusals && s.refused / Math.max(1, s.signIns) >= c.signInShare) {
        say(now, { kind: 'sign_in_refusals', message: `${s.refused} of ${s.signIns} wallet sign-ins refused in the last ${c.signInWindowMs / 60_000} minutes: check the API log for the reason (sign_in_txn_mismatch names the field).` }, c.signInWindowMs)
      }
    },
  }
}

export type OpsWatch = ReturnType<typeof opsWatch>

/**
 * The watch on a running app: a hook on every answer and two timers that never keep the process alive.
 * Called before the app is ready (Fastify starts the routes' plugins at ready, so the hook reaches them).
 */
export function watchOps(app: FastifyInstance, alert: AlertSink, pools: readonly PoolGauge[]): OpsWatch {
  const w = opsWatch(alert, pools)
  app.addHook('onResponse', (req, reply, done) => {
    w.answer(Date.now(), req.method, req.routeOptions.url ?? null, reply.statusCode)
    done()
  })
  const sampler = setInterval(() => w.sample(Date.now()), OPS.sampleMs)
  const checker = setInterval(() => w.check(Date.now()), 60_000)
  sampler.unref()
  checker.unref()
  app.addHook('onClose', async () => {
    clearInterval(sampler)
    clearInterval(checker)
  })
  return w
}
