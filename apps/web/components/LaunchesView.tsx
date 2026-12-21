import Link from 'next/link'
import { Icon } from './Icon'
import { Carousel } from '@/components/Carousel'
import { Sparkline } from '@/components/Chart'
import { Label, NotOfficial, OfficialQwoop } from '@/components/NotOfficial'
import { Creator, DemoNote, ScoreBadge, TokenImage } from '@/components/bits'
import { fmtAge, fmtPct, signClass } from '@/lib/format'
import type { TokenView } from '@/lib/view'
import { UsdCompact, UsdUnit } from '@/components/Usd'

export const SORTS = {
  mcap: { label: 'Market cap', by: (a: TokenView, b: TokenView) => b.marketCap - a.marketCap },
  volume: { label: 'Volume', by: (a: TokenView, b: TokenView) => b.volume24h - a.volume24h },
  new: { label: 'New', by: (a: TokenView, b: TokenView) => b.launchTime - a.launchTime },
  graduation: { label: 'Near graduation', by: (a: TokenView, b: TokenView) => b.progress - a.progress },
  window: { label: 'In the Window', by: (a: TokenView, b: TokenView) => a.windowSecondsLeft - b.windowSecondsLeft },
} as const
export type SortKey = keyof typeof SORTS
export type ViewKey = 'list' | 'grid'

const href = (sort: SortKey, view: ViewKey) => {
  const q = new URLSearchParams()
  if (sort !== 'mcap') q.set('sort', sort)
  if (view !== 'list') q.set('view', view)
  const s = q.toString()
  return s ? `/?${s}` : '/'
}

export function Change({ v }: { v: number }) {
  return <span className={`chg ${signClass(v)}`}>{fmtPct(v)}</span>
}

function Badges({ t }: { t: TokenView }) {
  return (
    <>
      <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
      <OfficialQwoop ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
      {t.stage === 'window' && <span className="badge badge-window">Window · {t.windowSecondsLeft}s</span>}
      {t.stage === 'graduated' && <span className="badge"><Icon name="graduated" size={12} />Graduated</span>}
      {t.stage === 'curve' && t.progress >= 60 && <span className="badge">{t.progress}% to graduation</span>}
    </>
  )
}

/**
 * The grid card of a launch (the feed's grid and the coins page's grid). The coins page passes its own
 * change and numbers for the interval it shows; without them the card shows the 24h change.
 */
export function TokenCard({ t, now, change, stats }: { t: TokenView; now: number; change?: React.ReactNode; stats?: React.ReactNode }) {
  return (
    <Link href={`/t/${t.asset}`} className="tcard">
      <span className="tcard-img">
        <TokenImage t={t} size="100%" />
      </span>
      <span className="tcard-name">
        <Label s={t.name} /> <span className="ticker"><Label s={t.ticker} /></span>
      </span>
      <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
      <OfficialQwoop ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
      <span className="lmeta">
        <Creator address={t.creator} />
        <span>{fmtAge(now - t.launchTime)}</span>
      </span>
      <span className="tcard-cap">
        <b>
          <UsdCompact algo={t.marketCap} />
        </b> {change === undefined ? <Change v={t.change24h} /> : change}
      </span>
      {stats !== undefined && <span className="lmeta tcard-stats">{stats}</span>}
      <span className="lmeta">
        <Badges t={t} />
      </span>
    </Link>
  )
}

export function parseSort(sort: string | undefined, view: string | undefined): { sort: SortKey; view: ViewKey } {
  return { sort: sort !== undefined && Object.hasOwn(SORTS, sort) ? (sort as SortKey) : 'mcap', view: view === 'grid' ? 'grid' : 'list' }
}

interface Props {
  readonly all: readonly TokenView[]
  readonly sort: SortKey
  readonly view: ViewKey
  /** Unix seconds "now" for the ages (the demo's fixed clock, or the real one). */
  readonly now: number
  readonly demo: boolean
  /** Shown while the first data loads or when the API cannot be reached. */
  readonly notice?: React.ReactNode
}

/** The launches page: trending carousel, sort tabs, list or grid. Pure: data comes in as props. */
export function LaunchesView({ all, sort, view, now, demo, notice }: Props) {
  const trending = [...all].sort((a, b) => (b.stage === 'window' ? 1 : 0) - (a.stage === 'window' ? 1 : 0) || b.volume24h - a.volume24h).slice(0, 20)
  const rows = (sort === 'window' ? all.filter((t) => t.stage === 'window') : [...all]).sort(SORTS[sort].by)
  return (
    <main className="wrap">
      <header className="page-head">
        <h1>Launches</h1>
        {demo ? (
          <button className="btn btn-brand" disabled title="Launching opens when the app runs on chain">
            Launch a token
          </button>
        ) : (
          <Link className="btn btn-brand" href="/launch">
            Launch a token
          </Link>
        )}
      </header>
      {demo && <DemoNote />}
      {notice}

      {trending.length > 0 && (
      <Carousel title="Trending">
        {trending.map((t, i) => (
          <Link key={t.asset} href={`/t/${t.asset}`} className="tcard">
            <span className="tcard-img">
              <TokenImage t={t} size="100%" />
              {t.stage === 'window' && <span className="badge badge-window on-img">Window · {t.windowSecondsLeft}s</span>}
            </span>
            <span className="tcard-name">
              <span className="pos">{i + 1}</span> <Label s={t.name} />
            </span>
            <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
            <OfficialQwoop ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
            <span className="tcard-cap">
              <b>
          <UsdCompact algo={t.marketCap} />
        </b> <Change v={t.change24h} />
            </span>
          </Link>
        ))}
      </Carousel>
      )}

      <div className="list-bar">
        <nav className="utabs" aria-label="Sort launches">
          {(Object.keys(SORTS) as SortKey[]).map((k) => (
            <Link key={k} href={href(k, view)} className={k === sort ? 'on' : ''} aria-current={k === sort ? 'page' : undefined}>
              {SORTS[k].label}
            </Link>
          ))}
        </nav>
        <div className="toggle" role="group" aria-label="Layout">
          <Link href={href(sort, 'list')} className={view === 'list' ? 'on' : ''} aria-label="List" aria-current={view === 'list' ? 'page' : undefined}>
            <svg viewBox="0 0 16 16" width="14" aria-hidden>
              <path d="M5 4h9M5 8h9M5 12h9M2 4h.01M2 8h.01M2 12h.01" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </Link>
          <Link href={href(sort, 'grid')} className={view === 'grid' ? 'on' : ''} aria-label="Grid" aria-current={view === 'grid' ? 'page' : undefined}>
            <svg viewBox="0 0 16 16" width="14" aria-hidden>
              <path d="M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
          </Link>
        </div>
      </div>

      {rows.length === 0 && !notice && <p className="empty none" data-glyph="coins">{sort === 'window' ? 'No launch is in its Window right now. A new one opens every time someone launches a token.' : 'No tokens yet. Be the first to launch one.'}</p>}

      {view === 'list' ? (
        <div className="ltable">
          {rows.length > 0 && (
            <div className="lrow lhead">
              <span />
              <span>Token</span>
              <span>Safety</span>
              <span className="r">Graph</span>
              <span className="r">
                Market cap (<UsdUnit />)
              </span>
            </div>
          )}
          {rows.map((t) => (
            <Link key={t.asset} href={`/t/${t.asset}`} className="lrow">
              <TokenImage t={t} size={40} />
              <span className="lid">
                <span className="lname">
                  <Label s={t.name} /> <span className="ticker"><Label s={t.ticker} /></span>
                </span>
                <span className="lmeta">
                  <Creator address={t.creator} />
                  <span>{fmtAge(now - t.launchTime)}</span>
                  <Badges t={t} />
                </span>
              </span>
              <span>{t.stage === 'window' ? <span className="score score-wait">…</span> : <ScoreBadge score={t.safety.score} level={t.safety.level} />}</span>
              <span className="r">{t.stage === 'window' ? <span className="fine">{t.trades === 0 ? 'first candle' : 'Window settles'} in {t.windowSecondsLeft}s</span> : <Sparkline prints={t.prints} firstOpen={t.firstOpen} />}</span>
              <span className="r lcap">
                <b>
                  <UsdCompact algo={t.marketCap} unit={false} />
                </b>
                <Change v={t.change24h} />
              </span>
            </Link>
          ))}
        </div>
      ) : (
        <div className="lgrid">
          {rows.map((t) => (
            <TokenCard key={t.asset} t={t} now={now} />
          ))}
        </div>
      )}
    </main>
  )
}
