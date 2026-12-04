'use client'

import { useEffect, useState } from 'react'
import { LIVE, api } from '@/lib/api'

/**
 * The incident banner: shown while the API reports anything paused (QWOOP_PAUSE, docs/INCIDENT.md).
 * The contracts never pause, so the banner says where funds are and that selling on chain still works.
 */
export function PauseBanner() {
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (!LIVE) return
    let stop = false
    const check = async () => {
      try {
        const s = await api.status()
        if (!stop) setPaused((s.paused?.methods.length ?? 0) > 0)
      } catch {
        // an unreachable API is not a pause: the pages show their own errors
      }
    }
    void check()
    const t = setInterval(check, 60_000)
    return () => {
      stop = true
      clearInterval(t)
    }
  }, [])
  if (!paused) return null
  return (
    <div className="pause-banner" role="status">
      Qwoop is paused for a moment while we check something. Your tokens and ALGO stay in the contracts, and you can still sell on chain.
    </div>
  )
}
