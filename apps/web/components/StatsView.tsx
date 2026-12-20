'use client'

import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { COMPARE_LABEL, METRIC_KEYS, type StatsResponse, drillRange, fetchStats, fmtStamp, parseStatsQuery, statsSearch } from '@/lib/stats'
import { type Pick, StatsChartCard } from './StatsChartCard'
import { StatsChain } from './StatsChain'
import { StatsDrilldown } from './StatsDrilldown'
import { StatsFilters } from './StatsFilters'
import { StatsNetwork } from './StatsNetwork'
import { StatsPostQuantum } from './StatsPostQuantum'
import { StatsUsers } from './StatsUsers'
import { StatsWidgets } from './StatsWidgets'

/**
 * /stats: what Qwoop brings to Algorand and who uses it (all time and live, before the filters), the filters, then the period's
 * numbers, how they were signed, the charts, then the live chain facts.
 */
export function StatsView() {
  const sp = useSearchParams()
  const q = parseStatsQuery((k) => sp.get(k))
  const key = statsSearch(q)
  const [data, setData] = useState<StatsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pick, setPick] = useState<Pick | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    fetchStats(parseStatsQuery((k) => new URLSearchParams(key).get(k)), ac.signal)
      .then((d) => {
        setData(d)
        setError(null)
      })
      .catch((e: unknown) => !ac.signal.aborted && setError(e instanceof Error ? e.message : 'The numbers did not load.'))
      .finally(() => !ac.signal.aborted && setLoading(false))
    return () => ac.abort()
  }, [key])

  const filters = data ? `${data.period.label}${data.compare ? `, compared with ${data.compare.label} (${COMPARE_LABEL[data.compare.kind].toLowerCase()})` : ', no comparison'}` : ''

  return (
    <main className="wrap st" aria-busy={loading}>
      <header className="page-head st-head">
        <div>
          <h1>Stats</h1>
          <p className="fine">Launches, trades, fees, buyback and cashback, from the chain. Times in UTC.</p>
        </div>
      </header>
      <div className="st-print-head" aria-hidden="true">
        <p className="st-print-title">Qwoop stats</p>
        <p>{filters}</p>
        <p>
          Generated {data ? fmtStamp(data.generatedAt) : ''} · qwoop.fun/stats{key ? `?${key}` : ''}
        </p>
      </div>

      {(data || !error) && <StatsNetwork data={data} />}
      <StatsUsers />

      <StatsFilters key={key} q={q} />

      {error && (
        <p className="st-error" role="alert">
          The numbers did not load: {error} They show again on the next try.
        </p>
      )}
      {!data && !error && <p className="empty">Loading the numbers…</p>}

      {data && (
        <div className={loading ? 'st-stale' : undefined}>
          <p className="st-period tnum">
            {filters}. Data to {fmtStamp(data.period.until)}.
          </p>
          <StatsWidgets data={data} onTrades={() => setPick({ ...drillRange(data.period.from, data.period.until), label: data.period.label, metric: 'trades' })} />
          <StatsPostQuantum data={data} />
          <section className="st-charts" aria-label="Charts">
            {METRIC_KEYS.map((m) => (
              <StatsChartCard key={m} data={data} metric={m} onPick={setPick} />
            ))}
          </section>
          <StatsChain data={data} />
        </div>
      )}
      <StatsDrilldown pick={pick} context={filters} onClose={() => setPick(null)} />
    </main>
  )
}
