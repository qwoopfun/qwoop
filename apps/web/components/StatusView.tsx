'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { type Status, api } from '@/lib/api'
import { type Health, checksOf, worstOf } from '@/lib/status'
import { useFeed, useFeedState } from '@/lib/liveFeed'

const POLL_MS = 10_000
const noop = () => undefined

const SUMMARY: Record<Health, string> = { ok: 'Everything is working', slow: 'Working, with something slow or held', down: 'Something is down', wait: 'Checking…' }

export function StatusView() {
  const [status, setStatus] = useState<Status | null>(null)
  const [ms, setMs] = useState<number | null>(null)
  const [read, setRead] = useState<number | null>(null)
  const [tried, setTried] = useState(false)
  const feed = useFeedState()
  // the page subscribes to the block channel, so the live feed's row is measured, not guessed
  useFeed('round', noop)

  const check = useCallback(async () => {
    const t0 = performance.now()
    try {
      const s = await api.status()
      setStatus(s)
      setMs(Math.round(performance.now() - t0))
    } catch {
      setStatus(null)
      setMs(null)
    }
    setTried(true)
    setRead(Date.now())
  }, [])

  useEffect(() => {
    void check()
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void check()
    }, POLL_MS)
    const onVis = () => {
      if (document.visibilityState === 'visible') void check()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [check])

  const checks = tried ? checksOf(status, ms, feed) : []
  const worst = tried ? worstOf(checks) : 'wait'
  return (
    <main className="wrap tr">
      <header className="page-head tr-head">
        <h1>Status</h1>
      </header>
      <p className="lead">Each part of Qwoop, checked live from your browser every 10 seconds. The contracts run on Algorand whatever this page says: if the site is down, your funds are still where the contracts put them.</p>
      <p className="sx-sum" data-s={worst} role="status" aria-live="polite">
        <span className="sx-dot" aria-hidden="true" />
        {SUMMARY[worst]}
      </p>
      <ul className="sx-list">
        {checks.map((c) => (
          <li key={c.name} className="sx-row" data-s={c.health}>
            <span className="sx-dot" aria-hidden="true" />
            <span className="sx-name">{c.name}</span>
            <span className="sx-val tnum">{c.value}</span>
            <span className="sx-why">{c.why}</span>
          </li>
        ))}
      </ul>
      <p className="fine">
        {read !== null ? `Last checked ${new Date(read).toLocaleTimeString('en-GB')}. ` : ''}We do not keep a history of these checks yet. Money in and out of the treasury: <Link href="/transparency">Transparency</Link>.
      </p>
    </main>
  )
}
