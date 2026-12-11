/**
 * The competition (11 Dec): creators enter a token in the utility or the meme category
 * (apps/api/src/routes/competition.ts). The creator wallet signs in, which proves it.
 */
import { API, ApiError, humanError } from './api'

/** The open round, as the API also states it. Entries close Dec 13, 18:00 UTC; results Dec 14, 18:00 UTC. */
export const ROUND = { id: 'dec-2026', closesAt: Date.UTC(2026, 11, 13, 18), resultsAt: Date.UTC(2026, 11, 14, 18) }

export type Category = 'utility' | 'meme'

export const PRIZES: Record<Category, { title: string; algo: string; what: string }> = {
  utility: { title: 'Best utility', algo: '1,000 ALGO', what: 'A token with something real built on it: an app, a bot, a game, a tool. Show us a working demo.' },
  meme: { title: 'Best meme token', algo: '500 ALGO', what: 'A meme launched on qwoop.fun. We judge real holders, community and originality, not volume.' },
}

export interface EntryInput {
  factoryAppId: string
  launchId: string
  category: Category
  project: string
  pitch: string
  demo?: string | undefined
  xPost?: string | undefined
  x?: string | undefined
  telegram?: string | undefined
  contact: string
  timezone?: string | undefined
  call: true
  agree: true
}

export interface Entry {
  id: string
  round: string
  category: Category
  assetId: string
  launchId: string
  factoryAppId: string
  name: string
  ticker: string
  creator: string
  project: string
  pitch: string
  demo: string | null
  xPost: string | null
  x: string | null
  telegram: string | null
  status: 'entered' | 'finalist' | 'winner' | 'out'
  reviewNote: string | null
  createdAt: number
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { credentials: 'include', cache: 'no-cache', ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : humanError(body.error ?? 'error')))
  return body as T
}

export const competition = {
  enter: (b: EntryInput) => call<{ entry: { id: string; assetId: string; status: string } }>('/v1/competition', { method: 'POST', body: JSON.stringify(b) }),
  list: () => call<{ entries: Entry[] }>('/v1/competition'),
  mine: () => call<{ entries: Entry[] }>('/v1/competition/mine'),
}

/** "Dec 13, 18:00 UTC" */
export const utc = (ms: number) => `${new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${new Date(ms).toISOString().slice(11, 16)} UTC`
