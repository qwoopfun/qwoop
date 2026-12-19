'use client'

import { useEffect, useState } from 'react'
import { retryFeed, useFeedState } from '@/lib/liveFeed'
import { fmtAge } from '@/lib/format'

/**
 * The live feed's honest state in the top bar (D3): green "Live" while Algorand blocks keep arriving
 * (one in the last 6 s), amber "Syncing" while they are late, red "Paused" with the age of the data on
 * screen and a Retry once nothing came for 15 s. Hover: the round, the socket's round trip, finality.
 * Only on pages with live data.
 */
export function FeedIndicator() {
  const s = useFeedState()
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    if (s.health !== 'paused') return
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 5_000)
    setNow(Math.floor(Date.now() / 1000))
    return () => clearInterval(t)
  }, [s.health])
  if (!s.active) return null
  const tip = [s.round ? `Algorand round #${Number(s.round).toLocaleString('en-US')}` : 'Waiting for the first block', s.rtt !== null ? `socket ${s.rtt} ms` : null, 'finality ~2.8 s'].filter(Boolean).join(' · ')
  const label = s.health === 'live' ? 'Live' : s.health === 'syncing' ? 'Syncing…' : s.roundAt !== null ? `Paused · updated ${fmtAge(now - Math.floor(s.roundAt / 1000))} ago` : 'Paused'
  return (
    <span className={`feedind is-${s.health}`} title={tip}>
      <i aria-hidden="true" />
      <span className="sr-only" role="status" aria-live="polite">
        {s.health === 'live' ? 'Live data' : s.health === 'syncing' ? 'Syncing data' : 'Live data paused'}
      </span>
      <span className="feedind-l" aria-hidden="true">
        {label}
      </span>
      {s.health === 'paused' && (
        <button type="button" className="linkish" onClick={retryFeed}>
          Retry
        </button>
      )}
    </span>
  )
}
