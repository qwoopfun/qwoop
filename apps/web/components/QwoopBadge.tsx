'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { qwoopVerified } from '@/lib/verify'
import { Icon } from './Icon'

/** "Verified by Qwoop": the team checked this project by hand (qwoop.fun/verify). Nothing for the rest. */
export function QwoopBadge({ asset }: { asset: string }) {
  const [ok, setOk] = useState(false)
  useEffect(() => {
    let live = true
    void qwoopVerified(asset).then((v) => live && setOk(v))
    return () => {
      live = false
    }
  }, [asset])
  if (!ok) return null
  return (
    <Link className="mk-flag ok qwoop-flag" href="/verify" title="The Qwoop team checked this project by hand: links, code, team and a call with the lead.">
      <Icon name="check" size={12} /> Verified by Qwoop
    </Link>
  )
}
