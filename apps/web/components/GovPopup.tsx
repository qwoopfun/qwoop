'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { API, LIVE } from '@/lib/api'

/**
 * The governance pop-up (18 Dec): shown once per wallet-less browser, the first time someone opens any page.
 * - While a $QWOOP proposal is open, it names that vote and links to it (one showing per proposal).
 * - Before the first vote opens, TEASER says governance has started and points to the Locker, so holders lock
 *   in time: a vote's snapshot only counts locks made at least a day before it opens.
 * It never asks to sign anything, stays off /vote, and closes with Esc, the backdrop or the button.
 */
const TEASER = { id: 'launch-1', on: false }
const LOCK_HREF = '/m/3802719869#locks'

type Open = { id: string; title: string; endsAt: number }

const seenKey = (id: string) => `qwoop.gov.seen.${id}`

function ends(at: number) {
  return new Date(at * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'
}

export function GovPopup() {
  const path = usePathname()
  const [show, setShow] = useState<{ key: string; open: Open | null } | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!LIVE || path.startsWith('/vote')) return
    let gone = false
    const seen = (id: string) => {
      try {
        return localStorage.getItem(seenKey(id)) === '1'
      } catch {
        return true
      }
    }
    fetch(`${API}/v1/proposals?state=open`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { enabled?: boolean; proposals?: Open[] } | null) => {
        if (gone || d?.enabled !== true) return
        const p = d.proposals?.[0]
        if (p !== undefined) {
          if (!seen(p.id)) setShow({ key: p.id, open: { id: p.id, title: p.title, endsAt: p.endsAt } })
        } else if (TEASER.on && !seen(TEASER.id)) {
          setShow({ key: TEASER.id, open: null })
        }
      })
      .catch(() => {})
    return () => {
      gone = true
    }
    // only on the first page of a visit
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (show === null) return
    closeRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show])

  if (show === null) return null
  function close() {
    try {
      if (show !== null) localStorage.setItem(seenKey(show.key), '1')
    } catch {}
    setShow(null)
  }
  const p = show.open

  return (
    <div className="gov-pop-back" onClick={close}>
      <div className="gov-pop" role="dialog" aria-modal="true" aria-labelledby="gov-pop-title" onClick={(e) => e.stopPropagation()}>
        <button ref={closeRef} type="button" className="gov-pop-x" onClick={close} aria-label="Close">
          ×
        </button>
        <p className="gov-pop-kick">
          <i aria-hidden /> {p === null ? 'Governance has started' : 'Vote open'}
        </p>
        {p === null ? (
          <>
            <h2 id="gov-pop-title">
              $QWOOP holders now <span>steer Qwoop.</span>
            </h2>
            <p>
              Lock $QWOOP in the Locker to get vote power: the amount times how long the lock still runs, after a 14-day warm-up. Voting is a free wallet signature,
              no transaction.
            </p>
            <p className="gov-pop-next">
              <b>First vote:</b> how big a launch&apos;s pool should be before it bonds. Lock before it opens to take part.
            </p>
          </>
        ) : (
          <>
            <h2 id="gov-pop-title">{p.title}</h2>
            <p>
              Open until {ends(p.endsAt)}. Wallets with $QWOOP locked at the snapshot can vote with a free wallet signature, no transaction.
            </p>
          </>
        )}
        <div className="gov-pop-act">
          {p === null ? (
            <>
              <Link className="btn btn-brand" href={LOCK_HREF} onClick={close}>
                Lock $QWOOP
              </Link>
              <Link className="btn gov-pop-ghost" href="/vote" onClick={close}>
                How voting works
              </Link>
            </>
          ) : (
            <>
              <Link className="btn btn-brand" href={`/vote/${p.id}`} onClick={close}>
                Vote now
              </Link>
              <Link className="btn gov-pop-ghost" href={LOCK_HREF} onClick={close}>
                Lock for the next vote
              </Link>
            </>
          )}
        </div>
        <p className="gov-pop-fine">Locking gives vote power, not rewards. Not investment advice.</p>
      </div>
    </div>
  )
}
