'use client'

import { useEffect, useSyncExternalStore } from 'react'
import { API } from './api'
import { walletName } from './format'

/**
 * NFD names (verified ones, via our API's /v1/names), and the names and pictures wallets set on their
 * own profile (the same answer's `profiles`, shown over the NFD). Every <Name> on the page asks here; the asks
 * of one render are batched into one request, and each address is asked about once per page load.
 * Without an API (the demo) nothing is asked and the generated wallet names stay.
 */
const names = new Map<string, string | null>()
export interface OwnProfile {
  name: string | null
  avatarCid: string | null
}
const own = new Map<string, OwnProfile | null>()
const asked = new Set<string>()
const queue = new Set<string>()
const subs = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
/** The API takes at most 60 addresses per call. */
const CHUNK = 60

type NamesBody = { names?: Record<string, string>; profiles?: Record<string, OwnProfile> }

function flush() {
  timer = undefined
  const list = [...queue]
  queue.clear()
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK)
    const q = new URLSearchParams()
    for (const a of part) q.append('address', a)
    fetch(`${API}/v1/names?${q}`)
      .then((r) => (r.ok ? (r.json() as Promise<NamesBody>) : { names: {} }))
      .catch(() => ({ names: {} }) as NamesBody)
      .then((body) => {
        for (const a of part) {
          names.set(a, body.names?.[a] ?? null)
          own.set(a, body.profiles?.[a] ?? null)
        }
        for (const f of subs) f()
      })
  }
}

function ask(address: string) {
  if (!API || !address || asked.has(address)) return
  asked.add(address)
  queue.add(address)
  timer ??= setTimeout(flush, 30)
}

const subscribe = (f: () => void) => {
  subs.add(f)
  return () => {
    subs.delete(f)
  }
}

/** The verified NFD name of an address, or null (none, not loaded yet, or the demo). */
export function useNfd(address: string): string | null {
  const name = useSyncExternalStore(
    subscribe,
    () => names.get(address) ?? null,
    () => null,
  )
  useEffect(() => ask(address), [address])
  return name
}

/** The name and picture the wallet set itself, or null (none, not loaded yet, or the demo). */
export function useOwnProfile(address: string): OwnProfile | null {
  const p = useSyncExternalStore(
    subscribe,
    () => own.get(address) ?? null,
    () => null,
  )
  useEffect(() => ask(address), [address])
  return p
}

/** After a wallet saves its profile: every <Name> and picture of it on the page updates at once. */
export function setOwnProfile(address: string, p: OwnProfile): void {
  asked.add(address)
  own.set(address, p.name || p.avatarCid ? p : null)
  for (const f of subs) f()
}

/** The wallet's own name, else its NFD, else the generated wallet name. */
export function useDisplayName(address: string): string {
  const nfd = useNfd(address)
  return useOwnProfile(address)?.name ?? nfd ?? walletName(address)
}
