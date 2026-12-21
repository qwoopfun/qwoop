import * as C from '@qwoop/curve'
import { cidOfUrl } from '@qwoop/market'
import type { ReactNode } from 'react'
import { fmtAlgo, fmtBps, fmtPrice } from '@/lib/format'
import { hueOf } from '@/lib/live'
import { Label } from './NotOfficial'
import { TokenImage } from './TokenImage'
import { UsdCompact } from './Usd'

const P = C.DEFAULT_PARAMS
const START = C.initialState(P)
const SPOT = C.spotPrice(P, START)
/** ALGO per whole token on the fresh curve (both sides have 6 decimals). */
const START_PRICE = Number(SPOT.num) / Number(SPOT.den)
const START_CAP = Number(C.marketCapMicroAlgo(P, START)) / 1e6
/** The ALGO that fills the curve. */
const FULL = Number(P.targetAlgo) / 1e6

export interface LaunchDraft {
  readonly name: string
  readonly ticker: string
  readonly about: string
  /** A picture on this computer (blob:), shown before it is on IPFS. */
  readonly localImage: string | null
  /** The token's image link as typed or uploaded. */
  readonly image: string
  readonly links: readonly { key: string; label: string; icon: ReactNode }[]
  /** "Not the official X", when the name or the ticker looks like a well-known token's. */
  readonly clash: string | null
  /** The creator's first buy as a share of the supply, in basis points; null for none. */
  readonly firstBuyBps: number | null
  /** The launch time picked, already written out; null for "now". */
  readonly when: string | null
}

/**
 * The token as the site will show it, next to the launch form and filled in as the creator types: the
 * head of its page, its row in the lists and what happens after the launch. Its numbers are the curve's
 * own (the start price and cap every launch has, the ALGO that fills it), never an estimate of demand.
 * On a phone only the head stays, as a strip under the top bar. Nothing in it is a link: the draft's
 * addresses are what someone is still typing.
 */
export function LaunchPreview({ d }: { d: LaunchDraft }) {
  const name = d.name.trim() || 'Your token'
  const ticker = d.ticker || 'TICKER'
  const t = {
    hue: hueOf(ticker),
    ticker,
    name,
    imageCid: d.localImage ? null : cidOfUrl(d.image),
    // only ever a blob: URL made from the picked file, like the form's own preview
    ...(d.localImage?.startsWith('blob:') ? { image: d.localImage } : {}),
  }
  const blank = d.name.trim() === ''
  return (
    <aside className="lp" aria-label="Preview of your token">
      <p className="lp-k">
        Live preview <span className="fine">fills in as you type</span>
      </p>
      <div className="lp-card">
        <div className="lp-top">
          <span className="lp-img">
            <TokenImage t={t} size="100%" />
          </span>
          <div className="lp-id">
            <p className={blank ? 'lp-name lp-blank' : 'lp-name'}>
              <Label s={name} />
            </p>
            <p className={d.ticker ? 'lp-tick' : 'lp-tick lp-blank'}>{ticker}</p>
          </div>
          <p className="lp-cap">
            <span>Starts at</span>
            <b className="tnum">
              <UsdCompact algo={START_CAP} />
            </b>
          </p>
        </div>
        <div className="lp-more">
          <p className="lp-badges">
            <span className="badge badge-window">{d.when === null ? 'Window · 28s' : 'Scheduled'}</span>
            {d.clash && <span className="badge badge-warn">Not the official {d.clash}</span>}
            {d.links.map((l) => (
              <span key={l.key} className="lp-link" title={l.label}>
                {l.icon}
                <span className="sr-only">{l.label}</span>
              </span>
            ))}
          </p>
          <p className={d.about.trim() ? 'lp-about' : 'lp-about lp-blank'}>{d.about.trim() || 'Your one or two lines about the token show here.'}</p>
          <dl className="lp-facts">
            <div>
              <dt>Market cap</dt>
              <dd className="tnum">
                <UsdCompact algo={START_CAP} />
              </dd>
            </div>
            <div>
              <dt>Start price</dt>
              <dd className="tnum">{fmtPrice(START_PRICE)} ALGO</dd>
            </div>
            <div>
              <dt>You hold</dt>
              <dd className="tnum">{d.firstBuyBps === null ? '0%' : `${fmtBps(d.firstBuyBps)} locked`}</dd>
            </div>
          </dl>
        </div>
      </div>
      <div className="lp-row" aria-hidden>
        <TokenImage t={t} size={34} />
        <span className="lp-row-id">
          <b>{name}</b>
          <span>{ticker}</span>
        </span>
        <span className="lp-row-cap tnum">
          <UsdCompact algo={START_CAP} />
        </span>
        <span className="lp-row-buy">
          Buy
        </span>
      </div>
      <p className="fine lp-cap-note">Its row in Coins</p>
      <ol className="lp-steps">
        <li>
          <b>{d.when === null ? 'Right away: the Window' : `${d.when}: the Window`}</b>
          <span>10 blocks, about 28 seconds. Every deposit gets the same price.</span>
        </li>
        <li>
          <b>Then the bonding curve</b>
          <span>The price moves with each buy and sell until the curve holds {fmtAlgo(FULL)} ALGO.</span>
        </li>
        <li>
          <b>If it fills: Tinyman v2</b>
          <span>The pool&apos;s liquidity is locked forever. Many curves never fill.</span>
        </li>
      </ol>
    </aside>
  )
}
