'use client'

import { cidOfUrl, cleanLabel, reservedMatch } from '@qwoop/market'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { LIVE } from '@/lib/api'
import { hueOf } from '@/lib/live'
import { type Scheduled, countdown, scheduled } from '@/lib/scheduled'
import { TokenImage } from './TokenImage'

const REFRESH_MS = 30_000
const SHOWN = 3

/**
 * The next scheduled launches, soonest first, on the home's Coins panel: each opens its countdown page.
 * A token that claims a well-known name is left out here (its own page still marks it).
 */
export function Upcoming() {
  const [rows, setRows] = useState<Scheduled[]>([])
  const skew = useRef(0)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!LIVE) return
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const r = await scheduled.list()
        if (!alive) return
        skew.current = r.now - Date.now()
        setRows(r.scheduled.filter((s) => reservedMatch(s.ticker, s.name) === null))
      } catch {
        // extra: on a failed read it keeps what it showed
      }
    }
    void load()
    const t = setInterval(() => void load(), REFRESH_MS)
    const c = setInterval(() => setNow(Date.now()), 1000)
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(t)
      clearInterval(c)
      document.removeEventListener('visibilitychange', load)
    }
  }, [])
  if (rows.length === 0) return null
  const at = now + skew.current
  return (
    <div className="upc">
      <span className="upc-head">Upcoming launches</span>
      {rows.slice(0, SHOWN).map((s) => (
        <Link key={s.id} href={`/soon/${s.id}`} className="upc-row">
          <TokenImage t={{ hue: hueOf(s.id), ticker: s.ticker, name: s.name, imageCid: cidOfUrl(s.url) }} size={32} />
          <span className="upc-name">
            ${cleanLabel(s.ticker)}
            <small>{cleanLabel(s.name)}</small>
          </span>
          <span className="upc-left">{s.startsAt - at > 0 ? `in ${countdown(s.startsAt - at)}` : 'now'}</span>
        </Link>
      ))}
    </div>
  )
}
