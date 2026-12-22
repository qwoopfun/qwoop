'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { type ReactNode, useEffect, useState } from 'react'
import { API, LIVE } from '@/lib/api'
import { VOTE_ASSET } from '@/lib/firstVote'
import { useFirstVote } from '@/lib/useFirstVote'
import { useWallet } from '@/lib/wallet'

/**
 * The governance note (a pop-up over the page until 21 Dec): a small card in the corner, for a connected
 * wallet only, once per browser. A first-time visitor who follows a link to a token sees the token.
 * - While a $QWOOP proposal is open, it names that vote and links to it (one showing per proposal).
 * - Before the first vote opens, lib/firstVote says what this wallet can do about it: extend a lock that is
 *   too short to count, or make one in time.
 * `otherwise`: what the corner holds for a wallet that has nothing to hear about a vote, or closed it on an
 * earlier page; never right after it was closed on this one.
 * It never covers the page, takes no focus, asks for no signature, and stays off /vote, the launch form and
 * the trading pages (a phone has its Buy and Sell bar there).
 */
const LOCK_HREF = `/m/${VOTE_ASSET}#locks`

type Open = { id: string; title: string; endsAt: number }

const seenKey = (id: string) => `qwoop.gov.seen.${id}`
const seen = (id: string) => {
  try {
    return localStorage.getItem(seenKey(id)) === '1'
  } catch {
    return true
  }
}

function ends(at: number) {
  return new Date(at * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'
}

export function GovPopup({ otherwise = null }: { otherwise?: ReactNode } = {}) {
  const path = usePathname()
  const me = useWallet().activeAddress
  const quiet = /^\/(vote|launch|t|m)(\/|$)/.test(path)
  // undefined: not asked yet; null: voting is on and nothing is open
  const [open, setOpen] = useState<Open | null | undefined>(undefined)
  // voting is off here, or could not be read
  const [failed, setFailed] = useState(false)
  const [closed, setClosed] = useState<string | null>(null)
  const note = useFirstVote(me, LIVE && !quiet && open === null)

  useEffect(() => {
    if (!LIVE || !me || quiet) return
    let gone = false
    setFailed(false)
    fetch(`${API}/v1/proposals?state=open`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { enabled?: boolean; proposals?: Open[] } | null) => {
        if (!gone && d?.enabled === true) setOpen(d.proposals?.[0] ?? null)
        else if (!gone) setFailed(true)
      })
      .catch(() => {
        if (!gone) setFailed(true)
      })
    return () => {
      gone = true
    }
  }, [me, quiet])

  if (!me || quiet) return null
  const key = open?.id ?? note?.id
  if (key !== undefined && closed === key) return null
  // still being asked: an empty corner, so one note never replaces another under the reader's eyes
  if (!failed && (open === undefined || (open === null && note === undefined))) return null
  if (key === undefined || seen(key)) return otherwise
  const close = () => {
    try {
      localStorage.setItem(seenKey(key), '1')
    } catch {}
    setClosed(key)
  }

  return (
    <aside className="gov-note" aria-label="Governance">
      <button type="button" className="gov-note-x" onClick={close} aria-label="Close">
        ×
      </button>
      <p className="gov-note-t">{open?.title ?? note?.title}</p>
      <p className="gov-note-s">{open ? `Open until ${ends(open.endsAt)}. Voting is a free wallet signature.` : note?.text}</p>
      <p className="gov-note-a">
        {!open && note?.act ? (
          <>
            <Link className="btn btn-sm btn-brand" href={LOCK_HREF} onClick={close}>
              {note.act}
            </Link>
            <Link className="linkish" href="/vote" onClick={close}>
              How voting works
            </Link>
          </>
        ) : (
          <Link className="btn btn-sm" href="/vote" onClick={close}>
            {open ? 'See the vote' : 'How voting works'}
          </Link>
        )}
      </p>
    </aside>
  )
}
