'use client'

import { useState } from 'react'
import { fmtAge, fmtAlgo, fmtBps, fmtPrice, fmtTokens } from '@/lib/format'
import type { TokenView } from '@/lib/view'
import { Name } from './Name'

interface Props {
  readonly ticker: string
  readonly now: number
  readonly trades: TokenView['recentTrades']
  readonly holders: TokenView['topHolders']
  readonly holderCount: number
  readonly tradeCount: number
}

const SIDE = { buy: '↗ Buy', sell: '↘ Sell', window: '◆ Window' } as const

export function TokenTabs({ ticker, now, trades, holders, holderCount, tradeCount }: Props) {
  const [tab, setTab] = useState<'trades' | 'holders'>('trades')
  return (
    <section className="ttabs">
      <div className="ttabs-bar">
        <div className="utabs" role="tablist">
          <button role="tab" id="tab-trades" aria-controls="panel-tok" aria-selected={tab === 'trades'} className={tab === 'trades' ? 'on' : ''} onClick={() => setTab('trades')}>
            Trades
          </button>
          <button role="tab" id="tab-holders" aria-controls="panel-tok" aria-selected={tab === 'holders'} className={tab === 'holders' ? 'on' : ''} onClick={() => setTab('holders')}>
            Holders
          </button>
        </div>
        <span className="fine">{tab === 'trades' ? `${tradeCount} ${tradeCount === 1 ? 'trade' : 'trades'}` : `${holderCount} ${holderCount === 1 ? 'holder' : 'holders'}`}</span>
      </div>

      <div role="tabpanel" id="panel-tok" aria-labelledby={`tab-${tab}`}>
      {tab === 'trades' ? (
        <div className="dtable trades">
          {trades.length > 0 && (
            <div className="drow dhead">
              <span>Side</span>
              <span>Trader</span>
              <span className="r">ALGO</span>
              <span className="r">{ticker}</span>
              <span className="r">Price (ALGO)</span>
              <span className="r">Age</span>
            </div>
          )}
          {trades.map((r, i) => (
            <div key={i} className="drow">
              <span className={r.side === 'sell' ? 'dn' : r.side === 'buy' ? 'up' : 'sky'}>{SIDE[r.side]}</span>
              <span className="who" title={r.trader}>
                <Name address={r.trader} />
              </span>
              <span className="r tnum">{fmtAlgo(r.algo)}</span>
              <span className="r tnum">{fmtTokens(r.tokens)}</span>
              <span className="r tnum">{fmtPrice(r.price)}</span>
              <span className="r tnum mut">{fmtAge(now - r.time)}</span>
            </div>
          ))}
          {trades.length === 0 && <p className="empty">No trades yet.</p>}
        </div>
      ) : (
        <div className="dtable holders">
          {holders.length > 0 && (
            <div className="drow dhead">
              <span>#</span>
              <span>Holder</span>
              <span className="r">{ticker}</span>
              <span className="r">Share</span>
            </div>
          )}
          {holders.map((h, i) => (
            <div key={h.address + (h.tag ?? '')} className="drow">
              <span className="mut tnum">{i + 1}</span>
              <span className="who" title={h.address}>
                <Name address={h.address} />
                {h.tag && <span className="tag">{h.tag}</span>}
              </span>
              <span className="r tnum">{fmtTokens(h.tokens)}</span>
              <span className="r tnum">{fmtBps(h.bps)}</span>
            </div>
          ))}
          {holders.length === 0 && <p className="empty">Tokens are handed out when the Window closes.</p>}
        </div>
      )}
      </div>
    </section>
  )
}
