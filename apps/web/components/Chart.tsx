'use client'

import { type Candle, INTERVALS, type IntervalName, buildCandles } from '@qwoop/market'
import { useEffect, useMemo, useRef, useState } from 'react'
import { fmtAlgo, fmtPct, fmtPrice } from '@/lib/format'

interface Props {
  readonly prints: readonly { time: number; price: number; volume: number }[]
  readonly firstOpen: number
}
interface ChartProps extends Props {
  readonly price: number
  readonly change24h: number
}

const PAD = { l: 4, r: 96, t: 24, b: 30 }
const VOL_H = 64

/** Candles on the curve, old to new, built in the browser from the prints (no chart library). */
export function Chart({ prints, firstOpen, price, change24h }: ChartProps) {
  const [iv, setIv] = useState<IntervalName>('5m')
  const [mode, setMode] = useState<'line' | 'candles'>('candles')
  const [hover, setHover] = useState<number | null>(null)
  // drawn at the box's real width, so the axis text stays 12 px on a phone too
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(900)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(300, Math.round(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const H = W < 600 ? 300 : 380

  const candles: Candle[] = useMemo(
    () => buildCandles(prints.map((p) => ({ time: p.time, price: p.price, volume: BigInt(Math.round(p.volume * 1e6)) })), INTERVALS[iv], firstOpen),
    [prints, firstOpen, iv],
  )

  if (candles.length === 0) {
    return (
      <div className="chart empty" ref={box}>
        <p>No trades yet. The first candle prints when the Window closes.</p>
      </div>
    )
  }

  const shown = candles.slice(-Math.min(80, Math.max(24, Math.floor(W / 11))))
  const lo = Math.min(...shown.map((c) => c.low))
  const hi = Math.max(...shown.map((c) => c.high))
  const span = hi - lo || hi * 0.02 || 1
  const yMin = lo - span * 0.08
  const yMax = hi + span * 0.08
  const plotH = H - PAD.t - PAD.b - VOL_H
  const plotW = W - PAD.l - PAD.r
  const step = plotW / Math.max(shown.length, 14)
  const y = (v: number) => PAD.t + (1 - (v - yMin) / (yMax - yMin)) * plotH
  const vMax = Math.max(...shown.map((c) => Number(c.volume))) || 1
  const ticks = Array.from({ length: 5 }, (_, i) => yMin + ((yMax - yMin) * i) / 4)
  const fmtTime = (t: number) => {
    const d = new Date(t * 1000)
    return INTERVALS[iv] >= 86_400 ? d.toISOString().slice(5, 10) : d.toISOString().slice(11, 16)
  }
  const h = hover !== null ? shown[hover] : shown[shown.length - 1]

  const last = shown[shown.length - 1]!
  const lineD = shown.map((c, i) => `${i ? 'L' : 'M'}${(PAD.l + i * step + step / 2).toFixed(1)} ${y(c.close).toFixed(1)}`).join(' ')
  const lastUp = last.close >= (shown[0]?.open ?? last.close)

  return (
    <div className="chart" ref={box}>
      <div className="chart-bar">
        <div className="chart-price">
          <b className="tnum">{fmtPrice(price)} ALGO</b>
          <span className={change24h >= 0 ? 'up' : 'dn'}>{fmtPct(change24h)} 24h</span>
        </div>
        <div className="chart-ctl">
          <div className="seg2" role="group" aria-label="Chart type">
            {(['line', 'candles'] as const).map((m) => (
              <button key={m} aria-pressed={m === mode} className={m === mode ? 'on' : ''} onClick={() => setMode(m)}>
                {m === 'line' ? 'Line' : 'Candles'}
              </button>
            ))}
          </div>
          <div className="seg2" role="group" aria-label="Candle interval">
            {(Object.keys(INTERVALS) as IntervalName[]).map((k) => (
              <button key={k} aria-pressed={k === iv} className={k === iv ? 'on' : ''} onClick={() => setIv(k)}>
                {k}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="ohlc tnum">
        {h && (
          <>
            <span>O {fmtPrice(h.open)}</span>
            <span>H {fmtPrice(h.high)}</span>
            <span>L {fmtPrice(h.low)}</span>
            <span className={h.close >= h.open ? 'up' : 'dn'}>C {fmtPrice(h.close)}</span>
            <span>Vol {fmtAlgo(Number(h.volume) / 1e6)} ALGO</span>
          </>
        )}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Price chart, ALGO per token" onPointerLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v} className={Math.abs(y(v) - y(shown[shown.length - 1]!.close)) < 16 ? 'near' : ''}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} className="grid" />
            <text x={W - PAD.r + 8} y={y(v) + 4} className="axis">
              {fmtPrice(v)}
            </text>
          </g>
        ))}
        <text x={W - PAD.r + 8} y={12} className="axis unit">
          (ALGO)
        </text>
        {shown.map((c, i) => {
          const x = PAD.l + i * step + step / 2
          const up = c.close >= c.open
          const bw = Math.max(2, step * 0.62)
          const vh = (Number(c.volume) / vMax) * (VOL_H - 8)
          return (
            <g key={c.time} className={up ? 'c-up' : 'c-dn'} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)}>
              <rect x={x - step / 2} y={PAD.t} width={step} height={H - PAD.t - PAD.b} className="hit" />
              {mode === 'candles' && (
                <>
                  <line x1={x} x2={x} y1={y(c.high)} y2={y(c.low)} />
                  <rect x={x - bw / 2} y={y(Math.max(c.open, c.close))} width={bw} height={Math.max(1.5, Math.abs(y(c.open) - y(c.close)))} rx={1} />
                </>
              )}
              <rect x={x - bw / 2} y={H - PAD.b - vh} width={bw} height={vh} className="vol" />
            </g>
          )
        })}
        {mode === 'line' && <path d={lineD} className={`pline ${lastUp ? 'up' : 'dn'}`} />}
        <line x1={PAD.l} x2={W - PAD.r} y1={y(last.close)} y2={y(last.close)} className="lastline" />
        <g className={`lasttag ${last.close >= last.open ? 'up' : 'dn'}`}>
          <rect x={W - PAD.r + 4} y={y(last.close) - 11} width={PAD.r - 6} height={22} rx={5} />
          <text x={W - PAD.r + 10} y={y(last.close) + 4}>
            {fmtPrice(last.close)}
          </text>
        </g>
        {[...new Set([0, Math.floor(shown.length / 2), shown.length - 1])].map((i) => {
          const c = shown[i]
          const x = PAD.l + i * step + step / 2
          // a label near an edge is anchored inside the chart, so it is never cut off
          const anchor = x < 24 ? 'start' : x > W - PAD.r - 24 ? 'end' : 'middle'
          return c ? (
            <text key={i} x={anchor === 'start' ? Math.max(2, x - step / 2) : x} y={H - 8} className="axis" textAnchor={anchor}>
              {fmtTime(c.time)}
            </text>
          ) : null
        })}
      </svg>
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
