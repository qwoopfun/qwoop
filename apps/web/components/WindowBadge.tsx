'use client'

import { useEffect, useState } from 'react'
import { windowClock } from '@/lib/windowClock'

/**
 * The Window badge on a token page (D7): counts down between server updates on the page's own clock, in tenths for
 * the last 10 seconds, with a 2 px bar of the time left. Each new count from the server resets it.
 */
export function WindowBadge({ secondsLeft }: { secondsLeft: number }) {
  const [at, setAt] = useState(() => ({ s: secondsLeft, t: 0 }))
  const [now, setNow] = useState(0)

  // a new count from the server starts the local clock again
  useEffect(() => {
    const t = Date.now()
    setAt({ s: secondsLeft, t })
    setNow(t)
  }, [secondsLeft])

  const c = at.t === 0 ? windowClock(secondsLeft, 0, 0) : windowClock(at.s, at.t, now)
  const fast = c.left < 10
  const done = c.left <= 0

  useEffect(() => {
    if (done) return
    const id = window.setInterval(() => setNow(Date.now()), fast ? 100 : 1000)
    return () => window.clearInterval(id)
  }, [fast, done])

  return (
    <span className="hbadge hb-window" title="The Window: every deposit goes in at one price when it closes." style={{ '--left': c.share } as React.CSSProperties}>
      <span className="live-dot" aria-hidden />
      WINDOW <b className="tnum">{c.label}</b>
    </span>
  )
}
