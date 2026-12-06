'use client'

import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { type LaunchSummary, api, roundOf } from '@/lib/api'
import { summaryView } from '@/lib/live'
import { LaunchesView, type SortKey, parseSort } from './LaunchesView'

/** Which API list feeds each tab (the API sorts each one, so the first 100 are the right 100). */
const SOURCE: Record<SortKey, string> = { mcap: 'mcap', volume: 'trending', new: 'new', graduation: 'graduating', window: 'window' }
/** The feed refreshes this often while the tab is visible (the API caches each answer for a block). */
const REFRESH_MS = 8_000 // the indexer writes about every 8 s: a faster poll mostly fetches the same rows

export function LiveLaunches() {
  const sp = useSearchParams()
  const { sort, view } = parseSort(sp.get('sort') ?? undefined, sp.get('view') ?? undefined)
  const [list, setList] = useState<LaunchSummary[] | null>(null)
  const [round, setRound] = useState<bigint | null>(null)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  /** When the list was read, and a clock that ticks each second only while a Window is open. */
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [clock, setClock] = useState(() => Date.now())
  const anyWindow = (list ?? []).some((l) => l.status === 'window')

  useEffect(() => {
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const l = await api.launches(SOURCE[sort], 100)
        const round = await roundOf(l)
        if (!alive) return
        setList(l.launches)
        setRound(round)
        setNow(Math.floor(Date.now() / 1000))
        setLoadedAt(Date.now())
        setClock(Date.now())
        setFailed(false)
      } catch {
        if (alive) setFailed(true)
      }
    }
    void load()
    const t = setInterval(() => void load(), REFRESH_MS)
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(t)
      document.removeEventListener('visibilitychange', load)
    }
  }, [sort])

  // the countdown moves every second between two reads of the feed
  useEffect(() => {
    if (!anyWindow) return
    const t = setInterval(() => setClock(Date.now()), 1_000)
    return () => clearInterval(t)
  }, [anyWindow])
  const elapsed = Math.max(0, Math.floor((clock - loadedAt) / 1000))

  const notice =
    list === null ? (
      failed ? (
        <p className="empty" role="alert">
          Can&apos;t reach the Qwoop API right now. The chain is fine; this page will retry by itself.
        </p>
      ) : (
        <p className="empty">Loading launches…</p>
      )
    ) : undefined

  return <LaunchesView all={(list ?? []).map((l) => {
        const v = summaryView(l, round)
        return v.windowSecondsLeft > 0 ? { ...v, windowSecondsLeft: Math.max(0, v.windowSecondsLeft - elapsed) } : v
      })} sort={sort} view={view} now={now} demo={false} notice={notice} />
}
