'use client'

import Link from 'next/link'
import { useEffect, useId, useMemo, useState } from 'react'
import { api, roundOf } from '@/lib/api'
import { type CoinRow, TABS, TAB_SOURCE, type Tab, algoToBond, liveCoinRow, nextToBond, tabRows } from '@/lib/coins'
import { fmtAge, fmtAlgo, fmtPct, fmtPrice } from '@/lib/format'
import { Label, NotOfficial, OfficialQwoop } from './NotOfficial'
import { Icon, Progress, ScoreBadge, TokenImage } from './bits'
import { anchors } from './TokenLinks'
import { Upcoming } from './Upcoming'
import { UsdCompact } from './Usd'

/** The /coins table's tabs, without "Last trade" (the panel is narrow); the rows and their order come from lib/coins. */
const PANEL_TABS = (Object.keys(TABS) as Tab[]).filter((t) => t !== 'lasttrade')
const SOCIALS_KEY = 'qwoop:coins:socials'
const HOME_ROWS = 20
const MIN_TRENDING = 5
const REFRESH_MS = 8_000 // the indexer writes about every 8 s: a faster poll mostly fetches the same rows

/**
 * The creator's website and socials as small icons on a row (7 Dec, asked for in the community chat).
 * The row is a link to the token, and a link may not hold links: each icon opens its page itself.
 */
function RowSocials({ r }: { r: CoinRow }) {
  if (!r.links) return null
  const list = anchors(r.links)
  if (list.length === 0) return null
  const open = (e: React.SyntheticEvent, href: string) => {
    e.preventDefault()
    e.stopPropagation()
    window.open(href, '_blank', 'noopener,noreferrer')
  }
  return (
    <span className="cp-socials">
      {list.map((a) => (
        <span
          key={a.key}
          role="link"
          tabIndex={0}
          className="cp-social"
          title={a.label}
          aria-label={a.label}
          onClick={(e) => open(e, a.href)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') open(e, a.href)
          }}
        >
          {a.icon}
        </span>
      ))}
    </span>
  )
}

export function CoinListRow({ r, now }: { r: CoinRow; now: number }) {
  const t = r.t
  const change = r.stats?.['24h'].changePct ?? t.change24h
  return (
    <Link href={`/t/${t.asset}`} className="cp-row">
      <TokenImage t={t} size={36} />
      <span className="cp-id">
        <span className="cp-name">
          <span className="cp-nm">
            <b>
              <Label s={t.ticker} />
            </b>{' '}
            <span className="mut">
              <Label s={t.name} />
            </span>
          </span>
          <RowSocials r={r} />
        </span>
        <span className="cp-meta">
          <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
          <OfficialQwoop ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
          <span>{fmtAge(now - t.launchTime)}</span>
          <span>
            {t.holders} {t.holders === 1 ? 'holder' : 'holders'}
          </span>
          {r.status === 'window' && <span className="badge badge-window">Window · {t.windowSecondsLeft}s</span>}
          {r.status === 'completed' && <span className="badge">Graduating</span>}
          {r.status === 'graduated' && <span className="badge">Graduated</span>}
          {r.status === 'curve' && t.progress >= 50 && <span className="badge">{t.progress}%</span>}
          {/* only a score with something over its threshold: a row of 100s says nothing */}
          {r.status !== 'window' && t.safety.score < 100 && <ScoreBadge score={t.safety.score} level={t.safety.level} />}
        </span>
      </span>
      <span className="cp-num">
        <b className="tnum">
          <UsdCompact algo={t.marketCap} unit={false} />
        </b>
        <span className="fine tnum">{fmtPrice(t.price)}</span>
        <span className={`chg tnum ${change >= 0 ? 'up' : 'dn'}`}>{fmtPct(change)}</span>
      </span>
    </Link>
  )
}

const NEXT_REFRESH_MS = 15_000 // the card moves slowly: half the list's pace is enough
/** Typing waits this long before the list asks the API again. */
const SEARCH_DEBOUNCE_MS = 300

/**
 * "Next to bond" (7 Dec): the coin on its curve closest to graduation, in front of the list, with what
 * is still missing. Hidden while no coin is past NEXT_TO_BOND_MIN_PCT (lib/coins.ts).
 */
export function NextToBond({ demo }: { demo?: readonly CoinRow[] | undefined }) {
  const [rows, setRows] = useState<CoinRow[] | null>(demo ? [...demo] : null)
  useEffect(() => {
    if (demo) return
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const l = await api.launches(TAB_SOURCE.graduating, 10)
        const round = await roundOf(l)
        if (alive) setRows(l.launches.map((x) => liveCoinRow(x, round)))
      } catch {
        // the card is extra: on a failed read it keeps what it showed
      }
    }
    void load()
    const t = setInterval(() => void load(), NEXT_REFRESH_MS)
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(t)
      document.removeEventListener('visibilitychange', load)
    }
  }, [demo])
  const r = rows ? nextToBond(rows) : null
  if (!r) return null
  const t = r.t
  const left = algoToBond(r)
  return (
    <Link href={`/t/${t.asset}`} className="ntb" aria-label={`Next to bond: ${t.ticker}, ${t.progress}% of its curve filled, ${fmtAlgo(left)} ALGO to go`}>
      <span className="ntb-tag">
        <span className="live-dot" aria-hidden /> Next to bond
      </span>
      <span className="ntb-main">
        <TokenImage t={t} size={40} />
        <span className="ntb-id">
          <b>
            <Label s={t.ticker} />
          </b>
          {t.name.trim().toUpperCase() !== t.ticker.trim().toUpperCase() && (
            <span className="mut">
              <Label s={t.name} />
            </span>
          )}
        </span>
        <b className="ntb-pct tnum">{t.progress}%</b>
      </span>
      <Progress value={t.progress} />
      <span className="ntb-foot">
        <span className="tnum">
          <b>{fmtAlgo(left)} ALGO</b> to go, then Tinyman with the liquidity locked
        </span>
        <span className="ntb-cta">Trade</span>
      </span>
    </Link>
  )
}

/** The home's Coins panel: compact rows of the coins table's data, its sorts as tabs. */
export function CoinsBody({ demo, now: demoNow }: { demo?: readonly CoinRow[] | undefined; now?: number }) {
  const [tab, setTab] = useState<Tab>('trending')
  // only coins with a website or socials: remembered on this device
  const [socials, setSocials] = useState(false)
  useEffect(() => {
    try {
      setSocials(localStorage.getItem(SOCIALS_KEY) === '1')
    } catch {
      // storage off: the filter starts off
    }
  }, [])
  const toggleSocials = () => {
    const on = !socials
    setSocials(on)
    try {
      localStorage.setItem(SOCIALS_KEY, on ? '1' : '0')
    } catch {
      // storage off: it lasts for this page only
    }
  }
  /** The search box, and the search the list runs (the box after a short pause). */
  const searchId = useId()
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim().slice(0, 64)), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [search])
  const [rows, setRows] = useState<CoinRow[] | null>(demo ? [...demo] : null)
  const [failed, setFailed] = useState(false)
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [clock, setClock] = useState(() => Date.now())

  useEffect(() => {
    if (demo) return
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const l = await api.launches(TAB_SOURCE[tab], 50, undefined, socials, q === '' ? undefined : q)
        const round = await roundOf(l)
        if (!alive) return
        setRows(l.launches.map((x) => liveCoinRow(x, round)))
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
  }, [demo, tab, socials, q])

  // the Window countdown moves every second between two reads
  const anyWindow = (rows ?? []).some((r) => r.status === 'window' && r.t.windowSecondsLeft > 0)
  useEffect(() => {
    if (!anyWindow || demo) return
    const t = setInterval(() => setClock(Date.now()), 1_000)
    return () => clearInterval(t)
  }, [anyWindow, demo])
  const elapsed = Math.max(0, Math.floor((clock - loadedAt) / 1000))
  const now = demoNow ?? Math.floor(clock / 1000)

  const sorted = useMemo(() => tabRows(rows ?? [], tab, '24h'), [rows, tab])
  // the home shows the head of the list, the rest is on /coins (9 Dec: 50 rows made a 4,000 px phone page).
  // Trending leaves out the coins nobody traded in 24 h, unless that would leave the tab nearly empty.
  const head = useMemo(() => {
    if (demo) return sorted
    if (q !== '') return sorted.slice(0, HOME_ROWS)
    const live = tab === 'trending' ? sorted.filter((r) => r.status === 'window' || (r.stats?.['24h'].volume ?? r.t.volume24h) > 0) : sorted
    return (live.length >= MIN_TRENDING ? live : sorted).slice(0, HOME_ROWS)
  }, [sorted, tab, demo, q])
  const more = sorted.length - head.length
  const shown = useMemo(
    () => head.map((r) => (r.t.windowSecondsLeft > 0 && !demo ? { ...r, t: { ...r.t, windowSecondsLeft: Math.max(0, r.t.windowSecondsLeft - elapsed) } } : r)),
    [head, elapsed, demo],
  )

  return (
    <div className="cp">
      <NextToBond demo={demo} />
      {!demo && <Upcoming />}
      <div className="cp-tabs">
        {/* the tabs scroll sideways; the Socials button stays outside the scroller, so it never covers one */}
        <div className="ptabs cp-ptabs" role="group" aria-label="Sort coins">
          {PANEL_TABS.map((t) => (
            <button key={t} type="button" className={t === tab ? 'on' : ''} aria-pressed={t === tab} onClick={() => setTab(t)}>
              {TABS[t]}
            </button>
          ))}
        </div>
        {!demo && (
          <button type="button" className={`cp-filter${socials ? ' on' : ''}`} aria-pressed={socials} onClick={toggleSocials} title="Only coins with a website or socials">
            <Icon name="globe" />
            Socials
          </button>
        )}
      </div>
      {!demo && (
        <label className="mk-search cp-search" htmlFor={searchId}>
          <span className="sr-only">Search coins by name, ticker or asset ID</span>
          <input id={searchId} type="search" placeholder="Search name, ticker or asset ID" autoComplete="off" value={search} maxLength={64} onChange={(e) => setSearch(e.target.value)} />
        </label>
      )}
      {demo && <p className="demo-note">Demo coins, simulated on the real curve.</p>}
      {rows === null && (
        <p className="empty" role={failed ? 'alert' : undefined}>
          {failed ? "Can't reach the Qwoop API right now. Retrying…" : 'Loading coins…'}
        </p>
      )}
      {rows !== null && shown.length === 0 && (
        <p className="empty">{q !== '' ? `No coin matches “${q}”.` : socials ? 'No coin in this tab has a website or socials yet.' : tab === 'window' ? 'No coin is in its Window right now.' : tab === 'graduated' ? 'No coin has graduated yet.' : 'No coins yet. Be the first to launch one.'}</p>
      )}
      {shown.length > 0 && (
        <div className="cp-list">
          <div className="cp-row cp-head" aria-hidden>
            <span />
            <span>Coin</span>
            <span className="r">MC · price (ALGO)</span>
          </div>
          {shown.map((r) => (
            <CoinListRow key={r.t.asset} r={r} now={now} />
          ))}
          {more > 0 && (
            <Link href={q !== '' ? `/coins?q=${encodeURIComponent(q)}` : '/coins'} className="cp-more linkish">
              See all coins ({more} more) →
            </Link>
          )}
        </div>
      )}
    </div>
  )
}
