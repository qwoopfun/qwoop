'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, type Candle, type HolderRow, type Thesis, api, roundOf } from '@/lib/api'
import { feedIsOpen, useFeed } from '@/lib/liveFeed'
import { type LaunchRef, launchChannel, refOf } from '@/lib/launch'
import { type LiveExtras, detailView, mergeCandles } from '@/lib/live'
import { LOCKER_ON } from '@/lib/locker'
import type { CallItem } from '@/lib/social'
import type { TokenView } from '@/lib/view'
import { LaunchedShare } from './LaunchedShare'
import { LiveCalls } from './LiveCalls'
import { TickerTwins } from './TickerTwins'
import { LocksPanel } from './LocksPanel'
import { TokenPageView } from './TokenPageView'
import { TradePanel } from './TradePanel'

/** A fallback refresh when the WebSocket is down (it normally triggers the refreshes). */
const FALLBACK_MS = 10_000
/**
 * Right after a launch the site opens this page before the indexer has seen the new launch: for this long
 * after the page opens, a 404 means "not indexed yet" and the page asks again every RETRY_MS (the Window
 * lasts only ~28 s, so waiting for the 10 s fallback would eat a third of it).
 */
const FRESH_MS = 45_000
const RETRY_MS = 2_000
/**
 * The chart's depth (1m candles; the API's own maximum per request, so a top-up after a long gap replaces the
 * kept candles whole, never leaves a hole) and how long the holders and theses may lag the trades on a busy coin.
 */
const CANDLES = 1500
const SLOW_MS = 10_000

/**
 * The token page on chain data: loads the launch from the API, then listens on the WebSocket
 * (`launch:<factory>:<id>`) and reloads when a trade, a claim or the graduation lands. Each reload is a
 * handful of cached GETs; nothing runs on our servers per viewer beyond the socket.
 */
export function LiveToken({ asset, initialRef = null, title = null }: { asset: string; initialRef?: LaunchRef | null; title?: string | null }) {
  const [data, setData] = useState<{ view: TokenView; extras: LiveExtras; round: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  // the coin's calls, as the calls feed loaded them: the chart draws them and the holders table shows them
  const [callList, setCallList] = useState<readonly CallItem[]>([])
  // the asset's launch on chain: asset ids are unique, launch ids only within one factory
  const launch = useRef<LaunchRef | null>(initialRef)
  const loadedAt = useRef(Math.floor(Date.now() / 1000))
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  // reloads can overlap (socket event, fallback, after a trade): only the newest one may land
  const seq = useRef(0)
  const openedAt = useRef(Date.now())
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null)
  // no such launch, past the indexing grace: nothing to ask again
  const gone = useRef(false)
  // what the last landed reload had: a socket event then asks only for the candles from the last one on, and
  // the holders and theses at most every SLOW_MS (a busy coin would otherwise send every viewer 1,500
  // candles and 100 holders a trade)
  const kept = useRef<{ candles: readonly Candle[]; holders: readonly HolderRow[]; theses: readonly Thesis[]; slowAt: number } | null>(null)
  // a full reload asked for and not landed yet: a light one started meanwhile (a socket event) replaces it
  // in flight, so it does the full work itself
  const mustFull = useRef(false)
  // when a reload kept the slow parts, one more reload when they are due, so the last trade of a burst shows there too
  const trail = useRef<ReturnType<typeof setTimeout> | null>(null)

  /**
   * `full`: everything again (first load, reconnect, back to the tab, after the viewer's own trade).
   * `slow`: the holders and theses too (the trailing reload, which must not depend on the clock's last millisecond).
   */
  const load = useCallback(async (full = true, slow = false) => {
    const mine = ++seq.current
    if (full) mustFull.current = true
    try {
      if (launch.current === null) launch.current = refOf(await api.launchOfAsset(asset))
      const id = launch.current
      const had = mustFull.current ? null : kept.current
      const last = had?.candles.at(-1)
      const needSlow = had === null || slow || Date.now() - had.slowAt >= SLOW_MS
      const [d, trades, holders, candles, theses] = await Promise.all([
        api.launch(id),
        api.trades(id, 60),
        needSlow || had === null ? api.holders(id).then((r) => r.holders) : Promise.resolve(had.holders),
        had === null || last === undefined ? api.candles(id, '1m', CANDLES).then((r) => r.candles) : api.candles(id, '1m', CANDLES, last.t).then((r) => mergeCandles(had.candles, r.candles, CANDLES)),
        needSlow || had === null ? api.theses(id).then((r) => r.theses) : Promise.resolve(had.theses),
      ])
      const round = await roundOf(d)
      if (mine !== seq.current) return
      if (had === null) mustFull.current = false
      kept.current = { candles, holders, theses, slowAt: needSlow || had === null ? Date.now() : had.slowAt }
      setData({ ...detailView(d, trades.trades, [...holders], [...candles], [...theses], round), round: round !== null ? round.toString() : null })
      loadedAt.current = Math.floor(Date.now() / 1000)
      // the Window's countdown counts from this answer: the clock moves with it, never behind it
      setNow(loadedAt.current)
      if (needSlow) {
        // the slow parts are fresh: a trailing reload armed earlier has nothing left to do
        if (trail.current) clearTimeout(trail.current)
        trail.current = null
      } else if (trail.current === null) {
        trail.current = setTimeout(() => {
          trail.current = null
          void load(false, true)
        }, Math.max(0, kept.current.slowAt + SLOW_MS - Date.now()))
      }
      setError(null)
    } catch (e) {
      if (mine !== seq.current) return
      const missing = e instanceof ApiError && e.status === 404
      if (missing && Date.now() - openedAt.current < FRESH_MS) {
        setError('indexing')
        if (retry.current === null) {
          retry.current = setTimeout(() => {
            retry.current = null
            void load()
          }, RETRY_MS)
        }
        return
      }
      if (missing) gone.current = true
      setError(missing ? 'not_found' : 'unreachable')
    }
  }, [asset])

  /** Several events in one block cause one reload; a full one wins over a light one. */
  const wantFull = useRef(false)
  const schedule = useCallback(
    (full: boolean) => {
      if (full) wantFull.current = true
      if (pending.current) return
      pending.current = setTimeout(() => {
        pending.current = null
        const f = wantFull.current
        wantFull.current = false
        void load(f)
      }, 400)
    },
    [load],
  )
  const soon = useCallback(() => schedule(true), [schedule])
  const onEvent = useCallback(() => schedule(false), [schedule])

  useEffect(() => {
    void load()
    // only while the socket is down; when it is up, its events trigger the reloads
    // also while nothing has loaded yet (a first load that failed): with the socket already open from
    // another page and no channel joined, nothing else would ever ask again
    const fallback = setInterval(() => (!feedIsOpen() || (kept.current === null && retry.current === null && !gone.current)) && document.visibilityState === 'visible' && void load(), FALLBACK_MS)
    return () => {
      // a reload still in flight lands nowhere and arms no timer
      seq.current++
      clearInterval(fallback)
      if (pending.current) clearTimeout(pending.current)
      pending.current = null
      if (retry.current) clearTimeout(retry.current)
      retry.current = null
      if (trail.current) clearTimeout(trail.current)
      trail.current = null
    }
  }, [load])

  // the Window's countdown ticks every second without asking the server; elsewhere a slow clock is enough for the ages
  const inWindow = data?.view.stage === 'window'
  useEffect(() => {
    const clock = setInterval(() => setNow(Math.floor(Date.now() / 1000)), inWindow ? 1_000 : 30_000)
    return () => clearInterval(clock)
  }, [inWindow])

  // live events on the page's one socket (lib/liveFeed.ts): any event for this launch reloads the page data,
  // and so does every reconnect or return to the tab (events sent while the socket was down are not replayed)
  useFeed(
    data ? launchChannel(data.extras) : null,
    (msg) => {
      if (msg.type === 'event' || msg.type === 'confirmed') onEvent()
    },
    soon,
  )

  if (error === 'not_found') {
    return (
      <main className="wrap">
        <p className="empty">No Qwoop launch created ASA {asset}. Check the number, or open it in an explorer.</p>
      </main>
    )
  }
  if (!data) {
    return (
      <main className="wrap t-wait">
        {title !== null && <h1><bdi>{title}</bdi></h1>}
        <p className="empty" role={error && error !== 'indexing' ? 'alert' : undefined}>
          {error === 'indexing'
            ? 'Finding this launch on chain… a new launch shows up here within a few seconds.'
            : error
              ? "Can't reach the Qwoop API right now. Retrying…"
              : 'Loading…'}
        </p>
      </main>
    )
  }

  // the Window countdown keeps running between reloads
  const t = data.view.stage === 'window' ? { ...data.view, windowSecondsLeft: Math.max(0, data.view.windowSecondsLeft - Math.max(0, now - loadedAt.current)) } : data.view
  return (
    <TokenPageView
      t={t}
      now={now}
      demo={false}
      theses={data.extras.theses}
      graduating={data.extras.graduating}
      calls={<LiveCalls variant="page" launch={refOf(data.extras)} ticker={t.ticker} theses={data.extras.theses} onCalls={setCallList} />}
      callList={callList}
      panel={
        <>
          <LaunchedShare asset={asset} ticker={t.ticker} creator={t.creator} windowOpen={t.stage === 'window' && t.windowSecondsLeft > 0} />
          <TickerTwins asset={asset} ticker={t.ticker} />
          <TradePanel
            launchId={data.extras.launchId}
            factoryAppId={data.extras.factoryAppId}
            ticker={t.ticker}
            name={t.name}
            // the route's asset, not the API's answer: the browser then checks the launch's curve box names it (lib/useTx.ts)
            asset={asset}
            stage={t.stage}
            graduating={data.extras.graduating}
            exitOpensAt={data.extras.exitOpensAt}
            creator={t.creator}
            creatorFees={t.creatorEarned}
            realAlgo={t.curve.realAlgo}
            tokenReserve={t.curve.tokenReserve}
            windowLeft={t.stage === 'window' ? t.windowSecondsLeft : null}
            rev={data.round}
            vesting={t.windowVesting ?? null}
            onDone={soon}
          />
          {/* token locks (QwoopLocker), only when the build names the locker */}
          {LOCKER_ON && <LocksPanel asset={asset} ticker={t.ticker} rev={data.round} />}
        </>
      }
    />
  )
}
