'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { type Status, api } from '@/lib/api'
import { type Health, checksOf, runningParts, worstOf } from '@/lib/status'
import { useFeed, useFeedState } from '@/lib/liveFeed'

const POLL_MS = 10_000
const noop = () => undefined

const SUMMARY: Record<Health, string> = { ok: 'Everything is working', slow: 'Working, with something slow or held', down: 'Something is down', wait: 'Checking…' }

export function StatusView({ siteCommit }: { siteCommit?: string }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [ms, setMs] = useState<number | null>(null)
  const [read, setRead] = useState<number | null>(null)
  const [tried, setTried] = useState(false)
  const feed = useFeedState()
  // the page subscribes to the block channel, so the live feed's row is measured, not guessed
  useFeed('round', noop)

  // one check at a time: a slow answer is never overtaken by an older one, and leaving the page aborts it
  const inFlight = useRef<AbortController | null>(null)
  const check = useCallback(async () => {
    if (inFlight.current) return
    const ctl = new AbortController()
    inFlight.current = ctl
    // past the "down" threshold there is nothing more to learn from waiting
    const timer = window.setTimeout(() => ctl.abort(), 8_000)
    const t0 = performance.now()
    // a check that was dropped (page left, tab hidden) writes nothing, even if its answer was already on the way
    const current = () => inFlight.current === ctl && !ctl.signal.aborted
    try {
      const s = await api.status(ctl.signal)
      if (!current()) return
      setStatus(s)
      setMs(Math.round(performance.now() - t0))
    } catch {
      if (!current()) return
      setStatus(null)
      setMs(null)
    } finally {
      window.clearTimeout(timer)
      if (inFlight.current === ctl) inFlight.current = null
    }
    setTried(true)
    setRead(Date.now())
  }, [])

  useEffect(() => {
    void check()
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void check()
    }, POLL_MS)
    // a hidden tab drops its check: a laptop waking from sleep must not read the time asleep as the API's latency,
    // and the check it starts when visible again must not be skipped as "one already in flight"
    const onVis = () => {
      if (document.visibilityState === 'visible') return void check()
      inFlight.current?.abort()
      inFlight.current = null
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVis)
      inFlight.current?.abort()
      inFlight.current = null
    }
  }, [check])

  const checks = tried ? checksOf(status, ms, feed) : []
  const running = runningParts(siteCommit, status)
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
      {running.length > 0 && (
        <p className="fine">
          {'The code running now, from the public repo: '}
          {running.map((r, i) => (
            <span key={r.part}>
              {i > 0 ? ', ' : ''}
              {`${r.part} `}
              <a href={r.url} target="_blank" rel="noopener noreferrer" className="tnum" title={r.sha} aria-label={`${r.part} commit ${r.short}, on GitHub`}>
                {r.short}
              </a>
            </span>
          ))}
          .
        </p>
      )}
      <p className="fine">
        {read !== null ? `Last checked ${new Date(read).toLocaleTimeString('en-GB')}. ` : ''}We do not keep a history of these checks yet. Money in and out of the treasury: <Link href="/transparency">Transparency</Link>.
      </p>
    </main>
  )
}
