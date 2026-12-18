'use client'

import { cidOfUrl, cleanLabel, reservedMatch } from '@qwoop/market'
import * as C from '@qwoop/curve'
import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { API, LIVE, type RecentTrade, WS_URL, api, micro, roundOf } from '@/lib/api'
import { type CoinRow, NEXT_TO_BOND_MIN_PCT, TAB_SOURCE, algoToBond, liveCoinRow, nextToBond, parseAlgo, quickBuyBlocked } from '@/lib/coins'
import { fmtAge, fmtAlgo } from '@/lib/format'
import { hueOf } from '@/lib/live'
import { notOfficial } from '@/lib/reserved'
import { type Scheduled, countdown, scheduled } from '@/lib/scheduled'
import type { QuickBuyApi } from './CoinsView'
import { Bolt, useQuickBuy } from './QuickAmount'
import { Name } from './Name'
import { Label } from './NotOfficial'
import { useQuickBuyTx } from './QuickBuy'
import { TokenImage } from './TokenImage'

/** The Window and the tape are read this often while the tab is visible (the indexer writes about every 8 s). */
const FAST_MS = 8_000
/** The bond card and the scheduled launches move slowly: every third read. */
const SLOW_EVERY = 3
/** Trades on the tape (four lines fit the card), and how many are read to fill them after the filter. */
const TAPE_ROWS = 4
const TAPE_READ = 12
/** A scheduled launch shows on the Window card from this close to its time. */
const SOON_MS = 24 * 3_600_000
/** The Window's length in seconds (10 rounds of ~2.8 s). */
const WINDOW_S = Math.round(Number(C.WINDOW_ROUNDS) * 2.8)
/** The tape's dot stays green while its newest trade is younger than this. */
const LIVE_TAPE_S = 15 * 60

const official = (r: CoinRow) => notOfficial(r.t.ticker, r.t.name, r.t.asset, undefined, { creator: r.t.creator, factoryAppId: r.t.factoryAppId }) === null

/**
 * The home's pulse (Neon's review, 18 Dec, item 3): above the three panels, the launch whose 28 s
 * Window is open (or the next scheduled one), the newest trades made on Qwoop, and the coin closest
 * to graduation, each with a quick buy through the usual trade path. Reads the API's lists, the
 * scheduled launches and /v1/trades/recent; the WebSocket's `feed` channel (launches, settled Windows,
 * graduations) asks for a fresh read at once. No library: CSS for the motion, still with reduced motion.
 */
export function HomePulse({ demo }: { demo?: readonly CoinRow[] | undefined }) {
  const [windows, setWindows] = useState<CoinRow[]>(() => (demo ? demo.filter((r) => r.status === 'window') : []))
  const [bonding, setBonding] = useState<CoinRow[]>(() => (demo ? [...demo] : []))
  const [soon, setSoon] = useState<Scheduled[]>([])
  /** null until the first read; 'failed' when no read worked yet (a failed read later keeps the rows shown). */
  const [tape, setTape] = useState<RecentTrade[] | null | 'failed'>(demo ? [] : null)
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [clock, setClock] = useState(() => Date.now())
  const skew = useRef(0)
  const tick = useRef(0)
  /** Trades already shown: the ones that arrive later flash once. */
  const seen = useRef<Set<string> | null>(null)
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set())

  const load = useCallback(async (all: boolean) => {
    if (document.visibilityState !== 'visible') return
    const jobs: Promise<unknown>[] = [
      api.launches(TAB_SOURCE.window, 6).then(async (l) => {
        const round = await roundOf(l)
        setWindows(l.launches.map((x) => liveCoinRow(x, round)).filter(official))
        setLoadedAt(Date.now())
        setClock(Date.now())
      }),
      api.recentTrades(TAPE_READ).then((r) => {
        const key = (t: RecentTrade) => `${t.txid}:${t.eventIndex}:${t.side}`
        const before = seen.current
        const keep = r.trades.filter((t) => notOfficial(t.ticker, t.name, t.assetId) === null).slice(0, TAPE_ROWS)
        seen.current = new Set(keep.map(key))
        setFresh(before === null ? new Set() : new Set(keep.map(key).filter((k) => !before.has(k))))
        setTape(keep)
      }, () => setTape((t) => (Array.isArray(t) ? t : 'failed'))),
    ]
    if (all) {
      jobs.push(
        api.launches(TAB_SOURCE.graduating, 10).then(async (l) => {
          const round = await roundOf(l)
          setBonding(l.launches.map((x) => liveCoinRow(x, round)))
        }),
        scheduled.list().then((r) => {
          skew.current = r.now - Date.now()
          setSoon(r.scheduled.filter((s) => s.status === 'waiting' && reservedMatch(s.ticker, s.name) === null).sort((a, b) => a.startsAt - b.startsAt))
        }),
      )
    }
    // each card keeps what it showed when its read fails: the pulse is extra, never an error wall
    await Promise.allSettled(jobs)
  }, [])

  useEffect(() => {
    if (demo || !LIVE) return
    const run = () => void load(tick.current++ % SLOW_EVERY === 0)
    run()
    const t = setInterval(run, FAST_MS)
    const onShow = () => {
      if (document.visibilityState === 'visible') void load(true)
    }
    document.addEventListener('visibilitychange', onShow)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', onShow)
    }
  }, [demo, load])

  // the feed channel: a launch opens a Window, a Window settles, a curve completes or graduates
  useEffect(() => {
    if (demo || !LIVE) return
    let ws: WebSocket | null = null
    let stop = false
    let wait = 2_000
    let retry: ReturnType<typeof setTimeout> | null = null
    let soonRead: ReturnType<typeof setTimeout> | null = null
    const open = () => {
      if (stop) return
      ws = new WebSocket(WS_URL)
      ws.onopen = () => {
        wait = 2_000
        ws?.send(JSON.stringify({ op: 'sub', ch: 'feed' }))
      }
      ws.onmessage = (m) => {
        try {
          const msg = JSON.parse(String(m.data)) as { type?: string; ch?: string }
          if (msg.ch !== 'feed' || msg.type !== 'event') return
          // a burst of events is one read
          if (soonRead === null) soonRead = setTimeout(() => ((soonRead = null), void load(true)), 600)
        } catch {
          // ignore a malformed frame
        }
      }
      ws.onclose = () => {
        if (stop) return
        retry = setTimeout(open, wait)
        wait = Math.min(wait * 2, 60_000)
      }
    }
    open()
    return () => {
      stop = true
      if (retry) clearTimeout(retry)
      if (soonRead) clearTimeout(soonRead)
      ws?.close()
    }
  }, [demo, load])

  const elapsed = Math.max(0, Math.floor((clock - loadedAt) / 1000))
  const open = windows
    .map((r) => ({ ...r, t: { ...r.t, windowSecondsLeft: Math.max(0, r.t.windowSecondsLeft - (demo ? 0 : elapsed)) } }))
    .filter((r) => r.t.windowSecondsLeft > 0)
    .sort((a, b) => b.t.windowSecondsLeft - a.t.windowSecondsLeft)
  const at = clock + skew.current
  const next = soon.find((s) => s.startsAt > at - 60_000 && s.startsAt - at < SOON_MS) ?? null

  // the clock ticks each second only while something on the cards counts down
  const counting = open.length > 0 || (next !== null && next.startsAt - at < 3_600_000)
  useEffect(() => {
    if (!counting) return
    const t = setInterval(() => setClock(Date.now()), 1_000)
    return () => clearInterval(t)
  }, [counting])
  // the slow clock moves the tape's ages between two reads
  useEffect(() => {
    if (counting) return
    const t = setInterval(() => setClock(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [counting])

  const { buy, toast } = useQuickBuyTx()
  const [amount] = useQuickBuy()
  const quick = demo ? null : { buy, amount }
  const ntb = nextToBond(bonding)
  const now = Math.floor(clock / 1000)

  return (
    <section className="pulse" aria-label="Live on Qwoop">
      <WindowCard row={open[0] ?? null} more={open.length - 1} next={next} at={at} quick={quick} />
      <TapeCard rows={tape} fresh={fresh} now={now} demo={Boolean(demo)} />
      <BondCard row={ntb} quick={quick} />
      {toast}
    </section>
  )
}

type Quick = { buy: QuickBuyApi; amount: string } | null

/** The quick buy button of a card: the amount saved on /coins (10 ALGO at first), a deposit in a Window. */
function QuickButton({ row, quick }: { row: CoinRow; quick: Quick }) {
  if (quick === null) return null
  const micro = parseAlgo(quick.amount)
  const blocked = quickBuyBlocked(row, micro)
  const deposit = row.status === 'window'
  const label = deposit ? `Deposit ${quick.amount} ALGO in the ${row.t.ticker} Window` : `Quick buy ${quick.amount} ALGO of ${row.t.ticker}`
  return (
    <button
      type="button"
      className="qbuy pulse-buy"
      aria-label={label}
      aria-disabled={blocked !== null || quick.buy.busy ? true : undefined}
      title={blocked ?? (quick.buy.busy ? 'Another quick buy is on its way' : deposit ? `${label}: one price for every deposit` : `${label} (2% max slippage)`)}
      onClick={() => {
        if (blocked !== null || quick.buy.busy || micro === null) return
        quick.buy.onBuy(row, micro, quick.amount)
      }}
    >
      <Bolt />
      <span className="tnum">{micro !== null ? quick.amount : '?'} ALGO</span>
    </button>
  )
}

function WindowCard({ row, more, next, at, quick }: { row: CoinRow | null; more: number; next: Scheduled | null; at: number; quick: Quick }) {
  if (row) {
    const t = row.t
    const left = t.windowSecondsLeft
    return (
      <article className="pulse-card pc-window is-live">
        <header className="pc-tag">
          <span className="live-dot" aria-hidden /> Window open
          {more > 0 && (
            <Link href="/coins?sort=window" className="pc-more">
              +{more} more
            </Link>
          )}
        </header>
        <Link href={`/t/${t.asset}`} className="pc-main">
          <TokenImage t={t} size={40} />
          <span className="pc-id">
            <b>
              <Label s={t.ticker} />
            </b>
            <span className="mut">
              <Label s={t.name} />
            </span>
          </span>
          <b className="pc-big tnum" aria-label={`${left} seconds left`}>
            {left}s
          </b>
        </Link>
        <span className="pc-bar is-window" role="progressbar" aria-label="Window time used" aria-valuemin={0} aria-valuemax={WINDOW_S} aria-valuenow={WINDOW_S - left}>
          <b style={{ width: `${Math.min(100, ((WINDOW_S - left) / WINDOW_S) * 100)}%` }} />
        </span>
        <footer className="pc-foot">
          <span className="pc-note tnum">
            <b>{fmtAlgo(t.windowAlgo)} ALGO</b> from {t.windowDepositors} {t.windowDepositors === 1 ? 'wallet' : 'wallets'}, one price for all
          </span>
          <QuickButton row={row} quick={quick} />
        </footer>
      </article>
    )
  }
  if (next) {
    const ms = next.startsAt - at
    return (
      <article className="pulse-card pc-window">
        <header className="pc-tag">Next launch</header>
        <Link href={`/soon/${next.id}`} className="pc-main">
          <TokenImage t={{ hue: hueOf(next.id), ticker: next.ticker, name: next.name, imageCid: cidOfUrl(next.url) }} size={40} />
          <span className="pc-id">
            <b>${cleanLabel(next.ticker)}</b>
            <span className="mut">{cleanLabel(next.name)}</span>
          </span>
          <b className="pc-big tnum">{ms > 0 ? countdown(ms) : 'now'}</b>
        </Link>
        <span className="pc-bar" aria-hidden>
          <b style={{ width: '0%' }} />
        </span>
        <footer className="pc-foot">
          <span className="pc-note">Its Window opens at launch: 28 s, one price for every deposit.</span>
          <Link href={`/soon/${next.id}`} className="pc-link">
            Countdown
          </Link>
        </footer>
      </article>
    )
  }
  return (
    <article className="pulse-card pc-window is-idle">
      <header className="pc-tag">The Window</header>
      <div className="pc-main pc-idle">
        <span className="pc-ico" aria-hidden>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="13" r="8" />
            <path d="M12 9v4l2.5 2.5M9.5 2.5h5" />
          </svg>
        </span>
        <span className="pc-id">
          <b>No Window open right now</b>
          <span className="mut">Every launch opens with 28 s at one price for all.</span>
        </span>
      </div>
      <span className="pc-bar" aria-hidden>
        <b style={{ width: '0%' }} />
      </span>
      <footer className="pc-foot">
        <span className="pc-note">No speed edge in the first block.</span>
        <Link href="/launch" className="pc-link">
          Launch a token
        </Link>
      </footer>
    </article>
  )
}

const SIDE = { buy: 'Buy', sell: 'Sell', window: 'Window' } as const

function TapeCard({ rows, fresh, now, demo }: { rows: RecentTrade[] | null | 'failed'; fresh: ReadonlySet<string>; now: number; demo: boolean }) {
  const newest = Array.isArray(rows) && rows.length > 0 ? rows[0]!.time : null
  const live = newest !== null && now - newest < LIVE_TAPE_S
  return (
    <article className={`pulse-card pc-tape${live ? ' is-live' : ''}`}>
      <header className="pc-tag">
        <span className={live ? 'live-dot' : 'idle-dot'} aria-hidden /> Live trades
        <Link href="/coins?sort=lasttrade" className="pc-more">
          All coins
        </Link>
      </header>
      {rows === null ? (
        <p className="pc-empty">Reading the latest trades…</p>
      ) : rows === 'failed' ? (
        <p className="pc-empty">Can&apos;t read the latest trades right now. Retrying by itself.</p>
      ) : rows.length === 0 ? (
        <p className="pc-empty">{demo ? 'Trades show up here once the app runs on chain.' : 'No trades yet. The next one shows up here within seconds.'}</p>
      ) : (
        <ol className="tape" aria-label="Latest trades on Qwoop, newest first">
          {rows.map((r) => {
            const key = `${r.txid}:${r.eventIndex}:${r.side}`
            const ticker = cleanLabel(r.ticker) || `ASA ${r.assetId}`
            return (
              <li key={key} className={fresh.has(key) ? 'fresh' : undefined}>
                <Link prefetch={false} href={r.source === 'terminal' ? `/m/${r.assetId}` : `/t/${r.assetId}`} className="tape-row">
                  <span className={`tape-side ${r.side === 'buy' ? 'up' : r.side === 'sell' ? 'dn' : 'sky'}`}>{SIDE[r.side]}</span>
                  <TokenImage t={{ hue: hueOf(r.assetId), ticker, name: cleanLabel(r.name) || ticker, imageCid: r.imageCid, ...(r.logo ? { image: `${API}${r.logo}` } : {}) }} size={20} />
                  <span className="tape-tk">${ticker}</span>
                  <span className="tape-who mut">
                    <Name address={r.trader} />
                  </span>
                  <b className="tape-algo tnum">{fmtAlgo(micro(r.algo))} ALGO</b>
                  <span className="tape-age mut tnum">{fmtAge(now - r.time)}</span>
                </Link>
              </li>
            )
          })}
        </ol>
      )}
    </article>
  )
}

function BondCard({ row, quick }: { row: CoinRow | null; quick: Quick }) {
  if (!row) {
    return (
      <article className="pulse-card pc-bond is-idle">
        <header className="pc-tag">Closest to graduation</header>
        <div className="pc-main pc-idle">
          <span className="pc-ico" aria-hidden>
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 17l6-6 4 4 8-8M15 7h6v6" />
            </svg>
          </span>
          <span className="pc-id">
            <b>No curve past {NEXT_TO_BOND_MIN_PCT}% yet</b>
            <span className="mut">A full curve moves to Tinyman with its liquidity locked for good.</span>
          </span>
        </div>
        <span className="pc-bar" aria-hidden>
          <b style={{ width: '0%' }} />
        </span>
        <footer className="pc-foot">
          <span className="pc-note">Graduation is on chain, by the contract.</span>
          <Link href="/coins?sort=graduating" className="pc-link">
            Curves
          </Link>
        </footer>
      </article>
    )
  }
  const t = row.t
  const left = algoToBond(row)
  return (
    <article className="pulse-card pc-bond">
      <header className="pc-tag">Closest to graduation</header>
      <Link href={`/t/${t.asset}`} className="pc-main" aria-label={`${t.ticker}: ${t.progress}% of its curve filled, ${fmtAlgo(left)} ALGO to go`}>
        <TokenImage t={t} size={40} />
        <span className="pc-id">
          <b>
            <Label s={t.ticker} />
          </b>
          <span className="mut">
            <Label s={t.name} />
          </span>
        </span>
        <b className="pc-big tnum">{t.progress}%</b>
      </Link>
      <span className="pc-bar" role="progressbar" aria-label="Curve progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={t.progress}>
        <b style={{ width: `${t.progress}%` }} />
      </span>
      <footer className="pc-foot">
        <span className="pc-note tnum">
          <b>{fmtAlgo(left)} ALGO</b> to go, then Tinyman, liquidity locked
        </span>
        <QuickButton row={row} quick={quick} />
      </footer>
    </article>
  )
}
