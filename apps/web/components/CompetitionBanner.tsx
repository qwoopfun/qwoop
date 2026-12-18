'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { ROUND, utc } from '@/lib/competition'
import { Icon } from './Icon'

const KEY = `qwoop-comp-banner-${ROUND.id}`

/**
 * The competition banner on every page (11 Dec): a line under the top of the page, not a pop-up, so it never
 * covers the chart or the trade panel. It can be closed for the session, hides on /compete itself, and goes
 * away by itself once the results are out.
 */
export function CompetitionBanner() {
  const path = usePathname()
  const [now, setNow] = useState<number | null>(null)
  const [closed, setClosed] = useState(true)
  useEffect(() => {
    setNow(Date.now())
    setClosed(sessionStorage.getItem(KEY) === '1')
  }, [])
  if (now === null || closed || path === '/compete' || now >= ROUND.resultsAt + 86_400_000) return null
  const open = now < ROUND.closesAt
  const close = () => {
    sessionStorage.setItem(KEY, '1')
    setClosed(true)
  }
  return (
    <div className="comp-banner" role="note">
      <Link href="/compete">
        {open ? (
          <>
            <Icon name="trophy" size={16} /> <b>Competition:</b> 1,000 ALGO for the best utility, 500 ALGO for the best meme token. Entries close {utc(ROUND.closesAt)} <span aria-hidden>→</span>
          </>
        ) : now < ROUND.resultsAt ? (
          <>
            <Icon name="trophy" size={16} /> <b>Competition:</b> entries are closed. Results {utc(ROUND.resultsAt)} <span aria-hidden>→</span>
          </>
        ) : (
          <>
            <Icon name="trophy" size={16} /> <b>Competition results are out</b> <span aria-hidden>→</span>
          </>
        )}
      </Link>
      <button type="button" onClick={close} aria-label="Hide the competition banner">
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}
