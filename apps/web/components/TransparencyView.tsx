'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { FeedState } from '@/components/bits'
import { AppId, Address } from '@/components/StatsChain'
import { api } from '@/lib/api'
import { explorerTx, fmtAlgo } from '@/lib/format'
import { DEFAULT_QUERY, type StatsResponse, fetchStats } from '@/lib/stats'
import { type TreasuryData, type TreasuryMove, totalsOf } from '@/lib/treasury'

const QWOOP = '3802719869'
const LP = '3802723409'
const NAMES: Record<string, string> = { [QWOOP]: '$QWOOP', [LP]: 'LP $QWOOP-ALGO' }
const SOURCE = 'https://github.com/qwoopfun/qwoop/tree/main/contracts/smart_contracts'

const algo = (micro: string | bigint) => `${fmtAlgo(Number(BigInt(micro)) / 1e6)} ALGO`
// $QWOOP and its LP token have 6 decimals; any other asset is shown in its base units, its decimals unknown here
const units = (asset: string, base: string) => (NAMES[asset] ? `${fmtAlgo(Number(BigInt(base)) / 1e6)} ${NAMES[asset]}` : `${BigInt(base).toLocaleString('en-US')} base units of ASA ${asset}`)
const day = (unix: number) => new Date(unix * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

/** What each contract does, in one line, and where its code is. */
const CONTRACTS: { key: keyof StatsResponse['apps'] | 'factories'; name: string; what: string; dir: string }[] = [
  { key: 'factories', name: 'Factory', what: 'Every launch: the Window, the curve and the graduation to Tinyman', dir: 'qwoop_factory' },
  { key: 'buyback', name: 'Buyback', what: 'Sends 20% of the platform fees to the treasury, buys $QWOOP with the rest and locks it in the BurnVault', dir: 'qwoop_buyback' },
  { key: 'rewards', name: 'Cashback', what: "Holds the posted weeks' cashback until traders claim it", dir: 'qwoop_rewards' },
  { key: 'orders', name: 'Limit orders', what: 'Holds the ALGO or tokens of an open order until it fills or you cancel it', dir: 'qwoop_orders' },
  { key: 'locker', name: 'Locker', what: 'Locks tokens until a date; the vote power of $QWOOP holders comes from it', dir: 'qwoop_locker' },
]

export function TransparencyView() {
  const [data, setData] = useState<TreasuryData | null>(null)
  const [stats, setStats] = useState<StatsResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const [tries, setTries] = useState(0)
  const [cut, setCut] = useState<string | null>(null)

  useEffect(() => {
    const ctrl = new AbortController()
    setFailed(false)
    fetch('/transparency/data', { signal: ctrl.signal })
      .then((r) => (r.ok ? (r.json() as Promise<TreasuryData>) : Promise.reject(new Error(String(r.status)))))
      .then(setData)
      .catch((e: Error) => {
        if (e.name !== 'AbortError') setFailed(true)
      })
    fetchStats(DEFAULT_QUERY, ctrl.signal)
      .then((s) => {
        if (!ctrl.signal.aborted) setStats(s)
      })
      .catch(() => undefined)
    // the same abort as the others: leaving the page or Retry drops it, so an old answer never lands late
    api
      .platform(ctrl.signal)
      .then((p) => {
        if (!ctrl.signal.aborted) setCut(p.buyback?.treasuryCut ?? null)
      })
      .catch(() => undefined)
    return () => ctrl.abort()
  }, [tries])

  const t = data ? totalsOf(data.moves) : null
  return (
    <main className="wrap tr">
      <header className="page-head tr-head">
        <h1>Transparency</h1>
      </header>
      <p className="lead">
        Where the treasury&apos;s money comes from and where it goes, read from Algorand. The amounts and the transactions are the chain&apos;s; only the names of a few known addresses are ours.
      </p>

      <section aria-labelledby="tr-tre">
        <div className="tr-sec-head">
          <h2 id="tr-tre">Treasury</h2>
          {data && (
            <span className="fine">
              <Address address={data.treasury} /> · a Falcon account (post-quantum), signed in Pera
            </span>
          )}
        </div>
        {data === null ? (
          failed ? (
            <FeedState state="failed" what="the treasury" onRetry={() => setTries((n) => n + 1)} />
          ) : (
            <FeedState state="loading" what="the treasury" rows={3} />
          )
        ) : (
          <>
            <div className="st-facts tr-facts">
              <article className="st-w">
                <h3>Holds now</h3>
                <p className="st-w-v tnum">{algo(data.holdings.algo)}</p>
                <p className="fine tnum">and {units(QWOOP, data.holdings.qwoop)}</p>
              </article>
              <article className="st-w">
                <h3>Terminal fees in</h3>
                <p className="st-w-v tnum">{algo(data.terminalFees.algo)}</p>
                <p className="fine tnum">
                  {data.terminalFees.count.toLocaleString('en-US')} payments{data.terminalFees.since ? ` since ${day(data.terminalFees.since)}` : ''}
                </p>
              </article>
              <article className="st-w">
                <h3>Buyback share in</h3>
                <p className="st-w-v tnum">{cut === null ? '…' : algo(cut)}</p>
                <p className="fine">The buyback contract&apos;s fixed 20% of the platform fees</p>
              </article>
              <article className="st-w">
                <h3>$QWOOP bought</h3>
                <p className="st-w-v tnum">{t ? units(QWOOP, t.boughtQwoop.toString()) : '…'}</p>
                <p className="fine tnum">{t ? `for ${algo(t.boughtAlgo)}, plus ${algo(t.swapFees)} in Pera swap fees` : ''}</p>
              </article>
            </div>

            <h3 className="tr-sub">Every move the treasury signed</h3>
            <div className="st-table-wrap">
              <table className="st-table tr-table tr-ledger">
                <caption className="st-sr">The treasury&apos;s transactions, newest first</caption>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">What</th>
                    <th scope="col" className="r">
                      Out
                    </th>
                    <th scope="col" className="r">
                      Back
                    </th>
                    <th scope="col" className="r">
                      Tx
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runsOf(data.moves).map((r) =>
                    r.length === 1 ? <MoveRow key={r[0]!.txid} m={r[0]!} /> : <BuyRun key={r[0]!.txid} run={r} />,
                  )}
                </tbody>
              </table>
            </div>
            <p className="fine">
              The incoming Terminal fees are summed above, not listed one by one. Read from a public Algorand indexer at {new Date(data.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}; refreshed at most every 15 minutes.
              {data.partial ? ' The lists were longer than one read: the totals are a floor.' : ''}
            </p>
          </>
        )}
      </section>

      <section aria-labelledby="tr-apps">
        <div className="tr-sec-head">
          <h2 id="tr-apps">Contracts</h2>
          <span className="fine">No update, no delete, no admin key that moves funds</span>
        </div>
        <div className="st-table-wrap">
          <table className="st-table tr-table tr-apps">
            <caption className="st-sr">Qwoop&apos;s contracts on Algorand</caption>
            <thead>
              <tr>
                <th scope="col">Contract</th>
                <th scope="col">App</th>
                <th scope="col">What it does</th>
                <th scope="col" className="r">
                  Code
                </th>
              </tr>
            </thead>
            <tbody>
              {CONTRACTS.map((c) => {
                const ids = stats ? (c.key === 'factories' ? stats.apps.factories : [stats.apps[c.key as Exclude<typeof c.key, 'factories'>] as string | null | undefined].filter((x): x is string => typeof x === 'string')) : []
                return (
                  <tr key={c.name}>
                    <th scope="row">{c.name}</th>
                    <td>
                      {stats === null
                        ? '…'
                        : ids.length === 0
                          ? 'not deployed'
                          : ids.map((id, i) => (
                              <span key={id}>
                                {i > 0 && ', '}
                                <AppId id={id} />
                              </span>
                            ))}
                    </td>
                    <td>{c.what}</td>
                    <td className="r">
                      <a href={`${SOURCE}/${c.dir}`} target="_blank" rel="noreferrer">
                        Source
                      </a>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="fine">A bug cannot be patched in place: a fixed version is deployed next to the old one, which keeps running exactly as written.</p>
      </section>

      <section aria-labelledby="tr-sec">
        <h2 id="tr-sec">Security, plainly</h2>
        <dl className="tr-posture">
          <div>
            <dt>Team</dt>
            <dd>
              Public, five people. <Link href="/about">Who we are</Link>
            </dd>
          </div>
          <div>
            <dt>Audit</dt>
            <dd>
              No outside firm has audited the contracts. They are open source and tested (unit tests, property tests on the curve math, attack simulations). <Link href="/risks">Risks</Link>
            </dd>
          </div>
          <div>
            <dt>Treasury keys</dt>
            <dd>A Falcon account: post-quantum signatures, held by the team in Pera. Every move out is on this page and posted on Telegram with its transaction.</dd>
          </div>
          <div>
            <dt>Found a bug?</dt>
            <dd>
              <a href="https://github.com/qwoopfun/qwoop/blob/main/SECURITY.md" target="_blank" rel="noreferrer">
                Report it privately
              </a>
              . Live health: <Link href="/status">Status</Link>
            </dd>
          </div>
        </dl>
      </section>
    </main>
  )
}

/** Buys on the same day in a row become one line with their total; it opens to every transaction. */
export function runsOf(moves: readonly TreasuryMove[]): TreasuryMove[][] {
  const out: TreasuryMove[][] = []
  for (const m of moves) {
    const last = out.at(-1)
    const prev = last?.at(-1)
    if (last && prev && m.kind === 'buy' && prev.kind === 'buy' && day(m.time) === day(prev.time)) last.push(m)
    else out.push([m])
  }
  return out
}

function BuyRun({ run }: { run: TreasuryMove[] }) {
  const [open, setOpen] = useState(false)
  const t = totalsOf(run)
  const first = run[0]!
  return (
    <>
      <tr data-kind="buy">
        <td className="tnum nowrap">{day(first.time)}</td>
        <td>
          {run.length} buys of $QWOOP on Tinyman
          <span className="fine"> · incl. {algo(t.swapFees)} Pera fees · </span>
          <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide' : 'Show each'}
          </button>
        </td>
        <td className="r tnum">{algo(t.boughtAlgo + t.swapFees)}</td>
        <td className="r tnum">{units(QWOOP, t.boughtQwoop.toString())}</td>
        <td className="r">—</td>
      </tr>
      {open && run.map((m) => <MoveRow key={m.txid} m={m} />)}
    </>
  )
}

function MoveRow({ m }: { m: TreasuryMove }) {
  const out = [BigInt(m.algoOut) > 0n ? algo(m.algoOut) : null, ...Object.entries(m.assetsOut).map(([a, v]) => units(a, v))].filter(Boolean).join(' + ')
  const back = Object.entries(m.assetsIn)
    .map(([a, v]) => units(a, v))
    .join(' + ')
  return (
    <tr data-kind={m.kind}>
      <td className="tnum nowrap">{day(m.time)}</td>
      <td>
        {m.title}
        {m.until ? <span className="fine"> · opens {day(m.until)}</span> : null}
        {m.to && m.kind !== 'other' ? (
          <span className="fine">
            {' '}
            · <Address address={m.to} />
          </span>
        ) : null}
        {m.to && m.kind === 'other' ? (
          <span className="fine">
            {' '}
            to <Address address={m.to} />
          </span>
        ) : null}
        {BigInt(m.swapFee) > 0n ? <span className="fine"> · incl. {algo(m.swapFee)} Pera fee</span> : null}
      </td>
      <td className="r tnum">{out || '—'}</td>
      <td className="r tnum">{back || '—'}</td>
      <td className="r">
        <a href={explorerTx(m.txid)} target="_blank" rel="noreferrer">
          {m.txid.slice(0, 6)}…<span className="sr-only">: open the transaction for {m.title}</span>
        </a>
      </td>
    </tr>
  )
}
