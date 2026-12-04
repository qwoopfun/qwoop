'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { fmtAge, shortAddress } from '@/lib/format'
import { type BucketItem, type ListKind, METRICS, fetchBucket, fmtInt, fmtMicro, fmtStamp } from '@/lib/stats'
import { useFocusTrap } from '@/lib/useFocusTrap'
import type { Pick } from './StatsChartCard'

const LISTS: { key: ListKind; name: string; empty: string }[] = [
  { key: 'trades', name: 'Largest trades', empty: 'No trades in this stretch.' },
  { key: 'launches', name: 'Launches', empty: 'No launches in this stretch.' },
  { key: 'graduations', name: 'Graduations', empty: 'No graduations in this stretch.' },
]

const PAGE = 10

interface State {
  total: number
  items: BucketItem[]
}

/**
 * What is behind one bar: the launches, graduations and largest trades of its bucket, ten at a
 * time, from GET /v1/stats/bucket. A modal dialog; Esc closes it.
 */
export function StatsDrilldown({ pick, context, onClose }: { readonly pick: Pick | null; readonly context: string; readonly onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [list, setList] = useState<ListKind>('trades')
  const [data, setData] = useState<State | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const open = pick !== null

  useEffect(() => {
    if (pick) setList(METRICS[pick.metric].list)
  }, [pick])

  useEffect(() => {
    const d = dialog.current
    if (open && d && !d.open) d.showModal()
    if (!open && d?.open) d.close()
  }, [open])
  useFocusTrap(open, { ref: dialog })

  useEffect(() => {
    if (!pick) return
    const ac = new AbortController()
    setData(null)
    setError(null)
    setBusy(true)
    fetchBucket(pick, list, 0, ac.signal, PAGE)
      .then((r) => setData(r[list] ?? { total: 0, items: [] }))
      .catch((e: unknown) => !ac.signal.aborted && setError(e instanceof Error ? e.message : 'The list did not load.'))
      .finally(() => !ac.signal.aborted && setBusy(false))
    return () => ac.abort()
  }, [pick, list])

  const more = async () => {
    if (!pick || !data) return
    setBusy(true)
    try {
      const r = await fetchBucket(pick, list, data.items.length, undefined, PAGE)
      const next = r[list]
      if (next) setData({ total: next.total, items: [...data.items, ...next.items] })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The list did not load.')
    } finally {
      setBusy(false)
    }
  }

  const now = Date.now() / 1000
  const meta = LISTS.find((l) => l.key === list)!

  return (
    <dialog ref={dialog} className="st-dialog st-drill" aria-labelledby="st-drill-t" onClose={onClose} onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}>
      {pick && (
        <div className="st-dialog-card">
          <header className="st-card-head">
            <div>
              <h3 id="st-drill-t">{pick.label}</h3>
              <p className="fine">
                {context} · {fmtStamp(pick.from)} to {fmtStamp(pick.to)}
              </p>
            </div>
            <button type="button" className="st-icon" aria-label="Close" onClick={() => dialog.current?.close()}>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </header>
          <div className="seg2 st-drill-tabs" role="group" aria-label="List">
            {LISTS.map((l) => (
              <button key={l.key} type="button" aria-pressed={l.key === list} className={l.key === list ? 'on' : ''} onClick={() => setList(l.key)}>
                {l.name}
              </button>
            ))}
          </div>
          {error && <p className="fine warn">{error}</p>}
          {data && (
            <>
              <p className="fine st-drill-count">
                {data.total === 0 ? meta.empty : list === 'trades' ? `${fmtInt(data.total)} ${data.total === 1 ? 'trade' : 'trades'}, largest first` : `${fmtInt(data.total)} in all, latest first`}
              </p>
              <ul className="st-drill-list">
                {data.items.map((it) => (
                  <li key={`${it.txid ?? ''}:${it.factoryAppId}:${it.launchId}:${it.time}`}>
                    <Link href={`/t/${it.assetId}`} className="st-drill-row">
                      <span className="st-drill-name">
                        <b>{it.name}</b> <span className="mut">${it.ticker}</span>
                      </span>
                      {it.algo !== undefined ? (
                        <span className="st-drill-trade">
                          <span className={`badge ${it.side === 'sell' ? 'st-sell' : it.side === 'window' ? 'badge-window' : 'st-buy'}`}>{it.side === 'window' ? 'Window' : it.side === 'sell' ? 'Sell' : 'Buy'}</span>
                          <b className="tnum">{fmtMicro(it.algo)}</b>
                          <span className="mut">{it.trader ? shortAddress(it.trader) : 'settlement'}</span>
                        </span>
                      ) : (
                        <span className="mut">{it.status}</span>
                      )}
                      <span className="mut tnum" title={fmtStamp(new Date(it.time * 1000).toISOString())}>
                        {fmtAge(now - it.time)} ago
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
              {data.items.length < data.total && (
                <button type="button" className="btn btn-sm st-ghost" disabled={busy} onClick={() => void more()}>
                  {busy ? 'Loading…' : `Show ${Math.min(PAGE, data.total - data.items.length)} more`}
                </button>
              )}
            </>
          )}
          {!data && !error && <p className="fine">Loading…</p>}
        </div>
      )}
    </dialog>
  )
}
