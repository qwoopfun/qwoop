'use client'

import { type Ref, useEffect, useRef, useState } from 'react'
import { type ChartRow, METRICS, type Metric, fmtMetric } from '@/lib/stats'

/**
 * Bars for one metric over the period, old to new, left to right; the comparison is a lighter bar
 * beside each one. Hand-made SVG (no chart library). Colours and fonts are attributes, not CSS
 * classes, so the PNG export draws the same picture.
 */
export const INK = {
  bg: '#06172a',
  cur: '#a5dbfb',
  cmp: 'rgba(165, 219, 251, 0.34)',
  grid: '#1d3a57',
  axis: '#8396ab',
  tx: '#eaf2fa',
  hover: 'rgba(234, 242, 250, 0.06)',
  font: 'Nunito, system-ui, sans-serif',
}

export interface Hidden {
  cur: boolean
  cmp: boolean
}

interface Props {
  readonly metric: Metric
  readonly rows: readonly ChartRow[]
  readonly hidden: Hidden
  readonly unitName: string
  readonly curName: string
  readonly cmpName: string | null
  readonly tall?: boolean
  readonly svgRef?: Ref<SVGSVGElement>
  /** A bar was chosen: the current bucket, or the comparison's. */
  readonly onPick: (row: ChartRow, which: 'cur' | 'cmp') => void
}

const PAD = { l: 58, r: 14, t: 30, b: 44 }

/** A round top for the axis: 1, 2 or 5 times a power of ten. */
function niceMax(v: number): number {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  const f = v / p
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p
}

const tick = (m: Metric, v: number) => (METRICS[m].unit === 'ALGO' ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v) : new Intl.NumberFormat('en-US').format(v))

export function StatsChart({ metric, rows, hidden, unitName, curName, cmpName, tall, svgRef, onPick }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(560)
  const [hover, setHover] = useState<number | null>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(280, Math.round(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const H = tall ? Math.max(320, Math.min(560, Math.round(W * 0.5))) : W < 480 ? 220 : 250
  const meta = METRICS[metric]
  const showCmp = cmpName !== null && !hidden.cmp
  const showCur = !hidden.cur
  const vals = rows.flatMap((r) => [showCur ? (r.cur ?? 0) : 0, showCmp ? (r.cmp ?? 0) : 0])
  const top = niceMax(Math.max(0, ...vals))
  // counts get whole-number ticks: a step that divides the top evenly
  const steps = meta.unit === 'count' ? ([4, 5, 2, 1].find((k) => top % k === 0) ?? 1) : 4
  const plotW = W - PAD.l - PAD.r
  const plotH = H - PAD.t - PAD.b
  const n = Math.max(rows.length, 1)
  const step = plotW / n
  const y = (v: number) => PAD.t + plotH - (v / top) * plotH
  const both = showCur && showCmp
  const bw = Math.max(1.5, Math.min(28, step * (both ? 0.36 : 0.62)))
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 64))))
  const h = hover !== null ? rows[hover] : null

  const say = (r: ChartRow) =>
    [r.label && r.cur !== null ? `${r.label}: ${fmtMetric(metric, r.cur)}` : r.label ? `${r.label}: still to come` : null, showCmp && r.cmpLabel && r.cmp !== null ? `${r.cmpLabel}: ${fmtMetric(metric, r.cmp)}` : null]
      .filter(Boolean)
      .join('. ')

  return (
    <div className="st-chart" ref={box} onPointerLeave={() => setHover(null)}>
      <svg ref={svgRef} xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="group" aria-label={`${meta.axis} by ${unitName}, old to new`}>
        <rect x={0} y={0} width={W} height={H} fill={INK.bg} />
        <text x={PAD.l} y={14} fill={INK.axis} fontSize={12} fontFamily={INK.font} fontWeight={700}>
          {meta.axis}
        </text>
        {Array.from({ length: steps + 1 }, (_, i) => (top * i) / steps).map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke={INK.grid} strokeWidth={1} strokeDasharray={v === 0 ? undefined : '2 4'} />
            <text x={PAD.l - 8} y={y(v) + 4} fill={INK.axis} fontSize={12} fontFamily={INK.font} textAnchor="end">
              {tick(metric, v)}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x0 = PAD.l + i * step
          const mid = x0 + step / 2
          const curX = both ? mid + 1 : mid - bw / 2
          const cmpX = both ? mid - bw - 1 : mid - bw / 2
          const can = r.bucket !== null && r.cur !== null
          const pick = () => can && onPick(r, 'cur')
          return (
            <g key={i} onPointerEnter={() => setHover(i)}>
              {hover === i && <rect x={x0} y={PAD.t} width={step} height={plotH} fill={INK.hover} className="st-hov" />}
              <rect
                x={x0}
                y={PAD.t}
                width={step}
                height={plotH}
                fill="transparent"
                className="st-hit"
                {...(can ? { tabIndex: 0, role: 'button', 'aria-label': `${say(r)}. Open what is behind it.` } : { 'aria-hidden': true })}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={pick}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    pick()
                  }
                }}
              />
              {showCmp && r.cmp !== null && r.cmp > 0 && (
                <rect x={cmpX} y={y(r.cmp)} width={bw} height={Math.max(1, y(0) - y(r.cmp))} rx={2} fill={INK.cmp} className="st-bar" onClick={() => r.cmpBucket && onPick(r, 'cmp')} />
              )}
              {showCur && r.cur !== null && r.cur > 0 && <rect x={curX} y={y(r.cur)} width={bw} height={Math.max(1, y(0) - y(r.cur))} rx={2} fill={INK.cur} className="st-bar" onClick={pick} />}
              {i % every === 0 && (
                <text x={mid} y={H - PAD.b + 18} fill={INK.axis} fontSize={12} fontFamily={INK.font} textAnchor={i === 0 && step < 40 ? 'start' : 'middle'}>
                  {r.axis}
                </text>
              )}
            </g>
          )
        })}
        <text x={W - PAD.r} y={H - 6} fill={INK.axis} fontSize={12} fontFamily={INK.font} textAnchor="end">
          {`Time (${unitName}s, UTC), old to new`}
        </text>
      </svg>
      {h && (
        <div className="st-tip" role="status" style={{ left: `${((PAD.l + (hover! + 0.5) * step) / W) * 100}%` }} data-side={(hover! + 0.5) / n > 0.6 ? 'left' : 'right'}>
          {showCur && h.label && (
            <p>
              <i style={{ background: INK.cur }} />
              <span>{h.label}</span>
              <b className="tnum">{h.cur !== null ? fmtMetric(metric, h.cur) : 'still to come'}</b>
            </p>
          )}
          {showCmp && h.cmpLabel && (
            <p>
              <i style={{ background: INK.cmp }} />
              <span>{h.cmpLabel}</span>
              <b className="tnum">{h.cmp !== null ? fmtMetric(metric, h.cmp) : 'not yet'}</b>
            </p>
          )}
          {h.cur !== null && <p className="st-tip-hint">Click for what is behind it</p>}
        </div>
      )}
      <span className="st-sr">{`${curName}${cmpName ? `, compared with ${cmpName}` : ''}`}</span>
    </div>
  )
}
