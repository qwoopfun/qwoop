'use client'

import Link from 'next/link'
import { useEffect, useRef } from 'react'
import { fmtAge, fmtAlgo } from '@/lib/format'
import { Name } from './Name'

export interface TapeTrade {
  /** Stable per trade (a txid, or the trade's fields when there is none). */
  readonly key: string
  readonly side: 'buy' | 'sell' | 'window'
  /** ALGO in or out. */
  readonly algo: number
  readonly trader: string | null
  /** Unix seconds. */
  readonly time: number
}

const SIDE = { buy: 'Buy', sell: 'Sell', window: 'Window' } as const
const TONE = { buy: 'up', sell: 'dn', window: 'mut' } as const
/** How many trades the band shows; the rest are in the Trades tab. */
const SHOWN = 24

/**
 * The live trade tape: one 28 px band above the trading screen, the newest trade first, from the trades the
 * page already has (no request of its own). A trade that arrives after the first render tints once (350 ms).
 */
export function TradeTape({ trades, now, label }: { trades: readonly TapeTrade[]; now: number; label: string }) {
  const seen = useRef<Set<string> | null>(null)
  const first = seen.current === null
  const fresh = new Set<string>()
  if (!first) for (const t of trades) if (!seen.current!.has(t.key)) fresh.add(t.key)
  useEffect(() => {
    seen.current = new Set(trades.map((t) => t.key))
  }, [trades])

  const list = trades.slice(0, SHOWN)
  return (
    <section className="ttape" aria-label={`Latest ${label} trades`}>
      <span className="ttape-tag">
        <span className={list.length > 0 && now - list[0]!.time < 300 ? 'live-dot' : 'idle-dot'} aria-hidden="true" />
        Trades
      </span>
      {list.length === 0 ? (
        <span className="ttape-none">No trades yet.</span>
      ) : (
        <ol className="ttape-list">
          {list.map((t) => (
            <li key={t.key} className={fresh.has(t.key) ? 'fresh' : undefined}>
              <span className={`ttape-side ${TONE[t.side]}`}>{SIDE[t.side]}</span>
              <span className="ttape-algo">{fmtAlgo(t.algo)}</span>
              {t.trader ? (
                <Link prefetch={false} href={`/u/${t.trader}`} className="ttape-who" title={t.trader}>
                  <Name address={t.trader} />
                </Link>
              ) : null}
              <span className="ttape-age">{fmtAge(now - t.time)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
