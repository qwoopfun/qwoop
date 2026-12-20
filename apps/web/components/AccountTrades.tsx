'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { type AccountTrade, api, micro } from '@/lib/api'
import { explorerTx, fmtAge, fmtAlgo, fmtPrice, fmtTokens } from '@/lib/format'
import { hueOf } from '@/lib/live'
import { TokenImage } from './TokenImage'

const SIDE = { buy: 'Buy', sell: 'Sell', window: 'Window' } as const

/**
 * A wallet's trades and Window deposits on its profile, newest first, 30 at a time: the rows its
 * "Trades" number counts. Read when the tab opens, not with the page.
 */
export function AccountTrades({ address }: { address: string }) {
  const [rows, setRows] = useState<AccountTrade[] | null | 'failed'>(null)
  const [next, setNext] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [now] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    let alive = true
    setRows(null)
    api
      .accountTrades(address)
      .then((r) => {
        if (!alive) return
        setRows(r.trades)
        setNext(r.next)
      })
      .catch(() => alive && setRows('failed'))
    return () => {
      alive = false
    }
  }, [address])

  const loadMore = async () => {
    if (!next) return
    setMore(true)
    try {
      const r = await api.accountTrades(address, next)
      setRows((have) => [...(Array.isArray(have) ? have : []), ...r.trades])
      setNext(r.next)
    } catch {
      // the button stays: try again
    } finally {
      setMore(false)
    }
  }

  if (rows === null) return <p className="empty">Loading trades…</p>
  if (rows === 'failed')
    return (
      <p className="empty" role="alert">
        Can&apos;t reach the Qwoop API right now.
      </p>
    )
  if (rows.length === 0) return <p className="empty none" data-glyph="trades">No trades from this wallet yet.</p>
  return (
    <>
      <div className="dtable trades pf-trades">
        <div className="drow dhead">
          <span>Side</span>
          <span>Token</span>
          <span className="r">ALGO</span>
          <span className="r">Tokens</span>
          <span className="r">Price (ALGO)</span>
          <span className="r">Age</span>
        </div>
        {rows.map((t) => (
          <div key={`${t.txid}:${t.side}:${t.round}`} className="drow">
            <span className={t.side === 'sell' ? 'dn' : t.side === 'buy' ? 'up' : 'mut'}>{SIDE[t.side]}</span>
            <Link prefetch={false} href={`/t/${t.launch.assetId}`} className="who plink">
              <TokenImage t={{ hue: hueOf(t.launch.assetId), ticker: t.launch.ticker, name: t.launch.name, imageCid: t.launch.imageCid }} size={26} />
              <span className="who-name">
                {t.launch.name} <span className="ticker">{t.launch.ticker}</span>
              </span>
            </Link>
            <span className="r tnum">{fmtAlgo(micro(t.algo))}</span>
            <span className="r tnum">{t.side === 'window' ? '–' : fmtTokens(micro(t.tokens))}</span>
            <span className="r tnum">{t.price === null ? '–' : fmtPrice(Number(t.price))}</span>
            <a className="r tnum mut" href={explorerTx(t.txid)} target="_blank" rel="noopener noreferrer" title="The transaction on the explorer">
              {fmtAge(now - t.time)}
            </a>
          </div>
        ))}
      </div>
      {next && (
        <button type="button" className="btn calls-more" onClick={() => void loadMore()} disabled={more}>
          {more ? 'Loading…' : 'Show more'}
        </button>
      )}
      <p className="fine calls-foot">From indexed trades. A Window deposit gets its tokens when the Window settles, at the same price for every depositor.</p>
    </>
  )
}
