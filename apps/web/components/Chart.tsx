'use client'

import { type Candle, INTERVALS, type IntervalName, buildCandles } from '@qwoop/market'
import type { AutoscaleInfo, IChartApi, IPriceLine, ISeriesApi, ISeriesPrimitive, MouseEventParams, Time, UTCTimestamp } from 'lightweight-charts'
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Slot } from '@/lib/chart'
import { type LimitOrderLine, type PriceAxis, priceToY, yToPrice } from '@/lib/limitLine'
import { fmtAlgo, fmtPct, fmtPrice, fmtUsd, signClass } from '@/lib/format'
import type { UsdCandle } from '@/lib/usdHistory'
import { useLayoutMode } from '@/lib/layoutMode'
import { WalletDot } from './bits'
import { Icon } from './Icon'
import { Name } from './Name'

/** A call (or an on-chain thesis) drawn on the chart: the author's picture above the candle of its time. */
export interface ChartMarker {
  /** The DOM id of the call's card, so a click can bring it into view. */
  readonly id: string
  readonly time: number
  readonly author: string
  readonly body: string
  /** The writer's position in a word (profit %, "Window"…), tone up / dn / wait / flat. */
  readonly badge?: { readonly text: string; readonly tone: string } | undefined
}

/** The limit order being written (Terminal token pages, Limit tab open): drawn as a line the user drags. */
export interface ChartLimit {
  readonly side: 'buy' | 'sell'
  /** ALGO per whole token, as the order form reads its price field; null hides the line. */
  readonly price: number | null
  /** The wallet's open orders on the token: thin lines that do not move. */
  readonly orders: readonly LimitOrderLine[]
  /** The line was dragged (or the chart clicked) to this price, ALGO per whole token. */
  readonly onPrice: (price: number) => void
}

/** The connected wallet on this token (D2): its average buy price as a dashed AVG line, its trades as B / S marks. */
export interface ChartMine {
  /** ALGO per whole token; null: no cost known (tokens that only arrived by transfer). */
  readonly avg: number | null
  readonly trades: readonly { readonly time: number; readonly side: 'buy' | 'sell'; readonly price: number }[]
}

interface Props {
  readonly prints: readonly { time: number; price: number; volume: number }[]
  readonly firstOpen: number
}
interface ChartProps extends Props {
  readonly price: number
  readonly change24h: number
  /**
   * Candles already built by the API (the Terminal's tokens: GET /v1/market/tokens/:id/candles),
   * by interval; the chart then draws these instead of building candles from `prints`.
   */
  readonly candles?: Partial<Record<IntervalName, readonly Candle[]>>
  /** Called when the interval changes, so the page can load that interval's candles. */
  readonly onInterval?: (iv: IntervalName) => void
  /** What an empty chart says. */
  readonly emptyText?: string
  /** USD per ALGO (from the USDC pool): with it the chart can show dollars. */
  readonly usdPerAlgo?: number | null
  /** A candle in dollars at the ALGO price of its own time (lib/usdHistory.ts); without it, today's price for every candle. */
  readonly usdOf?: ((c: Candle) => UsdCandle) | undefined
  readonly defaultInterval?: IntervalName
  /** Calls to draw on the candles (several in one candle make one marker with a count). */
  readonly markers?: readonly ChartMarker[]
  /** A marker was clicked: the id of its newest call. */
  readonly onMarker?: (id: string) => void
  /** The token page's big chart: its height follows the window's (about half of it). */
  readonly tall?: boolean
  /** On a desktop screen (1024 px and wider) the chart fills its box (the resizable trading layout sets its size). */
  readonly fill?: boolean
  /** The demo's simulated clock (unix seconds); the chart no longer draws quiet buckets, so it is unused. */
  readonly clock?: number
  /** A limit order to draw and let the user drag (only while the order form's Limit tab is open). */
  readonly limit?: ChartLimit | undefined
  /** The page's header already shows the price and its 24h change: the chart's bar keeps the candle readout and the controls. */
  readonly noPrice?: boolean
  /** The connected wallet's average price and trades on this token, drawn on the chart. */
  readonly mine?: ChartMine | undefined
}

/** The smallest price range the axis shows, as a share of the price. */
const MIN_SPAN = 0.06
/** How many candles the chart keeps; older ones are dropped. */
const MAX_SLOTS = 1500

const fullFmt = (utc: boolean) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, ...(utc ? { timeZone: 'UTC' } : {}) })
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const hmFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })

// what the chart lets the pointer do; turned off while the limit line is dragged, then back on
const HANDLE_SCALE = { axisPressedMouseMove: { time: true, price: true }, axisDoubleClickReset: { time: true, price: true }, mouseWheel: true, pinch: true }
const HANDLE_SCROLL = { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false }
// on a scrolling page the wheel moves the page, not the chart (drag still pans, the axes still zoom; full screen and the split view keep the wheel)
const wheelOff = <T extends { mouseWheel: boolean }>(o: T): T => ({ ...o, mouseWheel: false })
const handles = (wheel: boolean) => (wheel ? { handleScroll: HANDLE_SCROLL, handleScale: HANDLE_SCALE } : { handleScroll: wheelOff(HANDLE_SCROLL), handleScale: wheelOff(HANDLE_SCALE) })
/** Half the height of the limit line's grab strip, in pixels (a 28 px target, easy to hit with a finger). */
const GRAB_HALF = 14

const cssVar = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback

/**
 * The price chart, drawn by TradingView's Lightweight Charts (loaded only once a chart is on screen):
 * candles or a line with volume under them; drag or pinch to pan and zoom, drag the price axis to
 * stretch it, double-click the axis to reset it; the OHLC of the candle under the pointer above it.
 * Calls sit on their candles as the writers' pictures.
 */
export function Chart({ prints, firstOpen, price, change24h, candles: given, onInterval, emptyText, usdPerAlgo, usdOf, defaultInterval = '5m', markers, onMarker, tall = false, fill = false, limit, noPrice = false, mine }: ChartProps) {
  const [iv, setIvState] = useState<IntervalName>(defaultInterval)
  const [mode, setMode] = useState<'line' | 'candles'>('candles')
  const [unit, setUnit] = useState<'usd' | 'algo'>('usd')
  const [full, setFull] = useState(false)
  const layout = useLayoutMode()
  // the wheel zooms the chart where the chart has its own frame (full screen, the split view, outside a trading
  // screen) and, on a scrolling page, once the chart is clicked: until a click elsewhere or Escape, like the big charts
  const framed = full || layout === null || layout.mode === 'split'
  const [grabbed, setGrabbed] = useState(false)
  // a grab never survives a framed view: leaving full screen or the split view starts released again
  const [wasFramed, setWasFramed] = useState(framed)
  if (wasFramed !== framed) {
    setWasFramed(framed)
    if (framed) setGrabbed(false)
  }
  const wheel = framed || grabbed
  const plotWrap = useRef<HTMLDivElement>(null)
  // a mouse or pen press on the plot grabs it; a touch never does (touch has no wheel), nor do the zoom buttons
  const onPlotDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (framed || e.pointerType === 'touch') return
    if (e.target instanceof Element && e.target.closest('.chart-nav')) return
    setGrabbed(true)
  }
  // the document is listened to only while grabbed: a press outside the plot or Escape lets go
  useEffect(() => {
    if (!grabbed || framed) return
    const down = (e: PointerEvent) => {
      if (!(plotWrap.current !== null && e.target instanceof Node && plotWrap.current.contains(e.target))) setGrabbed(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setGrabbed(false)
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('keydown', key)
    }
  }, [grabbed, framed])
  const wheelRef = useRef(wheel)
  const [hover, setHover] = useState<Slot | null>(null)
  // bumped when the visible range moves, so the call markers follow their candles
  const [view, setView] = useState(0)
  const [ready, setReady] = useState(false)
  // local time once in the browser; UTC while the server renders, so both render the same text
  const [local, setLocal] = useState(false)
  useEffect(() => setLocal(true), [])

  const box = useRef<HTMLDivElement>(null)
  const plot = useRef<HTMLDivElement>(null)
  const chart = useRef<IChartApi | null>(null)
  const candleS = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const lineS = useRef<ISeriesApi<'Area'> | null>(null)
  const volS = useRef<ISeriesApi<'Histogram'> | null>(null)
  const lineStyles = useRef<{ dashed: number; dotted: number } | null>(null)
  // the library's markers plugin, kept from the import that made the chart
  const markersApi = useRef<typeof import('lightweight-charts').createSeriesMarkers | null>(null)

  const usd = usdPerAlgo != null && usdPerAlgo > 0 ? usdPerAlgo : null
  const inUsd = unit === 'usd' && usd !== null
  const k = inUsd ? usd : 1
  const money = (v: number) => (inUsd ? fmtUsd(v) : fmtPrice(v))
  // the library's axis and crosshair labels read the unit through this, so a switch needs no new chart
  const moneyRef = useRef(money)
  moneyRef.current = money

  // the limit line: the props as of the last render, for the chart's callbacks and the drag
  const limitRef = useRef(limit)
  limitRef.current = limit
  const kRef = useRef(k)
  kRef.current = k
  const inUsdRef = useRef(inUsd)
  inUsdRef.current = inUsd
  const modeRef = useRef<'line' | 'candles'>('candles')
  const grab = useRef<HTMLDivElement>(null)
  const draftLine = useRef<IPriceLine | null>(null)
  // while dragging: the price under the pointer (ALGO), which the line shows before the form answers
  const dragging = useRef<number | null>(null)
  // the page and the split view (or full screen) switch the wheel between the page and the chart; a price line
  // being dragged keeps the chart still until it is let go (endDrag applies the current mode)
  useEffect(() => {
    wheelRef.current = wheel
    if (dragging.current === null) chart.current?.applyOptions(handles(wheel))
  }, [wheel])
  const requestUpdate = useRef<(() => void) | null>(null)
  const lastPointer = useRef('')

  const setIv = (key: IntervalName) => {
    setIvState(key)
    setHover(null)
    onInterval?.(key)
  }

  const built: Candle[] = useMemo(
    () => (given ? [] : buildCandles(prints.map((p) => ({ time: p.time, price: p.price, volume: BigInt(Math.round(p.volume * 1e6)) })), INTERVALS[iv], firstOpen)),
    [prints, firstOpen, iv, given],
  )
  const raw: readonly Candle[] = given ? (given[iv] ?? []) : built
  // the candles that traded, old to new, one per time: a quiet stretch is skipped, not drawn as flat
  // dashes (like most DEX charts), so a token that trades every few minutes does not look dead
  const slots: Slot[] = useMemo(() => {
    const seen = new Map<number, Slot>()
    for (const c of raw) seen.set(c.time, { ...c, gap: false })
    return [...seen.values()].sort((a, b) => a.time - b.time).slice(-MAX_SLOTS)
  }, [raw])
  // each candle in the unit shown: dollars at its own time, not today's rate on the whole history
  const inUnit = useCallback(
    (s: Slot): UsdCandle => (inUsd && usdOf ? usdOf(s) : { open: s.open * k, high: s.high * k, low: s.low * k, close: s.close * k, k }),
    [inUsd, usdOf, k],
  )
  const byTimeRef = useRef(new Map<number, Slot>())
  byTimeRef.current = useMemo(() => new Map(slots.map((s) => [s.time, s])), [slots])

  // height: a phone gets a fixed 320; the token page's big chart follows the window; full screen fills it;
  // with `fill` on a desktop screen the box decides (a resizable panel) and the chart follows it
  const [vh, setVh] = useState(0)
  const [narrow, setNarrow] = useState(false)
  const [desk, setDesk] = useState(false)
  useEffect(() => {
    const onWindow = () => setVh(window.innerHeight)
    onWindow()
    window.addEventListener('resize', onWindow)
    const mq = window.matchMedia('(min-width: 1024px)')
    const onMq = () => setDesk(mq.matches)
    onMq()
    mq.addEventListener('change', onMq)
    // the box, not the window: a dragged panel handle changes the chart's width or height with the window still.
    // The library resizes its canvas itself (autoSize); the call markers and the limit strip are placed again.
    let frame = 0
    const onBox = () => {
      setNarrow((box.current?.clientWidth ?? window.innerWidth) < 600)
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setView((v) => v + 1)
        syncRef.current()
      })
    }
    onBox()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onBox)
    if (box.current) ro?.observe(box.current)
    return () => {
      window.removeEventListener('resize', onWindow)
      mq.removeEventListener('change', onMq)
      ro?.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])
  const filled = fill && desk && !full
  const H = full && vh > 0 ? Math.max(260, vh - (narrow ? 230 : 180)) : narrow ? 320 : tall && vh > 0 ? Math.min(560, Math.max(280, Math.round(vh * 0.58 - 265))) : 400
  const rootClass = `chart${full ? ' chart-full' : filled ? ' chart-fill' : ''}`

  // full screen: Escape closes it, and the page under it does not scroll
  useEffect(() => {
    if (!full) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setFull(false)
    document.addEventListener('keydown', onKey)
    document.documentElement.classList.add('chart-full-on')
    return () => {
      document.removeEventListener('keydown', onKey)
      document.documentElement.classList.remove('chart-full-on')
    }
  }, [full])

  const empty = slots.length === 0

  // the chart itself, made once its box is on screen, with the library loaded on demand
  useEffect(() => {
    if (empty || !plot.current) return
    let gone = false
    let cleanup = () => {}
    // the canvas measures its labels once per font: made before Geist has loaded, it measured the fallback font and
    // the last-price label came out narrower than the axis ticks it covers (Neon, 18 Dec). So wait for the fonts first.
    const fontsReady: Promise<unknown> = typeof document !== 'undefined' && document.fonts ? Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]) : Promise.resolve()
    void Promise.all([import('lightweight-charts'), fontsReady]).then(([{ createChart, createSeriesMarkers, CandlestickSeries, AreaSeries, HistogramSeries, CrosshairMode, ColorType, LineStyle }]) => {
      const el = plot.current
      if (gone || !el) return
      lineStyles.current = { dashed: LineStyle.Dashed, dotted: LineStyle.Dotted }
      markersApi.current = createSeriesMarkers
      const up = cssVar('--up', '#3dffb0')
      const dn = cssVar('--dn', '#ff4d7a')
      const mut = cssVar('--mut', '#8396ab')
      const line = cssVar('--line', '#12283f')
      const line2 = cssVar('--line2', '#1d3a57')
      const c = createChart(el, {
        autoSize: true,
        layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: mut, fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 12, attributionLogo: true },
        grid: { vertLines: { visible: false }, horzLines: { color: line } },
        // the axis ticks a step dimmer than the last-price label, so the label reads first where they meet
        rightPriceScale: { borderVisible: false, entireTextOnly: true, minimumWidth: 64, textColor: cssVar('--dim', '#7a91ab'), scaleMargins: { top: 0.1, bottom: 0.24 } },
        timeScale: {
          borderVisible: false,
          timeVisible: true,
          secondsVisible: false,
          rightOffset: 6,
          barSpacing: 9,
          minBarSpacing: 1,
          maxBarSpacing: 22,
          tickMarkFormatter: (t: Time) => {
            const d = new Date(Number(t) * 1000)
            const hm = hmFmt.format(d)
            return hm === '00:00' ? dayFmt.format(d) : hm
          },
        },
        crosshair: { mode: CrosshairMode.Normal, vertLine: { color: line2, labelBackgroundColor: line2 }, horzLine: { color: line2, labelBackgroundColor: line2 } },
        localization: { priceFormatter: (p: number) => moneyRef.current(p), timeFormatter: (t: Time) => fullFmt(false).format(new Date(Number(t) * 1000)) },
        ...handles(wheelRef.current),
      })
      // a young token's first trades move it by a hair (1% between the Window and the curve): stretched
      // over the whole height that looked like a pump, so the axis shows at least 6% of the price
      const autoscale = (orig: () => AutoscaleInfo | null): AutoscaleInfo | null => {
        const r = orig()
        if (!r?.priceRange) return r
        const { minValue: lo, maxValue: hi } = r.priceRange
        const grow = Math.max(0, ((lo + hi) / 2) * MIN_SPAN - (hi - lo)) / 2
        return { ...r, priceRange: { minValue: Math.max(0, lo - grow), maxValue: hi + grow } }
      }
      const priceFormat = { type: 'custom' as const, minMove: 1e-12, formatter: (p: number) => moneyRef.current(p) }
      candleS.current = c.addSeries(CandlestickSeries, { upColor: up, downColor: dn, borderUpColor: up, borderDownColor: dn, wickUpColor: up, wickDownColor: dn, priceFormat, autoscaleInfoProvider: autoscale })
      lineS.current = c.addSeries(AreaSeries, { lineColor: up, topColor: `${up}40`, bottomColor: `${up}00`, lineWidth: 2, priceFormat, autoscaleInfoProvider: autoscale, visible: false })
      volS.current = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false })
      c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } })

      const onCross = (p: MouseEventParams<Time>) => setHover(p.time === undefined ? null : (byTimeRef.current.get(Number(p.time)) ?? null))
      const onRange = () => setView((v) => v + 1)
      // with the Limit tab open, a mouse click on the chart puts the limit line there (a tap on a phone
      // only shows the crosshair, as before; the line is dragged there instead). A drag never clicks.
      const onDown = (e: PointerEvent) => (lastPointer.current = e.pointerType)
      const onClick = (p: MouseEventParams<Time>) => {
        const lim = limitRef.current
        const axis = axisOf()
        if (!lim || !p.point || lastPointer.current !== 'mouse' || !axis) return
        const r = yToPrice(p.point.y, axis)
        if (r) lim.onPrice(r.price)
      }
      el.addEventListener('pointerdown', onDown, true)
      c.subscribeCrosshairMove(onCross)
      c.subscribeClick(onClick)
      c.timeScale().subscribeVisibleLogicalRangeChange(onRange)
      chart.current = c
      setReady(true)
      cleanup = () => {
        el.removeEventListener('pointerdown', onDown, true)
        c.unsubscribeCrosshairMove(onCross)
        c.unsubscribeClick(onClick)
        c.timeScale().unsubscribeVisibleLogicalRangeChange(onRange)
        c.remove()
      }
    })
    return () => {
      gone = true
      cleanup()
      chart.current = null
      candleS.current = null
      lineS.current = null
      volS.current = null
      draftLine.current = null
      dragging.current = null
      setReady(false)
    }
  }, [empty])

  // --- the limit line -------------------------------------------------------------------------
  // The line itself is a price line of the series shown (the library keeps it on the price axis as
  // the axis moves); over it lies a transparent strip, as wide as the plot and 28 px tall, that takes
  // the drag (touch-action: none, so a finger on the line drags it instead of the page or the chart).
  // A finger anywhere else pans the chart as before.
  const shownSeries = () => (modeRef.current === 'candles' ? candleS.current : lineS.current)
  const axisOf = (): PriceAxis | null => {
    const c = chart.current
    const s = shownSeries()
    if (!c || !s) return null
    return { toY: (p) => s.priceToCoordinate(p), toPrice: (y) => s.coordinateToPrice(y), height: c.paneSize().height, k: kRef.current }
  }
  const limitTitle = (side: 'buy' | 'sell', p: number) => `Limit ${side} ${fmtPrice(p, 6)}${inUsdRef.current ? ' ALGO' : ''}`
  // the strip follows the line: placed after every redraw of the chart (scroll, zoom, axis drag, new data)
  const syncGrab = () => {
    const el = grab.current
    const c = chart.current
    if (!el || !c) return
    const p = dragging.current ?? limitRef.current?.price ?? null
    const axis = axisOf()
    const y = p === null || !axis ? null : priceToY(p, axis)
    if (y === null || !axis || y < 0 || y > axis.height) {
      el.style.visibility = 'hidden'
      return
    }
    el.style.visibility = 'visible'
    el.style.width = `${c.paneSize().width}px`
    el.style.transform = `translateY(${Math.round(y) - GRAB_HALF}px)`
  }
  const syncRef = useRef(syncGrab)
  syncRef.current = syncGrab
  // one hook into the chart's redraws: it places the strip and keeps the limit price inside the
  // automatic price range (not while dragging, or the axis would run away under the finger)
  const primitive = useMemo<ISeriesPrimitive<Time>>(() => {
    let frame = 0
    return {
      attached: (p) => (requestUpdate.current = p.requestUpdate),
      detached: () => (requestUpdate.current = null),
      updateAllViews: () => {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => syncRef.current())
      },
      autoscaleInfo: () => {
        const p = limitRef.current?.price ?? null
        if (p === null || dragging.current !== null) return null
        return { priceRange: { minValue: p * kRef.current, maxValue: p * kRef.current } }
      },
    }
  }, [])

  const limitOn = limit !== undefined
  const ordersKey = (limit?.orders ?? []).map((o) => `${o.id}:${o.side}:${o.price}`).join(',')
  // the lines, on the series shown: made when the Limit tab opens, the chart type or unit changes or the orders change
  useEffect(() => {
    modeRef.current = mode
    const s = shownSeries()
    const c = chart.current
    const styles = lineStyles.current
    if (!ready || !s || !c || !styles || !limitOn) return
    const up = cssVar('--up', '#3dffb0')
    const dn = cssVar('--dn', '#ff4d7a')
    const orders = (limitRef.current?.orders ?? []).map((o) =>
      s.createPriceLine({ price: o.price * k, color: `${o.side === 'buy' ? up : dn}99`, lineWidth: 1, lineStyle: styles.dotted, axisLabelVisible: false, title: `Your ${o.side} ${fmtPrice(o.price)}` }),
    )
    const draft = s.createPriceLine({ price: 0, color: up, lineWidth: 2, lineStyle: styles.dashed, lineVisible: false, axisLabelVisible: false, title: '' })
    draftLine.current = draft
    s.attachPrimitive(primitive)
    return () => {
      const el = grab.current
      if (el) el.style.visibility = 'hidden'
      draftLine.current = null
      // the chart may be gone already (an interval with no candle removes it): its lines went with it
      if (chart.current !== c) return
      for (const l of orders) s.removePriceLine(l)
      s.removePriceLine(draft)
      s.detachPrimitive(primitive)
    }
  }, [ready, mode, limitOn, ordersKey, k, primitive])

  // the draft line follows the form (typing, a preset, the market button, a drag the form took in)
  const limitSide = limit?.side ?? 'buy'
  const limitPrice = limit?.price ?? null
  useEffect(() => {
    const l = draftLine.current
    if (!ready || !l || dragging.current !== null) return
    const show = limitPrice !== null && limitPrice > 0
    l.applyOptions({ price: show ? limitPrice * k : 0, color: cssVar(limitSide === 'buy' ? '--up' : '--dn', limitSide === 'buy' ? '#3dffb0' : '#ff4d7a'), lineVisible: show, axisLabelVisible: show, title: show ? limitTitle(limitSide, limitPrice) : '' })
    // a full redraw: the automatic price range takes the new price in, and the strip follows
    requestUpdate.current?.()
    syncGrab()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, limitOn, ordersKey, mode, limitSide, limitPrice, k])

  // the drag: the chart's own scroll and zoom are off until the pointer lets go; the form is told at most once a frame
  const told = useRef(0)
  const dragTo = (clientY: number) => {
    const el = plot.current
    const axis = axisOf()
    const lim = limitRef.current
    if (!el || !axis || !lim) return
    const r = yToPrice(clientY - el.getBoundingClientRect().top, axis)
    if (!r) return
    dragging.current = r.price
    draftLine.current?.applyOptions({ price: r.price * axis.k, lineVisible: true, axisLabelVisible: true, title: limitTitle(lim.side, r.price) })
    syncGrab()
    cancelAnimationFrame(told.current)
    told.current = requestAnimationFrame(() => limitRef.current?.onPrice(r.price))
  }
  const onGrabDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const c = chart.current
    if (!c) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    c.applyOptions({ handleScroll: false, handleScale: false })
    e.currentTarget.classList.add('on')
    dragTo(e.clientY)
  }
  const onGrabMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragging.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    e.preventDefault()
    dragTo(e.clientY)
  }
  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.classList.remove('on')
    if (dragging.current === null) return
    const last = dragging.current
    dragging.current = null
    chart.current?.applyOptions(handles(wheelRef.current))
    cancelAnimationFrame(told.current)
    limitRef.current?.onPrice(last)
    requestUpdate.current?.()
  }

  // the data, in the unit shown
  useEffect(() => {
    if (!ready || !candleS.current || !lineS.current || !volS.current) return
    const up = cssVar('--up', '#3dffb0')
    const dn = cssVar('--dn', '#ff4d7a')
    const t = (s: Slot) => s.time as UTCTimestamp
    const shown = slots.map((s) => ({ s, u: inUnit(s) }))
    candleS.current.setData(shown.map(({ s, u }) => ({ time: t(s), open: u.open, high: u.high, low: u.low, close: u.close })))
    lineS.current.setData(shown.map(({ s, u }) => ({ time: t(s), value: u.close })))
    volS.current.setData(shown.map(({ s, u }) => ({ time: t(s), value: (Number(s.volume) / 1e6) * u.k, color: `${u.close >= u.open ? up : dn}66` })))
    setView((v) => v + 1)
  }, [ready, slots, inUnit])

  // the wallet on this token (D2): the AVG line and one B / S mark per candle it traded in, on the series shown
  const mineKey = mine ? `${mine.avg ?? ''}|${mine.trades.map((x) => `${x.time}${x.side}`).join(',')}` : ''
  useEffect(() => {
    const s = mode === 'candles' ? candleS.current : lineS.current
    const c = chart.current
    const styles = lineStyles.current
    const make = markersApi.current
    if (!ready || !s || !c || !styles || !make || !mine || slots.length === 0) return
    const avgLine =
      mine.avg !== null && mine.avg > 0
        ? s.createPriceLine({ price: mine.avg * k, color: cssVar('--link', '#788bff'), lineWidth: 1, lineStyle: styles.dashed, axisLabelVisible: true, title: 'AVG' })
        : null
    // each trade goes on the candle it fell in: the last slot that opened at or before it
    const times = slots.map((x) => x.time)
    const slotOf = (t: number) => {
      let lo = 0
      let hi = times.length - 1
      if (t < times[0]!) return null
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (times[mid]! <= t) lo = mid
        else hi = mid - 1
      }
      return times[lo]!
    }
    const per = new Map<string, { time: number; side: 'buy' | 'sell'; n: number }>()
    for (const x of mine.trades) {
      const at = slotOf(x.time)
      if (at === null) continue
      const key = `${at}${x.side}`
      const m = per.get(key)
      if (m) m.n += 1
      else per.set(key, { time: at, side: x.side, n: 1 })
    }
    const up = cssVar('--up', '#3dffb0')
    const dn = cssVar('--dn', '#ff4d7a')
    const list = [...per.values()]
      .sort((a, b) => a.time - b.time)
      .map((m) => ({
        time: m.time as UTCTimestamp,
        position: m.side === 'buy' ? ('belowBar' as const) : ('aboveBar' as const),
        shape: m.side === 'buy' ? ('arrowUp' as const) : ('arrowDown' as const),
        color: m.side === 'buy' ? up : dn,
        text: `${m.side === 'buy' ? 'B' : 'S'}${m.n > 1 ? `×${m.n}` : ''}`,
      }))
    const plugin = make(s, list)
    return () => {
      if (chart.current !== c) return
      plugin.detach()
      if (avgLine) s.removePriceLine(avgLine)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, mode, mineKey, slots, k])

  // the first data of a chart (or of a new interval) starts in view
  const fitted = useRef('')
  useEffect(() => {
    if (!ready || slots.length === 0 || fitted.current === iv) return
    fitted.current = iv
    toNow()
  }, [ready, slots.length, iv])

  // a new interval or unit starts at the newest candle, with the price axis on automatic again
  // few candles fill the width (up to a max bar width); many end at the newest one
  const slotCount = useRef(0)
  slotCount.current = slots.length
  const toNow = () => {
    const c = chart.current
    if (!c) return
    const ts = c.timeScale()
    if (slotCount.current * 9 < ts.width()) ts.fitContent()
    else ts.scrollToRealTime()
    c.priceScale('right').applyOptions({ autoScale: true })
  }
  useEffect(() => {
    if (ready) toNow()
  }, [ready, iv, unit])

  // the zoom and scroll buttons under the plot (as on TradingView): zoom keeps the middle in place,
  // a step moves a fifth of the width, reset goes back to the first view (bar width, newest candle,
  // price axis on automatic), also with Alt+R
  const zoom = (f: number) => {
    const ts = chart.current?.timeScale()
    const r = ts?.getVisibleLogicalRange()
    if (!ts || !r) return
    const mid = (r.from + r.to) / 2
    const half = ((r.to - r.from) / 2) * f
    ts.setVisibleLogicalRange({ from: mid - half, to: mid + half })
  }
  const step = (dir: -1 | 1) => {
    const ts = chart.current?.timeScale()
    const r = ts?.getVisibleLogicalRange()
    if (!ts || !r) return
    ts.scrollToPosition(ts.scrollPosition() + dir * Math.max(1, Math.round((r.to - r.from) / 5)), true)
  }
  const resetView = () => {
    chart.current?.timeScale().applyOptions({ barSpacing: 9 })
    toNow()
  }
  const resetRef = useRef(resetView)
  resetRef.current = resetView
  useEffect(() => {
    if (!ready) return
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.code !== 'KeyR') return
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return
      e.preventDefault()
      resetRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ready])

  useEffect(() => {
    if (!ready) return
    modeRef.current = mode
    candleS.current?.applyOptions({ visible: mode === 'candles' })
    lineS.current?.applyOptions({ visible: mode === 'line' })
  }, [ready, mode])

  const controls = (
    <div className="chart-ctl">
      {layout && layout.mode !== 'stack' && !full && (
        <div className="seg2">
          <button
            type="button"
            aria-pressed={layout.mode === 'split'}
            className={layout.mode === 'split' ? 'on' : ''}
            title={layout.mode === 'split' ? 'Back to one scrolling page' : 'Split view: chart, list and trade panel fixed on screen, each scrolls on its own'}
            onClick={layout.toggle}
          >
            Split view
          </button>
        </div>
      )}
      {usd !== null && (
        <div className="seg2" role="group" aria-label="Currency">
          {(['usd', 'algo'] as const).map((u) => (
            <button key={u} aria-pressed={u === unit} className={u === unit ? 'on' : ''} onClick={() => setUnit(u)}>
              {u === 'usd' ? 'USD' : 'ALGO'}
            </button>
          ))}
        </div>
      )}
      <div className="seg2" role="group" aria-label="Chart type">
        {(['candles', 'line'] as const).map((m) => (
          <button key={m} aria-pressed={m === mode} className={m === mode ? 'on' : ''} onClick={() => setMode(m)}>
            {m === 'line' ? 'Line' : 'Candles'}
          </button>
        ))}
      </div>
      {!empty && (
        <div className="seg2" role="group" aria-label="View">
          <button aria-label="Back to now" title="Back to the newest candle, price axis on automatic" onClick={toNow}>
            Now
          </button>
          <button aria-pressed={full} className={full ? 'on' : ''} aria-label={full ? 'Exit full screen' : 'Full screen'} title={full ? 'Exit full screen (Esc)' : 'Full screen'} onClick={() => setFull((v) => !v)}>
            <Icon name={full ? 'close' : 'expand'} size={14} />
          </button>
        </div>
      )}
      <div className="seg2" role="group" aria-label="Candle interval">
        {(Object.keys(INTERVALS) as IntervalName[]).map((key) => (
          <button key={key} aria-pressed={key === iv} className={key === iv ? 'on' : ''} onClick={() => setIv(key)}>
            {key}
          </button>
        ))}
      </div>
    </div>
  )
  const head = (
    <div className="chart-price">
      <b className="tnum">
        {money(price * k)}
        {!inUsd && <small> ALGO</small>}
      </b>
      <span className="chart-sub">
        <span className={signClass(change24h)}>{fmtPct(change24h)}</span> 24h
        {usd !== null && <span className="fine tnum"> · {inUsd ? `${fmtPrice(price)} ALGO` : fmtUsd(price * usd)}</span>}
        {inUsd && !usdOf && <span className="fine" title="The candles are traded in ALGO; in USD every one of them is shown at today's ALGO price, not the price of its day."> · USD at today's ALGO price</span>}
      </span>
    </div>
  )

  if (empty) {
    return (
      <div className={rootClass} ref={box}>
        <div className="chart-bar">
          {price > 0 && !noPrice && head}
          {given && controls}
        </div>
        <p className="chart-none">{given && given[iv] === undefined ? 'Loading the chart…' : (emptyText ?? 'No trades yet. The first candle prints when the Window closes.')}</p>
      </div>
    )
  }

  const shown = hover ?? slots[slots.length - 1]!
  const now = inUnit(shown)

  // calls by candle: each goes on the slot its time falls in (one after the last slot, on the last)
  const marks: { s: Slot; list: ChartMarker[]; x: number; top: number }[] = []
  const W = plot.current?.clientWidth ?? 900
  if (ready && view >= 0 && markers && markers.length > 0 && chart.current) {
    const series = mode === 'candles' ? candleS.current : lineS.current
    const bySlot = new Map<number, ChartMarker[]>()
    for (const m of markers) {
      if (m.time < slots[0]!.time) continue
      let i = slots.length - 1
      while (i > 0 && slots[i]!.time > m.time) i--
      bySlot.set(i, [...(bySlot.get(i) ?? []), m])
    }
    for (const [i, list] of bySlot) {
      const s = slots[i]!
      const x = chart.current.timeScale().timeToCoordinate(s.time as UTCTimestamp)
      const y = series?.priceToCoordinate(mode === 'candles' ? inUnit(s).high : inUnit(s).close)
      if (x === null || y == null || x < 0 || x > W - 70) continue
      marks.push({ s, list: [...list].sort((a, b) => b.time - a.time), x, top: Math.max(14, y - 18) })
    }
  }

  // the candle under the pointer (or the last one): under the bar, or in it when the page's header has the price
  const readout = (
    <div className="ohlc tnum">
      <span className="ohlc-t">{fullFmt(!local).format(new Date(shown.time * 1000))}</span>
      {shown.gap ? (
        <span>No trades · {money(now.close)}</span>
      ) : (
        <>
          <span>O {money(now.open)}</span>
          <span>H {money(now.high)}</span>
          <span>L {money(now.low)}</span>
          <span className={now.close >= now.open ? 'up' : 'dn'}>C {money(now.close)}</span>
          <span>Vol {inUsd ? fmtUsd((Number(shown.volume) / 1e6) * now.k) : `${fmtAlgo(Number(shown.volume) / 1e6)} ALGO`}</span>
        </>
      )}
    </div>
  )

  return (
    <div className={rootClass} ref={box}>
      <div className={`chart-bar${noPrice ? ' no-price' : ''}`}>
        {noPrice ? readout : head}
        {controls}
      </div>
      {!noPrice && readout}
      <div className={`chart-plot${!framed ? (grabbed ? ' grabbed' : ' loose') : ''}`} ref={plotWrap} onPointerDown={onPlotDown}>
        {ready && !framed && (
          <span className="chart-grab-hint" aria-hidden="true">
            {grabbed ? 'Scroll to zoom · Esc or click outside to let go' : 'Click the chart to zoom with the wheel'}
          </span>
        )}
        <div ref={plot} className="chart-canvas" style={filled ? undefined : { height: H }} role="group" aria-label={`Price chart, ${inUsd ? 'US dollars' : 'ALGO'} per token, ${iv} candles`} />
        {ready && limit && (
          // the price field is the accessible control; this strip is the pointer's way to the same price
          <div
            ref={grab}
            className={`limit-grab ${limit.side}`}
            aria-hidden="true"
            title="Drag to set your limit price"
            onPointerDown={onGrabDown}
            onPointerMove={onGrabMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
          >
            <span className="limit-grab-tab">{limit.side === 'buy' ? 'Buy' : 'Sell'}</span>
          </div>
        )}
        {ready && (
          <div className="chart-nav" role="group" aria-label="Chart view">
            <button type="button" onClick={() => zoom(1.25)} aria-label="Zoom out" title="Zoom out">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M6 12h12" />
              </svg>
            </button>
            <button type="button" onClick={() => zoom(0.8)} aria-label="Zoom in" title="Zoom in">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M6 12h12M12 6v12" />
              </svg>
            </button>
            <span className="chart-nav-gap" aria-hidden="true" />
            <button type="button" onClick={() => step(-1)} aria-label="Scroll back in time" title="Scroll left">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m14.5 6-6 6 6 6" />
              </svg>
            </button>
            <button type="button" onClick={() => step(1)} aria-label="Scroll forward in time" title="Scroll right">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m9.5 6 6 6-6 6" />
              </svg>
            </button>
            <span className="chart-nav-gap" aria-hidden="true" />
            <button type="button" onClick={resetView} aria-label="Reset chart view" title="Reset chart view (Alt+R)" aria-keyshortcuts="Alt+R">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5.5 13a6.5 6.5 0 1 0 2-5.2" />
                <path d="M5 4v4.5h4.5" />
              </svg>
            </button>
          </div>
        )}
        {marks.length > 0 && (
          <div className="chart-marks">
            {marks.map(({ s, list, x, top }) => {
              const newest = list[0]!
              return (
                <div key={s.time} className={`cmark${x > W * 0.62 ? ' tip-l' : ''}${top < 120 ? ' tip-d' : ''}`} style={{ left: x, top }}>
                  <button type="button" className="cmark-btn" onClick={() => onMarker?.(newest.id)} aria-label={`${list.length} ${list.length === 1 ? 'call' : 'calls'} on this candle: show in the feed`}>
                    <WalletDot address={newest.author} />
                    {list.length > 1 && <span className="cmark-n tnum">{list.length}</span>}
                  </button>
                  <div className="cmark-tip" role="tooltip">
                    {list.slice(0, 3).map((m) => (
                      <div key={m.id} className="cmark-row">
                        <span className="cmark-who">
                          <Name address={m.author} />
                          {m.badge && <span className={`call-pill ${m.badge.tone}`}>{m.badge.text}</span>}
                        </span>
                        <span className="cmark-body">{m.body}</span>
                      </div>
                    ))}
                    {list.length > 3 && <span className="fine">+{list.length - 3} more on this candle</span>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/** Tiny price line for the launch rows. */
export function Sparkline({ prints, firstOpen }: Props) {
  const pts = [{ price: firstOpen }, ...prints].slice(-60)
  if (pts.length < 2) return <svg className="spark" viewBox="0 0 120 36" aria-hidden />
  const lo = Math.min(...pts.map((p) => p.price))
  const hi = Math.max(...pts.map((p) => p.price))
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * 120).toFixed(1)} ${(34 - ((p.price - lo) / (hi - lo || 1)) * 32).toFixed(1)}`).join(' ')
  const up = (pts[pts.length - 1]?.price ?? 0) >= firstOpen
  return (
    <svg className={`spark ${up ? 'up' : 'dn'}`} viewBox="0 0 120 36" aria-hidden>
      <path d={d} />
    </svg>
  )
}
