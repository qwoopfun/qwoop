'use client'

import { useEffect, useSyncExternalStore } from 'react'
import { API } from './api'
import { walletName } from './format'

/**
 * NFD names (verified ones, via our API's /v1/names). Every <Name> on the page asks here; the asks
 * of one render are batched into one request, and each address is asked about once per page load.
 * Without an API (the demo) nothing is asked and the generated wallet names stay.
 */
const names = new Map<string, string | null>()
const asked = new Set<string>()
const queue = new Set<string>()
const subs = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
/** The API takes at most 60 addresses per call. */
const CHUNK = 60

function flush() {
  timer = undefined
  const list = [...queue]
  queue.clear()
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK)
    const q = new URLSearchParams()
    for (const a of part) q.append('address', a)
    fetch(`${API}/v1/names?${q}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ names?: Record<string, string> }>) : { names: {} }))
      .catch(() => ({ names: {} }) as { names?: Record<string, string> })
      .then((body) => {
        for (const a of part) names.set(a, body.names?.[a] ?? null)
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

/** The NFD name when there is one, the generated wallet name otherwise. */
export function useDisplayName(address: string): string {
  return useNfd(address) ?? walletName(address)
}
