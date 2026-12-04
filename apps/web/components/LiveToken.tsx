'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, WS_URL, api } from '@/lib/api'
import { type LaunchRef, launchChannel, refOf } from '@/lib/launch'
import { type LiveExtras, detailView } from '@/lib/live'
import type { TokenView } from '@/lib/view'
import { LiveCalls } from './LiveCalls'
import { TokenPageView } from './TokenPageView'
import { TradePanel } from './TradePanel'

/** A fallback refresh when the WebSocket is down (it normally triggers the refreshes). */
const FALLBACK_MS = 10_000

/**
 * The token page on chain data: loads the launch from the API, then listens on the WebSocket
 * (`launch:<factory>:<id>`) and reloads when a trade, a claim or the graduation lands. Each reload is a
 * handful of cached GETs; nothing runs on our servers per viewer beyond the socket.
 */
export function LiveToken({ asset }: { asset: string }) {
  const [data, setData] = useState<{ view: TokenView; extras: LiveExtras; round: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  // the asset's launch on chain: asset ids are unique, launch ids only within one factory
  const launch = useRef<LaunchRef | null>(null)
  const loadedAt = useRef(Math.floor(Date.now() / 1000))
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  // reloads can overlap (socket event, fallback, after a trade): only the newest one may land
  const seq = useRef(0)
  const socketOpen = useRef(false)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      if (launch.current === null) launch.current = refOf(await api.launchOfAsset(asset))
      const id = launch.current
      const [d, trades, holders, candles, theses, status] = await Promise.all([
        api.launch(id),
        api.trades(id, 60),
        api.holders(id),
        api.candles(id, '1m', 1500),
        api.theses(id),
        api.status(),
      ])
      if (mine !== seq.current) return
      setData({ ...detailView(d, trades.trades, holders.holders, candles.candles, theses.theses, status.indexedRound !== null ? BigInt(status.indexedRound) : null), round: status.indexedRound })
      loadedAt.current = Math.floor(Date.now() / 1000)
      setError(null)
    } catch (e) {
      if (mine !== seq.current) return
      setError(e instanceof ApiError && e.status === 404 ? 'not_found' : 'unreachable')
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
        <p className="empty" role={error ? 'alert' : undefined}>
          {error ? "Can't reach the Qwoop API right now. Retrying…" : 'Loading…'}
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
      calls={<LiveCalls variant="page" launch={refOf(data.extras)} ticker={t.ticker} theses={data.extras.theses} />}
      panel={
        <TradePanel
          launchId={data.extras.launchId}
          factoryAppId={data.extras.factoryAppId}
          ticker={t.ticker}
          name={t.name}
          asset={t.asset}
          stage={t.stage}
          graduating={data.extras.graduating}
          exitOpensAt={data.extras.exitOpensAt}
          creator={t.creator}
          creatorFees={t.creatorEarned}
          realAlgo={t.curve.realAlgo}
          tokenReserve={t.curve.tokenReserve}
          windowLeft={t.stage === 'window' ? t.windowSecondsLeft : null}
          rev={data.round}
          onDone={soon}
        />
      }
    />
  )
}
