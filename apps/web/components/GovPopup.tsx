'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { API, LIVE } from '@/lib/api'
import { useWallet } from '@/lib/wallet'

/**
 * The governance note (a pop-up over the page until 21 Dec): a small card in the corner, for a connected
 * wallet only, once per browser. A first-time visitor who follows a link to a token sees the token.
 * - While a $QWOOP proposal is open, it names that vote and links to it (one showing per proposal).
 * - Before the first vote opens, TEASER points to the Locker, so holders lock in time: a vote's snapshot
 *   only counts locks made at least a day before it opens.
 * It never covers the page, takes no focus, asks for no signature, and stays off /vote, the launch form and
 * the trading pages (a phone has its Buy and Sell bar there).
 */
const TEASER = { id: 'launch-1', on: true }
const LOCK_HREF = '/m/3802719869#locks'

type Open = { id: string; title: string; endsAt: number }

const seenKey = (id: string) => `qwoop.gov.seen.${id}`

function ends(at: number) {
  return new Date(at * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'
}

export function GovPopup() {
  const path = usePathname()
  const [show, setShow] = useState<{ key: string; open: Open | null } | null>(null)
  const me = useWallet().activeAddress
  const quiet = /^\/(vote|launch|t|m)(\/|$)/.test(path)

  useEffect(() => {
    if (!LIVE || !me || quiet) return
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
  }, [me, quiet])

  if (show === null || !me || quiet) return null
  function close() {
    try {
      if (show !== null) localStorage.setItem(seenKey(show.key), '1')
    } catch {}
    setShow(null)
  }
  const p = show.open

  return (
    <aside className="gov-note" aria-label="Governance">
      <button type="button" className="gov-note-x" onClick={close} aria-label="Close">
        ×
      </button>
      <p className="gov-note-t">{p === null ? 'Lock $QWOOP to vote' : p.title}</p>
      <p className="gov-note-s">
        {p === null
          ? 'The first vote sets how big a launch’s pool gets before it bonds. Locks made before it opens count.'
          : `Open until ${ends(p.endsAt)}. Voting is a free wallet signature.`}
      </p>
      <p className="gov-note-a">
        <Link className="btn btn-sm" href={p === null ? LOCK_HREF : '/vote'} onClick={close}>
          {p === null ? 'Lock $QWOOP' : 'See the vote'}
        </Link>
        {p === null && (
          <Link className="linkish" href="/vote" onClick={close}>
            How voting works
          </Link>
        )}
      </p>
    </aside>
  )
}
