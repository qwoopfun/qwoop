'use client'

import Link from 'next/link'
import { PageHero } from './PageHero'
import { useCallback, useEffect, useState } from 'react'
import { API, NETWORK } from '@/lib/api'
import { fmtAge, fmtAlgo, fmtCompact, fmtUsdCompact } from '@/lib/format'
import { accountLink, appLink } from '@/lib/stats'
import { useAlgoUsd } from '@/lib/usd'

interface Burn {
  txid: string
  round: string
  at: string
  spent: string
  burned: string
  treasuryCut: string
  /** The second buyback's: of spent, the ALGO added to the pool as locked liquidity (null: the first buyback). */
  lpSpend?: string | null
}
/** The second buyback's liquidity in the $QWOOP pool, kept for good. */
interface Liquidity {
  buybackAppId: string
  pool: string | null
  /** The share of the pool's reserves its LP tokens stand for now (null: the node could not be read). */
  algo: string | null
  tokens: string | null
  added: { algo: string; lp: string }
  harvested: { count: number; algo: string; burned: string; last: string | null }
}
interface BurnsResponse {
  asset: string | null
  burnVault: string | null
  inVault: string | null
  buybackAppId: string
  totals: { burns: number; spent: string; burned: string; treasuryCut: string; lpSpend?: string }
  liquidity?: Liquidity | null
  hourly: { hour: string; burned: string }[]
  burns: Burn[]
  next: string | null
}

/** $QWOOP: 1B tokens, 6 decimals. */
const SUPPLY_BASE = 1_000_000_000_000_000
const tok = (base: string | number) => Number(base) / 1e6
const algo = (micro: string | number) => Number(micro) / 1e6

function txLink(id: string): string | null {
  if (NETWORK === 'mainnet') return `https://allo.info/tx/${id}`
  if (NETWORK === 'testnet') return `https://lora.algokit.io/testnet/transaction/${id}`
  return null
}

/** The burned total over time (per hour, added up), as a line over a flat, faint area. */
function BurnChart({ hourly }: { hourly: BurnsResponse['hourly'] }) {
  if (hourly.length < 2) return null
  const W = 800
  const H = 260
  let sum = 0
  const pts = hourly.map((h) => (sum += tok(h.burned)))
  const max = pts[pts.length - 1] || 1
  const xy = pts.map((v, i) => [(i / (pts.length - 1)) * W, H - (v / max) * (H - 12) - 4] as const)
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')
  return (
    <svg className="bn-chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Total burned over time, now ${fmtCompact(max)} QWOOP`}>
      <path className="bn-area" d={`${line}L${W},${H}L0,${H}Z`} />
      <path className="bn-line" d={line} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

/** The second buyback's liquidity: what it holds in the pool now, what it added, what the fees paid out. */
function LockedLiquidity({ lq, usd, price }: { lq: Liquidity; usd: number | null; price: number | null }) {
  const inPoolAlgo = lq.algo !== null ? algo(lq.algo) : null
  const inPoolTokens = lq.tokens !== null ? tok(lq.tokens) : null
  // both sides at today's price: the ALGO side plus the $QWOOP side
  const worth = inPoolAlgo !== null && inPoolTokens !== null && price !== null ? inPoolAlgo + inPoolTokens * price : null
  const appUrl = appLink(lq.buybackAppId)
  const poolUrl = lq.pool ? accountLink(lq.pool) : null
  return (
    <section className="bn-lq" aria-labelledby="bn-lq-title">
      <div className="pv-sec-head">
        <h2 id="bn-lq-title">Permanently locked liquidity</h2>
        <span className="pv-links">
          {poolUrl && (
            <a href={poolUrl} target="_blank" rel="noopener noreferrer">
              Pool ↗
            </a>
          )}
          {appUrl && (
            <a href={appUrl} target="_blank" rel="noopener noreferrer">
              Buyback v2 app ↗
            </a>
          )}
        </span>
      </div>
      <dl className="pv-tiles pv-3">
        <div className="pv-tile">
          <dt>In the pool now</dt>
          <dd>{inPoolAlgo !== null ? `${fmtAlgo(inPoolAlgo)} ALGO` : '…'}</dd>
          <dd className="pv-note">
            {inPoolTokens !== null ? `+ ${fmtCompact(inPoolTokens)} QWOOP` : ''}
            {worth !== null ? ` · ${usd !== null ? `≈ ${fmtUsdCompact(worth * usd)}` : `≈ ${fmtCompact(worth)} ALGO`}` : ''}
          </dd>
        </div>
        <div className="pv-tile">
          <dt>Added by buybacks</dt>
          <dd>{fmtAlgo(algo(lq.added.algo))} ALGO</dd>
          <dd className="pv-note">half of each buy, never withdrawn</dd>
        </div>
        <div className="pv-tile">
          <dt>Trading fees harvested</dt>
          <dd>{fmtAlgo(algo(lq.harvested.algo))} ALGO</dd>
          <dd className="pv-note">{Number(lq.harvested.burned) > 0 ? `to the treasury, + ${fmtCompact(tok(lq.harvested.burned))} QWOOP burned` : 'to the treasury, about once a day'}</dd>
        </div>
      </dl>
    </section>
  )
}

/** Burns shown at first, and added by each tap on "Show older burns". */
const STEP = 20

/** /burn: the $QWOOP buyback's burns, from GET /v1/burns. */
export function BurnView() {
  const usd = useAlgoUsd()
  const [data, setData] = useState<BurnsResponse | null>(null)
  const [error, setError] = useState(false)
  const [more, setMore] = useState(false)
  const [rows, setRows] = useState(STEP)
  const [price, setPrice] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now() / 1000)

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API}/v1/burns?limit=50`, { cache: 'no-cache' })
      if (!r.ok) throw new Error(String(r.status))
      const d = (await r.json()) as BurnsResponse
      setData((old) => (old && old.burns.length > d.burns.length ? { ...d, burns: [...d.burns, ...old.burns.filter((b) => !d.burns.some((x) => x.txid === b.txid))], next: old.next } : d))
      setError(false)
      if (d.asset) {
        const t = await fetch(`${API}/v1/market/tokens/${d.asset}`).then((x) => (x.ok ? (x.json() as Promise<{ token: { price: string | null } }>) : null))
        const p = Number(t?.token.price ?? 0)
        setPrice(p > 0 ? p : null)
      }
    } catch {
      setError(true)
    }
  }, [])

  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 60_000)
    const c = setInterval(() => setNow(Date.now() / 1000), 15_000)
    return () => {
      clearInterval(t)
      clearInterval(c)
    }
  }, [load])

  const loadMore = async () => {
    if (!data?.next) return
    setMore(true)
    try {
      const r = await fetch(`${API}/v1/burns?limit=50&before=${data.next}`)
      const d = (await r.json()) as BurnsResponse
      setData((old) => (old ? { ...old, burns: [...old.burns, ...d.burns.filter((b) => !old.burns.some((x) => x.txid === b.txid))], next: d.next } : old))
    } finally {
      setMore(false)
    }
  }

  const burned = data ? tok(data.totals.burned) : 0
  const inVault = data?.inVault != null ? tok(data.inVault) : null
  const shown = inVault ?? burned
  const pct = (shown * 1e6 * 100) / SUPPLY_BASE
  const spent = data ? algo(data.totals.spent) : 0
  const last = data?.burns[0]
  const value = price !== null ? shown * price : null
  const vault = data?.burnVault ? accountLink(data.burnVault) : null
  const app = data ? appLink(data.buybackAppId) : null
  const lq = data?.liquidity ?? null
  const lpSpent = data?.totals.lpSpend ? algo(data.totals.lpSpend) : 0

  return (
    <main className="wrap mp bn">
      <PageHero
        art="burn"
        kicker="$QWOOP buyback and burn"
        live={data !== null}
        title="$QWOOP burn"
        sub="Part of the fees from Qwoop launches buys $QWOOP on the open market and burns it. A contract does it by fixed rules that nobody can change. Every burn is below, with its transaction."
        figures={[
          {
            k: 'Permanently burned',
            v: data ? `${fmtCompact(shown)} QWOOP` : '…',
            note: !data ? '\u00a0' : `${pct.toFixed(2)}% of the supply${inVault !== null && inVault > burned ? ` · ${fmtCompact(burned)} by buybacks, ${fmtCompact(inVault - burned)} at graduation` : ''}`,
          },
          {
            k: 'Worth now',
            v: value === null ? '…' : usd !== null ? fmtUsdCompact(value * usd) : `${fmtCompact(value)} ALGO`,
            note: value !== null && usd !== null ? `${fmtCompact(value)} ALGO at today's price` : "at today's price",
          },
          {
            k: 'ALGO spent',
            v: data ? `${fmtAlgo(spent)} ALGO` : '…',
            note: lpSpent > 0 ? `${fmtAlgo(lpSpent)} of it added to the pool` : usd !== null && data ? `≈ ${fmtUsdCompact(spent * usd)}` : '\u00a0',
          },
          { k: 'Buybacks', v: data ? String(data.totals.burns) : '…', note: last ? `last one ${fmtAge(Math.max(0, now - Date.parse(last.at) / 1000))} ago` : '\u00a0' },
        ]}
      />

      {error && !data && <p className="bn-error">The burns could not be loaded. Try again in a moment.</p>}

      
      <div className="mp-grid">
      <div className="mp-main">
      {lq && <LockedLiquidity lq={lq} usd={usd} price={price} />}
      {/* the card is there while loading, at the chart's height, so the table under it does not jump (9 Dec: CLS 0.46) */}
      {(!data || data.hourly.length >= 2) && (
        <section className="panel bn-chart-panel" aria-label="Burned over time">
          <h2>Burned in the last 30 days, added up</h2>
          {data ? <BurnChart hourly={data.hourly} /> : <div className="bn-chart" aria-hidden />}
        </section>
      )}

      <section className="panel bn-list" aria-label="Every burn">
        <div className="panel-head">
          <h2>Every burn</h2>
          {data && <span className="tag">{data.totals.burns} so far</span>}
        </div>
        {data && data.burns.length === 0 && <p className="fine">No burns yet.</p>}
        {data && data.burns.length > 0 && (
          <div className="bn-table" role="table" aria-label="Burns, newest first">
            <div className="bn-row bn-th" role="row">
              <span role="columnheader">When</span>
              <span role="columnheader" className="r">
                ALGO spent
              </span>
              <span role="columnheader" className="r">
                QWOOP burned
              </span>
              <span role="columnheader" className="r">
                Tx
              </span>
            </div>
            {data.burns.slice(0, rows).map((b) => {
              const link = txLink(b.txid)
              return (
                <div key={b.txid} className="bn-row" role="row">
                  <span role="cell" title={new Date(b.at).toUTCString()}>
                    {fmtAge(Math.max(0, now - Date.parse(b.at) / 1000))} ago
                  </span>
                  <span role="cell" className="r tnum">
                    {fmtAlgo(algo(b.spent))}
                    {b.lpSpend != null && Number(b.lpSpend) > 0 && <small className="bn-lp">{fmtAlgo(algo(b.lpSpend))} to liquidity</small>}
                  </span>
                  <span role="cell" className="r tnum bn-burned">
                    {fmtCompact(tok(b.burned))}
                  </span>
                  <span role="cell" className="r">
                    {link ? (
                      <a href={link} target="_blank" rel="noopener noreferrer">
                        <span className="bn-id">{b.txid.slice(0, 6)}… </span>↗<span className="sr-only"> the transaction</span>
                      </a>
                    ) : (
                      <span className="tnum">{b.txid.slice(0, 6)}…</span>
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        )}
        {data && (data.burns.length > rows || data.next) && (
          <button
            type="button"
            className="btn btn-soft wide bn-more"
            disabled={more}
            onClick={() => {
              if (rows + STEP > data.burns.length && data.next) void loadMore()
              setRows((n) => n + STEP)
            }}
          >
            {more ? 'Loading…' : 'Show older burns'}
          </button>
        )}
      </section>
      </div>
      <aside className="mp-side">
        <section className="panel" aria-labelledby="bn-how">
          <h2 id="bn-how">How a burn happens</h2>
          <ol className="mp-mini">
            <li>Every trade on a launch&apos;s bonding curve pays 1%. 30% of that fee, plus the whole 10 ALGO launch fee, goes to the buyback contract.</li>
            <li>About every 14 minutes we check the balance. When it reaches the minimum, the contract spends 80% on $QWOOP from the Tinyman pool and pays 20% to the treasury.</li>
            {lq && <li>The newer buyback puts half of what it spends into the pool, as liquidity it keeps permanently.</li>}
            <li>What it buys goes to the BurnVault, a contract with no way out. Not even for us.</li>
          </ol>
          <p className="mp-links">
            {vault && (
              <a href={vault} target="_blank" rel="noopener noreferrer">
                BurnVault ↗
              </a>
            )}
            {app && (
              <a href={app} target="_blank" rel="noopener noreferrer">
                Buyback contract ↗
              </a>
            )}
            <Link href="/transparency">Transparency</Link>
          </p>
        </section>
        <section className="panel" aria-labelledby="bn-count">
          <h2 id="bn-count">What the numbers mean</h2>
          <p className="fine">
            &quot;Permanently burned&quot; is what the BurnVault holds on chain: the buybacks, plus the tokens burned when $QWOOP graduated.
            {data && Number(data.totals.treasuryCut) > 0 && <> The buyback {lq ? 'contracts' : 'contract'} also paid {fmtAlgo(algo(data.totals.treasuryCut))} ALGO to the treasury, a share fixed in the contract.</>} Past burns say nothing about future prices.
          </p>
        </section>
      </aside>
      </div>
    </main>
  )
}
