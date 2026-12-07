/**
 * Scheduled launches (7 Dec): the creator names a time, the token gets a countdown page (/soon/<id>),
 * and at that time the creator launches it from that page. Nothing is signed ahead (apps/api/src/routes/scheduled.ts).
 */
import { API, ApiError, humanError } from './api'

export interface Scheduled {
  id: string
  creator: string
  name: string
  ticker: string
  url: string
  thesis: string | null
  /** microAlgo. */
  creatorBuy: string
  links: { website: string | null; x: string | null; telegram: string | null; discord: string | null }
  startsAt: number
  createdAt: number
  status: 'waiting' | 'launched' | 'missed' | 'cancelled'
  launch: { factoryAppId: string; launchId: string; assetId: string } | null
}

export interface ScheduleInput {
  name: string
  unitName: string
  url: string
  thesis?: string
  creatorBuy: string
  links?: Record<string, string>
  startsAt: number
}

/** The earliest and latest a launch may be scheduled, from now (the API's limits). */
export const SCHEDULE_MIN_MS = 10 * 60_000
export const SCHEDULE_MAX_MS = 7 * 24 * 3_600_000

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { credentials: 'include', cache: 'no-cache', ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : humanError(body.error ?? 'error')))
  return body as T
}

export const scheduled = {
  list: () => call<{ scheduled: Scheduled[]; now: number }>('/v1/scheduled'),
  get: (id: string) => call<{ scheduled: Scheduled; now: number }>(`/v1/scheduled/${encodeURIComponent(id)}`),
  create: (b: ScheduleInput) => call<{ scheduled: Scheduled }>('/v1/scheduled', { method: 'POST', body: JSON.stringify(b) }),
  cancel: (id: string) => call<{ ok: true }>(`/v1/scheduled/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}

/** The launch call's body, from the form or from a schedule: the same fields either way. */
export async function launchBody(f: { name: string; ticker: string; url: string; creatorBuy: string; thesis?: string | null; links?: Record<string, string> | null }, falcon: boolean) {
  return {
    name: f.name.trim(),
    unitName: f.ticker.toUpperCase(),
    url: f.url.trim(),
    metadataHash: await sha256(f.url.trim()),
    creatorBuy: f.creatorBuy,
    falcon,
    ...(f.thesis?.trim() ? { thesis: f.thesis.trim() } : {}),
    ...(f.links && Object.keys(f.links).length > 0 ? { links: f.links } : {}),
  }
}

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return btoa(String.fromCharCode(...d))
}

/** "2h 05m", "4m 09s", "12s": what is left until a time. */
export function countdown(ms: number): string {
  if (ms <= 0) return 'now'
  const s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86_400)
  const h = Math.floor((s % 86_400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${two(m)}m`
  if (m > 0) return `${m}m ${two(sec)}s`
  return `${sec}s`
}

/** A schedule's time in the reader's own zone, and in UTC for a post. */
export function whenText(at: number): { local: string; utc: string } {
  const d = new Date(at)
  return {
    local: d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    utc: `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
  }
}

/** The value of a datetime-local input (the reader's zone) for a unix-ms time, and back. */
export function toLocalInput(at: number): string {
  const d = new Date(at - new Date(at).getTimezoneOffset() * 60_000)
  return d.toISOString().slice(0, 16)
}
export function fromLocalInput(v: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null
  const t = new Date(v).getTime()
  return Number.isFinite(t) ? t : null
}
