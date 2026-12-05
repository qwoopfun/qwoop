/**
 * Terminal referrals in the browser. The first qwoop.fun/?ref=<code> link a visitor opens is kept
 * for 30 days and sent with every swap the API builds; the API pays the referrers out of the
 * Terminal fee, inside the swap group, and binds the trader to the link's referrer once that swap
 * is confirmed (apps/api/src/referrals.ts). The guard checks every share before signing.
 */
import { api } from './api'

const KEY = 'qwoop.ref'
const DAYS = 30

export const REF_LEVELS = [
  { level: 1, pct: 20, who: 'Traders you bring in' },
  { level: 2, pct: 3, who: 'Traders they bring in' },
  { level: 3, pct: 2, who: 'One level further' },
] as const

export const isRefCode = (s: unknown): s is string => typeof s === 'string' && /^[a-z2-7]{8}$/.test(s)

/**
 * Keeps the code of the link in the address bar, unless one is already kept (the first link wins).
 * Only a code the API knows is kept, so a mistyped or made-up link cannot block a real one later.
 */
export function captureRef(search: string = typeof window === 'undefined' ? '' : window.location.search): void {
  let code: string | undefined
  try {
    code = new URLSearchParams(search).get('ref')?.trim().toLowerCase()
    if (!isRefCode(code) || storedRef() !== null) return
  } catch {
    return // storage off (private mode): no referral, nothing else changes
  }
  const known = code
  void api
    .referralCode(known)
    .then((r) => {
      if (r.code !== known || storedRef() !== null) return
      localStorage.setItem(KEY, JSON.stringify({ code: known, at: Date.now() }))
    })
    .catch(() => {
      // unknown code, API down or storage off: nothing kept
    })
}

/** Forgets a kept code, e.g. the visitor's own (their own link pays nobody). */
export function forgetRef(code: string): void {
  try {
    if (storedRef() === code) localStorage.removeItem(KEY)
  } catch {
    // storage off
  }
}

/** The kept code, while it is fresh. */
export function storedRef(): string | null {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw === null) return null
    const v = JSON.parse(raw) as { code?: unknown; at?: unknown }
    if (!isRefCode(v.code) || typeof v.at !== 'number' || Date.now() - v.at > DAYS * 86_400_000) {
      localStorage.removeItem(KEY)
      return null
    }
    return v.code
  } catch {
    return null
  }
}

export const refLink = (code: string) => `https://qwoop.fun/?ref=${code}`
