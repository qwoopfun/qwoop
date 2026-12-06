/**
 * Something a person must look at. One JSON line on stderr with `level: 'alert'` and a stable
 * `kind`, so a log drain or uptime monitor can match on it without parsing prose.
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

/**
 * Logs every alert like consoleAlert, and also sends it to a Telegram chat, so a person sees it
 * without watching the logs. Sending never throws and never blocks the caller: a Telegram outage
 * only costs the message, the log line is already written.
 */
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
    void doFetch(`https://api.telegram.org/bot${o.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: o.chatId, text: `Qwoop alert: ${kind}\n${message}${extra}`, disable_web_page_preview: true }),
      signal: ctrl.signal,
    })
      .then((r) => {
        if (!r.ok) console.error(json({ level: 'warn', msg: 'telegram alert not sent', status: r.status, kind }))
      })
      .catch((e: unknown) => console.error(json({ level: 'warn', msg: 'telegram alert not sent', error: (e as Error).message, kind })))
      .finally(() => clearTimeout(timer))
  }
}

/**
 * Telegram when QWOOP_ALERT_TG_TOKEN and QWOOP_ALERT_TG_CHAT are both set, else the log only. Only
 * one of the two set is a warning, never a refusal to start: monitoring must not stop the indexing.
 */
export function alertSinkFromEnv(env: NodeJS.ProcessEnv = process.env): AlertSink {
  const token = env.QWOOP_ALERT_TG_TOKEN?.trim()
  const chatId = env.QWOOP_ALERT_TG_CHAT?.trim()
  if (token && chatId) return telegramAlert({ token, chatId })
  if (token || chatId) {
    console.error(json({ level: 'warn', msg: `only ${token ? 'QWOOP_ALERT_TG_TOKEN' : 'QWOOP_ALERT_TG_CHAT'} is set: set both QWOOP_ALERT_TG_TOKEN and QWOOP_ALERT_TG_CHAT, or neither; alerts go to the log only` }))
  }
  return consoleAlert
}
