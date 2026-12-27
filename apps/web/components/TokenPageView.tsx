'use client'

import Link from 'next/link'
import { useCallback, useMemo } from 'react'
import { Chart, type ChartMarker } from '@/components/Chart'
import { type HolderNote, TokenTabs } from '@/components/TokenTabs'
import { Label, NotOfficial, OfficialQwoop } from '@/components/NotOfficial'
import { Creator, DemoNote, Progress, SafetyCard, StageBadge, TokenImage } from '@/components/bits'
import { SafeProof } from '@/components/SafeProof'
import type { Thesis } from '@/lib/api'
import { fmtAge, fmtAlgo, fmtCompact, fmtInt, fmtPct, fmtPrice, signClass } from '@/lib/format'
import type { CallItem } from '@/lib/social'
import type { TokenView } from '@/lib/view'
import { vestingWords } from '@/lib/vesting'
import { callBadge, callDomId, thesisDomId } from './CallsFeed'
import { ThesisFeed } from './ThesisFeed'
import { CopyAsa } from './CopyAsa'
import { AwardBadge } from './AwardBadge'
import { PeraBadge } from './PeraBadge'
import { QwoopBadge } from './QwoopBadge'
import { TokenLinks } from './TokenLinks'
import { TradeLayout } from './TradeLayout'
import { useLandOnHeader } from '@/lib/landOnHeader'
import { cleanLabel } from '@qwoop/market'
import { type TapeTrade, TradeTape } from './TradeTape'
import { UsdCompact } from './Usd'
import { useMine } from '@/lib/useMine'
import { useLiveTitle } from '@/lib/useLiveTitle'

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
  /** The coin's calls as data: drawn on the chart and shown next to their writers in the holders table. */
  readonly callList?: readonly CallItem[]
}

/** Brings a call's card into view and flashes it (the chart's markers and the holders table link to it). */
function showCard(id: string) {
  const el = document.getElementById(id)
  if (!el) return
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' })
  el.classList.remove('flash')
  // restart the CSS animation
  void el.offsetWidth
  el.classList.add('flash')
  window.setTimeout(() => el.classList.remove('flash'), 1800)
}

/**
 * The token page, a trading screen: the header with the numbers that matter, the chart (or the Window)
 * across most of the width with the calls drawn on its candles, the trade panel on the right, and under
 * the chart the holders (with each one's latest call), the trades and the facts, next to the calls feed.
 */
export function TokenPageView({ t, now, demo, panel, theses, graduating, calls, callList }: Props) {
  // the connected wallet's AVG line and B / S marks (D2); none on the demo page
  const mine = useMine(t.asset, !demo)
  useLiveTitle(demo ? null : t.price, cleanLabel(t.ticker))
  const markers = useMemo<ChartMarker[]>(() => {
    const list: ChartMarker[] = (callList ?? []).map((c) => {
      const b = callBadge(c)
      return { id: callDomId(c.id), time: c.time, author: c.author, body: c.body, badge: { text: b.text, tone: b.tone } }
    })
    for (const th of theses ?? []) list.push({ id: thesisDomId(th.txid), time: th.time, author: th.author, body: th.body })
    return list
  }, [callList, theses])

  // each holder's newest note: a posted call or a thesis written in the trade
  const notes = useMemo(() => {
    const m = new Map<string, HolderNote>()
    const put = (author: string, n: HolderNote) => {
      const had = m.get(author)
      if (!had || had.time < n.time) m.set(author, n)
    }
    for (const c of callList ?? []) put(c.author, { id: callDomId(c.id), body: c.body, time: c.time, likes: c.likes })
    for (const th of theses ?? []) put(th.author, { id: thesisDomId(th.txid), body: th.body, time: th.time, likes: null })
    return m
  }, [callList, theses])

  const onCard = useCallback((id: string) => showCard(id), [])

  // the tape reads the trades the page already holds (no request of its own); they carry no txid, so the key
  // is the trade's own fields
  const tape = useMemo<TapeTrade[]>(() => {
    const n = new Map<string, number>()
    return t.recentTrades.map((r) => {
      const base = `${r.time}:${r.trader}:${r.side}:${r.algo}:${r.tokens}`
      const k = (n.get(base) ?? 0) + 1
      n.set(base, k)
      return { key: k === 1 ? base : `${base}:${k}`, side: r.side, algo: r.algo, trader: r.trader, time: r.time }
    })
  }, [t.recentTrades])

  const curve = t.stage === 'graduated' ? 'complete, on Tinyman v2' : graduating ? 'complete, graduating…' : `${t.progress}%`

  const about = (
    <>
      <section className="about">
        <h2>About</h2>
        {t.about ? <p>{t.about}</p> : <p className="mut">The creator left no note at launch.</p>}
        {t.stage !== 'window' && (
          <p className="mut">
            The Window: {t.windowDepositors} {t.windowDepositors === 1 ? 'wallet' : 'wallets'} put in {fmtAlgo(t.windowAlgo)} ALGO {t.windowDepositors === 1 ? 'at' : 'and all paid the same price,'} {fmtPrice(t.windowPrice)} ALGO per token. No one can mint,
            freeze or claw back.
          </p>
        )}
        {t.windowVesting && (
          <p className="mut">
            Window shares on this launch vest: {vestingWords(t.windowVesting)}
            {t.windowVesting.endsAt !== null ? `, so every Window token is unlocked by ${launched(t.windowVesting.endsAt)}` : ''}. Unlocked tokens can be sold on the curve, or moved to the wallet after
            graduation, as often as you like.
          </p>
        )}
      </section>
      <dl className="facts tfacts">
        <div>
          <dt>Token</dt>
          <dd className="tnum">ASA {t.asset}</dd>
        </div>
        <div>
          <dt>Supply</dt>
          <dd>1B</dd>
        </div>
        <div>
          <dt>Creator</dt>
          <dd>
            <Creator address={t.creator} history />
          </dd>
        </div>
        <div>
          <dt>Creator fees to claim</dt>
          <dd>{fmtAlgo(t.creatorEarned)} ALGO</dd>
        </div>
        <div>
          <dt>Launched</dt>
          <dd>{launched(t.launchTime)}</dd>
        </div>
        <div>
          <dt>Bonding curve</dt>
          <dd>{curve}</dd>
        </div>
      </dl>
    </>
  )

  useLandOnHeader()
  return (
    <main className="tpage token">
      <TradeTape trades={tape} now={now} label={t.ticker} />
      {/* two rows (Neon, phase 2): who and the price once, with the safety and stage badges; then the numbers and the facts */}
      <header className="tbar">
        <div className="tbar-top">
          <Link href="/" className="tbar-back" aria-label="Back to the launches">
            ‹
          </Link>
          <TokenImage t={t} size={36} />
          <div className="tbar-id">
            <h1>
              <Label s={t.name} /> <span className="ticker"><Label s={t.ticker} /></span>
            </h1>
          </div>
          <OfficialQwoop ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
          <div className="tbar-px">
            <b className="tnum">
              {fmtPrice(t.price)}
              <small> ALGO</small>
            </b>
            {t.stage !== 'window' && (
              <span className="tbar-chg">
                <span className={`tnum ${signClass(t.change24h)}`}>{fmtPct(t.change24h)}</span> 24h
              </span>
            )}
          </div>
          <div className="tbar-tags">
            <SafeProof t={t} demo={demo} />
            <StageBadge stage={t.stage} progress={t.progress} secondsLeft={t.windowSecondsLeft} />
            {!demo && <PeraBadge asset={t.asset} />}
            {!demo && <QwoopBadge asset={t.asset} />}
            {!demo && <AwardBadge asset={t.asset} />}
          </div>
        </div>
        <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} long />
        <div className="tbar-sub">
          <dl className="tbar-stats">
            <div>
              <dt>Market cap</dt>
              <dd className="tnum">
                <UsdCompact algo={t.marketCap} />
              </dd>
            </div>
            <div>
              <dt>24h volume</dt>
              <dd className="tnum">{fmtCompact(t.volume24h)} ALGO</dd>
            </div>
            <div>
              <dt>Holders</dt>
              <dd className="tnum">{fmtInt(t.holders)}</dd>
            </div>
            <div>
              <dt>Trades</dt>
              <dd className="tnum">{fmtInt(t.trades)}</dd>
            </div>
          </dl>
          <div className="lmeta">
            <span>by</span>
            <Creator address={t.creator} history />
            <span>{fmtAge(now - t.launchTime)} ago</span>
            <span>ALGO pair</span>
            {demo ? <span className="tnum">ASA {t.asset}</span> : <CopyAsa asset={t.asset} />}
            {/* the creator's website, X, Telegram and Discord; the creator's wallet edits them here */}
            <TokenLinks key={t.asset} asset={t.asset} links={t.links} editor={t.creator} />
          </div>
        </div>
      </header>
      {demo && <DemoNote />}

      <TradeLayout
        dock={{ ticker: cleanLabel(t.ticker), kind: t.stage === 'window' ? 'deposit' : 'trade' }}
        store="qwoop-split-token"
        chartLabel={t.stage === 'window' ? 'The Window' : 'Price chart'}
        chart={
          t.stage === 'window' ? (
            <div className="window-live">
              <div className="window-count">
                <span className="live-dot" />
                <b className="tnum">{t.windowSecondsLeft}s</b>
                <span>left in the Window</span>
              </div>
              <p>
                {t.windowDepositors} {t.windowDepositors === 1 ? 'wallet' : 'wallets'} deposited {fmtAlgo(t.windowAlgo)} ALGO. No deposit has bought yet: when the 10 blocks end, every deposit goes in as one buy,
                every depositor gets the same price, at or above the curve&apos;s price shown above, and the chart opens. The creator&apos;s first buy, if any, was made at launch, before the Window, on the
                fresh curve from the start price, and stays locked until graduation.
              </p>
              {t.windowVesting && <p>On this launch the Window tokens unlock over time: {vestingWords(t.windowVesting)}.</p>}
            </div>
          ) : (
            <Chart prints={t.prints} firstOpen={t.firstOpen} price={t.price} change24h={t.change24h} markers={markers} onMarker={onCard} tall fill noPrice mine={mine} {...(demo ? { clock: now } : {})} />
          )
        }
        sideLabel="Trade"
        side={
          <>
          {panel}
          <section className="tstats" aria-label="Volume and the bonding curve">
            <dl className="tstats-vol">
              <div>
                <dt>5m</dt>
                <dd className="tnum">{fmtAlgo(t.volumes.m5)}</dd>
              </div>
              <div>
                <dt>1h</dt>
                <dd className="tnum">{fmtAlgo(t.volumes.h1)}</dd>
              </div>
              <div>
                <dt>6h</dt>
                <dd className="tnum">{fmtAlgo(t.volumes.h6)}</dd>
              </div>
              <div>
                <dt>24h</dt>
                <dd className="tnum">{fmtAlgo(t.volume24h)}</dd>
              </div>
            </dl>
            <p className="fine">Volume traded (ALGO)</p>
            <div className="tstats-curve">
              <span className="fine">Bonding curve</span>
              <Progress value={t.progress} />
              <b className="tnum">{curve}</b>
            </div>
          </section>
          <SafetyCard safety={t.safety} stage={t.stage} holders={t.holders} />
          </>
        }
        bottom={
          <>
          <TokenTabs ticker={t.ticker} now={now} trades={t.recentTrades} holders={t.topHolders} holderCount={t.holders} price={t.price} tradeCount={t.trades} notes={notes} onNote={onCard} about={about} />
          <div className="tcalls">{calls ?? (theses && theses.length > 0 ? <ThesisFeed theses={theses} now={now} ticker={t.ticker} /> : <p className="empty">No calls on this coin yet.</p>)}</div>
          </>
        }
      />
    </main>
  )
}
