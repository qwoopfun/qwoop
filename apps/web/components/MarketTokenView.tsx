'use client'

import { flushSync } from 'react-dom'
import { type Candle, type IntervalName, realAsset } from '@qwoop/market'
import { useWallet, useWalletPreload } from '@/lib/wallet'
import { useTradePrefill } from '@/lib/tradePrefill'
import { useLiveTitle } from '@/lib/useLiveTitle'
import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type MarketCandle, type MarketHolders, type MarketToken, type MarketTrade, NETWORK, api } from '@/lib/api'
import { fmtAge, fmtAlgo, fmtCompact, fmtPct, fmtPrice, fmtUsd, fmtUsdCompact, shortAddress, signClass } from '@/lib/format'
import { MAINNET_USDC, READING_SINCE, TERMINAL_FEE_BPS, bpsText, capWhy, estimateBuy, estimateSell, explorer, fromBase, priceImpactBps, readTinymanFeeBps, routeText, thinPool, toBase, tokenLabel, tokenWarnings, usdChangeBps, wholeTokens } from '@/lib/market'
import { usdConverter } from '@/lib/usdHistory'
import { KNOWN_APPS } from '@/lib/apps'
import { maxBuyText, useAlgoBalance } from '@/lib/useAlgoBalance'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { useSwapSettings } from '@/lib/useSwapSettings'
import { WalletDot, walletHistoryUrl } from './bits'
import { Chart } from './Chart'
import { Missing } from './CoinsView'
import { Name } from './Name'
import { Flags, TokenAvatar } from './MarketView'
import { CopyAsa } from './CopyAsa'
import { AwardBadge } from './AwardBadge'
import { ControlHistory } from './ControlHistory'
import { PeraBadge } from './PeraBadge'
import { QwoopBadge } from './QwoopBadge'
import { PriceIn, UnitName, UnitSwitch, Worth } from './Usd'
import { NotOfficial } from './NotOfficial'
import { LimitOrderPanel } from './LimitOrders'
import { ORDERS_ON } from '@/lib/orders'
import { onDockSide } from '@/lib/tradeDock'
import { type LimitDraftApi, draftLinePrice, useLimitDraft } from '@/lib/limitLine'
import { LOCKER_ON } from '@/lib/locker'
import { LocksPanel } from './LocksPanel'
import { TokenLinks } from './TokenLinks'
import { TradeLayout } from './TradeLayout'
import { useSwipe } from '@/lib/useSwipe'
import { stepTab } from '@/lib/gesture'
import { tick } from '@/lib/haptics'
import { useLandOnHeader } from '@/lib/landOnHeader'
import { notFound } from '@/lib/nodes'
import { Icon, type IconName } from './Icon'
import { type TapeTrade, TradeTape } from './TradeTape'
import { PresetRow, TradeHead } from './SwapSettings'
import { openWallet, useIsFalcon } from './Wallet'

const REFRESH_MS = 10_000 // the Terminal's market sync runs about every 16 s: a faster poll mostly fetches the same rows
const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const toCandle = (c: MarketCandle): Candle => ({ time: c.t, open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c), volume: BigInt(c.v), trades: c.buys + c.sells })

/** The Terminal's page for one token launched anywhere on Algorand: chart, trades, the facts, buy and sell. */
export function MarketTokenView({ asset, title = null }: { asset: string; title?: string | null }) {
  const [t, setT] = useState<MarketToken | null>(null)
  const [missing, setMissing] = useState(false)
  const [failed, setFailed] = useState(false)
  const [trades, setTrades] = useState<MarketTrade[]>([])
  const [candles, setCandles] = useState<Partial<Record<IntervalName, Candle[]>>>({})
  const [iv, setIv] = useState<IntervalName>('15m')
  const [rev, setRev] = useState(0)
  const [usd, setUsd] = useState<number | null>(null)
  // USDC's candles (ALGO per dollar), by interval: they turn the token's history into dollars at each candle's own time
  const [usdc, setUsdc] = useState<Partial<Record<IntervalName, Candle[]>>>({})
  const [usdcBps, setUsdcBps] = useState<number | null>(null)
  const [alarm, setAlarm] = useState(false)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  // the limit order being written: the form and the chart's draggable line share it
  const limit = useLimitDraft()
  const { dispatch: limitDispatch } = limit
  const onLimitPrice = useCallback((p: number) => limitDispatch({ type: 'drag', price: p }), [limitDispatch])
  // the tape reads the trades this page already polls (no request of its own)
  // the connected wallet's own trades among the latest 50, as B / S marks on the chart (D2); no AVG line here:
  // 50 trades of everyone are not a wallet's whole cost
  const me = useWallet().activeAddress
  const mine = useMemo(() => {
    const own = me ? trades.filter((x) => x.trader === me) : []
    return own.length === 0 ? undefined : { avg: null, trades: own.map((x) => ({ time: x.time, side: x.side, price: Number(x.price) })) }
  }, [trades, me])
  // the price in the tab's title (D3), set before the early returns below
  useLiveTitle(t?.price != null ? Number(t.price) : null, t ? tokenLabel(t) : null)
  const tape = useMemo<TapeTrade[]>(() => trades.map((x) => ({ key: x.txid, side: x.side === 'buy' ? 'buy' : 'sell', algo: Number(x.algo) / 1e6, trader: x.trader, time: x.time })), [trades])

  useEffect(() => {
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const [d, tr] = await Promise.all([api.marketToken(asset), api.marketTrades(asset, 50)])
        if (!alive) return
        // the page trades the token in its address, never another one the API answers with (the trade
        // buttons use t.assetId, which can then only be the route's asset; the guard checks that token)
        if (String(d.token.assetId) !== asset) {
          setFailed(true)
          return
        }
        // a Qwoop launch keeps this page too: it is where limit orders and the full chart live once the token has
        // a pool (its own page, /t/<asset>, links here and is linked back below the trade panel)
        setT(d.token)
        setUsd(d.algoUsd ?? null)
        setAlarm(d.alarm === true)
        setTrades(tr.trades)
        setNow(Math.floor(Date.now() / 1000))
        setFailed(false)
      } catch (e) {
        if (!alive) return
        if ((e as { status?: number }).status === 404) setMissing(true)
        else setFailed(true)
      }
    }
    void load()
    const id = setInterval(() => void load(), REFRESH_MS)
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(id)
      document.removeEventListener('visibilitychange', load)
    }
  }, [asset, rev])

  // the shown interval refreshes with the trades (every 10 s); the other intervals load once in the background,
  // so switching between them is instant
  useEffect(() => {
    let alive = true
    const load = (span: IntervalName) =>
      api
        .marketCandles(asset, span)
        .then((r) => alive && setCandles((c) => ({ ...c, [span]: r.candles.map(toCandle) })))
        .catch(() => undefined)
    void load(iv)
    const id = setInterval(() => document.visibilityState === 'visible' && void load(iv), REFRESH_MS)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [asset, iv, rev])

  // USDC moves with ALGO only: its candles once per interval and its day's change, then once a minute
  useEffect(() => {
    let alive = true
    const load = () => {
      for (const span of new Set<IntervalName>([iv, '1d'])) {
        api
          .marketCandles(MAINNET_USDC, span, 1500)
          .then((r) => alive && setUsdc((c) => ({ ...c, [span]: r.candles.map(toCandle) })))
          .catch(() => alive && setUsdc((c) => ({ ...c, [span]: c[span] ?? [] })))
      }
      api
        .marketToken(MAINNET_USDC)
        .then((r) => alive && setUsdcBps(r.token.change24hBps))
        .catch(() => undefined)
    }
    load()
    const id = setInterval(() => document.visibilityState === 'visible' && load(), 60_000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [iv])
  const usdFine = usdc[iv]
  const usdDaily = usdc['1d']
  const usdOf = useMemo(() => (usd !== null && usdFine !== undefined && usdDaily !== undefined && usdFine.length + usdDaily.length > 0 ? usdConverter(usdFine, usdDaily, usd) : undefined), [usd, usdFine, usdDaily])
  // the token's candles wait for the rates (both are asked together), so the chart never shows the wrong dollars first
  const usdReady = usdFine !== undefined && usdDaily !== undefined
  const chartCandles = useMemo(() => (usdReady ? candles : {}), [usdReady, candles])

  // phones open on the token's header once it has loaded (lib/landOnHeader)
  useLandOnHeader(t !== null)

  if (missing) {
    return (
      <main className="wrap">
        <h1>No pool for this token</h1>
        <p className="lead">No funded ALGO pool found for asset {asset} on Tinyman v2 or Pact. A pool made in the last few hours shows up after its first trade, or when we next read every pool.</p>
        <Link className="btn btn-brand" href="/market">
          Back to the market
        </Link>
      </main>
    )
  }
  if (t === null) {
    return (
      <main className="wrap wide t-wait">
        {title !== null && <h1><bdi>{title}</bdi></h1>}
        <p className="empty" role={failed ? 'alert' : undefined}>
          {failed ? "Can't reach the Qwoop API right now. The chain is fine; this page will retry by itself." : 'Loading…'}
        </p>
      </main>
    )
  }

  const label = tokenLabel(t)
  const real = realAsset(t.assetId)
  const price = t.price !== null ? Number(t.price) : 0
  const warnings = tokenWarnings(t.flags)
  // next to a price in dollars, the change in dollars (USDC itself reads 0%, not ALGO's fall)
  const inUsdBps = usd !== null ? usdChangeBps(t.change24hBps, usdcBps) : null
  const changeBps = inUsdBps ?? t.change24hBps
  const changeNote = usd !== null && t.change24hBps !== null ? (inUsdBps !== null ? `In dollars. In ALGO: ${fmtPct(t.change24hBps / 100)}` : 'In ALGO') : undefined
  // most of the supply still in the reserve (USDC's was never issued): price x total says nothing
  const fdvAlgo = t.total !== null && t.decimals !== null && t.price !== null ? wholeTokens(t.total, t.decimals) * price : null
  const unissued = fdvAlgo !== null && t.marketCapAlgo != null && Number(t.marketCapAlgo) > 0 && fdvAlgo / Number(t.marketCapAlgo) > 1_000
  const thin = thinPool(t)
  // the Tinyman alarm reads Tinyman pools only: it does not hold a token that trades on Pact
  const buyHeld = t.poolAlert ? 'Buys paused: pool alert' : alarm && t.amm !== 'pact' ? 'Buys paused: Tinyman alarm' : null
  // limit orders fill on the token's Tinyman v2 pool: none on a token that trades on Pact
  const limitsHere = ORDERS_ON && t.amm !== 'pact'
  const { draft } = limit
  const limitLine = limitsHere && draft.active ? { side: draft.side, price: draftLinePrice(draft.price), orders: draft.orders, onPrice: onLimitPrice } : undefined
  return (
    <main className="tpage mk-token">
      <TradeTape trades={tape} now={now} label={label} />
      {/* two rows, like the launch page's (Neon, phase 2): who and the price once, then the numbers and the links */}
      <header className="tbar">
        <div className="tbar-top">
          <Link href="/market" className="tbar-back" aria-label="Back to the market">
            ‹
          </Link>
          <TokenAvatar t={t} size={36} />
          <div className="tbar-id">
            <h1>
              {t.name?.trim() || label} <span className="ticker">{label}</span>
            </h1>
          </div>
          <div className="tbar-px">
            {t.price === null ? (
              <b>
                <Missing label="n/a" why="No trade with the pool's reserves yet" />
              </b>
            ) : (
              <b className="tnum" title={usd !== null ? `${fmtPrice(price)} ALGO` : undefined}>
                {usd !== null ? (
                  fmtUsd(price * usd)
                ) : (
                  <>
                    {fmtPrice(price)}
                    <small> ALGO</small>
                  </>
                )}
              </b>
            )}
            <span className="tbar-chg">
              {changeBps !== null ? <span className={`tnum ${signClass(changeBps / 100)}`} title={changeNote}>{fmtPct(changeBps / 100)}</span> : <Missing label="No trades" why="No trade in the last 24 hours" />} 24h
            </span>
          </div>
          <div className="tbar-tags">
            <Flags t={t} />
            <PeraBadge asset={t.assetId} />
            <QwoopBadge asset={t.assetId} />
            <AwardBadge asset={t.assetId} />
          </div>
        </div>
        {!t.verified && <NotOfficial ticker={label} name={t.name ?? ''} asset={t.assetId} long />}
        <div className="tbar-sub">
        <dl className="tbar-stats">
          <div title="Price x the supply in circulation: the token's total minus what its reserve address holds">
            <dt>Market cap</dt>
            <dd className="num">{t.marketCapAlgo != null ? (usd !== null ? fmtUsdCompact(Number(t.marketCapAlgo) * usd) : `${fmtCompact(Number(t.marketCapAlgo))} ALGO`) : <Missing label="n/a" why={capWhy(t)} />}</dd>
            {t.marketCapAlgo != null && usd !== null && <dd className="fine num">{fmtCompact(Number(t.marketCapAlgo))} ALGO</dd>}
          </div>
          <div>
            <dt>Liquidity</dt>
            <dd className="num">{t.liquidityAlgo !== null ? (usd !== null ? fmtUsdCompact((Number(t.liquidityAlgo) / 1e6) * usd) : `${fmtCompact(Number(t.liquidityAlgo) / 1e6)} ALGO`) : <Missing label="n/a" why="Reserves not known yet" />}</dd>
            {t.liquidityAlgo !== null && usd !== null && <dd className="fine num">{fmtCompact(Number(t.liquidityAlgo) / 1e6)} ALGO</dd>}
          </div>
          <div>
            <dt>Volume 24h</dt>
            <dd className="num">{usd !== null ? fmtUsdCompact(Number(t.volume24hAlgo) * usd) : `${fmtCompact(Number(t.volume24hAlgo))} ALGO`}</dd>
            {usd !== null && <dd className="fine num">{fmtCompact(Number(t.volume24hAlgo))} ALGO</dd>}
          </div>
          <div>
            <dt>Traders 24h</dt>
            <dd className="num">{int.format(t.traders24h)}</dd>
          </div>
          <div>
            <dt title="Fully diluted value: the price times the total supply">FDV</dt>
            <dd className="num">{t.marketCapHidden ? <Missing label="n/a" why={capWhy(t)} /> : unissued ? <Missing label="n/a" why="Almost all of the total supply sits in the reserve address and was never issued" /> : fdvAlgo !== null ? (usd !== null ? fmtUsdCompact(fdvAlgo * usd) : `${fmtCompact(fdvAlgo)} ALGO`) : <Missing label="n/a" why="Asset parameters or price not read yet" />}</dd>
            {t.total !== null && t.decimals !== null && <dd className="fine num">Supply {fmtCompact(wholeTokens(t.total, t.decimals))}</dd>}
          </div>
        </dl>
          <div className="lmeta">
            <CopyAsa asset={t.assetId} prefix="Asset" />
            <a className="linkish" href={explorer(NETWORK, 'asset', t.assetId)} target="_blank" rel="noopener noreferrer">
              Explorer
            </a>
            <a className="linkish" href={explorer(NETWORK, 'account', t.pool)} target="_blank" rel="noopener noreferrer">
              Pool
            </a>
            <Link prefetch={false} className="linkish" href={`/embed?asset=${t.assetId}`}>
              Embed
            </Link>
            {/* set by the ASA's creator (a Qwoop launch redirects to its own page) */}
            <TokenLinks key={t.assetId} asset={t.assetId} links={t.links} editor={t.creator} />
          </div>
        </div>
      </header>

      {t.poolAlert && (
        <div className="panel mk-alert" role="alert">
          <b>Pool alert.</b> On {new Date(t.poolAlert.at * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}, the value behind each share of this token's Tinyman pool fell {(t.poolAlert.dropBps / 100).toFixed(1)}% without a matching withdrawal: value left the pool, which is what a drain looks like. Qwoop does not build buys into this pool for 7 days; selling still works. This is a reading of the chain by our reserve watch, not a verdict. <Link href="/risks">Risks</Link>
        </div>
      )}
      {/* a price from the reserves alone, or from a pool one small trade can move: said in words, once */}
      {(thin !== null || (t.lastTradeAt === null && t.price !== null)) && (
        <div className="panel mk-quiet" role="note">
          {thin !== null && (
            <p>
              <b>Very thin pool.</b> Only {fmtCompact(thin)} ALGO in the pool. Even a small trade moves the price a lot, so market cap is hidden, and Qwoop trades only in pools with at least 50 ALGO.
            </p>
          )}
          {t.lastTradeAt === null && t.price !== null && (
            <p>
              Price from pool reserves{t.reservesReadAt ? `, checked ${fmtAge(now - t.reservesReadAt)} ago` : ''}. No trades found in this pool since {READING_SINCE}.
            </p>
          )}
        </div>
      )}
      {/* the issuer stopped, or is stopping, standing behind it: said before anyone trades it (packages/market real.ts) */}
      {real && real.status !== 'active' && (
        <div className={`panel mk-alert${real.status === 'ending' ? ' is-ending' : ''}`} role="note">
          <b>{real.status === 'ended' ? 'No longer redeemed.' : 'Being phased out.'}</b> {real.note}{' '}
          <a href={real.factsUrl} target="_blank" rel="noopener noreferrer">
            {real.issuer}&apos;s notice
          </a>{' '}
          · <Link href={`/real-assets#asset-${t.assetId}`}>Real assets</Link>
        </div>
      )}
      <TradeLayout
        dock={{ ticker: label, kind: 'trade' }}
        store="qwoop-split-terminal"
        chartLabel="Price chart"
        chart={
          <Chart prints={[]} firstOpen={0} price={price} change24h={(t.change24hBps ?? 0) / 100} candles={chartCandles} onInterval={setIv} defaultInterval="15m" usdPerAlgo={usd} usdOf={usdOf} emptyText={t.lastTradeAt === null ? `No chart yet. Charts come from trades, and this pool has none since ${READING_SINCE}.` : 'No trades in this interval yet. Pick a longer one.'} tall fill noPrice limit={limitLine} mine={mine} />
        }
        sideLabel="Trade"
        side={
          <>
          {limitsHere ? <TradeModes t={t} buyHeld={buyHeld} onDone={() => setRev((n) => n + 1)} limit={limit} /> : <MarketTradePanel t={t} buyHeld={buyHeld} onDone={() => setRev((n) => n + 1)} />}
          {t.qwoop && (
            <p className="fine">
              <Link href={`/t/${t.assetId}`}>Launched on Qwoop: its curve, holders and theses are on its launch page →</Link>
            </p>
          )}
          {/* the asset's facts fold into one line; a clawback or freeze keeps them open (Neon, 18 Dec) */}
          <details className="panel mk-facts" open={warnings.some((w) => w.code === 'clawback' || w.code === 'freeze') ? true : undefined}>
            <summary>
              <span>Asset facts</span>
              <span className={warnings.length === 0 ? 'mk-facts-sum ok' : 'mk-facts-sum warn'}>{warnings.length === 0 ? 'No clawback, freeze or manager' : `${warnings.length} to know`}</span>
            </summary>
            {warnings.length === 0 ? (
              <p>No clawback, no freeze, no manager: nobody can take this token out of your wallet, freeze it or change those rules.</p>
            ) : (
              <ul>
                {warnings.map((w) => (
                  <li key={w.code} className={w.code === 'clawback' || w.code === 'freeze' ? 'dn' : ''}>
                    {w.long}
                  </li>
                ))}
              </ul>
            )}
            <p className="fine">
              Anyone can create a token and a pool on Algorand. These facts come from the asset&apos;s parameters on chain{t.creator ? (
                <>
                  ; it was created by{' '}
                  <a className="linkish" href={walletHistoryUrl(t.creator)} target="_blank" rel="noopener noreferrer" title="The creator's wallet history">
                    {shortAddress(t.creator)}
                  </a>
                </>
              ) : null}
              . They are not a verdict and not advice. <Link href="/risks">Risks</Link>
            </p>
            <ControlHistory asset={asset} decimals={t.decimals} unit={label} />
          </details>
          {/* token locks for any Algorand token (QwoopLocker takes any ASA; the panel warns on clawback and freeze) */}
          {LOCKER_ON && <LocksPanel asset={asset} ticker={t.unitName ?? ''} rev={String(rev)} />}
          </>
        }
        bottomClass="solo"
        bottom={<MarketTabs t={t} label={label} trades={trades} now={now} />}
      />
    </main>
  )
}

type MarketTab = 'holders' | 'trades'
const MARKET_TABS: readonly MarketTab[] = ['holders', 'trades']

/** Under the chart: the biggest holders (read on demand) and the latest trades, in tabs. */
function MarketTabs({ t, label, trades, now }: { t: MarketToken; label: string; trades: readonly MarketTrade[]; now: number }) {
  const [tab, setTab] = useState<MarketTab>('holders')
  // a sideways swipe on the panel switches tab on a phone (D5)
  const swipe = useSwipe((d) => {
    const next = stepTab(MARKET_TABS, tab, d)
    if (next === tab) return
    tick()
    setTab(next)
  })
  return (
    <section className="ttabs">
      <div className="ttabs-bar">
        <div className="utabs" role="tablist">
          <button role="tab" id="mk-tab-holders" aria-controls="mk-panel" aria-selected={tab === 'holders'} className={tab === 'holders' ? 'on' : ''} onClick={() => setTab('holders')}>
            Top holders
          </button>
          <button role="tab" id="mk-tab-trades" aria-controls="mk-panel" aria-selected={tab === 'trades'} className={tab === 'trades' ? 'on' : ''} onClick={() => setTab('trades')}>
            Trades
            <span className="tab-n tnum">{trades.length}</span>
          </button>
        </div>
      </div>
      <div role="tabpanel" id="mk-panel" aria-labelledby={`mk-tab-${tab}`} {...swipe}>
        {tab === 'holders' ? <HoldersSection asset={t.assetId} label={label} price={t.price !== null ? Number(t.price) : null} /> : <TradesSection t={t} label={label} trades={trades} now={now} />}
      </div>
    </section>
  )
}

/** The latest trades on the token's pool, newest first. */
function TradesSection({ t, label, trades, now }: { t: MarketToken; label: string; trades: readonly MarketTrade[]; now: number }) {
  return (
    <section className="mk-trades">
      {trades.length === 0 ? (
        <p className="empty none" data-glyph="trades">No trade in the last 30 days.</p>
      ) : (
        <div className="ctable-wrap" tabIndex={0} role="region" aria-label="Latest trades">
          <table className="ctable plain">
            <caption className="sr-only">Latest trades, newest first. Price per token.</caption>
            <thead>
              <tr>
                <th scope="col">Age</th>
                <th scope="col">Side</th>
                <th scope="col" className="r">
                  Value <UnitSwitch />
                </th>
                <th scope="col" className="r">
                  {label}
                </th>
                <th scope="col" className="r">
                  Price{' '}
                  <span className="unit">
                    (<UnitName />)
                  </span>
                </th>
                <th scope="col">Trader</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((x) => (
                <tr key={`${x.txid}`}>
                  <td className="num mut">
                    <a href={explorer(NETWORK, 'transaction', x.txid)} target="_blank" rel="noopener noreferrer" className="linkish" title={new Date(x.time * 1000).toISOString()}>
                      {fmtAge(now - x.time)}
                    </a>
                  </td>
                  <td className={x.side === 'buy' ? 'up' : 'dn'}>
                    {x.side === 'buy' ? 'Buy' : 'Sell'}
                    {x.via === 'qwoop' && (
                      <span className="badge" title="Traded through Qwoop">
                        Qwoop
                      </span>
                    )}
                  </td>
                  <td className="r num">
                    <Worth algo={Number(x.algo) / 1e6} />
                  </td>
                  <td className="r num">{fmtCompact(wholeTokens(x.tokens, t.decimals))}</td>
                  <td className="r num">
                    <PriceIn algo={Number(x.price)} />
                  </td>
                  <td>
                    <Link prefetch={false} className="linkish who-link" href={`/u/${x.trader}`} title={x.trader}>
                      <WalletDot address={x.trader} />
                      <Name address={x.trader} />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

/** A locked amount: below 0.01 of a token it reads "<0.01", never "0". */
const lockedText = (whole: number) => (whole >= 0.01 ? fmtCompact(whole) : '<0.01')

/** $QWOOP's asset ID: its BurnVault row links to the /burn page. */
const QWOOP_ASSET = '3802719869'
const HOLDER_LABEL = { pool: 'Tinyman pool', creator: 'Creator', reserve: 'Reserve', burn: 'Burned (BurnVault)', contract: 'Qwoop contract', locker: 'Locker (sent, not locked)', orders: 'Open limit orders' } as const
/** A known wallet gets a drawn mark, not an empty square (Neon, 18 Dec). */
const HOLDER_ICON = { pool: 'pool', creator: 'user', reserve: 'lock', burn: 'burn', contract: 'code', locker: 'immutable', orders: 'market' } as const satisfies Record<keyof typeof HOLDER_LABEL, IconName>

/** The biggest wallets, read from the chain on demand (the API keeps them 10 minutes). */
function HoldersSection({ asset, label, price }: { asset: string; label: string; price: number | null }) {
  const [h, setH] = useState<MarketHolders | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    api
      .marketHolders(asset)
      .then((r) => alive && setH(r))
      .catch((e: { message?: string }) => alive && setFailed(e.message ?? 'The holder list could not be read right now.'))
    return () => {
      alive = false
    }
  }, [asset])
  // a listed holder holds something: under one basis point reads "<0.01%", not "0.00%"
  const pct = (bps: number) => (bps < 1 ? '<0.01%' : `${(bps / 100).toFixed(bps < 100 ? 2 : 1)}%`)
  return (
    <section className="mk-holders">
      {h === null ? (
        <p className="empty">{failed ?? 'Reading the biggest wallets…'}</p>
      ) : h.holders.length === 0 ? (
        <p className="empty">Too many wallets hold the same amount to rank them here. The explorer lists them all.</p>
      ) : (
        <>
          <p className="fine">
            <span title="The 10 biggest wallets, with their tokens in the Qwoop Locker, in open limit orders and not yet claimed from a Qwoop launch counted; the pool, the reserve, burned tokens and Qwoop contracts left out">Top 10 wallets</span> hold <b className={h.top10Bps >= 5_000 ? 'dn' : undefined}>{pct(h.top10Bps)}</b> of the supply{h.outsideReserve ? ' outside the reserve' : ''}
            {h.top10Bps >= 5_000 ? ': a few wallets can move the price a lot.' : '.'}
            {h.stale ? ' Some locked or unclaimed tokens could not be matched to their owners yet, so what the Qwoop Locker and launch contract hold is added to the top 10.' : ''}
          </p>
          <div className="ctable-wrap" tabIndex={0} role="region" aria-label="Top holders">
            <table className="ctable plain">
              <caption className="sr-only">The biggest holders of {label}, biggest first, with their share of the supply{h.outsideReserve ? ' outside the reserve' : ''}.</caption>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Wallet</th>
                  <th scope="col" className="r">
                    {label}
                  </th>
                  <th scope="col" className="r">
                    Share <span className="unit">(%)</span>
                  </th>
                  {price !== null && h.decimals !== null && (
                    <th scope="col" className="r">
                      Value <UnitSwitch />
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {h.holders.map((x, i) => (
                  <tr key={x.address}>
                    <td className="num mut">{i + 1}</td>
                    <td>
                      {x.label === 'burn' && asset === QWOOP_ASSET ? (
                        // $QWOOP's BurnVault opens the burn page: every buyback that sent $QWOOP there, with its transaction
                        <Link prefetch={false} className="linkish who-link" href="/burn" title={`${x.address}: see every $QWOOP burn`}>
                          <span className="wdot wdot-known" aria-hidden>
                            <Icon name="burn" size={13} />
                          </span>
                          {HOLDER_LABEL.burn}
                        </Link>
                      ) : x.label && Object.hasOwn(HOLDER_LABEL, x.label) ? (
                        <a className="linkish who-link" href={explorer(NETWORK, 'account', x.address)} target="_blank" rel="noopener noreferrer" title={x.address}>
                          <span className="wdot wdot-known" aria-hidden>
                            <Icon name={HOLDER_ICON[x.label]} size={13} />
                          </span>
                          {HOLDER_LABEL[x.label]}
                        </a>
                      ) : (
                        <Link prefetch={false} className="linkish who-link" href={`/u/${x.address}`} title={x.address}>
                          <WalletDot address={x.address} />
                          <Name address={x.address} />
                        </Link>
                      )}
                    </td>
                    <td className="r num">
                      {h.decimals !== null ? fmtCompact(wholeTokens(x.amount, h.decimals)) : x.amount}
                      {x.locked !== undefined && x.locked !== '0' && (
                        <span className="holder-locked" title="Tokens this wallet put in the Qwoop Locker, including locks past their date not withdrawn yet: still its own, counted in its holding">
                          <Icon name="lock" size={11} /> incl. {h.decimals !== null ? lockedText(wholeTokens(x.locked, h.decimals)) : x.locked} locked
                        </span>
                      )}
                      {x.inApp !== undefined && x.inApp !== '0' && (
                        <span className="holder-locked" title="Tokens the launch contract keeps for this wallet (bought on the curve and not claimed yet, or the creator's launch lock): still its own, counted in its holding">
                          incl. {h.decimals !== null ? lockedText(wholeTokens(x.inApp, h.decimals)) : x.inApp} unclaimed
                        </span>
                      )}
                    </td>
                    <td className="r num">{x.bps === null ? <span className="mut" title="The reserve holds the supply not issued yet">not circulating</span> : pct(x.bps)}</td>
                    {price !== null && h.decimals !== null && (
                      <td className="r num">
                        {x.bps === null ? <span className="mut">–</span> : <Worth algo={wholeTokens(x.amount, h.decimals) * price} compact />}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}

/** Market (swap now) or Limit (an order that waits for a price), over the same token. */
function TradeModes({ t, buyHeld, onDone, limit }: { t: MarketToken; buyHeld: string | null; onDone: () => void; limit: LimitDraftApi }) {
  // the Limit tab is part of the page's limit draft: while it is open the chart shows the limit line
  const mode = limit.draft.active ? 'limit' : 'market'
  const setMode = (m: 'market' | 'limit') => limit.dispatch({ type: 'mode', active: m === 'limit' })
  return (
    <>
      <div className="mode-tabs" role="group" aria-label="Order type">
        <button type="button" aria-pressed={mode === 'market'} className={mode === 'market' ? 'on' : ''} onClick={() => setMode('market')}>
          Market
        </button>
        <button type="button" aria-pressed={mode === 'limit'} className={mode === 'limit' ? 'on' : ''} onClick={() => setMode('limit')}>
          Limit
        </button>
      </div>
      {mode === 'market' ? <MarketTradePanel t={t} buyHeld={buyHeld} onDone={onDone} /> : <LimitOrderPanel t={t} buyHeld={buyHeld} onDone={onDone} limit={limit} />}
    </>
  )
}

/** Buy and sell on the token's Tinyman v2 pool: one signature, the Qwoop fee shown before it. */
function MarketTradePanel({ t, buyHeld, onDone }: { t: MarketToken; buyHeld: string | null; onDone: () => void }) {
  const { activeAddress, algodClient } = useWallet()
  const falcon = useIsFalcon()
  // this panel signs: the wallet stack loads once the page has settled (lib/wallet.ts)
  useWalletPreload()
  const tx = useTx()
  const { settings, save, slippageBps } = useSwapSettings()
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('10')
  // a link with the trade filled in (?side=buy&amount=25): the box shows it, nothing is sent
  useTradePrefill((p) => {
    setSide(p.side)
    setAmount(p.amount)
  })
  const [held, setHeld] = useState<bigint | null>(null)
  // frozen in this wallet by the token's freeze address: the chain refuses to move it in or out
  const [frozen, setFrozen] = useState(false)
  // the wallet's spendable ALGO, shown on the buy side
  const { spendable, reload: reloadAlgo } = useAlgoBalance()
  const decimals = t.decimals ?? 0
  const label = tokenLabel(t)
  // the Tinyman pool's own fee (most take 0.36%), read from the public node for the line above the box
  const [poolFeeBps, setPoolFeeBps] = useState<bigint | null>(null)
  useEffect(() => {
    setPoolFeeBps(null)
    if (t.amm === 'pact' || KNOWN_APPS.tinyman === null) return
    let live = true
    void readTinymanFeeBps(NETWORK, KNOWN_APPS.tinyman, t.pool, BigInt(t.assetId)).then((f) => {
      if (live) setPoolFeeBps(f)
    })
    return () => {
      live = false
    }
  }, [t.amm, t.pool, t.assetId])

  const loadBalance = useCallback(async () => {
    setFrozen(false)
    if (!activeAddress) return setHeld(null)
    // the wallet stack (and its algod client) loads after the page: read again once it is there
    if (!algodClient) return
    try {
      const r = await algodClient.accountAssetInformation(activeAddress, BigInt(t.assetId)).do()
      setHeld(r.assetHolding?.amount ?? 0n)
      setFrozen(r.assetHolding?.isFrozen === true)
    } catch (e) {
      // not opted in: holds none. A node that did not answer says nothing about the balance, so none is shown
      setHeld(notFound(e) ? 0n : null)
    }
  }, [activeAddress, algodClient, t.assetId])
  useEffect(() => {
    void loadBalance()
  }, [loadBalance])

  const { reset, phase } = tx
  useEffect(() => {
    if (phase === 'error' || phase === 'done') reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, side])

  const inBase = side === 'buy' ? toBase(amount, 6) : toBase(amount, decimals)
  const est = useMemo(() => (inBase === 0n ? null : side === 'buy' ? estimateBuy(inBase, t) : estimateSell(inBase, t)), [inBase, side, t])
  const impact = priceImpactBps(inBase, BigInt(side === 'buy' ? (t.reserveAlgo ?? '0') : (t.reserveAsset ?? '0')))
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const over = side === 'sell' && held !== null && inBase > held
  const unknown = t.decimals === null
  const noLiquidity = t.reserveAlgo === null || t.reserveAlgo === '0'
  // the reserve watch: the API would refuse the buy, so the button says why before anyone signs
  const paused = side === 'buy' ? buyHeld : null

  const submit = async () => {
    if (!activeAddress) return openWallet()
    if (inBase === 0n || over || unknown || paused !== null || frozen) return
    // expectOut: the estimate on screen, which the browser's guard holds a Pact-only trade to (lib/txGuard.ts)
    const expectOut = (est?.out ?? 0n).toString()
    const r =
      side === 'buy'
        ? await tx.run('marketBuy', { assetId: t.assetId, algoIn: inBase.toString(), slippageBps, expectOut, falcon }, t.assetId)
        : await tx.run('marketSell', { assetId: t.assetId, tokensIn: inBase.toString(), slippageBps, expectOut, falcon }, t.assetId)
    if (r) {
      void loadBalance()
      reloadAlgo()
      onDone()
    }
  }

  const switchSide = (s: 'buy' | 'sell') => {
    if (s !== side) setAmount('')
    setSide(s)
  }
  // the phone's Buy / Sell dock and the keyboard's B / S: never while a trade is being signed; the keyboard
  // selects the amount so typing replaces it
  const amountRef = useRef<HTMLInputElement>(null)
  const dockRef = useRef<(s: 'buy' | 'sell', focus: boolean) => void>(() => undefined)
  dockRef.current = (s, focus) => {
    if (busy) return
    flushSync(() => switchSide(s))
    if (focus) {
      amountRef.current?.focus()
      amountRef.current?.select()
    }
  }
  useEffect(() => onDockSide((s, focus) => dockRef.current(s, focus)), [])
  const fee = tx.quote?.terminalFeeMicro
  const callAuthor = tx.quote?.callAuthor
  const callAuthorFee = tx.quote?.callAuthorMicro
  const feeDiscount = tx.quote?.feeDiscount === true
  // a trade split across the token's Tinyman and Pact pools (routing v2): shown only then
  const route = routeText(tx.quote?.route)
  return (
    <section className="panel buy" aria-label={`Buy and sell ${label}`}>
      {t.amm === 'pact' ? (
        <>
          <p className="buy-lead">Trades on its Pact pool, the one that holds its ALGO. Pact takes its pool&apos;s fee, Qwoop 1%; the network fee is on us for most trades.</p>
          <p className="fine">
            Pact can upgrade its contracts from its admin account. Your browser checks the pool on chain before you sign, but it cannot rule out a change Pact makes. <Link href="/risks">Risks</Link>
          </p>
        </>
      ) : (
        <p className="buy-lead">Trades on its Tinyman v2 pool. Tinyman takes {poolFeeBps === null ? "its pool's fee" : bpsText(poolFeeBps)}, Qwoop 1%; the network fee is on us for most trades.</p>
      )}
      <TradeHead side={side} onSide={switchSide} disabled={busy} settings={settings} onSave={save} />
      <div className="pay">
        <span className="pay-top">
          <label htmlFor={`mk-amt-${t.assetId}`} className="fine">
            {side === 'buy' ? 'Pay' : 'Sell'}
          </label>
          {side === 'sell' && held !== null ? (
            <button type="button" className="linkish" onClick={() => setAmount(fromBase(held, decimals))}>
              You have {fmtCompact(wholeTokens(held, decimals))}
            </button>
          ) : side === 'buy' && activeAddress && spendable !== null ? (
            <button type="button" className="linkish" onClick={() => setAmount(maxBuyText(spendable))} title="Fills your balance minus 0.2 ALGO kept for network fees and the token opt-in">
              You have {fmtAlgo(Number(spendable) / 1e6)} ALGO
            </button>
          ) : (
            <span className="fine" aria-hidden="true">
              Enter amount
            </span>
          )}
        </span>
        <span className="pay-row">
          <input ref={amountRef} id={`mk-amt-${t.assetId}`} inputMode="decimal" placeholder="0" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(',', '.').replace(/[^0-9.]/g, ''))} aria-label={`Amount in ${side === 'buy' ? 'ALGO' : label}`} />
          <b>{side === 'buy' ? 'ALGO' : label}</b>
        </span>
      </div>
      {side === 'buy' ? (
        <PresetRow values={settings.buy} kind="algo" active={null} disabled={busy} onPick={(v) => setAmount(String(v))} />
      ) : (
        <PresetRow values={settings.sell} kind="pct" active={null} disabled={busy || held === null || held === 0n} onPick={(p) => held !== null && setAmount(fromBase(p >= 100 ? held : (held * BigInt(Math.round(p * 100))) / 10_000n, decimals))} />
      )}
      <div className="receive">
        <span className="fine">You receive (about)</span>
        <b className="tnum">{est === null ? '0' : side === 'buy' ? `${fmtCompact(wholeTokens(est.out, decimals))} ${label}` : `${fmtAlgo(Number(est.out) / 1e6)} ALGO`}</b>
      </div>
      <dl className="quote">
        <dt>{feeDiscount ? <>Qwoop fee <span className="fee-disc">Discounted fees</span></> : `Qwoop fee (${Number(TERMINAL_FEE_BPS) / 100}%)`}</dt>
        <dd>{fee != null ? `${fmtAlgo(Number(fee) / 1e6)} ALGO` : est ? `about ${fmtAlgo(Number(est.fee) / 1e6)} ALGO` : '0 ALGO'}</dd>
        {callAuthor !== undefined && callAuthorFee != null && (
          <>
            <dt title="15% of the Qwoop fee goes to the author of the call you liked on this token (call rewards, in /docs)">Of it, to the call you liked</dt>
            <dd>
              {fmtAlgo(Number(callAuthorFee) / 1e6)} ALGO to {shortAddress(callAuthor)}
            </dd>
          </>
        )}
        <dt>Price impact</dt>
        <dd className={impact >= 500 ? 'dn' : ''}>{(impact / 100).toFixed(2)}%</dd>
        {route !== null && (
          <>
            <dt>Route</dt>
            <dd>{route}</dd>
          </>
        )}
        <dt>Max slippage</dt>
        <dd>
          {slippageBps / 100}%{settings.slippagePct === null ? ' (auto)' : ''}
        </dd>
      </dl>
      {side === 'buy' && held === 0n && <p className="fine">Your first buy of {label} also opts your wallet in to it: Algorand keeps 0.1 ALGO of yours as the deposit for holding a token.</p>}
      {frozen && (
        <p className="fine dn" role="alert">
          {label} is frozen in your wallet. You cannot send, buy or sell it until its freeze address unfreezes it.
        </p>
      )}
      {thinPool(t) !== null && (
        <p className="fine dn">
          Under 50 ALGO in the pool{t.reservesReadAt != null ? ' at the last check' : ''}, too little to trade on safely. Qwoop reads the pool again before you sign, and refuses the trade if it is still under 50.
        </p>
      )}
      {impact >= 500 && thinPool(t) === null && <p className="fine dn">This trade moves the price by {(impact / 100).toFixed(1)}%: the pool is small for this amount.</p>}
      <button type="button" className="btn btn-brand wide" disabled={busy || inBase === 0n || over || unknown || noLiquidity || paused !== null || frozen} onClick={() => void submit()}>
        {busy ? PHASE_LABEL[tx.phase] : paused !== null ? paused : !activeAddress ? 'Connect wallet' : frozen ? 'Frozen in your wallet' : over ? `More than you hold` : unknown ? 'Reading the token…' : noLiquidity ? 'No liquidity' : side === 'buy' ? `Buy ${label}` : `Sell ${label}`}
      </button>
      {tx.phase === 'error' && (
        <p className="fine dn" role="alert">
          {tx.error}
        </p>
      )}
      {tx.phase === 'done' && tx.result && (
        <p className="fine up" role="status">
          Done.{' '}
          <a className="linkish" href={explorer(NETWORK, 'transaction', tx.result.txid)} target="_blank" rel="noopener noreferrer">
            See it on chain
          </a>
        </p>
      )}
      <p className="fine panel-risks">
        <Link href="/risks">Risks</Link> · tokens can go to zero.
      </p>
    </section>
  )
}
