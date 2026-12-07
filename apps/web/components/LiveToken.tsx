'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, WS_URL, api, roundOf } from '@/lib/api'
import { type LaunchRef, launchChannel, refOf } from '@/lib/launch'
import { type LiveExtras, detailView } from '@/lib/live'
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
 * The token page on chain data: loads the launch from the API, then listens on the WebSocket
 * (`launch:<factory>:<id>`) and reloads when a trade, a claim or the graduation lands. Each reload is a
 * handful of cached GETs; nothing runs on our servers per viewer beyond the socket.
 */
export function LiveToken({ asset, initialRef = null }: { asset: string; initialRef?: LaunchRef | null }) {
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
  const socketOpen = useRef(false)
  const openedAt = useRef(Date.now())
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      if (launch.current === null) launch.current = refOf(await api.launchOfAsset(asset))
      const id = launch.current
      const [d, trades, holders, candles, theses] = await Promise.all([api.launch(id), api.trades(id, 60), api.holders(id), api.candles(id, '1m', 1500), api.theses(id)])
      const round = await roundOf(d)
      if (mine !== seq.current) return
      setData({ ...detailView(d, trades.trades, holders.holders, candles.candles, theses.theses, round), round: round !== null ? round.toString() : null })
      loadedAt.current = Math.floor(Date.now() / 1000)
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
      setError(missing ? 'not_found' : 'unreachable')
    }
  }, [asset])

  /** Several events in one block cause one reload. */
  const soon = useCallback(() => {
    if (pending.current) return
    pending.current = setTimeout(() => {
      pending.current = null
      void load()
    }, 400)
  }, [load])

  useEffect(() => {
    void load()
    // only while the socket is down; when it is up, its events trigger the reloads
    const fallback = setInterval(() => !socketOpen.current && document.visibilityState === 'visible' && void load(), FALLBACK_MS)
    return () => {
      clearInterval(fallback)
      if (pending.current) clearTimeout(pending.current)
      pending.current = null
      if (retry.current) clearTimeout(retry.current)
      retry.current = null
    }
  }, [load])

  // the Window's countdown ticks every second without asking the server; elsewhere a slow clock is enough for the ages
  const inWindow = data?.view.stage === 'window'
  useEffect(() => {
    const clock = setInterval(() => setNow(Math.floor(Date.now() / 1000)), inWindow ? 1_000 : 30_000)
    return () => clearInterval(clock)
  }, [inWindow])

  // live events: reconnect with backoff; any event for this launch reloads the page data
  useEffect(() => {
    if (!data) return
    const ch = launchChannel(data.extras)
    let ws: WebSocket | null = null
    let stop = false
    let wait = 1_000
    let retry: ReturnType<typeof setTimeout> | null = null
    const open = () => {
      if (stop) return
      ws = new WebSocket(WS_URL)
      ws.onopen = () => {
        wait = 1_000
        socketOpen.current = true
        ws?.send(JSON.stringify({ op: 'sub', ch }))
      }
      ws.onmessage = (m) => {
        try {
          const msg = JSON.parse(String(m.data)) as { type?: string; ch?: string }
          if (msg.ch === ch && (msg.type === 'event' || msg.type === 'confirmed')) soon()
        } catch {
          // ignore a malformed frame
        }
      }
      ws.onclose = () => {
        socketOpen.current = false
        if (stop) return
        retry = setTimeout(open, wait)
        wait = Math.min(wait * 2, 30_000)
      }
    }
    open()
    return () => {
      stop = true
      socketOpen.current = false
      if (retry) clearTimeout(retry)
      ws?.close()
    }
    // reconnect only when the launch changes, not on every data reload
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.extras.factoryAppId, data?.extras.launchId, soon])

  if (error === 'not_found') {
    return (
      <main className="wrap">
        <p className="empty">No Qwoop launch created ASA {asset}. Check the number, or open it in an explorer.</p>
      </main>
    )
  }
  if (!data) {
    return (
      <main className="wrap">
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
  const t = data.view.stage === 'window' ? { ...data.view, windowSecondsLeft: Math.max(0, data.view.windowSecondsLeft - (now - loadedAt.current)) } : data.view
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
