import Link from 'next/link'
import { Chart } from '@/components/Chart'
import { TokenTabs } from '@/components/TokenTabs'
import { NotOfficial } from '@/components/NotOfficial'
import { Creator, DemoNote, Progress, SafetyCard, TokenImage } from '@/components/bits'
import type { Thesis } from '@/lib/api'
import { fmtAge, fmtAlgo, fmtCompact, fmtPrice } from '@/lib/format'
import type { TokenView } from '@/lib/view'
import { ThesisFeed } from './ThesisFeed'

const launched = (s: number) =>
  new Date(s * 1000).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }) + ' UTC'

interface Props {
  readonly t: TokenView
  /** Unix seconds "now" for the ages. */
  readonly now: number
  readonly demo: boolean
  /** The trade panel (demo quote or live trading). */
  readonly panel: React.ReactNode
  readonly theses?: readonly Thesis[]
  readonly graduating?: boolean
  /** The coin's calls feed (posted calls and on-chain theses); without it, the on-chain theses alone. */
  readonly calls?: React.ReactNode
}

/** The token page: chart or Window, facts, about, trades and holders, the panel and the safety card. */
export function TokenPageView({ t, now, demo, panel, theses, graduating, calls }: Props) {
  return (
    <main className="wrap token">
      <Link href="/" className="back">
        ‹ Launches
      </Link>
      <header className="thead">
        <TokenImage t={t} size={64} />
        <div className="thead-id">
          <h1>
            {t.name} <span className="ticker">{t.ticker}</span>
          </h1>
          <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} long />
          <p className="lmeta">
            <span>by</span>
            <Creator address={t.creator} />
            <span>{fmtAge(now - t.launchTime)} ago</span>
            <span>ALGO pair</span>
            <span className="tnum">ASA {t.asset}</span>
          </p>
        </div>
        <div className="thead-cap">
          <span className="fine">Market cap</span>
          <b className="tnum">{fmtAlgo(t.marketCap)} ALGO</b>
          <span className="fine tnum">{fmtPrice(t.price)} ALGO price</span>
        </div>
      </header>
      {demo && <DemoNote />}

      <div className="tgrid">
        <div className="tmain">
          {t.stage === 'window' ? (
            <section className="window-live">
              <div className="window-count">
                <span className="live-dot" />
                <b className="tnum">{t.windowSecondsLeft}s</b>
                <span>left in the Window</span>
              </div>
              <p>
                {t.windowDepositors} {t.windowDepositors === 1 ? 'wallet' : 'wallets'} deposited {fmtAlgo(t.windowAlgo)} ALGO. Nobody has bought yet. When the 10 blocks end, every deposit goes in as one buy and everyone
                gets the same price. The first candle prints then.
              </p>
            </section>
          ) : (
            <Chart prints={t.prints} firstOpen={t.firstOpen} price={t.price} change24h={t.change24h} />
          )}

          <dl className="facts five">
            <div>
              <dt>Market cap</dt>
              <dd>{fmtCompact(t.marketCap)} ALGO</dd>
            </div>
            <div>
              <dt>Holders</dt>
              <dd>{t.holders}</dd>
            </div>
            <div>
              <dt>Trades</dt>
              <dd>{t.trades}</dd>
            </div>
            <div>
              <dt>Supply</dt>
              <dd>1B</dd>
            </div>
            <div>
              <dt>Creator fees to claim</dt>
              <dd>{fmtAlgo(t.creatorEarned)} ALGO</dd>
            </div>
          </dl>
          {t.stage !== 'window' && (
            <dl className="facts four">
              <div>
                <dt>5m volume (ALGO)</dt>
                <dd>{fmtAlgo(t.volumes.m5)}</dd>
              </div>
              <div>
                <dt>1h volume (ALGO)</dt>
                <dd>{fmtAlgo(t.volumes.h1)}</dd>
              </div>
              <div>
                <dt>6h volume (ALGO)</dt>
                <dd>{fmtAlgo(t.volumes.h6)}</dd>
              </div>
              <div>
                <dt>24h volume (ALGO)</dt>
                <dd>{fmtAlgo(t.volume24h)}</dd>
              </div>
            </dl>
          )}
          <dl className="facts small">
            <div>
              <dt>Token</dt>
              <dd className="tnum">ASA {t.asset}</dd>
            </div>
            <div className="grow">
              <dt>Bonding curve</dt>
              <dd className="curve">
                <Progress value={t.progress} />
                <span>{t.stage === 'graduated' ? 'complete, on Tinyman v2' : graduating ? 'complete, graduating…' : `${t.progress}%`}</span>
              </dd>
            </div>
            <div>
              <dt>Launched</dt>
              <dd>{launched(t.launchTime)}</dd>
            </div>
          </dl>

          <section className="about">
            <h2>About</h2>
            {t.about ? <p>{t.about}</p> : <p className="mut">The creator left no note at launch.</p>}
            {t.stage !== 'window' && (
              <p className="mut">
                The Window: {t.windowDepositors} {t.windowDepositors === 1 ? 'wallet' : 'wallets'} put in {fmtAlgo(t.windowAlgo)} ALGO {t.windowDepositors === 1 ? 'at' : 'and all paid the same price,'} {fmtPrice(t.windowPrice)} ALGO per token. No one can mint,
                freeze or claw back.
              </p>
            )}
          </section>

          {calls ?? (theses && theses.length > 0 && <ThesisFeed theses={theses} now={now} ticker={t.ticker} />)}

          <TokenTabs ticker={t.ticker} now={now} trades={t.recentTrades} holders={t.topHolders} holderCount={t.holders} tradeCount={t.trades} />
        </div>

        <div className="tside">
          {panel}
          <SafetyCard safety={t.safety} stage={t.stage} />
        </div>
      </div>
    </main>
  )
}
