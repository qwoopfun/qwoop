'use client'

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

/** The burned total over time (per hour, added up), as a filled line. */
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
      <defs>
        <linearGradient id="bn-fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="#ff7a45" stopOpacity=".45" />
          <stop offset="1" stopColor="#ff7a45" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line}L${W},${H}L0,${H}Z`} fill="url(#bn-fill)" />
      <path d={line} fill="none" stroke="#ff7a45" strokeWidth="3" vectorEffect="non-scaling-stroke" />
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
    <section className="bn-card bn-lq" aria-label="Liquidity locked for good">
      <div className="bn-card-head">
        <h2>Liquidity locked for good</h2>
        <span className="bn-links">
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
      <div className="bn-lq-grid">
        <div>
          <h3>In the pool now</h3>
          <p className="bn-v tnum">{inPoolAlgo !== null ? `${fmtAlgo(inPoolAlgo)} ALGO` : '…'}</p>
          <p className="bn-c tnum">
            {inPoolTokens !== null ? `+ ${fmtCompact(inPoolTokens)} QWOOP` : ''}
            {worth !== null ? ` · ${usd !== null ? `≈ ${fmtUsdCompact(worth * usd)}` : `≈ ${fmtCompact(worth)} ALGO`}` : ''}
          </p>
        </div>
        <div>
          <h3>Added by buybacks</h3>
          <p className="bn-v tnum">{fmtAlgo(algo(lq.added.algo))} ALGO</p>
          <p className="bn-c">half of each buy, never withdrawn</p>
        </div>
        <div>
          <h3>Trading fees harvested</h3>
          <p className="bn-v tnum">{fmtAlgo(algo(lq.harvested.algo))} ALGO</p>
          <p className="bn-c tnum">{Number(lq.harvested.burned) > 0 ? `to the treasury, + 🔥 ${fmtCompact(tok(lq.harvested.burned))} QWOOP burned` : 'to the treasury, about once a day'}</p>
        </div>
      </div>
    </section>
  )
}

/** /burn: the $QWOOP buyback's burns, from GET /v1/burns. */
export function BurnView() {
  const usd = useAlgoUsd()
  const [data, setData] = useState<BurnsResponse | null>(null)
  const [error, setError] = useState(false)
  const [more, setMore] = useState(false)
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
    <main className="wrap bn">
      <header className="bn-head">
        <h1>
          <span aria-hidden>🔥</span> $QWOOP burn
        </h1>
        <p className="fine">
          Every ~14 minutes the buyback spends platform fees on $QWOOP from the Tinyman pool and sends what it buys to the BurnVault, an app nobody can take tokens out of, the team included.
          {lq && ' The newer buyback adds half of what it spends to the pool as liquidity it keeps for good: only the trading fees that liquidity earns come out, the ALGO to the treasury and the $QWOOP burned.'} Every
          number here is read from the chain.
        </p>
      </header>

      {error && !data && <p className="bn-error">The burns could not be loaded. Try again in a moment.</p>}

      <section className="bn-widgets" aria-label="Totals">
        <div className="bn-w bn-w-main">
          <h2>Burned for good</h2>
          <p className="bn-v tnum">{data ? fmtCompact(shown) : '…'} QWOOP</p>
          <p className="bn-c tnum">{data ? `${pct.toFixed(2)}% of the supply` : ''}</p>
          {/* a blank line while loading, so the cards do not grow when this one arrives */}
          {!data ? <p className="bn-c" aria-hidden /> : inVault !== null && inVault > burned && <p className="bn-c tnum">{fmtCompact(burned)} by buybacks, {fmtCompact(inVault - burned)} at graduation</p>}
        </div>
        <div className="bn-w">
          <h2>Worth now</h2>
          <p className="bn-v tnum">{value === null ? '…' : usd !== null ? fmtUsdCompact(value * usd) : `${fmtCompact(value)} ALGO`}</p>
          <p className="bn-c tnum">{value !== null && usd !== null ? `${fmtCompact(value)} ALGO at today's price` : "at today's price"}</p>
        </div>
        <div className="bn-w">
          <h2>ALGO spent on buybacks</h2>
          <p className="bn-v tnum">{data ? fmtAlgo(spent) : '…'} ALGO</p>
          <p className="bn-c tnum">{lpSpent > 0 ? `${fmtAlgo(lpSpent)} of it added to the pool` : usd !== null && data ? `≈ ${fmtUsdCompact(spent * usd)}` : ''}</p>
        </div>
        <div className="bn-w">
          <h2>Buybacks</h2>
          <p className="bn-v tnum">{data ? data.totals.burns : '…'}</p>
          <p className="bn-c tnum">{last ? `last one ${fmtAge(Math.max(0, now - Date.parse(last.at) / 1000))} ago` : ''}</p>
        </div>
      </section>

      {lq && <LockedLiquidity lq={lq} usd={usd} price={price} />}

      {/* the card is there while loading, at the chart's height, so the table under it does not jump (9 Dec: CLS 0.46) */}
      {(!data || data.hourly.length >= 2) && (
        <section className="bn-card" aria-label="Burned over time">
          <h2>Burned in the last 30 days, added up</h2>
          {data ? <BurnChart hourly={data.hourly} /> : <div className="bn-chart" aria-hidden />}
        </section>
      )}

      <section className="bn-card" aria-label="Every burn">
        <div className="bn-card-head">
          <h2>Every burn</h2>
          <span className="bn-links">
            {vault && (
              <a href={vault} target="_blank" rel="noopener noreferrer">
                BurnVault ↗
              </a>
            )}
            {app && (
              <a href={app} target="_blank" rel="noopener noreferrer">
                Buyback app ↗
              </a>
            )}
          </span>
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
            {data.burns.map((b) => {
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
                    🔥 {fmtCompact(tok(b.burned))}
                  </span>
                  <span role="cell" className="r">
                    {link ? (
                      <a href={link} target="_blank" rel="noopener noreferrer">
                        {b.txid.slice(0, 6)}… ↗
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
        {data?.next && (
          <button type="button" className="btn btn-sm bn-more" disabled={more} onClick={() => void loadMore()}>
            {more ? 'Loading…' : 'Older burns'}
          </button>
        )}
        <p className="fine bn-note">
          {data && Number(data.totals.treasuryCut) > 0 && <>Besides the ALGO spent on $QWOOP{lpSpent > 0 ? ' and on liquidity' : ''}, the {lq ? 'buybacks' : 'buyback'} paid {fmtAlgo(algo(data.totals.treasuryCut))} ALGO to the treasury, a share fixed in the contract when it was made. </>}
          &quot;Burned for good&quot; is what the BurnVault holds on chain. Past burns say nothing about future prices.
        </p>
      </section>
    </main>
  )
}
