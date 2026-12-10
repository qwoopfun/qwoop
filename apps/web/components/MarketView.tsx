'use client'

import { useWallet } from '@/lib/wallet'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useId, useState } from 'react'
import { API, type MarketToken, NETWORK, api } from '@/lib/api'
import { parseAlgo } from '@/lib/coins'
import { fmtAge, fmtCompact, fmtPct, fmtPrice, fmtUsd, fmtUsdCompact } from '@/lib/format'
import { MAINNET_USDC, MARKET_SORTS, MIN_LIQUIDITY_CHOICES, type MarketQuery, SORT_HINT, SORT_LABEL, marketApiQuery, marketHref, parseMarketQuery, tokenLabel, tokenWarnings, usdChangeBps } from '@/lib/market'
import { sized } from '@/lib/image'
import { marketNotOfficial } from '@/lib/reserved'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { Bolt, Missing, useQuickBuy } from './CoinsView'
import { Label, NotOfficial } from './NotOfficial'
import { openWallet, useIsFalcon } from './Wallet'

/** The list refreshes this often while the tab is visible (the API caches each answer 5 s). */
const REFRESH_MS = 10_000
/** Quick buys go out with a 2% floor on the tokens received, as on /coins. */
const QUICK_SLIPPAGE_BPS = 200
const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

/** Where a row leads: a Qwoop launch has its own page, any other token the Terminal's. */
export const tokenHref = (t: Pick<MarketToken, 'assetId' | 'qwoop'>) => (t.qwoop ? `/t/${t.assetId}` : `/m/${t.assetId}`)

/**
 * The token's logo (Tinyman's list, ARC-19, ARC-3 or ARC-69, through the API's copy); a token that
 * has none anywhere gets its first letter on a colour fixed by its asset id.
 */
export function TokenAvatar({ t, size = 34 }: { t: Pick<MarketToken, 'assetId' | 'unitName' | 'name' | 'logo'>; size?: number }) {
  const [broken, setBroken] = useState(false)
  const hue = Number(BigInt(t.assetId) % 360n)
  const letter = tokenLabel(t).replace(/^#/, '').charAt(0).toUpperCase() || '?'
  if (t.logo && !broken) {
    // eslint-disable-next-line @next/next/no-img-element -- a WebP the API already sized; no optimizer needed
    return <img className="mk-ava mk-logo" src={sized(`${API}${t.logo}`, size)} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setBroken(true)} style={{ width: size, height: size }} />
  }
  return (
    <span className="mk-ava" style={{ width: size, height: size, background: `hsl(${hue} 70% 42%)`, fontSize: Math.round(size * 0.42) }} aria-hidden>
      {letter}
    </span>
  )
}

/** The on-chain facts next to a token's name: short words, the explanation in the tooltip. */
/** `fake`: the row is marked "not the official X", so it gets no green all-clear next to the warning. */
export function Flags({ t, compact = false, fake = false }: { t: MarketToken; compact?: boolean; fake?: boolean }) {
  const w = tokenWarnings(t.flags)
  const verified = t.verified ? (
    <span className="mk-flag ok" title="In Tinyman's verified asset list: this is the real token of that name">
      ✓ Verified
    </span>
  ) : null
  // the reserve watch comes before everything else: it is about the pool the money goes into
  const alert = t.poolAlert ? (
    <span className="mk-flag warn" title={`The value behind each pool share fell ${(t.poolAlert.dropBps / 100).toFixed(1)}% without a matching withdrawal. Buys through Qwoop are paused for this pool.`}>
      Pool alert
    </span>
  ) : null
  if (alert && compact) return alert
  if (t.qwoop)
    return (
      <>
        {alert}
        <span className="badge" title="Launched on Qwoop: fixed supply, no clawback, no freeze, liquidity locked forever">
          Qwoop
        </span>
      </>
    )
  if (w.length === 0 && fake) return alert
  if (w.length === 0)
    return (
      <>
        {alert}
        {verified}
        <span className="mk-flag ok" title="No clawback, no freeze and no manager: nobody can take, freeze or reconfigure this token">
          No admin keys
        </span>
      </>
    )
  const tone = (code: string) => (code === 'manager' || code === 'unknown' ? 'caution' : 'warn')
  // in a table row: the most serious fact and how many more, all of them in the tooltip
  if (compact) {
    const [first] = w
    return (
      <>
        {verified}
        {first && (
          <span className={`mk-flag ${tone(first.code)}`} title={w.map((x) => x.long).join('\n')}>
            {first.short}
            {w.length > 1 && <span className="mk-more"> +{w.length - 1}</span>}
          </span>
        )}
      </>
    )
  }
  return (
    <>
      {alert}
      {verified}
      {w.map((x) => (
        <span key={x.code} className={`mk-flag ${tone(x.code)}`} title={x.long}>
          {x.short}
        </span>
      ))}
    </>
  )
}

export function MarketView() {
  const sp = useSearchParams()
  const router = useRouter()
  const query = parseMarketQuery((k) => sp.get(k))
  const [list, setList] = useState<MarketToken[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [algoUsd, setAlgoUsd] = useState<number | null>(null)
  const [alarm, setAlarm] = useState(false)
  // USDC's 24 h change in ALGO turns the ALGO changes into dollar changes (mainnet only)
  const [usdcBps, setUsdcBps] = useState<{ bps: number | null; at: number } | null>(null)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const [search, setSearch] = useState(query.q)
  const searchId = useId()
  const amountId = useId()
  const apiQ = marketApiQuery(query)

  useEffect(() => {
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const r = await api.marketTokens(apiQ)
        if (!alive) return
        setList(r.tokens)
        setAlgoUsd(r.algoUsd ?? null)
        setAlarm(r.alarm === true)
        if (NETWORK === 'mainnet') {
          const inList = r.tokens.find((x) => x.assetId === MAINNET_USDC)
          if (inList) setUsdcBps({ bps: inList.change24hBps, at: Date.now() })
          else
            setUsdcBps((u) => {
              // not in this list: read it on its own, at most once a minute
              if (u === null || Date.now() - u.at > 60_000)
                void api
                  .marketToken(MAINNET_USDC)
                  .then((x) => alive && setUsdcBps({ bps: x.token.change24hBps, at: Date.now() }))
                  .catch(() => {})
              return u ?? { bps: null, at: Date.now() }
            })
        }
        setNow(Math.floor(Date.now() / 1000))
        setFailed(false)
      } catch {
        if (alive) setFailed(true)
      }
    }
    setList(null)
    void load()
    const t = setInterval(() => void load(), REFRESH_MS)
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(t)
      document.removeEventListener('visibilitychange', load)
    }
  }, [apiQ])

  // the search goes into the URL a moment after the typing stops
  useEffect(() => {
    if (search.trim() === query.q) return
    const t = setTimeout(() => router.replace(marketHref({ ...query, q: search.trim() }), { scroll: false }), 350)
    return () => clearTimeout(t)
  }, [search, query, router])

  const go = (q: Partial<MarketQuery>) => router.push(marketHref({ ...query, ...q }), { scroll: false })

  // ---- quick buy, as on /coins: one transaction at a time, the result as a toast
  const [amount, setAmount] = useQuickBuy()
  const micro = parseAlgo(amount)
  const { activeAddress } = useWallet()
  const falcon = useIsFalcon()
  const tx = useTx()
  const [target, setTarget] = useState<{ asset: string; href: string; ticker: string; amount: string } | null>(null)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const { phase, reset } = tx
  useEffect(() => {
    if (phase !== 'done') return
    const t = setTimeout(reset, 8_000)
    return () => clearTimeout(t)
  }, [phase, reset])

  const onBuy = (t: MarketToken) => {
    if (!activeAddress) return openWallet()
    if (busy || micro === null) return
    setTarget({ asset: t.assetId, href: tokenHref(t), ticker: tokenLabel(t), amount })
    void tx.run('marketBuy', { assetId: t.assetId, algoIn: micro.toString(), slippageBps: QUICK_SLIPPAGE_BPS, falcon }, t.assetId)
  }

  const fee = tx.quote?.terminalFeeMicro
  const feeNote = tx.quote?.feeDiscount === true ? 'discounted fees' : '1%'
  const toast =
    target && phase !== 'idle' ? (
      <div className={`qb-toast ${phase === 'error' ? 'is-err' : phase === 'done' ? 'is-ok' : ''}`} role="status" aria-live="polite">
        <p>
          {phase === 'error' ? (
            <>
              <b>Quick buy of {target.ticker} failed.</b> {tx.error}
            </>
          ) : phase === 'done' ? (
            <>
              <b>
                Bought {target.ticker} with {target.amount} ALGO.
              </b>{' '}
              <Link href={target.href} className="linkish">
                Open {target.ticker}
              </Link>
            </>
          ) : (
            <>
              <b>
                Quick buy: {target.amount} ALGO of {target.ticker}.
              </b>{' '}
              {PHASE_LABEL[phase]}
              {phase === 'signing' && fee != null && ` Qwoop fee ${fmtPrice(Number(fee) / 1e6)} ALGO (${feeNote}), Tinyman's 0.3% inside the price.`}
            </>
          )}
        </p>
        {!busy && (
          <button type="button" className="qb-x" onClick={reset} aria-label="Dismiss">
            ×
          </button>
        )}
      </div>
    ) : null

  const openRow = (e: React.MouseEvent<HTMLTableRowElement>, t: MarketToken) => {
    if ((e.target as HTMLElement).closest('a, button, input')) return
    if (window.getSelection()?.toString()) return
    router.push(tokenHref(t))
  }

  const rows = list ?? []
  // money columns in dollars when the USDC pool gives a price and the reader has not picked ALGO
  const inUsd = query.cur === 'usd' && algoUsd !== null
  const curName = inUsd ? 'USD' : 'ALGO'
  const price = (v: number) => (inUsd ? fmtUsd(v * algoUsd) : fmtPrice(v))
  const big = (v: number) => (inUsd ? fmtUsdCompact(v * algoUsd) : fmtCompact(v))
  return (
    <main className="wrap wide coins market">
      <header className="page-head">
        <div>
          <h1>Market</h1>
          <p className="lead">Every token with a Tinyman v2 or Pact pool on Algorand, whoever launched it. Live from the chain.</p>
        </div>
        <Link className="btn" href="/coins">
          Only Qwoop launches <span aria-hidden>→</span>
        </Link>
      </header>

      <div className="coins-bar">
        <nav className="utabs" aria-label="Market lists">
          {MARKET_SORTS.map((k) => (
            <Link key={k} href={marketHref({ ...query, sort: k })} className={k === query.sort ? 'on' : ''} aria-current={k === query.sort ? 'page' : undefined} title={SORT_HINT[k]} scroll={false}>
              {SORT_LABEL[k]}
            </Link>
          ))}
        </nav>
        <div className="coins-ctl">
          <label className="mk-search" htmlFor={searchId}>
            <span className="sr-only">Search by name, ticker or asset ID</span>
            <input id={searchId} type="search" placeholder="Name, ticker or asset ID" autoComplete="off" value={search} maxLength={64} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <div className="seg2" role="group" aria-label="Which tokens">
            {(['all', 'memes'] as const).map((k) => (
              <button key={k} type="button" aria-pressed={k === query.kind} className={k === query.kind ? 'on' : ''} onClick={() => go({ kind: k })} title={k === 'memes' ? 'Without stablecoins, wrapped coins and liquid-staked ALGO' : 'Every token with a pool'}>
                {k === 'all' ? 'All' : 'Memes'}
              </button>
            ))}
          </div>
          {algoUsd !== null && (
            <div className="seg2" role="group" aria-label="Currency">
              {(['usd', 'algo'] as const).map((c) => (
                <button key={c} type="button" aria-pressed={c === query.cur} className={c === query.cur ? 'on' : ''} onClick={() => go({ cur: c })}>
                  {c === 'usd' ? 'USD' : 'ALGO'}
                </button>
              ))}
            </div>
          )}
          <label className="coins-sort show">
            <span className="sr-only">Smallest pool shown</span>
            <select value={query.min} onChange={(e) => go({ min: Number(e.target.value) })}>
              {MIN_LIQUIDITY_CHOICES.map((m) => (
                <option key={m} value={m}>
                  {m === 0 ? 'Any pool size' : `Pool ≥ ${int.format(m)} ALGO`}
                </option>
              ))}
            </select>
          </label>
          <label className={`qb-field ${micro === null ? 'bad' : ''}`} htmlFor={amountId} title="The ALGO each Buy button spends (2% max slippage, 1% Qwoop fee)">
            <span className="qb-label">
              <Bolt /> Quick buy
            </span>
            <input id={amountId} inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} aria-invalid={micro === null} />
            <span className="qb-unit">ALGO</span>
          </label>
        </div>
      </div>

      {alarm && (
        <div className="panel mk-alert" role="alert">
          <b>Tinyman alarm.</b> Our reserve watch saw several Tinyman pools lose value in the last hour. Qwoop does not build buys into any pool until it passes; selling still works. <Link href="/risks">Risks</Link>
        </div>
      )}
      {list === null ? (
        failed ? (
          <p className="empty" role="alert">
            Can&apos;t reach the Qwoop API right now. The chain is fine; this page will retry by itself.
          </p>
        ) : (
          <p className="empty">Loading the market…</p>
        )
      ) : rows.length === 0 ? (
        <p className="empty">{query.q ? `No token matches “${query.q}” with a pool this size.` : 'No token with a pool this size traded yet. Lower the pool size filter.'}</p>
      ) : (
        <div className="ctable-wrap" tabIndex={0} role="region" aria-label={`${SORT_LABEL[query.sort]} tokens`}>
          <table className="ctable">
            <caption className="sr-only">
              {SORT_LABEL[query.sort]} tokens on Tinyman v2. Price per token, market cap, liquidity and volume in {curName}; numbers over the last 24 hours.
            </caption>
            <thead>
              <tr>
                <th scope="col" className="c-coin">
                  Token
                </th>
                <th scope="col" className="r">
                  Price <span className="unit">({curName})</span>
                </th>
                <th scope="col" className="r">
                  24h
                </th>
                <th scope="col" className="r" title="Price x the supply in circulation: the token's total minus what its reserve address holds">
                  Market cap <span className="unit">({curName})</span>
                </th>
                <th scope="col" className="r">
                  Liquidity <span className="unit">({curName})</span>
                </th>
                <th scope="col" className="r">
                  Volume 24h <span className="unit">({curName})</span>
                </th>
                <th scope="col" className="r">
                  Traders 24h
                </th>
                <th scope="col" className="r">
                  Txns 24h
                </th>
                <th scope="col" className="r">
                  Pair age
                </th>
                <th scope="col" className="c-buy">
                  <span className="sr-only">Quick buy</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const label = tokenLabel(t)
                const href = tokenHref(t)
                // a copy of a well-known ticker: marked, and its quick buy opens its page instead of buying
                const fake = marketNotOfficial(t)
                const blocked = alarm ? 'Buys paused: our reserve watch saw several Tinyman pools lose value in the last hour' : t.poolAlert ? 'Buys paused: this pool lost value without a matching withdrawal' : micro === null ? 'Set a quick buy amount first' : t.decimals === null ? 'The asset parameters are being read: try again in a minute' : null
                return (
                  <tr key={t.pool} onClick={(e) => openRow(e, t)}>
                    <th scope="row" className="c-coin">
                      <span className="coin">
                        <TokenAvatar t={t} />
                        <span className="coin-id">
                          <Link href={href} className="coin-name">
                            <Label s={t.name?.trim() || label} />
                          </Link>
                          <span className="coin-meta">
                            <span className="ticker">
                              <Label s={label} />
                            </span>
                            {!t.verified && <NotOfficial ticker={label} name={t.name ?? ''} asset={t.assetId} />}
                            <span className="fine num" title="Asset ID">
                              {t.assetId}
                            </span>
                            <Flags t={t} compact fake={fake !== null} />
                          </span>
                        </span>
                      </span>
                    </th>
                    <td className="r num c-mc">{t.price !== null ? price(Number(t.price)) : <Missing label="n/a" why="No trade with the pool's reserves yet" />}</td>
                    <td className="r num c-chg">
                      {(() => {
                        if (t.change24hBps === null) return <Missing label="No trades" why="No trade in the last 24 hours to compare with" />
                        const bps = inUsd ? usdChangeBps(t.change24hBps, usdcBps?.bps ?? null) : t.change24hBps
                        if (bps === null) return <Missing label="n/a" why="The dollar change needs the USDC pool's change too" />
                        return <span className={bps >= 0 ? 'up' : 'dn'}>{fmtPct(bps / 100)}</span>
                      })()}
                    </td>
                    <td className="r num c-cap">{t.marketCapAlgo != null ? big(Number(t.marketCapAlgo)) : <Missing label="n/a" why={t.price === null ? 'No price yet' : "The reserve address's balance is being read: back in a few minutes"} />}</td>
                    <td className="r num c-liq">{t.liquidityAlgo !== null ? big(Number(t.liquidityAlgo) / 1e6) : <Missing label="n/a" why="The pool's reserves are not known yet" />}</td>
                    <td className="r num c-vol">{big(Number(t.volume24hAlgo))}</td>
                    <td className="r num c-trd">{int.format(t.traders24h)}</td>
                    <td className="r num c-txn">{int.format(t.trades24h)}</td>
                    <td className="r num mut c-age" title="Since the first trade the Terminal saw on this pool">
                      {fmtAge(now - t.firstTradeAt)}
                    </td>
                    <td className="c-buy">
                      <button
                        type="button"
                        className="qbuy"
                        aria-label={fake !== null ? `Open ${label}: not the official ${fake}` : `Quick buy ${amount} ALGO of ${label}`}
                        aria-disabled={fake === null && (blocked !== null || busy) ? true : undefined}
                        title={fake !== null ? `Not the official ${fake}: open its page and check the asset ID before you buy` : (blocked ?? (busy ? 'Another quick buy is on its way' : `Quick buy ${amount} ALGO of ${label} (2% max slippage, 1% Qwoop fee)`))}
                        onClick={() => {
                          if (fake !== null) router.push(`/m/${t.assetId}`)
                          else if (blocked === null && !busy) onBuy(t)
                        }}
                      >
                        <Bolt />
                        <span className="num">{micro !== null ? amount : '?'}</span>
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="fine mk-foot">
        Facts from the chain, not advice: anyone can create a token and a pool. Flags show who can still take, freeze or change a token. Trades here pay Tinyman&apos;s 0.3% and a 1% Qwoop fee; the network fee is on us for most trades. <Link href="/risks">Risks</Link>
      </p>
      {toast}
    </main>
  )
}
