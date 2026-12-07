'use client'

import { cleanLabel } from '@qwoop/market'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { LIVE, type TickerLaunch, api } from '@/lib/api'
import { fmtBps } from '@/lib/format'

/** The other launches with a ticker, oldest first; null until read (or when the read failed). */
export function useTickerLaunches(ticker: string, enabled = true): TickerLaunch[] | null {
  const [rows, setRows] = useState<TickerLaunch[] | null>(null)
  useEffect(() => {
    setRows(null)
    if (!LIVE || !enabled || !/^[A-Za-z0-9$]{1,8}$/.test(ticker)) return
    const ctl = new AbortController()
    // after the typing stops: the form asks once per ticker, not once per key
    const t = setTimeout(() => {
      api.ticker(ticker, ctl.signal).then(
        (r) => setRows(r.launches),
        () => {},
      )
    }, 400)
    return () => {
      clearTimeout(t)
      ctl.abort()
    }
  }, [ticker, enabled])
  return rows
}

const where = (x: TickerLaunch) => (x.status === 'graduated' ? 'on Tinyman' : x.status === 'completed' ? 'curve full' : x.status === 'window' ? 'in its Window' : `${fmtBps(x.progressBps)} of its curve`)
const furthest = (xs: readonly TickerLaunch[]) => xs.reduce((a, b) => (b.progressBps > a.progressBps ? b : a))

/** The launch form's note when the ticker is taken: launching is still allowed, the buyer just has to tell them apart. */
export function TickerTaken({ ticker }: { ticker: string }) {
  const rows = useTickerLaunches(ticker)
  if (!rows || rows.length === 0) return null
  const top = furthest(rows)
  const t = cleanLabel(ticker.toUpperCase())
  return (
    <p className="fine warn-note" role="status">
      ${t} is already the ticker of {rows.length === 1 ? 'a token' : `${rows.length} tokens`} on Qwoop
      {rows.length > 1 ? ', furthest along ' : ': '}
      <Link href={`/t/${top.assetId}`} target="_blank">
        {cleanLabel(top.name)}
      </Link>{' '}
      ({where(top)}). You can still launch it; yours would be a separate token, and people tell them apart by the asset ID. A ticker of your own is easier to find.
    </p>
  )
}

/** A token page's note when another token had its ticker first. */
export function TickerTwins({ asset, ticker }: { asset: string; ticker: string }) {
  const rows = useTickerLaunches(ticker)
  if (!rows) return null
  const i = rows.findIndex((x) => x.assetId === asset)
  if (i < 0) return null
  const earlier = rows.slice(0, i)
  const later = rows.length - i - 1
  if (earlier.length === 0 && later === 0) return null
  const t = cleanLabel(ticker)
  const first = earlier[0]
  return (
    <p className="fine warn-note ticker-twins" role="note">
      {first ? (
        <>
          Another token with the ticker ${t} was launched earlier:{' '}
          <Link href={`/t/${first.assetId}`}>
            {cleanLabel(first.name)} (asset {first.assetId})
          </Link>
          , {where(first)}
          {earlier.length > 1 ? `, and ${earlier.length - 1} more before this one` : ''}.{' '}
        </>
      ) : (
        <>This is the first token with the ticker ${t}. </>
      )}
      {later > 0 ? `${later} later ${later === 1 ? 'token uses' : 'tokens use'} it too. ` : ''}
      Check the asset ID ({asset}) before you buy.
    </p>
  )
}
