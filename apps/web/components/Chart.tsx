'use client'

import { type Candle, INTERVALS, type IntervalName, buildCandles } from '@qwoop/market'
import { type PointerEvent, useEffect, useId, useMemo, useRef, useState } from 'react'
import { type Slot, fillGaps, niceTicks } from '@/lib/chart'
import { fmtAlgo, fmtPct, fmtPrice, fmtUsd } from '@/lib/format'
import { WalletDot } from './bits'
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
  readonly defaultInterval?: IntervalName
  /** Calls to draw on the candles (several in one candle make one marker with a count). */
  readonly markers?: readonly ChartMarker[]
  /** A marker was clicked: the id of its newest call. */
  readonly onMarker?: (id: string) => void
  /** The token page's big chart: its height follows the window's (about half of it). */
  readonly tall?: boolean
  /** A fixed "now" (unix seconds) for the quiet buckets: the demo's simulated clock. */
  readonly clock?: number
}

const PAD = { l: 6, r: 92, t: 18, b: 26 }
/** Width of one slot the chart aims for; the slot count follows the box width. */
const SLOT_PX = 10
const MIN_SLOTS = 30
const MAX_SLOTS = 120
const MAX_BODY = 12
/** The smallest price range the axis shows, as a share of the price. */
const MIN_SPAN = 0.06

const dayFmt = (utc: boolean) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) })
const timeFmt = (utc: boolean) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, ...(utc ? { timeZone: 'UTC' } : {}) })
const fullFmt = (utc: boolean) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, ...(utc ? { timeZone: 'UTC' } : {}) })

/** A price in SVG text: the subscript zero count (0.0₆1124) drawn smaller and lower, so it reads at 12 px. */
function Money({ s }: { s: string }) {
  const m = /^(.*?0\.0)([₀-₉]+)(.*)$/.exec(s)
  if (!m) return <>{s}</>
  return (
    <>
      {m[1]}
      <tspan className="sub" dy="3">
        {[...m[2]!].map((c) => c.charCodeAt(0) - 0x2080).join('')}
      </tspan>
      <tspan dy="-3">{m[3]}</tspan>
    </>
  )
}

/**
 * Price chart, no chart library: candles or a line, old to new, slots of even width aligned to the
 * right (a young token's few candles sit at the right edge at their normal size), quiet buckets drawn
 * flat, volume under the price, and a crosshair that reads out the slot and the price under the pointer.
 */
export function Chart({ prints, firstOpen, price, change24h, candles: given, onInterval, emptyText, usdPerAlgo, defaultInterval = '5m', markers, onMarker, tall = false, clock }: ChartProps) {
  const [iv, setIvState] = useState<IntervalName>(defaultInterval)
  const setIv = (k: IntervalName) => {
    setIvState(k)
    setCross(null)
    onInterval?.(k)
  }
  const [mode, setMode] = useState<'line' | 'candles'>('candles')
  const [unit, setUnit] = useState<'usd' | 'algo'>('usd')
  const [cross, setCross] = useState<{ i: number; y: number } | null>(null)
  const gid = useId().replace(/:/g, '')
  // local time once in the browser; UTC while the server renders, so both render the same text
  const [local, setLocal] = useState(false)
  // quiet buckets are drawn up to now only in the browser (the server draws up to the last candle)
  const [tick, setNow] = useState(0)
  const now = clock ?? tick
  useEffect(() => {
    setLocal(true)
    setNow(Math.floor(Date.now() / 1000))
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000)
    return () => clearInterval(id)
  }, [])
  // drawn at the box's real width, so the axis text stays 12 px on a phone too
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(900)
  // the token page's chart follows the window's height: about half of it, so the holders and the calls
  // under it start on the first screen
  const [vh, setVh] = useState(0)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(300, Math.round(e.contentRect.width))))
    ro.observe(el)
    const onResize = () => setVh(window.innerHeight)
    onResize()
    window.addEventListener('resize', onResize)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [])
  const H = W < 600 ? 300 : tall && vh > 0 ? Math.min(560, Math.max(260, Math.round(vh * 0.58 - 265))) : 400

  const usd = usdPerAlgo != null && usdPerAlgo > 0 ? usdPerAlgo : null
  const inUsd = unit === 'usd' && usd !== null
  const k = inUsd ? usd : 1
  const money = (v: number) => (inUsd ? fmtUsd(v) : fmtPrice(v))

  const built: Candle[] = useMemo(
    () => (given ? [] : buildCandles(prints.map((p) => ({ time: p.time, price: p.price, volume: BigInt(Math.round(p.volume * 1e6)) })), INTERVALS[iv], firstOpen)),
    [prints, firstOpen, iv, given],
  )
  const raw: readonly Candle[] = given ? (given[iv] ?? []) : built
  const plotW = W - PAD.l - PAD.r
  const slotsWanted = Math.min(MAX_SLOTS, Math.max(MIN_SLOTS, Math.round(plotW / SLOT_PX)))
  const slots: Slot[] = useMemo(() => fillGaps(raw, INTERVALS[iv], now, slotsWanted), [raw, iv, now, slotsWanted])

  const controls = (
    <div className="chart-ctl">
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
        <span className={change24h >= 0 ? 'up' : 'dn'}>{fmtPct(change24h)}</span> 24h
        {usd !== null && <span className="fine tnum"> · {inUsd ? `${fmtPrice(price)} ALGO` : fmtUsd(price * usd)}</span>}
        {inUsd && <span className="fine" title="The candles are traded in ALGO; in USD every one of them is shown at today's ALGO price, not the price of its day."> · USD at today's ALGO price</span>}
      </span>
    </div>
  )

  if (slots.length === 0) {
    return (
      <div className="chart" ref={box}>
        <div className="chart-bar">
          {price > 0 && head}
          {given && controls}
        </div>
        <p className="chart-none">{emptyText ?? 'No trades yet. The first candle prints when the Window closes.'}</p>
      </div>
    )
  }

  // the price area, with the volume band in its lower fifth
  const bottom = H - PAD.b
  const volH = Math.round((bottom - PAD.t) * 0.18)
  const priceBottom = bottom - volH - 6
  const lo0 = Math.min(...slots.map((c) => c.low)) * k
  const hi0 = Math.max(...slots.map((c) => c.high)) * k
  // the axis shows at least 6% of the price: a young token's first trades move it by a hair (1% between the
  // Window and the curve), and stretched over the whole height that hair looked like a pump, with five axis
  // labels all reading the same price
  const minSpan = ((hi0 + lo0) / 2) * MIN_SPAN
  const grow = Math.max(0, minSpan - (hi0 - lo0)) / 2
  const lo = Math.max(0, lo0 - grow)
  const hi = hi0 + grow
  const span = hi - lo || 1
  const yMin = lo - span * 0.1
  const yMax = hi + span * 0.1
  const y = (v: number) => PAD.t + (1 - (v * k - yMin) / (yMax - yMin)) * (priceBottom - PAD.t)
  const yToPrice = (py: number) => (yMin + (1 - (py - PAD.t) / (priceBottom - PAD.t)) * (yMax - yMin)) / k
  const step = plotW / slotsWanted
  const offset = slotsWanted - slots.length
  const xAt = (i: number) => PAD.l + (offset + i) * step + step / 2
  const bw = Math.max(1, Math.min(MAX_BODY, step * 0.68))
  const vMax = Math.max(...slots.map((c) => Number(c.volume))) || 1
  const ticks = niceTicks(yMin, yMax, H < 350 ? 4 : 6).filter((v) => {
    const py = y(v / k)
    return py > PAD.t + 6 && py < priceBottom - 4
  })

  const last = slots[slots.length - 1]!
  const first = slots[0]!
  const up = last.close >= first.open
  const sel = cross !== null ? slots[cross.i] : undefined
  const shown = sel ?? last
  const lineD = slots.map((c, i) => `${i ? 'L' : 'M'}${xAt(i).toFixed(1)} ${y(c.close).toFixed(1)}`).join(' ')
  const areaD = `${lineD} L${xAt(slots.length - 1).toFixed(1)} ${priceBottom} L${xAt(0).toFixed(1)} ${priceBottom} Z`
  const sec = INTERVALS[iv]
  const utc = !local
  const label = (t: number) => {
    const d = new Date(t * 1000)
    if (sec >= 86_400) return dayFmt(utc).format(d)
    const hm = timeFmt(utc).format(d)
    return hm === '00:00' ? dayFmt(utc).format(d) : hm
  }
  // time labels about every 90 px, on round slot times so they do not jump as candles arrive
  const every = Math.max(1, Math.ceil(90 / step))
  const timeTicks = slots.map((c, i) => ({ c, i })).filter(({ c, i }) => Math.round(c.time / sec) % every === 0 && xAt(i) > PAD.l + 24 && xAt(i) < W - PAD.r - 24)

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - r.left) * W) / r.width
    const py = ((e.clientY - r.top) * H) / r.height
    const i = Math.min(slots.length - 1, Math.max(0, Math.floor((px - PAD.l) / step) - offset))
    setCross({ i, y: Math.min(priceBottom, Math.max(PAD.t, py)) })
  }
  const crossPrice = cross !== null ? yToPrice(cross.y) : null
  const lastY = y(last.close)

  // calls by candle: each one goes on the candle its time falls in (a call after the last candle, on the last)
  const marks: { i: number; list: ChartMarker[] }[] = []
  if (markers && markers.length > 0) {
    const bySlot = new Map<number, ChartMarker[]>()
    for (const m of markers) {
      if (m.time < first.time) continue
      let i = slots.length - 1
      while (i > 0 && slots[i]!.time > m.time) i--
      bySlot.set(i, [...(bySlot.get(i) ?? []), m])
    }
    for (const [i, list] of bySlot) marks.push({ i, list: list.sort((a, b) => b.time - a.time) })
  }

  return (
    <div className="chart" ref={box}>
      <div className="chart-bar">
        {head}
        {controls}
      </div>
      <div className="ohlc tnum">
        <span className="ohlc-t">{fullFmt(utc).format(new Date(shown.time * 1000))}</span>
        {shown.gap ? (
          <span>No trades · {money(shown.close * k)}</span>
        ) : (
          <>
            <span>O {money(shown.open * k)}</span>
            <span>H {money(shown.high * k)}</span>
            <span>L {money(shown.low * k)}</span>
            <span className={shown.close >= shown.open ? 'up' : 'dn'}>C {money(shown.close * k)}</span>
            <span>Vol {inUsd ? fmtUsd((Number(shown.volume) / 1e6) * k) : `${fmtAlgo(Number(shown.volume) / 1e6)} ALGO`}</span>
          </>
        )}
      </div>
      <div className="chart-plot">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Price chart, ${inUsd ? 'US dollars' : 'ALGO'} per token, ${iv} candles`}
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={() => setCross(null)}
      >
        <defs>
          <linearGradient id={`area-${gid}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" className={`stop ${up ? 'up' : 'dn'}`} stopOpacity=".28" />
            <stop offset="1" className={`stop ${up ? 'up' : 'dn'}`} stopOpacity="0" />
          </linearGradient>
        </defs>
        {ticks.map((v) => (
          <g key={v} className={Math.abs(y(v / k) - lastY) < 14 ? 'near' : ''}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v / k)} y2={y(v / k)} className="grid" />
            <text x={W - PAD.r + 8} y={y(v / k) + 4} className="axis">
              <Money s={money(v)} />
            </text>
          </g>
        ))}
        <text x={W - PAD.r + 8} y={11} className="axis unit">
          ({inUsd ? 'USD' : 'ALGO'})
        </text>
        <line x1={PAD.l} x2={W - PAD.r} y1={bottom} y2={bottom} className="base" />
        {slots.map((c, i) => {
          const x = xAt(i)
          const cu = c.close >= c.open
          const vh = c.gap ? 0 : Math.max(1, (Number(c.volume) / vMax) * volH)
          return (
            <g key={c.time} className={c.gap ? 'c-gap' : cu ? 'c-up' : 'c-dn'}>
              {mode === 'candles' &&
                (c.gap ? (
                  <line x1={x - bw / 2} x2={x + bw / 2} y1={y(c.close)} y2={y(c.close)} />
                ) : (
                  <>
                    <line x1={x} x2={x} y1={y(c.high)} y2={y(c.low)} />
                    <rect x={x - bw / 2} y={y(Math.max(c.open, c.close))} width={bw} height={Math.max(1.5, Math.abs(y(c.open) - y(c.close)))} rx={Math.min(2, bw / 4)} />
                  </>
                ))}
              {vh > 0 && <rect x={x - bw / 2} y={bottom - vh} width={bw} height={vh} className="vol" />}
            </g>
          )
        })}
        {mode === 'line' && (
          <>
            <path d={areaD} fill={`url(#area-${gid})`} />
            <path d={lineD} className={`pline ${up ? 'up' : 'dn'}`} />
            <circle cx={xAt(slots.length - 1)} cy={lastY} r={3.5} className={`pdot ${up ? 'up' : 'dn'}`} />
          </>
        )}
        <line x1={PAD.l} x2={W - PAD.r} y1={lastY} y2={lastY} className={`lastline ${last.close >= last.open ? 'up' : 'dn'}`} />
        <g className={`lasttag ${last.close >= last.open ? 'up' : 'dn'}`}>
          <rect x={W - PAD.r + 2} y={lastY - 10} width={PAD.r - 4} height={20} rx={4} />
          <text x={W - PAD.r + 8} y={lastY + 4}>
            <Money s={money(last.close * k)} />
          </text>
        </g>
        {timeTicks.map(({ c, i }) => (
          <text key={c.time} x={xAt(i)} y={H - 8} className="axis" textAnchor="middle">
            {label(c.time)}
          </text>
        ))}
        {cross !== null && sel && crossPrice !== null && (
          <g className="cross" pointerEvents="none">
            <line x1={xAt(cross.i)} x2={xAt(cross.i)} y1={PAD.t} y2={bottom} />
            <line x1={PAD.l} x2={W - PAD.r} y1={cross.y} y2={cross.y} />
            <rect x={W - PAD.r + 2} y={cross.y - 10} width={PAD.r - 4} height={20} rx={4} />
            <text x={W - PAD.r + 8} y={cross.y + 4}>
              <Money s={money(crossPrice * k)} />
            </text>
            <rect x={Math.min(W - PAD.r - 92, Math.max(PAD.l, xAt(cross.i) - 46))} y={bottom + 3} width={92} height={20} rx={4} />
            <text x={Math.min(W - PAD.r - 46, Math.max(PAD.l + 46, xAt(cross.i)))} y={bottom + 17} textAnchor="middle">
              {fullFmt(utc).format(new Date(sel.time * 1000))}
            </text>
          </g>
        )}
      </svg>
      {marks.length > 0 && (
        <div className="chart-marks">
          {marks.map(({ i, list }) => {
            const c = slots[i]!
            const top = Math.max(14, (mode === 'candles' && !c.gap ? y(c.high) : y(c.close)) - 18)
            const x = xAt(i)
            const head = list[0]!
            return (
              <div key={c.time} className={`cmark ${x > W * 0.62 ? 'tip-l' : ''} ${top < 120 ? 'tip-d' : ''}`} style={{ left: x, top }}>
                <button type="button" className="cmark-btn" onClick={() => onMarker?.(head.id)} aria-label={`${list.length} ${list.length === 1 ? 'call' : 'calls'} on this candle: show in the feed`}>
                  <WalletDot address={head.author} />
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
