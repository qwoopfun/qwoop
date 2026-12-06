'use client'

import { useWallet } from '@/lib/wallet'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { type LaunchSummary, api, roundOf } from '@/lib/api'
import { type CoinRow, TAB_SOURCE, liveCoinRow, parseCoinsQuery } from '@/lib/coins'
import { PHASE_LABEL, useTx } from '@/lib/useTx'
import { CoinsView } from './CoinsView'
import { openWallet, useIsFalcon } from './Wallet'

/** The list refreshes this often while the tab is visible (the API caches each answer for a block). */
const REFRESH_MS = 8_000 // the indexer writes about every 8 s: a faster poll mostly fetches the same rows
/** Quick buys go out with a 2% floor on the tokens received. */
const QUICK_SLIPPAGE_BPS = 200

export function LiveCoins() {
  const sp = useSearchParams()
  const query = parseCoinsQuery((k) => sp.get(k))
  const { tab, iv } = query
  const [list, setList] = useState<LaunchSummary[] | null>(null)
  const [round, setRound] = useState<bigint | null>(null)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  /** When the list was read, and a clock that ticks each second only while a Window is open. */
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const [clock, setClock] = useState(() => Date.now())
  const anyWindow = (list ?? []).some((l) => l.status === 'window')

  useEffect(() => {
    let alive = true
    const load = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const l = await api.launches(TAB_SOURCE[tab], 100, iv)
        const round = await roundOf(l)
        if (!alive) return
        setList(l.launches)
        setRound(round)
        setNow(Math.floor(Date.now() / 1000))
        setLoadedAt(Date.now())
        setClock(Date.now())
        setFailed(false)
      } catch {
        if (alive) setFailed(true)
      }
    }
    void load()
    const t = setInterval(() => void load(), REFRESH_MS)
    document.addEventListener('visibilitychange', load)
    return () => {
      alive = false
      clearInterval(t)
      document.removeEventListener('visibilitychange', load)
    }
  }, [tab, iv])

  // the Window countdown moves every second between two reads of the list
  useEffect(() => {
    if (!anyWindow) return
    const t = setInterval(() => setClock(Date.now()), 1_000)
    return () => clearInterval(t)
  }, [anyWindow])
  const elapsed = Math.max(0, Math.floor((clock - loadedAt) / 1000))

  // ---- quick buy: one transaction at a time, the result as a toast
  const { activeAddress } = useWallet()
  const falcon = useIsFalcon()
  const tx = useTx()
  const [target, setTarget] = useState<{ asset: string; ticker: string; amount: string; deposit: boolean } | null>(null)
  const busy = tx.phase === 'building' || tx.phase === 'signing' || tx.phase === 'sending'
  const { phase, reset } = tx

  const onBuy = (row: CoinRow, amountMicro: bigint, amountText: string) => {
    if (!activeAddress) return openWallet()
    if (busy || row.launch === null) return
    const deposit = row.status === 'window'
    setTarget({ asset: row.t.asset, ticker: row.t.ticker, amount: amountText, deposit })
    const launch = { launchId: row.launch.launchId, factoryAppId: row.launch.factoryAppId }
    const body = deposit ? { ...launch, falcon, amount: amountMicro.toString() } : { ...launch, falcon, algoIn: amountMicro.toString(), slippageBps: QUICK_SLIPPAGE_BPS }
    void tx.run(deposit ? 'deposit' : 'buy', body, row.t.asset)
  }

  // a confirmed buy says so for a few seconds, then the toast goes
  useEffect(() => {
    if (phase !== 'done') return
    const t = setTimeout(reset, 8_000)
    return () => clearTimeout(t)
  }, [phase, reset])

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
              <b>{target.deposit ? `Deposited ${target.amount} ALGO in the ${target.ticker} Window.` : `Bought ${target.ticker} with ${target.amount} ALGO.`}</b>{' '}
              <Link href={`/t/${target.asset}`} className="linkish">
                Open {target.ticker}
              </Link>
            </>
          ) : (
            <>
              <b>
                {target.deposit ? 'Deposit' : 'Quick buy'}: {target.amount} ALGO of {target.ticker}.
              </b>{' '}
              {PHASE_LABEL[phase]}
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

  const notice =
    list === null ? (
      failed ? (
        <p className="empty" role="alert">
          Can&apos;t reach the Qwoop API right now. The chain is fine; this page will retry by itself.
        </p>
      ) : (
        <p className="empty">Loading coins…</p>
      )
    ) : undefined

  const rows = (list ?? []).map((l) => {
    const r = liveCoinRow(l, round)
    return r.t.windowSecondsLeft > 0 ? { ...r, t: { ...r.t, windowSecondsLeft: Math.max(0, r.t.windowSecondsLeft - elapsed) } } : r
  })

  return <CoinsView rows={rows} query={query} now={now} demo={false} notice={notice} buy={{ busy, onBuy }} toast={toast} />
}
