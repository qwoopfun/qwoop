/**
 * "Verify your project" (9 Dec): a creator asks the Qwoop team to check their token by hand
 * (apps/api/src/routes/verify.ts). No identity documents: the identity check is a short video call.
 */
import { API, ApiError, humanError } from './api'

export interface VerifyInput {
  factoryAppId: string
  launchId: string
  project: string
  summary: string
  utility: string
  website?: string | undefined
  github?: string | undefined
  demo?: string | undefined
  docs?: string | undefined
  x?: string | undefined
  telegram?: string | undefined
  team: string
  teamPublic: boolean
  teamWallets?: string | undefined
  tokenomics?: string | undefined
  contact: string
  kycCall: boolean
  timezone?: string | undefined
  agree: true
}

export interface VerifyRequest {
  id: string
  assetId: string
  launchId: string
  factoryAppId: string
  project: string
  status: 'pending' | 'approved' | 'rejected'
  reviewNote: string | null
  createdAt: number
  reviewedAt: number | null
}

export interface MyLaunch {
  factoryAppId: string
  launchId: string
  assetId: string
  name: string
  ticker: string
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { credentials: 'include', cache: 'no-cache', ...init, headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers } })
  const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!r.ok) throw new ApiError(r.status, body.error ?? 'error', body.message ?? (r.status === 401 ? 'Sign in with your wallet first.' : humanError(body.error ?? 'error')))
  return body as T
}

export const verify = {
  send: (b: VerifyInput) => call<{ request: { id: string; assetId: string; status: string } }>('/v1/verify', { method: 'POST', body: JSON.stringify(b) }),
  mine: () => call<{ requests: VerifyRequest[] }>('/v1/verify/mine'),
  /** The tokens a wallet launched, newest first. */
  launchesOf: (creator: string) =>
    call<{ launches: MyLaunch[] }>(`/v1/launches?creator=${encodeURIComponent(creator)}&limit=100`).then((r) =>
      r.launches.map((l) => ({ factoryAppId: l.factoryAppId, launchId: l.launchId, assetId: l.assetId, name: l.name, ticker: l.ticker })),
    ),
}

// one request per asset per page load
const seen = new Map<string, Promise<boolean>>()
/** Whether the Qwoop team verified this token by hand (the public moderation log's label). */
export function qwoopVerified(asset: string): Promise<boolean> {
  if (!API || !/^\d{1,20}$/.test(asset)) return Promise.resolve(false)
  let p = seen.get(asset)
  if (!p) {
    p = fetch(`${API}/v1/verified?assets=${asset}`, { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : { verified: [] }))
      .then((j: { verified?: string[] }) => (j.verified ?? []).includes(asset))
      .catch(() => {
        seen.delete(asset)
        return false
      })
    seen.set(asset, p)
  }
  return p
}
