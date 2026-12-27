'use client'

import { Icon } from './Icon'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useId, useState } from 'react'
import { DemoNote, FlagBadge, TokenImage } from '@/components/bits'
import { TokenCard } from '@/components/LaunchesView'
import { Label, NotOfficial, OfficialQwoop } from '@/components/NotOfficial'
import { checksOf } from '@/lib/checks'
import { COLUMNS, type CoinRow, type CoinsQuery, type Column, FIRST_DIR, INTERVALS, type SortDir, TABS, type Tab, columnHref, coinsHref, parseAlgo, quickBuyBlocked, sortByColumn, splitQuiet, tabRows } from '@/lib/coins'
import { fmtAge, fmtCompact, fmtPct, signClass } from '@/lib/format'
import { Bolt, useQuickBuy } from './QuickAmount'
import { UsdCompact, UsdUnit } from './Usd'

// the quick buy's amount and icon live in their own small module (the home imports them without this table)
export { Bolt, useQuickBuy }

/** What the live page lends the table to buy with (the demo has none: nothing is on chain). */
export interface QuickBuyApi {
  /** A transaction is on its way: every Buy button waits for it (one at a time). */
  readonly busy: boolean
  readonly onBuy: (row: CoinRow, amountMicro: bigint, amountText: string) => void
}

interface Props {
  readonly rows: readonly CoinRow[]
  readonly query: CoinsQuery
  /** Unix seconds "now" for the ages (the demo's fixed clock, or the real one). */
  readonly now: number
  readonly demo: boolean
  /** Shown while the first data loads or when the API cannot be reached. */
  readonly notice?: React.ReactNode
  readonly buy: QuickBuyApi | null
  /** The quick buy's progress and result, from the live page. */
  readonly toast?: React.ReactNode
  /** The search box (the live page only). */
  readonly search?: React.ReactNode
}

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

/** A value that is not there: a short word, and why in the tooltip (never a bare dash). */
export function Missing({ label, why }: { label: string; why: string }) {
  return (
    <span className="miss" title={why}>
      {label}
      <span className="sr-only">: {why}</span>
    </span>
  )
}

/** Price over the interval: a line with a soft area under it, green up, red down. */
function CoinSpark({ points, iv }: { points: readonly number[]; iv: string }) {
  if (points.length < 2) return <Missing label="No trades" why={`No trade in the last ${iv}`} />
  const W = 112
  const H = 32
  const lo = Math.min(...points)
  const hi = Math.max(...points)
  const flat = hi - lo < hi * 1e-9
  const y = (p: number) => (flat ? H / 2 : 2 + (1 - (p - lo) / (hi - lo)) * (H - 4))
  const x = (i: number) => (i / (points.length - 1)) * W
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p).toFixed(1)}`).join(' ')
  const first = points[0]!
  const last = points[points.length - 1]!
  const pct = first > 0 ? (last / first - 1) * 100 : 0
  // flat is neither up nor down: neutral, so green keeps meaning a rise
  const tone = signClass(pct)
  return (
    <svg className={`cspark ${tone}`} viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`Price ${tone === '' ? 'flat' : `${tone === 'up' ? 'up' : 'down'} ${fmtPct(pct)}`} over the last ${iv}`}>
      <path className="area" d={`${line} L${W} ${H} L0 ${H} Z`} />
      <path className="line" d={line} />
    </svg>
  )
}

export function CopyIcon({ done }: { done: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {done ? <path d="m5 12 5 5 9-10" /> : <path d="M9 9h10v10H9zM5 15V5h10" />}
    </svg>
  )
}

/** A column header that sorts the table on click (a link, so the sort lives in the URL). */
function SortTh({ col, query, right, children }: { col: Column; query: CoinsQuery; right?: boolean; children: React.ReactNode }) {
  const on = query.by === col
  const dir = on ? (query.dir ?? FIRST_DIR[col]) : null
  return (
    <th scope="col" className={right ? 'r' : undefined} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : undefined}>
      <Link href={columnHref(query, col)} className={`th-sort ${on ? 'on' : ''}`} scroll={false} title={on ? 'Click to flip the order' : `Sort by ${COLUMNS[col].toLowerCase()}`}>
        {children}
        <svg viewBox="0 0 10 10" width="9" aria-hidden className={`th-arrow ${dir ?? ''}`}>
          <path d={dir === 'asc' ? 'M2 6.5 5 3.5 8 6.5' : 'M2 3.5 5 6.5 8 3.5'} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Link>
    </th>
  )
}

/** The sort as a menu, for the grid and for phones, where the table has no header to click. */
const SORT_CHOICES: readonly { by: Column; dir: SortDir; label: string }[] = [
  { by: 'mc', dir: 'desc', label: 'Market cap' },
  { by: 'chg', dir: 'desc', label: 'Change: best first' },
  { by: 'chg', dir: 'asc', label: 'Change: worst first' },
  { by: 'vol', dir: 'desc', label: 'Volume' },
  { by: 'trd', dir: 'desc', label: 'Traders' },
  { by: 'txn', dir: 'desc', label: 'Txns' },
  { by: 'ath', dir: 'desc', label: 'ATH' },
  { by: 'age', dir: 'asc', label: 'Newest' },
  { by: 'age', dir: 'desc', label: 'Oldest' },
]

/** The coins page: tabs, interval, quick buy and layout above a table (or the grid). Data comes in as props. */
export function CoinsView({ rows, query, now, demo, notice, buy, toast, search }: Props) {
  const router = useRouter()
  const [amount, setAmount] = useQuickBuy()
  const [copied, setCopied] = useState<string | null>(null)
  const amountId = useId()
  const { tab, iv, view } = query
  const listed = sortByColumn(tabRows(rows, tab, iv), query.by, query.dir, iv)
  // Trending with no other sort or search: the coins nobody traded in the interval fold under one line, so the
  // list opens on what moves; every one of them is one press away (or in Top, New and the search)
  const [quietOpen, setQuietOpen] = useState(false)
  const { active, quiet } = splitQuiet(listed, iv)
  const folds = tab === 'trending' && !query.by && !query.q && active.length > 0 && quiet.length > 3
  const shown = folds && !quietOpen ? active : listed
  const sortValue = query.by ? `${query.by}:${query.dir ?? FIRST_DIR[query.by]}` : ''
  const micro = parseAlgo(amount)

  const copy = (asset: string) => {
    void navigator.clipboard?.writeText(asset).then(() => {
      setCopied(asset)
      setTimeout(() => setCopied((c) => (c === asset ? null : c)), 1_500)
    })
  }

  // the whole row opens the token; the name stays a real link for keyboards and new tabs
  const openRow = (e: React.MouseEvent<HTMLTableRowElement>, asset: string) => {
    if ((e.target as HTMLElement).closest('a, button, input')) return
    if (window.getSelection()?.toString()) return
    router.push(`/t/${asset}`)
  }

  const empty: Record<Tab, string> = {
    trending: 'No tokens yet. Be the first to launch one.',
    top: 'No tokens yet. Be the first to launch one.',
    new: 'No tokens yet. Be the first to launch one.',
    window: 'No launch is in its Window right now. A new one opens every time someone launches a token.',
    graduating: 'No token is on its curve right now.',
    graduated: 'No token has graduated to Tinyman yet.',
    lasttrade: 'Nobody has traded yet.',
  }

  return (
    <main className="wrap wide coins">
      <header className="page-head">
        <h1>Coins</h1>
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

      <div className="coins-bar">
        <nav className="utabs" aria-label="Coin lists">
          {(Object.keys(TABS) as Tab[]).map((k) => (
            <Link key={k} href={coinsHref({ ...query, tab: k, by: null })} className={k === tab ? 'on' : ''} aria-current={k === tab ? 'page' : undefined} scroll={false}>
              {TABS[k]}
            </Link>
          ))}
        </nav>
        <div className="coins-ctl">
          {search}
          <div className="seg2" role="group" aria-label="Interval">
            {INTERVALS.map((k) => (
              <Link key={k} href={coinsHref({ ...query, iv: k })} className={k === iv ? 'on' : ''} aria-current={k === iv ? 'true' : undefined} aria-label={`Numbers over the last ${k}`} scroll={false}>
                {k}
              </Link>
            ))}
          </div>
          <label className={`qb-field ${micro === null ? 'bad' : ''}`} htmlFor={amountId} title="The ALGO each Buy button spends (2% max slippage)">
            <span className="qb-label">
              <Bolt /> Quick buy
            </span>
            <input id={amountId} inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(',', '.'))} aria-invalid={micro === null} aria-describedby={micro === null ? `${amountId}-err` : undefined} />
            <span className="qb-unit">ALGO</span>
          </label>
          <label className={`coins-sort ${view === 'grid' ? 'show' : ''}`}>
            <span className="sr-only">Sort</span>
            <select
              value={sortValue}
              onChange={(e) => {
                const [by, dir] = e.target.value.split(':') as [Column | '', SortDir | undefined]
                router.push(coinsHref({ ...query, by: by || null, dir: dir ?? 'desc' }), { scroll: false })
              }}
            >
              <option value="">{`Sort: ${TABS[tab]}`}</option>
              {SORT_CHOICES.map((c) => (
                <option key={`${c.by}:${c.dir}`} value={`${c.by}:${c.dir}`}>
                  {`Sort: ${c.label}`}
                </option>
              ))}
            </select>
          </label>
          <div className="toggle" role="group" aria-label="Layout">
            <Link href={coinsHref({ ...query, view: 'table' })} className={view === 'table' ? 'on' : ''} aria-label="Table" aria-current={view === 'table' ? 'true' : undefined} scroll={false}>
              <svg viewBox="0 0 16 16" width="14" aria-hidden>
                <path d="M5 4h9M5 8h9M5 12h9M2 4h.01M2 8h.01M2 12h.01" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </Link>
            <Link href={coinsHref({ ...query, view: 'grid' })} className={view === 'grid' ? 'on' : ''} aria-label="Grid" aria-current={view === 'grid' ? 'true' : undefined} scroll={false}>
              <svg viewBox="0 0 16 16" width="14" aria-hidden>
                <path d="M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
              </svg>
            </Link>
          </div>
        </div>
      </div>
      {micro === null && (
        <p className="fine dn qb-err" id={`${amountId}-err`} role="alert">
          Quick buy needs an amount above 0 and up to 100,000 ALGO, with at most 6 decimals.
        </p>
      )}

      {shown.length === 0 && !notice && <p className="empty none" data-glyph="coins">{query.q ? `No coin matches “${query.q}”. Search by name, ticker or asset ID.` : empty[tab]}</p>}

      {view === 'grid' ? (
        <div className="lgrid">
          {shown.map((r) => {
            const s = r.stats?.[iv] ?? null
            if (r.status === 'window') {
              return (
                <TokenCard
                  key={r.t.asset}
                  t={r.t}
                  now={now}
                  change={null}
                  stats={
                    <>
                      <span title="ALGO deposited in the Window so far">{fmtCompact(r.t.windowAlgo)} ALGO in</span>
                      <span title="Wallets that deposited in the Window">{int.format(r.t.windowDepositors)} wallets</span>
                    </>
                  }
                />
              )
            }
            return (
              <TokenCard
                key={r.t.asset}
                t={r.t}
                now={now}
                change={
                  s ? (
                    <span className={`chg ${signClass(s.changePct)}`} title={`Change over the last ${iv}`}>
                      {fmtPct(s.changePct)} <span className="chg-iv">{iv}</span>
                    </span>
                  ) : (
                    <Missing label="n/a" why="This API does not send interval numbers yet" />
                  )
                }
                stats={
                  s ? (
                    <>
                      <span title={`Volume over the last ${iv}`}>Vol {fmtCompact(s.volume)} ALGO</span>
                      <span title={`Trades over the last ${iv}`}>{int.format(s.txns)} txns</span>
                    </>
                  ) : undefined
                }
              />
            )
          })}
        </div>
      ) : (
        shown.length > 0 && (
          <div className="ctable-wrap" tabIndex={0} role="region" aria-label={`${TABS[tab]} coins`}>
            <table className="ctable">
              <caption className="sr-only">
                {TABS[tab]} coins{query.by ? `, sorted by ${COLUMNS[query.by].toLowerCase()}` : ''}, numbers over the last {iv}. Market cap and ATH in dollars when the ALGO price is known (else ALGO); volume in ALGO. Column headers sort the table.
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="c-coin">
                    Coin
                  </th>
                  <th scope="col">Last {iv}</th>
                  <SortTh col="mc" query={query} right>
                    Market cap <span className="unit">(<UsdUnit />)</span>
                  </SortTh>
                  <SortTh col="chg" query={query} right>
                    Change {iv}
                  </SortTh>
                  <SortTh col="ath" query={query}>
                    ATH <span className="unit">(<UsdUnit />)</span>
                  </SortTh>
                  <SortTh col="age" query={query} right>
                    Age
                  </SortTh>
                  <SortTh col="vol" query={query} right>
                    Volume {iv} <span className="unit">(ALGO)</span>
                  </SortTh>
                  <SortTh col="trd" query={query} right>
                    Traders {iv}
                  </SortTh>
                  <SortTh col="txn" query={query} right>
                    Txns {iv}
                  </SortTh>
                  <th scope="col" className="c-buy">
                    <span className="sr-only">Quick buy</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const t = r.t
                  const s = r.stats?.[iv] ?? null
                  const inWindow = r.status === 'window'
                  const blocked = demo ? 'Buying opens when the app runs on chain' : quickBuyBlocked(r, micro)
                  const label = inWindow ? `Deposit ${amount} ALGO in the ${t.ticker} Window` : `Quick buy ${amount} ALGO of ${t.ticker}`
                  const athShare = r.ath && r.ath > 0 ? Math.min(100, Math.round((t.marketCap / r.ath) * 100)) : 0
                  const noStats = <Missing label="n/a" why="This API does not send interval numbers yet" />
                  const windowWhy = 'No trading in the Window: every depositor pays one price when it closes'
                  return (
                    <tr key={t.asset} onClick={(e) => openRow(e, t.asset)}>
                      <th scope="row" className="c-coin">
                        <span className="coin">
                          <TokenImage t={t} size={34} />
                          <span className="coin-id">
                            <Link href={`/t/${t.asset}`} className="coin-name">
                              <Label s={t.name} />
                            </Link>
                            <span className="coin-meta">
                              <span className="ticker">
                                <Label s={t.ticker} />
                              </span>
                              <NotOfficial ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
                              <OfficialQwoop ticker={t.ticker} name={t.name} asset={t.asset} creator={t.creator} factoryAppId={t.factoryAppId} />
                              <button type="button" className="coin-copy" onClick={() => copy(t.asset)} aria-label={`Copy asset ID of ${t.ticker}`} title={`Copy asset ID ${t.asset}`}>
                                <CopyIcon done={copied === t.asset} />
                              </button>
                              {inWindow ? (
                                <span className="score score-wait" title="The safety checks appear when the Window closes">
                                  …
                                </span>
                              ) : (
                                // only a check over its limit, as on the home's list
                                checksOf(t.safety, t.holders).flagged > 0 && <FlagBadge safety={t.safety} holders={t.holders} />
                              )}
                              {inWindow && <span className="badge badge-window">Window · {t.windowSecondsLeft}s</span>}
                              {r.status === 'graduated' && <span className="badge" title="Trades on Tinyman v2, liquidity locked forever"><Icon name="graduated" size={12} />Graduated</span>}
                              {r.status === 'completed' && <span className="badge" title="The curve is full: it moves to Tinyman in a few blocks">Graduating</span>}
                            </span>
                          </span>
                        </span>
                      </th>
                      <td className="c-spark">{inWindow ? <span className="fine">{t.trades === 0 ? 'first candle' : 'Window settles'} in {t.windowSecondsLeft}s</span> : <CoinSpark points={r.spark} iv={iv} />}</td>
                      <td className="r num c-mc" data-l="MC">
                        <b>
                          <UsdCompact algo={t.marketCap} unit={false} />
                        </b>
                      </td>
                      <td className="r num c-chg">{inWindow ? <Missing label="Window" why={windowWhy} /> : s ? <span className={signClass(s.changePct)}>{fmtPct(s.changePct)}</span> : noStats}</td>
                      <td className="c-ath">
                        {r.ath !== null ? (
                          <span className="ath" title={`Now at ${athShare}% of its all-time high market cap`}>
                            <span className="ath-bar" aria-hidden>
                              <b style={{ width: `${athShare}%` }} />
                            </span>
                            <span className="num"><UsdCompact algo={r.ath} unit={false} /></span>
                            <span className="sr-only">, now at {athShare}%</span>
                          </span>
                        ) : (
                          <Missing label={inWindow ? 'Window' : 'No trades'} why="The all-time high starts with the first trade" />
                        )}
                      </td>
                      <td className="r num mut c-age">{fmtAge(now - t.launchTime)}</td>
                      <td className="r num c-vol">
                        {inWindow ? <span title="ALGO deposited in the Window so far">{fmtCompact(t.windowAlgo)}</span> : s ? fmtCompact(s.volume) : noStats}
                      </td>
                      <td className="r num c-trd">{inWindow ? <span title="Wallets that deposited in the Window">{int.format(t.windowDepositors)}</span> : s ? int.format(s.traders) : noStats}</td>
                      <td className="r num c-txn">{inWindow ? <Missing label="Window" why={windowWhy} /> : s ? int.format(s.txns) : noStats}</td>
                      <td className="c-buy">
                        <button
                          type="button"
                          className="qbuy"
                          aria-label={label}
                          aria-disabled={blocked !== null || buy?.busy ? true : undefined}
                          title={blocked ?? (buy?.busy ? 'Another quick buy is on its way' : `${label} (2% max slippage)`)}
                          onClick={() => {
                            if (blocked !== null || !buy || buy.busy || micro === null) return
                            buy.onBuy(r, micro, amount)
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
        )
      )}
      {folds && (
        <button type="button" className="btn coins-quiet" aria-expanded={quietOpen} onClick={() => setQuietOpen((v) => !v)}>
          {quietOpen ? 'Hide the quiet coins' : `Show ${quiet.length} more with no trade in the last ${iv}`}
        </button>
      )}
      <p className="sr-only" aria-live="polite">
        {copied ? 'Asset ID copied' : ''}
      </p>
      {toast}
    </main>
  )
}
