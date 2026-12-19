'use client'

import { useWallet, useWalletPreload } from '@/lib/wallet'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { type Positions, api, micro } from '@/lib/api'
import { fmtAlgo, fmtPct, fmtTokens } from '@/lib/format'
import { LOCKER_ON } from '@/lib/locker'
import { isDust, positionsCsv, totalsOf } from '@/lib/portfolio'
import { AccountLocks } from './AccountLocks'
import { AccountOrders } from './LimitOrders'
import { ORDERS_ON } from '@/lib/orders'
import { UnitSwitch, Worth } from './Usd'
import { ConnectButton } from './Wallet'

/**
 * The connected wallet's positions: in the app (on the curve), in the wallet, locked, and Window deposits.
 * `steps`: what an empty wallet sees instead of the empty line (/me's first steps).
 */
export function MyTokens({ steps }: { steps?: React.ReactNode } = {}) {
  const { activeAddress } = useWallet()
  // /me claims and locks: the wallet stack loads once the page has settled (lib/wallet.ts)
  useWalletPreload()
  const [pos, setPos] = useState<Positions | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!activeAddress) return
    api
      .positions(activeAddress)
      .then((p) => {
        setPos(p)
        setFailed(false)
      })
      .catch(() => setFailed(true))
  }, [activeAddress])

  if (!activeAddress)
    return (
      <div className="empty connect-empty">
        <p>Connect a wallet to see your tokens, your Window deposits and what you can claim.</p>
        <ConnectButton />
      </div>
    )
  if (failed) return <p className="empty" role="alert">Can&apos;t reach the Qwoop API right now.</p>
  if (!pos) return <p className="empty">Loading…</p>
  if (pos.positions.length === 0 && pos.windowDeposits.length === 0) {
    return (
      <>
        {steps ?? (
          <p className="empty">
            No Qwoop tokens in this wallet yet. <Link href="/">See the launches</Link>.
          </p>
        )}
        {ORDERS_ON && <AccountOrders address={activeAddress} />}
      </>
    )
  }
  return (
    <>
      <PositionsTable pos={pos} />
      {LOCKER_ON && <AccountLocks address={activeAddress} me />}
      {ORDERS_ON && <AccountOrders address={activeAddress} />}
    </>
  )
}

/** One wallet's positions as a table (/me, and the Positions tab of a profile). */
export function PositionsTable({ pos }: { pos: Positions }) {
  // D7: positions worth under 1 ALGO can be hidden (off by default, so nothing disappears unasked)
  const [hide, setHide] = useState(false)
  const dust = pos.positions.filter(isDust).length
  const shown = hide ? pos.positions.filter((p) => !isDust(p)) : pos.positions
  const sum = totalsOf(shown)
  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob([positionsCsv(pos.positions)], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `qwoop-positions-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  return (
    <>
    {pos.positions.length > 0 && (
      <div className="mine-tools">
        {dust > 0 && (
          <label className="chk">
            <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} /> Hide dust (under 1 ALGO, {dust})
          </label>
        )}
        <button type="button" className="btn btn-sm mine-csv" onClick={exportCsv} title="Every position as a CSV file, at the last indexed price">
          Export CSV
        </button>
      </div>
    )}
    <div className="dtable mine">
      <div className="drow dhead">
        <span>Token</span>
        <span className="r m-hold" title="On the curve, in the wallet and locked, together">
          Holding
        </span>
        <span className="r">On the curve</span>
        <span className="r">In wallet</span>
        <span className="r">Locked</span>
        <span className="r">
          Value <UnitSwitch />
        </span>
        <span className="r" title="Estimated: valued at the last indexed price, realised and unrealised together">
          PnL
        </span>
      </div>
      {pos.windowDeposits.map((d) => (
        <div key={`w${d.assetId}`} className="drow">
          <span>{d.name}</span>
          <span className="r m-hold">–</span>
          <span className="r sky">{d.claimable ? 'Window closed: claim on its page' : 'in the Window'}</span>
          <span className="r">–</span>
          <span className="r">–</span>
          <span className="r tnum">{fmtAlgo(micro(d.deposited))} deposited</span>
          <span className="r">–</span>
        </div>
      ))}
      {shown.map((p) => {
        const total = micro(p.inApp) + micro(p.wallet) + micro(p.locked)
        const profit = p.pnl && p.pnl.profit !== null ? micro(p.pnl.profit) : null
        return (
          <Link key={p.assetId} href={`/t/${p.assetId}`} className="drow">
            <span>
              {p.name} <span className="ticker">{p.ticker}</span>
            </span>
            <span className="r tnum m-hold">{fmtTokens(total)}</span>
            <span className="r tnum">{fmtTokens(micro(p.inApp))}</span>
            <span className="r tnum">{fmtTokens(micro(p.wallet))}</span>
            <span className="r tnum" title={micro(p.lockerLocked) > 0 ? `${fmtTokens(micro(p.lockerLocked))} in time-locks (QwoopLocker)` : undefined}>
              {fmtTokens(micro(p.locked))}
            </span>
            <span className="r tnum">
              <Worth algo={total * Number(p.price)} />
            </span>
            <span className={`r tnum ${profit === null ? 'mut' : profit > 0 ? 'up' : profit < 0 ? 'dn' : ''}`} title={p.pnl?.note ?? undefined}>
              {profit === null ? (
                '–'
              ) : (
                <>
                  <Worth algo={profit} signed />
                  {p.pnl?.profitBps != null && <span className="fine"> {fmtPct(p.pnl.profitBps / 100)}</span>}
                </>
              )}
            </span>
          </Link>
        )
      })}
      {shown.length > 1 && (
        <div className="drow dfoot">
          <span>Total, {shown.length} tokens</span>
          <span className="r m-hold" />
          <span className="r" />
          <span className="r" />
          <span className="r" />
          <span className="r tnum">
            <Worth algo={sum.worth} />
          </span>
          <span className={`r tnum ${sum.priced === 0 ? 'mut' : sum.profit > 0 ? 'up' : sum.profit < 0 ? 'dn' : ''}`} title="Only the positions whose cost is known">
            {sum.priced === 0 ? '–' : <Worth algo={sum.profit} signed />}
          </span>
        </div>
      )}
    </div>
    </>
  )
}
