'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { COMPARE_LABEL, type CompareKind, EARLIEST_DAY, PERIODS, PERIOD_LABEL, type StatsQuery, changedCount, statsHref } from '@/lib/stats'

/**
 * Period, comparison, and a custom range, all in the URL (a link per period, so they work before
 * the script loads). "Reset" shows only when something differs from the default; on a phone the
 * block folds into a "Filters (n)" button. "Export PDF" prints the page with its own header.
 */
export function StatsFilters({ q }: { readonly q: StatsQuery }) {
  const router = useRouter()
  const n = changedCount(q)
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState(q.period === 'custom')
  const [from, setFrom] = useState(q.from ?? '')
  const [to, setTo] = useState(q.to ?? '')
  const today = new Date().toISOString().slice(0, 10)
  const bad = from !== '' && to !== '' && (to < from ? 'The end is before the start.' : from < EARLIEST_DAY ? 'Qwoop has nothing before 2026.' : null)

  return (
    <section className="st-filters" aria-label="Filters">
      <div className="st-fbar">
        <button type="button" className="btn btn-sm st-ghost st-ftoggle" aria-expanded={open} aria-controls="st-fbody" onClick={() => setOpen((o) => !o)}>
          Filters{n > 0 ? ` (${n})` : ''}
        </button>
        <button type="button" className="btn btn-sm st-ghost st-print" onClick={() => window.print()}>
          Export PDF
        </button>
      </div>
      <div id="st-fbody" className={`st-fbody${open ? ' open' : ''}`}>
        <div className="st-fgroup">
          <span className="st-flabel" id="st-period-l">
            Period
          </span>
          <div className="seg2" role="group" aria-labelledby="st-period-l">
            {PERIODS.map((k) => (
              <Link key={k} href={statsHref({ period: k, compare: q.compare })} scroll={false} className={q.period === k && !custom ? 'on' : ''} aria-current={q.period === k ? 'true' : undefined}>
                {PERIOD_LABEL[k]}
              </Link>
            ))}
            <button type="button" className={custom ? 'on' : ''} aria-expanded={custom} aria-controls="st-custom" onClick={() => setCustom((c) => !c)}>
              Custom
            </button>
          </div>
        </div>
        {custom && (
          <form
            id="st-custom"
            className="st-custom"
            onSubmit={(e) => {
              e.preventDefault()
              if (from && to && !bad) router.push(statsHref({ period: 'custom', compare: q.compare, from, to }), { scroll: false })
            }}
          >
            <label>
              <span className="st-flabel">From</span>
              <input type="date" min={EARLIEST_DAY} max={today} value={from} required onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label>
              <span className="st-flabel">To (included)</span>
              <input type="date" min={from || EARLIEST_DAY} value={to} required onChange={(e) => setTo(e.target.value)} />
            </label>
            <button type="submit" className="btn btn-sm btn-brand" disabled={!from || !to || bad !== null}>
              Apply
            </button>
            {bad && <span className="fine warn">{bad}</span>}
          </form>
        )}
        <div className="st-fgroup">
          <label className="st-flabel" htmlFor="st-compare">
            Compare with
          </label>
          <select id="st-compare" className="st-select" value={q.period === 'all' ? 'none' : q.compare} disabled={q.period === 'all'} onChange={(e) => router.push(statsHref({ ...q, compare: e.target.value as CompareKind }), { scroll: false })}>
            {(Object.keys(COMPARE_LABEL) as CompareKind[]).map((k) => (
              <option key={k} value={k}>
                {COMPARE_LABEL[k]}
              </option>
            ))}
          </select>
          {q.period === 'all' && <span className="fine">All time has nothing before it.</span>}
        </div>
        {n > 0 && (
          <Link href="/stats" scroll={false} className="btn btn-sm st-ghost st-reset">
            Reset
          </Link>
        )}
      </div>
    </section>
  )
}
