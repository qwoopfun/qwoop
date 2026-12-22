'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { CoinRow } from '@/lib/coins'
import type { CallItem, LeaderKind, LeaderRow, Period } from '@/lib/social'
import { WalletDot } from './bits'
import { CoinsBody } from './CoinsPanel'
import { DemoCalls } from './DemoCalls'
import { HomePulse } from './HomePulse'
import { LeaderboardBody, PERIODS, signedAlgo, useLeaders } from './LeaderboardPanel'
import { LiveCalls } from './LiveCalls'
import { Name } from './Name'

export interface HomeDemo {
  coins: CoinRow[]
  calls: CallItem[]
  leaders: Record<LeaderKind, Record<Period, LeaderRow[]>>
  hues: Record<string, readonly [number, number]>
  now: number
}

type PanelId = 'coins' | 'calls' | 'leaderboard'
const PANELS: { id: PanelId; title: string }[] = [
  { id: 'coins', title: 'Coins' },
  { id: 'calls', title: 'Callouts' },
  { id: 'leaderboard', title: 'Leaderboard' },
]

const ICON: Record<PanelId, string> = {
  coins: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v10M9.5 9.5c0-1.1 1.1-2 2.5-2s2.5.9 2.5 2-1.1 1.7-2.5 2-2.5.9-2.5 2 1.1 2 2.5 2 2.5-.9 2.5-2',
  calls: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12ZM8.5 10.5h7M8.5 13.5h4.5',
  leaderboard: 'M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4ZM17 6h3v1a3 3 0 0 1-3 3M7 6H4v1a3 3 0 0 0 3 3',
}

function PanelIcon({ id }: { id: PanelId }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={ICON[id]} />
    </svg>
  )
}

/** Top traders of the period, scrolling (CSS only); still and scrollable with reduced motion. */
function TickerBand({ period, demo }: { period: Period; demo?: HomeDemo['leaders'] | undefined }) {
  const rows = useLeaders('traders', period, demo)
  const top = Array.isArray(rows) ? rows.filter((r) => BigInt(r.profit) > 0n).slice(0, 12) : []
  const label = PERIODS.find((p) => p.id === period)!.label
  // while it loads, or cannot be read, the band keeps its place on a phone; an empty period gives it back
  if (top.length === 0) return <div className={Array.isArray(rows) ? 'tickerband empty-band' : 'tickerband empty-band band-wait'} aria-hidden />
  // a short list repeats so one half of the track is always wider than the band
  const loop = Array.from({ length: Math.ceil(10 / top.length) }, () => top).flat()
  const items = (hidden: boolean) =>
    loop.map((r, i) => (
      <li key={`${hidden ? 'b' : 'a'}${i}`} aria-hidden={hidden || i >= top.length || undefined}>
        {/* the copies that keep the loop seamless are hidden from screen readers and out of the Tab order */}
        <Link prefetch={false} href={`/u/${r.address}`} tabIndex={hidden || i >= top.length ? -1 : undefined}>
          <WalletDot address={r.address} />
          <span>
            <Name address={r.address} />
          </span>
          <b className="up tnum">{signedAlgo(r.profit)} ALGO</b>
        </Link>
      </li>
    ))
  return (
    <section className="tickerband" aria-label={`Top traders, ${label}, estimated profit at the last price${demo ? ', demo' : ''}`} title="Estimated profit at the last indexed price. Past results say nothing about the future.">
      <span className="tickerband-tag">
        <span className="tb-long">Top traders · </span>
        {label} · est.
        {demo ? ' · demo' : ''}
      </span>
      <div className="tickerband-view">
        <ul className="tickerband-track">
          {items(false)}
          {items(true)}
        </ul>
      </div>
    </section>
  )
}

type SideId = Exclude<PanelId, 'coins'>

/**
 * The home: Coins on 65% of the width, Callouts and the Leaderboard on the other 35% behind two tabs
 * (Neon, phase 2), each scrolling on its own; on phones one panel at a time behind a switcher. Plain CSS grid.
 */
export function HomeTerminal({ demo }: { demo?: HomeDemo | undefined }) {
  const [show, setShow] = useState<PanelId>('coins')
  const [side, setSide] = useState<SideId>('calls')
  const [period, setPeriod] = useState<Period>('24h')

  // /#leaderboard (the nav's link) opens that panel on phones too
  useEffect(() => {
    const fromHash = () => {
      const h = window.location.hash.slice(1)
      if (h === 'leaderboard' || h === 'calls' || h === 'coins') setShow(h)
      if (h === 'leaderboard' || h === 'calls') setSide(h)
    }
    fromHash()
    window.addEventListener('hashchange', fromHash)
    return () => window.removeEventListener('hashchange', fromHash)
  }, [])

  return (
    <main className="term-page">
      <h1 className="sr-only">Qwoop terminal</h1>
      <div className="term-top">
        <TickerBand period={period} demo={demo?.leaders} />
        <Link href="/about" className="newhere">
          What&apos;s Qwoop?
        </Link>
      </div>
      <HomePulse demo={demo?.coins} />
      <div className="term-switch" role="tablist" aria-label="Panels">
        {PANELS.map((p) => (
          <button key={p.id} type="button" role="tab" id={`tab-${p.id}`} aria-controls={p.id === 'leaderboard' ? 'leaderboard' : `panel-${p.id}`} aria-selected={show === p.id} className={show === p.id ? 'on' : ''} onClick={() => setShow(p.id)}>
            <PanelIcon id={p.id} />
            {p.title}
          </button>
        ))}
      </div>
      <div className="term" data-show={show} data-side={side}>
        {PANELS.map((p) => (
          <section key={p.id} id={p.id === 'leaderboard' ? 'leaderboard' : `panel-${p.id}`} className={`tp tp-${p.id}`} aria-labelledby={`tp-${p.id}-h`}>
            <header className="tp-head">
              {p.id === 'coins' ? (
                <>
                  <PanelIcon id={p.id} />
                  <h2 id={`tp-${p.id}-h`}>{p.title}</h2>
                  <a className="linkish tp-more" href="/coins">
                    All coins
                  </a>
                </>
              ) : (
                <>
                  <h2 id={`tp-${p.id}-h`} className="sr-only">
                    {p.title}
                  </h2>
                  {/* the right column's two panels share this switch; the hidden one keeps its place in the page */}
                  <div className="side-tabs" role="group" aria-label="Right column">
                    {PANELS.filter((x): x is { id: SideId; title: string } => x.id !== 'coins').map((x) => (
                      <button key={x.id} type="button" aria-pressed={side === x.id} className={side === x.id ? 'on' : undefined} onClick={() => setSide(x.id)}>
                        <PanelIcon id={x.id} />
                        {x.title}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </header>
            <div className="tp-body">
              {p.id === 'coins' && <CoinsBody demo={demo?.coins} {...(demo ? { now: demo.now } : {})} />}
              {p.id === 'calls' && (demo ? <DemoCalls calls={demo.calls} hues={demo.hues} now={demo.now} variant="panel" /> : <LiveCalls variant="panel" />)}
              {p.id === 'leaderboard' && <LeaderboardBody period={period} onPeriod={setPeriod} demo={demo?.leaders} hues={demo?.hues} />}
            </div>
          </section>
        ))}
      </div>
    </main>
  )
}
