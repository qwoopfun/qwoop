'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { micro } from '@/lib/api'
import { fmtAlgo } from '@/lib/format'
import { hueOf } from '@/lib/live'
import { type LeaderKind, type LeaderRow, type Period, social } from '@/lib/social'
import { demoImage } from '@/lib/image'
import { FeedState, TokenImage, WalletDot } from './bits'
import { Name } from './Name'

export const PERIODS: { id: Period; label: string; long: string }[] = [
  { id: '24h', label: '24h', long: 'the last 24 hours' },
  { id: '1w', label: '1W', long: 'the last 7 days' },
  { id: '1m', label: '1M', long: 'the last 30 days' },
  { id: 'all', label: 'All', long: 'all time' },
]

const REFRESH_MS = 30_000
/** One request per kind and period at a time, shared by the panel and the ticker band. */
const inflight = new Map<string, { at: number; p: Promise<LeaderRow[]> }>()
function fetchLeaders(kind: LeaderKind, period: Period): Promise<LeaderRow[]> {
  const key = `${kind}:${period}`
  const hit = inflight.get(key)
  if (hit && Date.now() - hit.at < 10_000) return hit.p
  const p = social.leaderboard(kind, period).then((r) => r.rows)
  inflight.set(key, { at: Date.now(), p })
  p.catch(() => inflight.delete(key))
  return p
}

/** Live leaderboard rows, or the demo's when `demo` is given. null while loading; 'failed' when the API is down. */
export function useLeaders(kind: LeaderKind, period: Period, demo?: Record<LeaderKind, Record<Period, LeaderRow[]>>): LeaderRow[] | null | 'failed' {
  const [rows, setRows] = useState<LeaderRow[] | null | 'failed'>(demo ? demo[kind][period] : null)
  useEffect(() => {
    if (demo) {
      setRows(demo[kind][period])
      return
    }
    let alive = true
    setRows(null)
    const load = () => {
      if (document.visibilityState !== 'visible') return
      fetchLeaders(kind, period)
        .then((r) => alive && setRows(r))
        .catch(() => alive && setRows((x) => (Array.isArray(x) ? x : 'failed')))
    }
    load()
    const t = setInterval(load, REFRESH_MS)
    // a tab opened in the background skips the first load: it reads as soon as it is shown, not 30 s later
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(t)
      document.removeEventListener('visibilitychange', load)
    }
  }, [kind, period, demo])
  return rows
}

export const signedAlgo = (m: string) => {
  const v = micro(m)
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${fmtAlgo(Math.abs(v))}`
}

interface Props {
  readonly period: Period
  readonly onPeriod: (p: Period) => void
  readonly demo?: Record<LeaderKind, Record<Period, LeaderRow[]>> | undefined
  readonly hues?: Record<string, readonly [number, number]> | undefined
  /** On its own page: the first three as cards, then the list, folded after SHORT rows. */
  readonly page?: boolean
}

/** Rows shown on /leaderboard before "Show all". */
const SHORT = 25

const countOf = (kind: LeaderKind, n: number) => (kind === 'traders' ? `${n} ${n === 1 ? 'trade' : 'trades'}` : `${n} ${n === 1 ? 'coin' : 'coins'}`)

/** Traders by profit, creators by fees, over a period. The header lives in the panel. */
export function LeaderboardBody({ period, onPeriod, demo, hues, page = false }: Props) {
  const [kind, setKind] = useState<LeaderKind>('traders')
  const [all, setAll] = useState(false)
  const rows = useLeaders(kind, period, demo)
  const long = PERIODS.find((p) => p.id === period)!.long
  return (
    <div className={rows === null ? 'lead lead-wait' : 'lead'}>
      <div className="lead-bar">
        <div className="ptabs" role="group" aria-label="Leaderboard">
          {(['traders', 'creators'] as const).map((k) => (
            <button key={k} type="button" className={k === kind ? 'on' : ''} aria-pressed={k === kind} onClick={() => setKind(k)}>
              {k === 'traders' ? 'Traders' : 'Creators'}
            </button>
          ))}
        </div>
        <div className="seg2 seg-sm" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button key={p.id} type="button" className={p.id === period ? 'on' : ''} aria-pressed={p.id === period} onClick={() => onPeriod(p.id)} title={long === p.long ? undefined : p.long}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
      {demo && <p className="demo-note">Demo leaderboard, computed from the simulated trades.</p>}
      {rows === null && <FeedState state="loading" what="the leaderboard" />}
      {rows === 'failed' && <FeedState state="failed" what="leaderboard" />}
      {Array.isArray(rows) && rows.length === 0 && <p className="empty none" data-glyph="list">{kind === 'traders' ? `Nobody traded in ${long}.` : `No creator earned fees in ${long}.`}</p>}
      {page && Array.isArray(rows) && rows.length >= 3 && (
        <ol className="podium" aria-label="The first three">
          {rows.slice(0, 3).map((r) => (
            <li key={r.address} className={`podium-${r.rank}`}>
              <span className="podium-rank tnum">{r.rank}</span>
              <WalletDot address={r.address} />
              <b>
                <Link prefetch={false} href={`/u/${r.address}`}>
                  <Name address={r.address} />
                </Link>
              </b>
              <span className={`podium-v tnum ${kind === 'creators' || micro(r.profit) > 0 ? 'up' : micro(r.profit) < 0 ? 'dn' : ''}`}>
                {kind === 'creators' ? `+${fmtAlgo(micro(r.profit))}` : signedAlgo(r.profit)} <small>ALGO</small>
              </span>
              <span className="fine">{countOf(kind, r.trades)}</span>
            </li>
          ))}
        </ol>
      )}
      {Array.isArray(rows) && rows.length > 0 && (
        <ol className="lead-list" aria-label={`${kind === 'traders' ? 'Traders by profit' : 'Creators by fees earned'}, ${long}`}>
          {(page ? rows.slice(rows.length >= 3 ? 3 : 0, all ? undefined : SHORT) : rows).map((r) => {
            const v = micro(r.profit)
            return (
              <li key={r.address} className="lead-row">
                <span className={`lead-rank tnum ${r.rank <= 3 ? 'top' : ''}`}>{r.rank}</span>
                <Link prefetch={false} href={`/u/${r.address}`} className="call-av" tabIndex={-1} aria-hidden>
                  <WalletDot address={r.address} />
                </Link>
                <span className="lead-who">
                  <b title={r.address}>
                    <Link prefetch={false} href={`/u/${r.address}`} className="plink">
                      <Name address={r.address} />
                    </Link>
                  </b>
                  <span className="lead-coins">
                    {r.top.map((c) => (
                      <Link key={c.assetId} href={`/t/${c.assetId}`} title={`${c.name} (${c.ticker})`} aria-label={`${c.name} (${c.ticker})`}>
                        <TokenImage t={{ hue: hues?.[c.assetId] ?? hueOf(c.assetId), ticker: c.ticker, name: c.name, imageCid: c.imageCid ?? null, ...(hues?.[c.assetId] ? { image: demoImage(c.ticker) } : {}) }} size={18} />
                      </Link>
                    ))}
                    <span className="fine">{countOf(kind, r.trades)}</span>
                  </span>
                </span>
                <span className={`lead-pnl tnum ${kind === 'creators' || v > 0 ? 'up' : v < 0 ? 'dn' : ''}`}>
                  {kind === 'creators' ? `+${fmtAlgo(v)}` : signedAlgo(r.profit)} <span className="fine">ALGO</span>
                </span>
              </li>
            )
          })}
        </ol>
      )}
      {page && !all && Array.isArray(rows) && rows.length > SHORT && (
        <button type="button" className="btn btn-soft wide lead-all" onClick={() => setAll(true)}>
          Show all {rows.length}
        </button>
      )}
      {/* the method in one hover or tap, not a paragraph under the list (Neon, 18 Dec) */}
      {!page && (
        <details className="fine lead-foot">
          <summary>How this is counted</summary>
          {kind === 'traders'
            ? 'Profit over the period from indexed trades: sells minus buys, plus what is still held at the last indexed price (est.). Past results say nothing about the future.'
            : 'Creator fees earned by each creator’s launches over the period, from indexed trades and harvests.'}
        </details>
      )}
    </div>
  )
}
