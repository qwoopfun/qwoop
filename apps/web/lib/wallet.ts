'use client'

import type { Wallet } from '@txnlab/use-wallet-react'
import type algosdk from 'algosdk'
import { useEffect, useSyncExternalStore } from 'react'
import { LIVE } from './api'

/**
 * The wallet as the pages see it, without the wallet stack. use-wallet, the Pera and Lute adapters
 * and algosdk weigh more than the rest of a page's JavaScript, and most pages never sign anything,
 * so they load only when needed (components/WalletRuntime.tsx): when someone opens the wallet menu,
 * after the page has settled when the browser kept a connected wallet from an earlier visit, or on
 * the pages that trade, launch or edit a profile. Until then the connected address is read from
 * use-wallet's own saved state, so the page shows the wallet at once, and a signature waits for the
 * stack to load. Every signature still goes through the same pre-sign checks (lib/txGuard.ts,
 * lib/signInGuard.ts) before the wallet sees it.
 */

/** What the loaded stack publishes (components/WalletRuntime.tsx). */
export interface LoadedWallet {
  /** use-wallet has resumed the saved sessions. */
  readonly ready: boolean
  readonly activeAddress: string | null
  /** The active account signs with Falcon (Pera Quantum): the API adds its extra fee. */
  readonly falcon: boolean
  readonly algodClient: algosdk.Algodv2
  readonly wallets: readonly Wallet[]
  readonly activeWallet: Wallet | null
  readonly signTransactions: (group: Uint8Array[], indexesToSign?: number[]) => Promise<(Uint8Array | null)[]>
}

/** use-wallet 5's localStorage key (its LOCAL_STORAGE_KEY); a major upgrade must check it. */
export const PERSIST_KEY = '@txnlab/use-wallet:v5'

/**
 * The active account's address in use-wallet's saved state, or null: shown before the stack loads,
 * never used to sign (a signature waits for the loaded wallet and uses its own active account).
 */
export function persistedAddress(raw: string | null): string | null {
  if (raw === null) return null
  try {
    const s = JSON.parse(raw) as { activeWallet?: unknown; wallets?: Record<string, { activeAccount?: { address?: unknown } | null } | undefined> }
    if (typeof s.activeWallet !== 'string') return null
    const a = s.wallets?.[s.activeWallet]?.activeAccount?.address
    return typeof a === 'string' && /^[A-Z2-7]{58}$/.test(a) ? a : null
  } catch {
    return null
  }
}

interface Snapshot {
  /** The stack has been asked for: components/Wallet.tsx mounts it. */
  readonly wanted: boolean
  readonly loaded: LoadedWallet | null
  readonly persisted: string | null
}

const SERVER: Snapshot = { wanted: false, loaded: null, persisted: null }
let snap: Snapshot = SERVER
let started = false
const subs = new Set<() => void>()
const set = (next: Partial<Snapshot>) => {
  snap = { ...snap, ...next }
  for (const f of subs) f()
}
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => {
    subs.delete(f)
  }
}
function clientSnapshot(): Snapshot {
  if (!started) {
    started = true
    let raw: string | null = null
    try {
      raw = window.localStorage.getItem(PERSIST_KEY)
    } catch {
      // storage blocked: no saved wallet
    }
    snap = { ...snap, persisted: persistedAddress(raw) }
  }
  return snap
}

type Waiter = { resolve: (w: LoadedWallet) => void; reject: (e: Error) => void }
let waiters: Waiter[] = []
let readyTimer: ReturnType<typeof setTimeout> | null = null
const flush = (w: LoadedWallet) => {
  const ws = waiters
  waiters = []
  for (const x of ws) x.resolve(w)
}

/** Called by components/WalletRuntime.tsx on every change of the wallet, and with null when it unmounts. */
export function publishWallet(w: LoadedWallet | null): void {
  set({ loaded: w })
  if (w === null) return
  if (w.ready) {
    if (readyTimer !== null) clearTimeout(readyTimer)
    readyTimer = null
    flush(w)
  } else armTimer()
}

/**
 * A saved session that takes long to resume must not hold a click forever (before the lazy loading,
 * nothing waited for it either): after 5 s whoever waits gets the loaded wallet as it is.
 */
function armTimer(): void {
  if (readyTimer !== null || waiters.length === 0 || snap.loaded === null) return
  readyTimer = setTimeout(() => {
    readyTimer = null
    if (snap.loaded) flush(snap.loaded)
  }, 5_000)
}

/** The stack failed to load (a dropped connection): whoever waits gets the error, a later click tries again. */
export function walletLoadFailed(e: unknown): void {
  set({ wanted: false })
  const ws = waiters
  waiters = []
  const err = e instanceof Error ? e : new Error(String(e))
  for (const x of ws) x.reject(err)
}

/** Asks for the stack now. */
export function wantWallet(): void {
  if (LIVE && !snap.wanted) set({ wanted: true })
}

/** Asks for the stack once the browser is idle (the page first). */
export function preloadWallet(): void {
  if (!LIVE || snap.wanted) return
  // not every browser has requestIdleCallback (Safari)
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => wantWallet(), { timeout: 3_000 })
  else setTimeout(wantWallet, 1_500)
}

/** The loaded wallet, sessions resumed: loads the stack first if needed. */
export function ensureWallet(): Promise<LoadedWallet> {
  if (!LIVE) return Promise.reject(new Error('Wallets connect when the app runs on chain.'))
  const w = snap.loaded
  if (w?.ready) return Promise.resolve(w)
  return new Promise<LoadedWallet>((resolve, reject) => {
    waiters.push({ resolve, reject })
    wantWallet()
    armTimer()
  })
}

/** Signs with the loaded wallet's active account (waits for the stack). One function for the whole page. */
async function signTransactions(group: Uint8Array[], indexesToSign?: number[]): Promise<(Uint8Array | null)[]> {
  return (await ensureWallet()).signTransactions(group, indexesToSign)
}

const NONE: readonly Wallet[] = []

/**
 * The wallet for a component: the same names as use-wallet's useWallet, safe on every page. Before
 * the stack loads, `activeAddress` is the saved one, `wallets` is empty and `algodClient` is null.
 */
export function useWallet() {
  const s = useSyncExternalStore(subscribe, clientSnapshot, () => SERVER)
  const w = s.loaded
  return {
    ready: w?.ready ?? false,
    activeAddress: w ? w.activeAddress : s.persisted,
    falcon: w?.falcon ?? false,
    algodClient: w?.algodClient ?? null,
    wallets: w?.wallets ?? NONE,
    activeWallet: w?.activeWallet ?? null,
    signTransactions,
  }
}

/** Whether the stack has been asked for (components/Wallet.tsx mounts it then). */
export function useWalletWanted(): boolean {
  return useSyncExternalStore(subscribe, () => clientSnapshot().wanted, () => false)
}

/** What shows a visitor is using the page (not only loading it). */
const STIRS = ['pointermove', 'pointerdown', 'touchstart', 'keydown', 'scroll'] as const

/**
 * For pages that trade or sign: load the stack so the first click is quick. A wallet kept from an
 * earlier visit loads once the page has settled; for anyone else it waits for the first sign of use
 * (a move, a touch, a key, a scroll), so a visitor who only reads never downloads algosdk (~80 KB).
 */
export function useWalletPreload(): void {
  useEffect(() => {
    if (hasSavedWallet()) return preloadWallet()
    const go = () => {
      for (const e of STIRS) window.removeEventListener(e, go)
      preloadWallet()
    }
    for (const e of STIRS) window.addEventListener(e, go, { passive: true })
    return () => {
      for (const e of STIRS) window.removeEventListener(e, go)
    }
  }, [])
}

/** Whether the browser kept a connected wallet from an earlier visit. */
export function hasSavedWallet(): boolean {
  return clientSnapshot().persisted !== null
}
