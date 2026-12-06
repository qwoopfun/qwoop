'use client'

import { useEffect, useState } from 'react'
import { API } from './api'

/**
 * USD per ALGO, from the API's deepest USDC/ALGO Tinyman pool (GET /v1/market/algo-usd). One fetch
 * shared by every component on the page, read again every minute; null until it arrives, when the
 * API has no deep enough pool (testnet) or when it fails: callers then show ALGO.
 */
let value: number | null = null
let at = 0
let inflight: Promise<number | null> | null = null
const listeners = new Set<(v: number | null) => void>()
const TTL_MS = 60_000

async function load(): Promise<number | null> {
  if (!API) return null
  if (Date.now() - at < TTL_MS) return value
  inflight ??= fetch(`${API}/v1/market/algo-usd`)
    .then((r) => (r.ok ? (r.json() as Promise<{ algoUsd: number | null }>) : { algoUsd: null }))
    .then((b) => (typeof b.algoUsd === 'number' && b.algoUsd > 0 ? b.algoUsd : null))
    .catch(() => value)
    .then((v) => {
      value = v
      at = Date.now()
      inflight = null
      for (const l of listeners) l(v)
      return v
    })
  return inflight
}

// one timer for the whole page, however many prices are shown, running while any is mounted
let timer: ReturnType<typeof setInterval> | null = null

export function useAlgoUsd(): number | null {
  const [v, setV] = useState<number | null>(value)
  useEffect(() => {
    listeners.add(setV)
    void load()
    timer ??= setInterval(() => void load(), TTL_MS)
    return () => {
      listeners.delete(setV)
      if (listeners.size === 0 && timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
  }, [])
  return v
}
