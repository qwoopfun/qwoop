'use client'

import Link from 'next/link'
import { useState } from 'react'
import { fmtAge, fmtBps, fmtInt, fmtTokens } from '@/lib/format'
import type { TokenView } from '@/lib/view'
import { WalletDot } from './bits'
import { Name } from './Name'
import { PriceIn, UnitName, UnitSwitch, Worth } from './Usd'

/** A holder's latest call or on-chain thesis, shown in the holders table. */
export interface HolderNote {
  /** The DOM id of its card in the calls panel. */
  readonly id: string
  readonly body: string
  readonly time: number
  /** null for an on-chain thesis (no likes there). */
  readonly likes: number | null
}

interface Props {
  readonly ticker: string
  readonly now: number
  readonly trades: TokenView['recentTrades']
  readonly holders: TokenView['topHolders']
  readonly holderCount: number
  /** The last price (ALGO per token): each holder's tokens are valued at it. */
  readonly price: number
  readonly tradeCount: number
  /** Each holder's latest note, by address. */
  readonly notes?: ReadonlyMap<string, HolderNote>
  /** A note was clicked: bring its card into view. */
  readonly onNote?: (id: string) => void
  /** The About tab: the creator's note, the Window, the token's facts. */
  readonly about: React.ReactNode
}

type Tab = 'holders' | 'trades' | 'about'
const SIDE = { buy: 'Buy', sell: 'Sell', window: 'Window' } as const
const LABEL: Record<Tab, string> = { holders: 'Holders', trades: 'Trades', about: 'About' }

/** A holder's share: small ones keep two decimals, and a holder under one basis point is not shown as 0%. */
const shareText = (bps: number, tokens: number) => (tokens > 0 && bps === 0 ? '<0.01%' : bps < 10 ? `${(bps / 100).toFixed(2)}%` : fmtBps(bps))

export function TokenTabs({ ticker, now, trades, holders, holderCount, price, tradeCount, notes, onNote, about }: Props) {
  const [tab, setTab] = useState<Tab>('holders')
  const [withNote, setWithNote] = useState(false)
  const shown = withNote && notes ? holders.filter((h) => notes.has(h.address)) : holders
  return (
    <section className="ttabs">
      <div className="ttabs-bar">
        <div className="utabs" role="tablist">
          {(Object.keys(LABEL) as Tab[]).map((k) => (
            <button key={k} role="tab" id={`tab-${k}`} aria-controls="panel-tok" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {LABEL[k]}
              {k === 'holders' && <span className="tab-n tnum">{fmtInt(holderCount)}</span>}
              {k === 'trades' && <span className="tab-n tnum">{fmtInt(tradeCount)}</span>}
            </button>
          ))}
        </div>
        {tab === 'holders' && holders.length > 0 && notes && notes.size > 0 && (
          <label className="fine ttabs-filter">
            <input type="checkbox" checked={withNote} onChange={(e) => setWithNote(e.target.checked)} /> Thesis only
          </label>
        )}
      </div>

      <div role="tabpanel" id="panel-tok" aria-labelledby={`tab-${tab}`}>
        {tab === 'trades' && (
          <div className="dtable trades">
            {trades.length > 0 && (
              <div className="drow dhead">
                <span>Side</span>
                <span>Trader</span>
                <span className="r">
                  Value <UnitSwitch />
                </span>
                <span className="r">{ticker}</span>
                <span className="r">
                  Price (<UnitName />)
                </span>
                <span className="r">Age</span>
              </div>
            )}
            {trades.map((r, i) => (
              <div key={i} className="drow">
                <span className={r.side === 'sell' ? 'dn' : r.side === 'buy' ? 'up' : 'mut'}>{SIDE[r.side]}</span>
                <span className="who" title={r.trader}>
                  <Link prefetch={false} href={`/u/${r.trader}`} className="who-dot" tabIndex={-1} aria-hidden>
                    <WalletDot address={r.trader} />
                  </Link>
                  <Link prefetch={false} href={`/u/${r.trader}`} className="who-name plink">
                    <Name address={r.trader} />
                  </Link>
                </span>
                <span className="r tnum">
                  <Worth algo={r.algo} />
                </span>
                <span className="r tnum">{fmtTokens(r.tokens)}</span>
                <span className="r tnum">
                  <PriceIn algo={r.price} />
                </span>
                <span className="r tnum mut">{fmtAge(now - r.time)}</span>
              </div>
            ))}
            {trades.length === 0 && <p className="empty">No trades yet.</p>}
          </div>
        )}
        {tab === 'holders' && (
          <div className="dtable holders">
            {shown.length > 0 && (
              <div className="drow dhead">
                <span>#</span>
                <span>Holder</span>
                <span className="r">{ticker}</span>
                <span className="r">Share</span>
                <span className="r">
                  Value <UnitSwitch />
                </span>
                <span>Thesis</span>
              </div>
            )}
            {shown.map((h, i) => {
              const note = notes?.get(h.address)
              return (
                <div key={h.address + (h.tag ?? '')} className="drow">
                  <span className="mut tnum">{i + 1}</span>
                  <span className="who" title={h.address}>
                    <Link prefetch={false} href={`/u/${h.address}`} className="who-dot" tabIndex={-1} aria-hidden>
                      <WalletDot address={h.address} />
                    </Link>
                    <span className="who-text">
                      <Link prefetch={false} href={`/u/${h.address}`} className="who-name plink">
                        <Name address={h.address} />
                      </Link>
                      {h.tag && <span className="tag">{h.tag}</span>}
                    </span>
                  </span>
                  <span className="r tnum">{fmtTokens(h.tokens)}</span>
                  <span className="r tnum">{shareText(h.bps, h.tokens)}</span>
                  <span className="r tnum">
                    <Worth algo={h.tokens * price} compact />
                  </span>
                  {note ? (
                    <button type="button" className="hnote" onClick={() => onNote?.(note.id)} title="Show it in the calls">
                      {note.likes !== null && (
                        <span className="hnote-likes tnum" aria-label={`${note.likes} ${note.likes === 1 ? 'like' : 'likes'}`}>
                          <svg viewBox="0 0 24 24" width="13" aria-hidden>
                            <path d="M12 20s-7-4.35-7-10a4 4 0 0 1 7-2.65A4 4 0 0 1 19 10c0 5.65-7 10-7 10Z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                          </svg>
                          {note.likes}
                        </span>
                      )}
                      <span className="hnote-body">{note.body}</span>
                      <span className="hnote-age mut tnum">{fmtAge(now - note.time)}</span>
                    </button>
                  ) : (
                    <span className="mut hnote-none" aria-label="No call">—</span>
                  )}
                </div>
              )
            })}
            {holders.length === 0 && <p className="empty">Tokens are handed out when the Window closes.</p>}
            {holders.length > 0 && shown.length === 0 && <p className="empty">None of the top holders has posted a call yet.</p>}
          </div>
        )}
        {tab === 'about' && <div className="tabout">{about}</div>}
      </div>
    </section>
  )
}
