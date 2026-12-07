'use client'

import { type Positions, micro } from '@/lib/api'
import { fmtPct, fmtPrice, fmtTokens, fmtUsd } from '@/lib/format'
import { useAlgoUsd } from '@/lib/usd'
import { useValueUnit } from '@/lib/valueUnit'
import { Label } from './NotOfficial'
import { UnitSwitch, Worth } from './Usd'

type Held = Positions['positions'][number]

const EST = 'Estimated: valued at the last indexed price, realised and unrealised together. Selling would move the price and pay a fee.'

/**
 * The connected wallet's position on this coin, under the trade panel: what it holds and what that is
 * worth (ALGO or dollars, the user's pick), the average price it bought at and the profit so far, from
 * the API's indexed trades and Window claims. Without a cost (an API from before 7 Dec, tokens in
 * QwoopLocker, tokens that only arrived by transfer) it shows the holding and its worth alone.
 */
export function YourPosition({ p, ticker }: { p: Held; ticker: string }) {
  const usd = useAlgoUsd()
  const [unit] = useValueUnit()
  const tokens = micro(p.inApp) + micro(p.wallet) + micro(p.locked)
  if (tokens <= 0) return null
  const price = Number(p.price)
  const pnl = p.pnl ?? null
  const bought = pnl ? micro(pnl.bought) : 0
  const avg = pnl && bought > 0 ? micro(pnl.spent) / bought : null
  const profit = pnl && pnl.profit !== null ? micro(pnl.profit) : null
  const tone = profit === null ? '' : profit > 0 ? 'up' : profit < 0 ? 'dn' : ''
  const priceText = (v: number) => (unit === 'usd' && usd !== null ? fmtUsd(v * usd) : `${fmtPrice(v)} ALGO`)

  return (
    <section className="mypos" aria-label="Your position">
      <div className="mypos-head">
        <span className="fine">Your position</span>
        <UnitSwitch />
      </div>
      <dl className="mypos-grid">
        <div>
          <dt>Holding</dt>
          <dd className="tnum">
            {fmtTokens(tokens)} <Label s={ticker} />
          </dd>
        </div>
        <div>
          <dt>Worth</dt>
          <dd className="tnum" title={EST}>
            <Worth algo={tokens * price} />
          </dd>
        </div>
        {avg !== null && (
          <div>
            <dt>Avg buy price</dt>
            <dd className="tnum">{priceText(avg)}</dd>
          </div>
        )}
        {profit !== null && pnl && (
          <div>
            <dt>PnL</dt>
            <dd className={`tnum ${tone}`} title={EST}>
              <Worth algo={profit} signed />
              {pnl.profitBps !== null && <span className="mypos-pct"> {fmtPct(pnl.profitBps / 100)}</span>}
            </dd>
          </div>
        )}
      </dl>
      {pnl?.note && <p className="fine">{pnl.note}</p>}
    </section>
  )
}
