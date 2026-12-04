'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { COMPARE_LABEL, HOW_COMMON, METRICS, type Metric, type StatsResponse, chartCsv, chartRows, chartTitle, download, fileStem, fmtMetric } from '@/lib/stats'
import { type Hidden, INK, StatsChart } from './StatsChart'

export interface Pick {
  from: string
  to: string
  label: string
  metric: Metric
}

type View = 'chart' | 'table' | 'how'

const UNIT_NAME = { day: 'day', week: 'week', month: 'month' } as const

/** The SVG as a PNG twice its size, with the title and the legend on top. */
function exportPng(svg: SVGSVGElement, title: string, legend: { name: string; color: string }[], name: string): void {
  const W = svg.viewBox.baseVal.width
  const H = svg.viewBox.baseVal.height
  const head = 52
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  let lx = 14
  const keys = legend
    .map((l) => {
      const out = `<rect x="${lx}" y="34" width="10" height="10" rx="2" fill="${l.color}"/><text x="${lx + 16}" y="43" fill="${INK.axis}" font-size="12" font-family="${INK.font}">${esc(l.name)}</text>`
      lx += 30 + l.name.length * 6.6
      return out
    })
    .join('')
  const xml = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H + head}" viewBox="0 0 ${W} ${H + head}"><rect width="${W}" height="${H + head}" fill="${INK.bg}"/><text x="14" y="22" fill="${INK.tx}" font-size="15" font-weight="800" font-family="${INK.font}">${esc(title)}</text>${keys}<g transform="translate(0 ${head})">${svg.innerHTML}</g></svg>`
  const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }))
  const img = new Image()
  img.onload = () => {
    const c = document.createElement('canvas')
    c.width = W * 2
    c.height = (H + head) * 2
    const ctx = c.getContext('2d')
    if (!ctx) return URL.revokeObjectURL(url)
    ctx.scale(2, 2)
    ctx.drawImage(img, 0, 0)
    URL.revokeObjectURL(url)
    c.toBlob((b) => b && download(`${name}.png`, b), 'image/png')
  }
  img.onerror = () => URL.revokeObjectURL(url)
  img.src = url
}

/**
 * One chart card: a title that states the conclusion, the bars with their legend, and top right
 * "Enlarge" (a full-screen dialog) and "⋯" (view the data, export PNG or CSV, how it is computed).
 * Every chart on /stats is this card.
 */
export function StatsChartCard({ data, metric, onPick }: { readonly data: StatsResponse; readonly metric: Metric; readonly onPick: (p: Pick) => void }) {
  const meta = METRICS[metric]
  const rows = useMemo(() => chartRows(data, metric), [data, metric])
  const title = useMemo(() => chartTitle(data, metric), [data, metric])
  const [view, setView] = useState<View>('chart')
  const [hidden, setHidden] = useState<Hidden>({ cur: false, cmp: false })
  const [menu, setMenu] = useState(false)
  const [big, setBig] = useState(false)
  const svg = useRef<SVGSVGElement>(null)
  const bigSvg = useRef<SVGSVGElement>(null)
  const menuBtn = useRef<HTMLButtonElement>(null)
  const menuRef = useFocusTrap<HTMLDivElement>(menu, { onEscape: () => setMenu(false), arrows: true })
  const dialog = useRef<HTMLDialogElement>(null)
  const unitName = UNIT_NAME[data.period.unit]
  const curName = data.period.label
  const cmpName = data.compare ? COMPARE_LABEL[data.compare.kind] : null
  const id = `st-${metric}`

  useEffect(() => {
    const d = dialog.current
    if (big && d && !d.open) d.showModal()
  }, [big])
  // after showModal (above): Tab and Shift+Tab stay inside; the dialog's own cancel event handles Escape
  useFocusTrap(big, { ref: dialog })

  // a click anywhere else closes the menu
  useEffect(() => {
    if (!menu) return
    const off = (e: PointerEvent) => {
      const t = e.target as Node
      if (!menuRef.current?.contains(t) && !menuBtn.current?.contains(t)) setMenu(false)
    }
    document.addEventListener('pointerdown', off)
    return () => document.removeEventListener('pointerdown', off)
  }, [menu, menuRef])

  const pick = (r: (typeof rows)[number], which: 'cur' | 'cmp') => {
    const b = which === 'cur' ? r.bucket : r.cmpBucket
    const label = which === 'cur' ? r.label : r.cmpLabel
    if (!b || !label) return
    // a bucket of the running period ends now: nothing after it is indexed yet
    const end = which === 'cur' && new Date(b.end).getTime() > new Date(data.period.until).getTime() ? data.period.until : b.end
    onPick({ from: b.start, to: end, label, metric })
  }

  const legend = [
    { key: 'cur' as const, name: curName, color: INK.cur },
    ...(cmpName ? [{ key: 'cmp' as const, name: cmpName, color: INK.cmp }] : []),
  ]
  const legendRow = (
    <div className="st-legend" role="group" aria-label="Series">
      {legend.map((l) => (
        <button key={l.key} type="button" aria-pressed={!hidden[l.key]} className={hidden[l.key] ? 'off' : ''} onClick={() => setHidden((h) => ({ ...h, [l.key]: !h[l.key] }))}>
          <i style={{ background: l.color }} />
          {l.name}
        </button>
      ))}
    </div>
  )

  const act = (what: 'table' | 'how' | 'png' | 'csv') => {
    setMenu(false)
    menuBtn.current?.focus()
    if (what === 'png') {
      if (svg.current) exportPng(svg.current, title, legend.filter((l) => !hidden[l.key]), fileStem(data, metric))
      else setView('chart')
    } else if (what === 'csv') download(`${fileStem(data, metric)}.csv`, new Blob([chartCsv(data, metric)], { type: 'text/csv;charset=utf-8' }))
    else setView(what)
  }

  return (
    <article className="st-card" aria-labelledby={`${id}-t`}>
      <header className="st-card-head">
        <h3 id={`${id}-t`}>{title}</h3>
        <div className="st-tools">
          <button type="button" className="st-icon" onClick={() => setBig(true)} aria-label={`Enlarge: ${meta.name}`} title="Enlarge">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
            </svg>
          </button>
          <div className="st-menu-wrap">
            <button ref={menuBtn} type="button" className="st-icon" aria-haspopup="menu" aria-expanded={menu} aria-controls={`${id}-menu`} aria-label={`More: ${meta.name}`} title="More" onClick={() => setMenu((m) => !m)}>
              <span aria-hidden="true">⋯</span>
            </button>
            {menu && (
              <div ref={menuRef} id={`${id}-menu`} className="st-menu" role="menu" aria-label={`${meta.name} chart`}>
                <button type="button" role="menuitem" onClick={() => act('table')}>
                  View data
                </button>
                <button type="button" role="menuitem" onClick={() => act('png')}>
                  Export PNG
                </button>
                <button type="button" role="menuitem" onClick={() => act('csv')}>
                  Export CSV
                </button>
                <button type="button" role="menuitem" onClick={() => act('how')}>
                  How it&apos;s calculated
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {view === 'chart' && (
        <>
          {legendRow}
          <StatsChart metric={metric} rows={rows} hidden={hidden} unitName={unitName} curName={curName} cmpName={cmpName} svgRef={svg} onPick={pick} />
        </>
      )}
      {view === 'table' && (
        <div className="st-table-wrap">
          <table className="st-table">
            <caption className="st-sr">{meta.axis}</caption>
            <thead>
              <tr>
                <th scope="col">{data.period.label}</th>
                <th scope="col" className="r">
                  {meta.axis}
                </th>
                {data.compare && (
                  <>
                    <th scope="col">{cmpName}</th>
                    <th scope="col" className="r">
                      {meta.axis}
                    </th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <td>{r.label && r.cur !== null ? <button type="button" onClick={() => pick(r, 'cur')}>{r.label}</button> : (r.label ?? '')}</td>
                  <td className="r tnum">{r.cur !== null ? fmtMetric(metric, r.cur) : r.label ? 'still to come' : ''}</td>
                  {data.compare && (
                    <>
                      <td>{r.cmpLabel ? <button type="button" onClick={() => pick(r, 'cmp')}>{r.cmpLabel}</button> : ''}</td>
                      <td className="r tnum">{r.cmp !== null ? fmtMetric(metric, r.cmp) : ''}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {view === 'how' && (
        <div className="st-how">
          {meta.how.map((p) => (
            <p key={p}>{p}</p>
          ))}
          <p>{HOW_COMMON}</p>
        </div>
      )}
      {view !== 'chart' && (
        <button type="button" className="btn btn-sm st-ghost st-back" onClick={() => setView('chart')}>
          Back to the chart
        </button>
      )}

      {big && (
        <dialog ref={dialog} className="st-dialog st-big" aria-labelledby={`${id}-bt`} onClose={() => setBig(false)} onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}>
          <div className="st-dialog-card">
            <header className="st-card-head">
              <h3 id={`${id}-bt`}>{title}</h3>
              <button type="button" className="st-icon" aria-label="Close" onClick={() => dialog.current?.close()}>
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </header>
            {legendRow}
            <StatsChart metric={metric} rows={rows} hidden={hidden} unitName={unitName} curName={curName} cmpName={cmpName} svgRef={bigSvg} tall onPick={pick} />
            <p className="fine">Click a bar for the launches and trades behind it. Esc closes.</p>
          </div>
        </dialog>
      )}
    </article>
  )
}
