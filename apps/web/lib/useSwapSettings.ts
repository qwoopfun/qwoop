'use client'

import { useCallback, useSyncExternalStore } from 'react'

/** Trade-box settings kept in the browser: buy presets (ALGO), sell presets (% of the balance), slippage. */
export interface SwapSettings {
  readonly buy: readonly number[]
  readonly sell: readonly number[]
  /** null = Auto (AUTO_SLIPPAGE_BPS); otherwise a custom percentage, MIN_SLIPPAGE..MAX_SLIPPAGE. */
  readonly slippagePct: number | null
}

export const STORAGE_KEY = 'qwoop.swap.v1'
export const PRESET_COUNT = 4
export const DEFAULT_BUY: readonly number[] = [10, 50, 100, 500]
export const DEFAULT_SELL: readonly number[] = [10, 25, 50, 100]
export const AUTO_SLIPPAGE_BPS = 200
export const MIN_SLIPPAGE = 0.1
export const MAX_SLIPPAGE = 50
/** A buy preset above this is a typo, not a plan. */
export const MAX_BUY_PRESET = 1_000_000

export const DEFAULT_SETTINGS: SwapSettings = { buy: DEFAULT_BUY, sell: DEFAULT_SELL, slippagePct: null }

/** Up to 6 decimals for ALGO (one micro-ALGO), 2 for a percentage. */
const places = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d === v

export const validBuyPreset = (v: number) => Number.isFinite(v) && v > 0 && v <= MAX_BUY_PRESET && places(v, 6)
export const validSellPreset = (v: number) => Number.isFinite(v) && v > 0 && v <= 100 && places(v, 2)
export const validSlippage = (v: number) => Number.isFinite(v) && v >= MIN_SLIPPAGE && v <= MAX_SLIPPAGE && places(v, 2)

function row(v: unknown, valid: (n: number) => boolean, fallback: readonly number[]): readonly number[] {
  if (!Array.isArray(v) || v.length !== PRESET_COUNT) return fallback
  return v.every((n) => typeof n === 'number' && valid(n)) ? (v as number[]) : fallback
}

/** Reads what localStorage holds; anything broken or out of range falls back to the defaults, row by row. */
export function parseSettings(raw: string | null): SwapSettings {
  if (!raw) return DEFAULT_SETTINGS
  try {
    const o = JSON.parse(raw) as Record<string, unknown> | null
    if (!o || typeof o !== 'object') return DEFAULT_SETTINGS
    const s = o.slippagePct
    return {
      buy: row(o.buy, validBuyPreset, DEFAULT_BUY),
      sell: row(o.sell, validSellPreset, DEFAULT_SELL),
      slippagePct: typeof s === 'number' && validSlippage(s) ? s : null,
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export const slippageBpsOf = (s: SwapSettings) => (s.slippagePct === null ? AUTO_SLIPPAGE_BPS : Math.round(s.slippagePct * 100))

export const sameSettings = (a: SwapSettings, b: SwapSettings) =>
  a.slippagePct === b.slippagePct && a.buy.every((v, i) => v === b.buy[i]) && a.sell.every((v, i) => v === b.sell[i])

/** `pct` percent of a balance in micro units, as a decimal string; 100% is the exact balance (no float dust). */
export function shareOf(balanceMicro: bigint, pct: number): string {
  const part = pct >= 100 ? balanceMicro : (balanceMicro * BigInt(Math.round(pct * 100))) / 10_000n
  return microToDecimal(part)
}

/** A typed decimal amount in micro units, exactly (no float): digits past the sixth decimal are dropped. 0n when empty or malformed. */
export function decimalToMicro(v: string): bigint {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v.trim())
  if (!m || (!m[1] && !m[2])) return 0n
  return BigInt(m[1] || '0') * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0').slice(0, 6))
}

export function microToDecimal(m: bigint): string {
  const whole = m / 1_000_000n
  const frac = (m % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

// one store for every trade box on the page; other tabs reach it through the storage event
const EVENT = 'qwoop-swap-settings'
let cachedRaw: string | null | undefined
let cached: SwapSettings = DEFAULT_SETTINGS
/** Set only when the browser refuses to store: the page keeps the user's choice until it reloads. */
let memory: SwapSettings | null = null

function read(): SwapSettings {
  if (memory) return memory
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(STORAGE_KEY)
  } catch {
    // storage blocked (private mode, policy): the defaults hold
  }
  if (raw !== cachedRaw) {
    cachedRaw = raw
    cached = parseSettings(raw)
  }
  return cached
}

function subscribe(cb: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === STORAGE_KEY) cb()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(EVENT, cb)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(EVENT, cb)
  }
}

/** The server and the first client render use the defaults; the saved values arrive right after hydration. */
export function useSwapSettings() {
  const settings = useSyncExternalStore(subscribe, read, () => DEFAULT_SETTINGS)
  const save = useCallback((next: SwapSettings) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      memory = null
    } catch {
      // not saved across visits, but this page still uses it
      memory = next
    }
    window.dispatchEvent(new Event(EVENT))
  }, [])
  return { settings, save, slippageBps: slippageBpsOf(settings) }
}
